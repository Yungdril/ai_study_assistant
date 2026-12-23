const express = require("express");
const fs = require("fs");
const { groq, MODEL } = require("../services/groqClient");
const env = require("../config/env");
const { getGeminiClient } = require("../services/geminiClient");
const {
  PDF_CHUNK_SUMMARY_SYSTEM_PROMPT,
  PDF_COMBINED_SUMMARY_SYSTEM_PROMPT,
  FLASHCARDS_SYSTEM_PROMPT,
} = require("../services/prompts");
const { summarizePdfDocument } = require("../services/pdfHierarchicalSummarizer");
const { extractPdfPages, getExtractedTextLength } = require("../utils/pdfPageExtractor");
const { chunkPdfPages } = require("../utils/pageAwareChunkText");
const cleanupUpload = require("../utils/cleanupUpload");
const { getPdfByteDiagnostics } = require("../utils/pdfUploadDiagnostics");
const requestCorrelation = require("../middleware/requestCorrelation");
const { parseFlashcardsResponse } = require("../utils/parseFlashcardsResponse");
const handlePdfUpload = require("../middleware/handlePdfUpload");
const { LIMITS } = require("../utils/validation");
const router = express.Router();

const PDF_SUMMARY_CONCURRENCY = 2;
const PDF_MAX_SUMMARY_CHUNKS = 250;
const PDF_EXTRACTION_DEADLINE_MS = 60 * 1000;

function withDeadline(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(message), { code: "PDF_DEADLINE_EXCEEDED" })), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function geminiTextGenerator(ai, systemInstruction) {
  return async (contents, { signal } = {}) => {
    const response = await ai.models.generateContent({
      model: env.QUIZ_MODEL,
      contents,
      config: { systemInstruction, abortSignal: signal },
    });
    return response.text;
  };
}

function groqTextGenerator(systemInstruction) {
  return async (contents, { signal } = {}) => {
    const completion = await groq.chat.completions.create({
      messages: [
        { role: "system", content: systemInstruction },
        { role: "user", content: contents },
      ],
      model: MODEL,
    }, { signal });
    return completion.choices[0]?.message?.content;
  };
}

router.post("/upload-pdf", handlePdfUpload, async (req, res) => {
  const requestStartedAt = Date.now();

  try {
    if (!req.file) {
      return res.status(400).json({ error: "No PDF uploaded" });
    }

    console.log("[PDF] Full-document summary request received");
    const dataBuffer = await fs.promises.readFile(req.file.path);
    const extractionStartedAt = Date.now();
    // pdf-parse v1 does not expose an AbortSignal/cancellation option. This
    // deadline stops waiting for extraction, but the parser may continue in the
    // background until it finishes; do not treat Promise.race as cancellation.
    const extraction = await withDeadline(
      extractPdfPages(dataBuffer),
      PDF_EXTRACTION_DEADLINE_MS,
      "PDF text extraction deadline exceeded"
    );
    const extractedTextLength = getExtractedTextLength(extraction.pages);
    if (extraction.unicodeReplacementCount > 0) {
      console.warn(
        `[PDF] Extracted text contains ${extraction.unicodeReplacementCount} Unicode replacement character(s); one or more source glyphs may not have recoverable text mappings`
      );
    }

    if (extractedTextLength > LIMITS.extractedTextChars) {
      return res.status(413).json({
        error: "This PDF contains too much text to process safely.",
      });
    }
    if (extractedTextLength === 0) {
      return res.status(400).json({ error: "No readable text found in this PDF" });
    }

    const chunks = chunkPdfPages(extraction.pages);
    if (chunks.length === 0) {
      return res.status(400).json({ error: "No readable text found in this PDF" });
    }
    if (chunks.length > Math.min(LIMITS.documentChunks, PDF_MAX_SUMMARY_CHUNKS)) {
      return res.status(413).json({
        error: "This PDF contains too many sections to summarize safely.",
      });
    }

    console.log(
      `[PDF] Extracted ${extractedTextLength} characters from ${extraction.pageCount} pages into ${chunks.length} sections in ${Date.now() - extractionStartedAt} ms`
    );

    const ai = getGeminiClient();
    const summarizeWithGemini = geminiTextGenerator(ai, PDF_CHUNK_SUMMARY_SYSTEM_PROMPT);
    const combineWithGemini = geminiTextGenerator(ai, PDF_COMBINED_SUMMARY_SYSTEM_PROMPT);
    const summarizeWithGroq = groqTextGenerator(PDF_CHUNK_SUMMARY_SYSTEM_PROMPT);
    const combineWithGroq = groqTextGenerator(PDF_COMBINED_SUMMARY_SYSTEM_PROMPT);

    const result = await summarizePdfDocument({
      chunks,
      summarizeChunk: ({ prompt, signal }) => summarizeWithGemini(prompt, { signal }),
      combineSummaries: ({ prompt, signal }) => combineWithGemini(prompt, { signal }),
      fallbackSummarizeChunk: ({ prompt, signal }) => summarizeWithGroq(prompt, { signal }),
      fallbackCombineSummaries: ({ prompt, signal }) => combineWithGroq(prompt, { signal }),
      concurrency: PDF_SUMMARY_CONCURRENCY,
    });

    console.log(
      `[PDF] Summary completed in ${Date.now() - requestStartedAt} ms (${result.succeededChunks}/${result.totalChunks} sections)`
    );

    return res.status(200).json({
      summary: result.summary,
      complete: result.complete,
      totalChunks: result.totalChunks,
      succeededChunks: result.succeededChunks,
      failedChunks: result.failedChunks,
      pendingChunks: result.pendingChunks,
      combination: result.combination,
      pageAware: extraction.pageAware && result.pageAware,
      pageCount: extraction.pageCount,
      extractionStatus: extraction.extractionStatus,
      extractionFallback: extraction.fallbackReason || undefined,
    });
  } catch (error) {
    console.error("PDF SUMMARY ERROR:", {
      status: error.status,
      code: error.code,
      message: error.message,
    });

    return res.status(500).json({
      error: "PDF processing failed",
      ...(error.code === "PDF_SUMMARY_ALL_CHUNKS_FAILED" ? {
        complete: false,
        failedChunks: error.failedChunks || [],
        pendingChunks: error.pendingChunks || [],
      } : {}),
    });
  } finally {
    if (req.file) cleanupUpload(req.file.path);
  }
});

router.post(
  ["/flashcards/from-pdf", "/generate-flashcards"],
  requestCorrelation,
  handlePdfUpload,
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No PDF uploaded." });
      }

      const dataBuffer = await fs.promises.readFile(req.file.path);
      const diagnostics = getPdfByteDiagnostics(dataBuffer);
      let extraction;
      try {
        extraction = await extractPdfPages(dataBuffer, {
          onParse: ({ attempt }) => {
            console.info("PDF_UPLOAD_DIAGNOSTICS", {
              requestId: req.requestId,
              parserAttempt: attempt,
              ...diagnostics,
            });
            console.info("FLASHCARD PDF PARSE START", {
              requestId: req.requestId,
              parserAttempt: attempt,
              byteLength: diagnostics.byteLength,
            });
          },
        });
      } catch (error) {
        console.warn("FLASHCARD PDF PARSE FAILED", {
          requestId: req.requestId,
          code: error.code || "pdf_parse_failed",
        });
        return res.status(422).json({
          error: "This PDF could not be read. Please save or export it again and retry.",
        });
      }

      const extractedText = extraction.pages
        .map((page) => page.text || "")
        .join("\n")
        .trim();
      if (extractedText.length > LIMITS.extractedTextChars) {
        return res.status(413).json({
          error: "This PDF contains too much text to process safely.",
        });
      }
      if (!extractedText.trim()) {
        return res.status(422).json({
          error: "This PDF has no readable text to turn into flashcards.",
        });
      }

      const completion = await groq.chat.completions.create({
        messages: [
          { role: "system", content: FLASHCARDS_SYSTEM_PROMPT },
          {
            role: "user",
            content: `\nCreate flashcards from this:\n\n${extractedText.slice(0, 3000)}\n`,
          },
        ],
        model: MODEL,
      });

      const rawResponse = completion.choices[0]?.message?.content;
      let flashcards;
      try {
        flashcards = parseFlashcardsResponse(rawResponse);
      } catch (error) {
        console.error("FLASHCARD AI OUTPUT INVALID", {
          requestId: req.requestId,
          code: error.code || "flashcards_invalid_output",
        });
        return res.status(502).json({
          error: "Flashcards could not be generated right now. Please try again.",
        });
      }

      console.info("FLASHCARD GENERATION SUCCEEDED", {
        requestId: req.requestId,
        cardCount: flashcards.length,
      });
      return res.json({ flashcards });
    } catch (error) {
      console.error("FLASHCARD GENERATION ERROR", {
        requestId: req.requestId,
        code: error.code || "flashcard_generation_failed",
      });
      return res.status(502).json({
        error: "Flashcards could not be generated right now. Please try again.",
      });
    } finally {
      if (req.file) cleanupUpload(req.file.path);
    }
  }
);

module.exports = router;
