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
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "smartpal-flashcards-integration-"));
  const validPath = path.join(__dirname, "fixtures", "mobile-flashcard-topic.pdf");
  const validBytes = fs.readFileSync(validPath);
  const invalidPath = path.join(tempDir, "invalid.pdf");
  fs.writeFileSync(invalidPath, Buffer.from("%PDF-1.4\nnot a valid PDF structure\n%%EOF\n", "ascii"));
  const aiCalls = [];
  const logs = [];
  let currentPath = validPath;
  let infoOriginal;
  let warnOriginal;

  withMockedModule("../middleware/handlePdfUpload", (req, _res, next) => {
    req.file = { path: currentPath, originalname: path.basename(currentPath) };
    next();
  }, originals);
  withMockedModule("../services/groqClient", {
    groq: { chat: { completions: { create: async (payload) => {
      aiCalls.push(payload);
      return { choices: [{ message: { content: '[{"question":"What is cell biology?","answer":"The study of cells."}]' } }] };
    } } } },
    MODEL: "mock-model",
  }, originals);
  withMockedModule("../services/geminiClient", {
    getGeminiClient: () => ({ models: { generateContent: async () => ({ text: "summary" }) } }),
  }, originals);
  withMockedModule("../utils/cleanupUpload", () => {}, originals);

  try {
    delete require.cache[routePath];
    const routes = require("../routes/pdf.routes");
    const app = express();
    app.use(routes);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    infoOriginal = console.info;
    warnOriginal = console.warn;
    console.info = (...values) => logs.push(values);
    console.warn = (...values) => logs.push(values);

    try {
      const requestId = "0f6bbdcb-b0f1-4edb-8d94-9e08e497267e";
      const success = await fetch(`http://127.0.0.1:${server.address().port}/generate-flashcards`, {
        method: "POST",
        headers: { "X-Request-ID": requestId },
      });
      assert.equal(success.status, 200);
      assert.equal(success.headers.get("x-request-id"), requestId);
      assert.deepEqual(await success.json(), {
        flashcards: [{ question: "What is cell biology?", answer: "The study of cells." }],
      });
      assert.equal(aiCalls.length, 1);
      assert.match(aiCalls[0].messages[1].content, /Cell biology/);
      const diagnostic = logs.find((entry) => entry[0] === "PDF_UPLOAD_DIAGNOSTICS");
      const parseStart = logs.find((entry) => entry[0] === "FLASHCARD PDF PARSE START");
      assert.deepEqual(diagnostic[1], {
        requestId,
        parserAttempt: "page-aware",
        byteLength: validBytes.length,
        sha256: require("node:crypto").createHash("sha256").update(validBytes).digest("hex"),
      });
      assert.equal(parseStart[1].requestId, requestId);
      assert.ok(logs.indexOf(diagnostic) < logs.indexOf(parseStart));

      const malformedIdResponse = await fetch(`http://127.0.0.1:${server.address().port}/generate-flashcards`, {
        method: "POST",
        headers: { "X-Request-ID": "unsafe request id" },
      });
      const generatedId = malformedIdResponse.headers.get("x-request-id");
      assert.equal(malformedIdResponse.status, 200);
      assert.match(generatedId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
      assert.notEqual(generatedId, requestId);
      assert.equal(aiCalls.length, 2);

      currentPath = invalidPath;
      const invalidId = "f73e6ee3-3ca5-4a54-9b67-42cb560fd408";
      const invalid = await fetch(`http://127.0.0.1:${server.address().port}/generate-flashcards`, {
        method: "POST",
        headers: { "X-Request-ID": invalidId },
      });
      assert.equal(invalid.status, 422, "real pdf-parse rejection becomes a safe client PDF error");
      assert.equal(invalid.headers.get("x-request-id"), invalidId);
      assert.equal(aiCalls.length, 2, "invalid PDFs never reach the AI provider");
      assert.ok(logs.some((entry) => entry[0] === "FLASHCARD PDF PARSE FAILED" && entry[1].requestId === invalidId));

      console.log("flashcardPdfIntegration.test.js: all assertions passed");
    } finally {
      console.info = infoOriginal;
      console.warn = warnOriginal;
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections?.();
      });
    }
  } finally {
    if (infoOriginal) console.info = infoOriginal;
    if (warnOriginal) console.warn = warnOriginal;
    for (const [filename, original] of originals) {
      if (original) require.cache[filename] = original;
      else delete require.cache[filename];
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = run;
