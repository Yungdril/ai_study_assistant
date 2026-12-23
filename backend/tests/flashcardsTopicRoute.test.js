const assert = require("node:assert/strict");
const express = require("express");
const http = require("node:http");

function withMockedModule(relativePath, exports, originals) {
  const filename = require.resolve(relativePath);
  originals.set(filename, require.cache[filename]);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}

async function run() {
  const originals = new Map();
  const routePath = require.resolve("../routes/flashcards.routes");
  originals.set(routePath, require.cache[routePath]);
  const providerCalls = [];
  let providerError = null;
  withMockedModule("../services/groqClient", {
    MODEL: "test-model",
    groq: { chat: { completions: { create: async (request) => {
      providerCalls.push(request);
      if (providerError) throw providerError;
      return { choices: [{ message: { content: '[{"question":"Q","answer":"A"}]' } }] };
    } } } },
  }, originals);

  try {
    delete require.cache[routePath];
    const app = express();
    app.use(express.json());
    const requests = [];
    app.use((req, _res, next) => { requests.push(req); next(); });
    app.use((req, res, next) => {
      if (!req.headers.authorization?.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Authentication required" });
      }
      req.user = { uid: "student-1" };
      return next();
    });
    app.use(require("../routes/flashcards.routes"));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${server.address().port}/flashcards/generate`;

    try {
      const unauthorized = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "Biology" }),
      });
      assert.equal(unauthorized.status, 401);
      assert.equal(providerCalls.length, 0, "unauthenticated requests never invoke Groq");

      const missingContent = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer test-token" },
        body: JSON.stringify({ topic: "Biology" }),
      });
      assert.equal(missingContent.status, 400);
      assert.equal(providerCalls.length, 0);

      for (const body of [{}, { topic: "   " }, { topic: "x".repeat(501) }, { topic: 7 }]) {
        const invalid = await fetch(url, {
          method: "POST",
          headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(invalid.status, 400);
      }
      assert.equal(providerCalls.length, 0, "invalid JSON topic payloads never invoke Groq");

      const success = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "  Cell biology  " }),
      });
      assert.equal(success.status, 200);
      assert.deepEqual(await success.json(), {
        flashcards: [{ question: "Q", answer: "A" }],
      });
      assert.deepEqual(providerCalls[0].messages[1], {
        role: "user",
        content: "Create study flashcards about: Cell biology",
      });
      assert.match(providerCalls[0].messages[0].content, /directly about the topic/);
      assert.equal(providerCalls[0].model, "test-model");
      assert.equal(requests.at(-1).is("application/json"), "application/json");

      providerError = Object.assign(new Error("provider details should be hidden"), { code: "provider_down" });
      const failed = await fetch(url, {
        method: "POST",
        headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "Biology" }),
      });
      assert.equal(failed.status, 502);
      assert.deepEqual(await failed.json(), {
        error: "Flashcards could not be generated right now. Please try again.",
      });

      console.log("flashcardsTopicRoute.test.js: all assertions passed");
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
  }
}

module.exports = run;
