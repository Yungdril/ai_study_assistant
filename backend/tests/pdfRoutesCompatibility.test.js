const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const express = require("express");

function withMockedModule(relativePath, exports, originals) {
  const filename = require.resolve(relativePath);
  originals.set(filename, require.cache[filename]);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

async function run() {
  const originals = new Map();
  const routePath = require.resolve("../routes/pdf.routes");
  originals.set(routePath, require.cache[routePath]);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "smartpal-pdf-route-"));
  const filePath = path.join(tempDir, "test.pdf");
  fs.writeFileSync(filePath, "%PDF fixture");
  const aiCalls = [];
  const parserInputs = [];
  let summaryRequests = 0;
  const uploadMiddleware = (req, _res, next) => {
    req.file = { path: filePath, originalname: "test.pdf" };
    next();
  };

  withMockedModule("../middleware/handlePdfUpload", uploadMiddleware, originals);
  withMockedModule("../services/groqClient", {
    groq: { chat: { completions: { create: async (payload) => {
      aiCalls.push(payload);
      return { choices: [{ message: { content: '[{"question":"Q","answer":"A"}]' } }] };
    } } } },
    MODEL: "mock-model",
  }, originals);
  withMockedModule("../services/geminiClient", {
    getGeminiClient: () => ({ models: { generateContent: async () => ({ text: "summary" }) } }),
  }, originals);
  withMockedModule("../utils/pdfPageExtractor", {
    extractPdfPages: async (buffer) => {
      parserInputs.push(Buffer.from(buffer));
      return {
        pages: [{ pageNumber: 1, text: "source material", extractionStatus: "extracted" }],
        pageCount: 1,
        pageAware: true,
        extractionStatus: "complete",
      };
    },
    getExtractedTextLength: (pages) => pages.reduce((total, page) => total + page.text.length, 0),
  }, originals);
  withMockedModule("../utils/pageAwareChunkText", {
    chunkPdfPages: () => [{ sequence: 0, pageStart: 1, pageEnd: 1, text: "source material" }],
  }, originals);
  withMockedModule("../services/pdfHierarchicalSummarizer", {
    summarizePdfDocument: async () => {
      summaryRequests += 1;
      return summaryRequests === 1 ? {
        summary: "summary",
        complete: true,
        totalChunks: 1,
        succeededChunks: 1,
        failedChunks: [],
        pendingChunks: [],
        combination: { status: "succeeded", error: null },
        pageAware: true,
      } : {
        summary: "## Partial PDF summary\\n\\nThis summary is incomplete.",
        complete: false,
        totalChunks: 2,
        succeededChunks: 1,
        failedChunks: [{ sequence: 1, pageStart: 2, pageEnd: 2 }],
        pendingChunks: [],
        combination: { status: "failed", error: { message: "provider unavailable" } },
        pageAware: true,
      };
    },
  }, originals);
  withMockedModule("../utils/cleanupUpload", () => {}, originals);

  try {
    delete require.cache[routePath];
    const routes = require("../routes/pdf.routes");
    const app = express();
    app.use(routes);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const summaryRes = await fetch(`${baseUrl}/upload-pdf`, { method: "POST" });
      assert.equal(summaryRes.status, 200, "summary endpoint retains HTTP 200 for complete and partial JSON results");
      assert.deepEqual(await summaryRes.json(), {
        summary: "summary",
        complete: true,
        totalChunks: 1,
        succeededChunks: 1,
        failedChunks: [],
        pendingChunks: [],
        combination: { status: "succeeded", error: null },
        pageAware: true,
        pageCount: 1,
        extractionStatus: "complete",
      });

      const partialRes = await fetch(`${baseUrl}/upload-pdf`, { method: "POST" });
      assert.equal(partialRes.status, 200, "partial results preserve the historical 200 status rather than triggering client errors");
      const partialBody = await partialRes.json();
      assert.equal(partialBody.complete, false);
      assert.equal(partialBody.failedChunks.length, 1);
      assert.equal(partialBody.combination.status, "failed");
      assert.match(partialBody.summary, /Partial PDF summary/);

      const cardsRes = await fetch(`${baseUrl}/flashcards/from-pdf`, { method: "POST" });
      assert.equal(cardsRes.status, 200);
      assert.deepEqual(await cardsRes.json(), { flashcards: [{ question: "Q", answer: "A" }] });
      assert.deepEqual(
        parserInputs.at(-1),
        fs.readFileSync(filePath),
        "the full received PDF bytes are forwarded unchanged to the page-aware parser"
      );
      assert.equal(aiCalls.length, 1, "flashcard generation continues using Groq");
      const compatibilityRes = await fetch(`${baseUrl}/generate-flashcards`, { method: "POST" });
      assert.equal(compatibilityRes.status, 200, "legacy route remains PDF-only compatible");
      assert.deepEqual(await compatibilityRes.json(), { flashcards: [{ question: "Q", answer: "A" }] });
      assert.equal(aiCalls.length, 2);
      console.log("pdfRoutesCompatibility.test.js: all assertions passed");
    } finally {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  } finally {
    for (const [filename, original] of originals) {
      if (original) require.cache[filename] = original;
      else delete require.cache[filename];
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = run();
