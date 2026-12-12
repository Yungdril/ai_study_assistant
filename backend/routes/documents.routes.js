const express = require("express");
const fs = require("fs");
const pdfParse = require("pdf-parse");
const { documentUpload } = require("../middleware/documentUpload");
const { groq, MODEL } = require("../services/groqClient");
const { DOCUMENT_QA_SYSTEM_PROMPT } = require("../services/prompts");
const cleanupUpload = require("../utils/cleanupUpload");
const { chunkText, cleanExtractedText } = require("../utils/chunkText");
const { retrieveRelevantChunks } = require("../utils/retrieveChunks");
const { buildExplainMessages } = require("../utils/buildExplainPrompt");
const {
  sanitizeConversationHistory,
  getLatestUserMessage,
  buildStudyChatMessages,
} = require("../utils/buildStudyChatPrompt");
const documentStore = require("../services/documentStore");
const requireValidPdf = require("../middleware/requireValidPdf");
const {
  LIMITS,
  validateQuestion,
  validateChatMessages,
  sendValidationError,
} = require("../utils/validation");
const router = express.Router();

// A cleaned document needs at least this many characters to be worth
// chunking/retrieving over — short of this it's almost certainly a scanned
// image PDF with no extractable text, or a near-empty file.
const MIN_DOCUMENT_TEXT_LENGTH = 50;

// How many chunks of context to send to Groq per question. Kept small and
// fixed so we never send the whole document — only the most relevant slice.
const RETRIEVAL_TOP_N = 4;

async function loadDocumentForUser(req, res, documentId, operation) {
  try {
    return {
      doc: await documentStore.getDocumentForUserAsync(documentId, req.user.uid),
    };
  } catch (error) {
    console.error(`${operation} DOCUMENT LOAD ERROR:`, error.code || error.message);
    res.status(503).json({
      error: "Document storage is temporarily unavailable. Please try again.",
    });
    return { failed: true };
  }
}

// Manually invoke multer so its errors (e.g. file too large) come back in
// the same JSON error shape as the rest of this route, rather than falling
// through to the generic error handler.
function handleDocumentUpload(req, res, next) {
  documentUpload.single("pdf")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        error: "PDF is too large. Please upload a file under 20MB.",
      });
    }
    console.error("DOCUMENT UPLOAD ERROR:", err.code || "upload_failed");
    return res.status(400).json({ error: "Could not process the uploaded file." });
  });
}

router.post(
  "/documents",
  requireValidPdf.after(handleDocumentUpload),
  async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: "No PDF uploaded" });
  }

  try {
    const dataBuffer = await fs.promises.readFile(req.file.path);
    const pdfData = await pdfParse(dataBuffer);
    const cleanedText = cleanExtractedText(pdfData.text);

    if (cleanedText.length > LIMITS.extractedTextChars) {
      return res.status(413).json({
        error: "This PDF contains too much extracted text to process safely.",
      });
    }

    if (cleanedText.length < MIN_DOCUMENT_TEXT_LENGTH) {
      return res.status(422).json({
        error: "This PDF doesn't contain enough readable text to create a study session.",
      });
    }

    const chunks = chunkText(cleanedText);
    if (chunks.length === 0) {
      return res.status(422).json({
        error: "This PDF doesn't contain enough readable text to create a study session.",
      });
    }
    if (chunks.length > LIMITS.documentChunks) {
      return res.status(413).json({
        error: "This PDF contains too many sections to create a study session safely.",
      });
    }
    if (chunks.some((chunk) => chunk.length > LIMITS.maxChunkChars)) {
      return res.status(413).json({
        error: "This PDF contains an oversized text section that cannot be stored safely.",
      });
    }

const doc = documentStore.createDocument({
  fileName: req.file.originalname,
  pageCount: pdfData.numpages || 1,
  chunks,
  userId: req.user.uid,
});

    try {
      await documentStore.persistDocument(doc.documentId);
    } catch (persistenceError) {
      documentStore.deleteDocument(doc.documentId);
      console.error(
        "DOCUMENT PERSISTENCE ERROR:",
        persistenceError.code || persistenceError.message
      );
      return res.status(503).json({
        error: "Could not save this document session. Please try again.",
      });
    }

    res.status(201).json({
      documentId: doc.documentId,
      fileName: doc.fileName,
      pageCount: doc.pageCount,
      chunkCount: doc.chunks.length,
    });
  } catch (error) {
    console.error("DOCUMENT CREATE ERROR:", error.code || error.message);
    res.status(500).json({ error: "Could not process this PDF. Please try again." });
  } finally {
    cleanupUpload(req.file.path);
  }
});

router.post("/documents/:documentId/chat", async (req, res) => {
  const { documentId } = req.params;
  const { question } = req.body || {};

  if (!documentId) {
    return res.status(400).json({ error: "Missing document ID." });
  }

  const documentResult = await loadDocumentForUser(
    req,
    res,
    documentId,
    "DOCUMENT CHAT"
  );
  if (documentResult.failed) return;
  const { doc } = documentResult;
  if (!doc) {
    return res.status(404).json({
      error: "Document not found. It may have expired — please upload the PDF again.",
    });
  }

  let trimmedQuestion;
  try {
    trimmedQuestion = validateQuestion(question);
  } catch (error) {
    if (sendValidationError(res, error)) return;
    throw error;
  }

  try {
    const topChunks = retrieveRelevantChunks(doc.chunks, trimmedQuestion, {
      topN: RETRIEVAL_TOP_N,
    });

    const context = topChunks
      .map((chunk) => `[Chunk ${chunk.chunkIndex}]\n${chunk.text}`)
      .join("\n\n");

    const completion = await groq.chat.completions.create({
      messages: [
        { role: "system", content: DOCUMENT_QA_SYSTEM_PROMPT },
        {
          role: "user",
          content: `DOCUMENT CONTEXT:\n${context}\n\nSTUDENT QUESTION:\n${trimmedQuestion}`,
        },
      ],
      model: MODEL,
    });

    res.json({
      answer: completion.choices[0].message.content,
      sources: topChunks.map((chunk) => ({ chunkIndex: chunk.chunkIndex })),
    });
  } catch (error) {
    console.error("DOCUMENT CHAT ERROR:", error.code || error.message);
    res.status(500).json({ error: "Answering this question failed. Please try again." });
  }
});

// Milestone 4 — "Explain this document". Reuses the same document session,
// chunking, and lexical retrieval as the Q&A endpoint above (no new
// storage, no embeddings), but answers through a dedicated tutor-style
// prompt (DOCUMENT_EXPLAIN_SYSTEM_PROMPT) aimed at teaching rather than
// answering concisely. Never touches /chat or the Q&A endpoint's behavior.
router.post("/documents/:documentId/explain", async (req, res) => {
  const { documentId } = req.params;
  const { question } = req.body || {};

  if (!documentId) {
    return res.status(400).json({ error: "Missing document ID." });
  }

  const documentResult = await loadDocumentForUser(
    req,
    res,
    documentId,
    "DOCUMENT EXPLAIN"
  );
  if (documentResult.failed) return;
  const { doc } = documentResult;
  if (!doc) {
    return res.status(404).json({
      error: "Document not found. It may have expired — please upload the PDF again.",
    });
  }

  let trimmedQuestion;
  try {
    trimmedQuestion = validateQuestion(question);
  } catch (error) {
    if (sendValidationError(res, error)) return;
    throw error;
  }

  try {
    const topChunks = retrieveRelevantChunks(doc.chunks, trimmedQuestion, {
      topN: RETRIEVAL_TOP_N,
    });

    const messages = buildExplainMessages(topChunks, trimmedQuestion);

    const completion = await groq.chat.completions.create({
      messages,
      model: MODEL,
    });

    res.json({
      answer: completion.choices[0].message.content,
      sources: topChunks.map((chunk) => ({ chunkIndex: chunk.chunkIndex })),
    });
  } catch (error) {
    console.error("DOCUMENT EXPLAIN ERROR:", error.code || error.message);
    res.status(500).json({ error: "Explaining this failed. Please try again." });
  }
});

// Milestone 5, Phase 1 — Study Chat. Reuses the same document session,
// chunking, and lexical retrieval as the Q&A and Explain endpoints above
// (no new embeddings), but accepts and returns
// multi-turn conversation: the client sends the full message history each
// time (the document session itself is persisted when Firebase Admin storage
// is configured),
// the latest user message drives retrieval, and the full history is passed
// to Groq so follow-up questions can be understood in context. Never
// touches /chat, the Q&A endpoint, or the Explain endpoint.
router.post("/documents/:documentId/study-chat", async (req, res) => {
  const { documentId } = req.params;
  const { messages } = req.body || {};

  if (!documentId) {
    return res.status(400).json({ error: "Missing document ID." });
  }

  const documentResult = await loadDocumentForUser(
    req,
    res,
    documentId,
    "DOCUMENT STUDY CHAT"
  );
  if (documentResult.failed) return;
  const { doc } = documentResult;
  if (!doc) {
    return res.status(404).json({
      error: "Document not found. It may have expired — please upload the PDF again.",
    });
  }

  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: "Please start the conversation with a question." });
  }

  let boundedHistory;
  try {
    boundedHistory = validateChatMessages(messages, {
      maxMessages: LIMITS.studyChatMessages,
      maxMessageChars: LIMITS.studyChatMessageChars,
      maxTotalChars: LIMITS.studyChatTotalChars,
    });
  } catch (error) {
    if (sendValidationError(res, error)) return;
    throw error;
  }

  const sanitizedHistory = sanitizeConversationHistory(boundedHistory);
  const latestUserMessage = getLatestUserMessage(sanitizedHistory);

  if (!latestUserMessage) {
    return res.status(400).json({ error: "Please enter a question." });
  }

  try {
    const topChunks = retrieveRelevantChunks(doc.chunks, latestUserMessage, {
      topN: RETRIEVAL_TOP_N,
    });

    const groqMessages = buildStudyChatMessages(topChunks, sanitizedHistory);

    const completion = await groq.chat.completions.create({
      messages: groqMessages,
      model: MODEL,
    });

    res.json({
      answer: completion.choices[0].message.content,
      sources: topChunks.map((chunk) => ({ chunkIndex: chunk.chunkIndex })),
    });
  } catch (error) {
    console.error("DOCUMENT STUDY CHAT ERROR:", error.code || error.message);
    res.status(500).json({ error: "Answering this failed. Please try again." });
  }
});

module.exports = router;
