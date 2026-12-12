const assert = require("node:assert/strict");
const http = require("node:http");
const Module = require("node:module");
const express = require("express");
const { CHAT_SYSTEM_PROMPT, QUIZ_SYSTEM_PROMPT } = require("../services/prompts");

function error({ name, status, code } = {}) {
  const result = new Error("mock provider failure");
  if (name) result.name = name;
  if (status !== undefined) result.status = status;
  if (code) result.code = code;
  return result;
}

function mockRoute(kind, { primaryResult, nemotronResult, nemotronConfigError }) {
  const routePath = require.resolve(`../routes/${kind}.routes`);
  const oldRouteCache = require.cache[routePath];
  const oldLoad = Module._load;
  const calls = { primary: [], nemotron: [], nemotronClient: 0 };

  const resultOrError = async (result, input) => {
    if (result instanceof Error) throw result;
    return typeof result === "function" ? result(input) : result;
  };

  Module._load = function (request, parent, isMain) {
    if (parent?.filename === routePath) {
      if (kind === "chat" && request === "../services/groqClient") {
        return {
          groq: { chat: { completions: { create: async (payload, options) => {
            calls.primary.push({ payload, options });
            return resultOrError(primaryResult, { payload, options });
          } } } },
          MODEL: "mock-groq-model",
        };
      }
      if (kind === "quiz" && request === "../services/geminiClient") {
        return {
          getGeminiClient: () => ({ models: { generateContent: async (requestBody) => {
            calls.primary.push(requestBody);
            return resultOrError(primaryResult, requestBody);
          } } }),
        };
      }
      if (request === "../services/nemotronClient") {
        return {
          getNemotronClient() {
            calls.nemotronClient += 1;
            if (nemotronConfigError) throw nemotronConfigError;
            return { chat: { completions: { create: async (payload, options) => {
              calls.nemotron.push({ payload, options });
              return resultOrError(nemotronResult, { payload, options });
            } } } };
          },
          getNemotronModel: () => "mock-nemotron-model",
        };
      }
    }
    return oldLoad.call(this, request, parent, isMain);
  };

  delete require.cache[routePath];
  try {
    const router = require(routePath);
    return { router, calls, restore() {
      Module._load = oldLoad;
      delete require.cache[routePath];
      if (oldRouteCache) require.cache[routePath] = oldRouteCache;
    } };
  } catch (loadError) {
    Module._load = oldLoad;
    if (oldRouteCache) require.cache[routePath] = oldRouteCache;
    throw loadError;
  }
}

async function withRequest(kind, mocks, requestPath, body, assertResult) {
  const loaded = mockRoute(kind, mocks);
  const app = express();
  app.use(express.json());
  app.use(loaded.router);
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const savedConsole = { warn: console.warn, info: console.info, error: console.error };
  const logs = [];
  console.warn = (...args) => logs.push(["warn", ...args]);
  console.info = (...args) => logs.push(["info", ...args]);
  console.error = (...args) => logs.push(["error", ...args]);
  try {
    const response = await fetch(`http://127.0.0.1:${port}${requestPath}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const responseBody = await response.json();
    await assertResult({ response, responseBody, calls: loaded.calls, logs });
  } finally {
    console.warn = savedConsole.warn;
    console.info = savedConsole.info;
    console.error = savedConsole.error;
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    loaded.restore();
  }
}

function groqReply(content, extra = {}) {
  return { choices: [{ message: { content, ...extra.message }, finish_reason: extra.finishReason || "stop" }] };
}

function nvidiaReply(content, extra = {}) {
  return { choices: [{ message: { content, ...extra.message }, finish_reason: extra.finishReason || "stop" }] };
}

function validQuiz(label = "Quiz") {
  return [
    "Question 1", `${label} question one?`, "A) Option alpha", "B) Option beta", "C) Option gamma", "D) Option delta", "",
    "Question 2", `${label} question two?`, "A) Option alpha", "B) Option beta", "C) Option gamma", "D) Option delta", "",
    "Question 3", `${label} question three?`, "A) Option alpha", "B) Option beta", "C) Option gamma", "D) Option delta", "",
    "Question 4", `${label} question four?`, "A) Option alpha", "B) Option beta", "C) Option gamma", "D) Option delta", "",
    "Question 5", `${label} question five?`, "A) Option alpha", "B) Option beta", "C) Option gamma", "D) Option delta", "",
    "Answer Key:", "1. A (Option alpha)", "2. B (Option beta)", "3. C (Option gamma)", "4. D (Option delta)", "5. A (Option alpha)",
  ].join("\n");
}

async function run() {
  const validChat = { messages: [{ role: "user", content: "Explain gravity" }] };

  // Primary success preserves the existing /chat contract and Groq request.
  await withRequest("chat", { primaryResult: groqReply("Groq answer"), nemotronResult: nvidiaReply("unused") }, "/chat", validChat, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(responseBody, { reply: "Groq answer" });
    assert.equal(calls.primary.length, 1);
    assert.equal(calls.nemotronClient, 0);
    assert.deepEqual(calls.primary[0].payload, {
      messages: [
        { role: "system", content: CHAT_SYSTEM_PROMPT },
        { role: "user", content: "Explain gravity" },
      ],
      model: "mock-groq-model",
    });
    assert.deepEqual(calls.primary[0].options, { maxRetries: 0 });
  });

  // Transient Groq failures each make one Nemotron call with the same messages.
  const transientGroqErrors = [
    error({ name: "APIConnectionError" }),
    error({ name: "APIConnectionTimeoutError" }),
    error({ status: 429 }),
    error({ status: 503 }),
  ];
  await withRequest("chat", { primaryResult: error({ name: "APIConnectionError" }), nemotronResult: nvidiaReply("Nemotron answer") }, "/chat", validChat, ({ response, responseBody, calls, logs }) => {
      assert.equal(response.status, 200);
      assert.deepEqual(responseBody, { reply: "Nemotron answer" });
      assert.equal(calls.primary.length, 1);
      assert.equal(calls.nemotron.length, 1);
      assert.equal(calls.nemotronClient, 1);
      assert.deepEqual(calls.nemotron[0].payload.messages, calls.primary[0].payload.messages);
      assert.deepEqual(calls.nemotron[0].options, { maxRetries: 0 });
      const serializedLogs = JSON.stringify(logs);
      assert.match(serializedLogs, /fallbackActivated/);
      assert.doesNotMatch(serializedLogs, /Explain gravity|NVIDIA_API_KEY|test-key/);
    });

  for (const primaryResult of transientGroqErrors.slice(1)) {
    await withRequest("chat", { primaryResult, nemotronResult: nvidiaReply("Nemotron answer") }, "/chat", validChat, ({ response, responseBody, calls }) => {
      assert.equal(response.status, 200);
      assert.deepEqual(responseBody, { reply: "Nemotron answer" });
      assert.equal(calls.primary.length, 1);
      assert.equal(calls.nemotron.length, 1);
      assert.equal(calls.nemotronClient, 1);
      assert.deepEqual(calls.nemotron[0].payload.messages, calls.primary[0].payload.messages);
      assert.deepEqual(calls.nemotron[0].options, { maxRetries: 0 });
    });
  }

  for (const status of [400, 401, 403, 404, 422]) {
    await withRequest("chat", { primaryResult: error({ status }), nemotronResult: nvidiaReply("unused") }, "/chat", validChat, ({ response, responseBody, calls }) => {
      assert.equal(response.status, 500);
      assert.deepEqual(responseBody, { error: "Something went wrong" });
      assert.equal(calls.nemotronClient, 0, `HTTP ${status} must not initialize fallback`);
    });
  }

  await withRequest("chat", { primaryResult: groqReply(""), nemotronResult: nvidiaReply("Recovered empty answer") }, "/chat", validChat, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(responseBody, { reply: "Recovered empty answer" });
    assert.equal(calls.nemotron.length, 1);
  });

  await withRequest("chat", { primaryResult: groqReply("", { message: { refusal: "blocked" } }), nemotronResult: nvidiaReply("must not be used") }, "/chat", validChat, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 500);
    assert.deepEqual(responseBody, { error: "Something went wrong" });
    assert.equal(calls.nemotronClient, 0);
  });

  await withRequest("chat", { primaryResult: groqReply("unused"), nemotronResult: nvidiaReply("unused") }, "/chat", { messages: [{ role: "user", content: 12 }] }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 400);
    assert.equal(responseBody.field, "messages[0].content");
    assert.equal(calls.primary.length, 0);
    assert.equal(calls.nemotronClient, 0);
  });

  await withRequest("chat", {
    primaryResult: error({ status: 503 }),
    nemotronConfigError: Object.assign(new Error("missing"), { code: "NVIDIA_API_KEY_MISSING", providerCategory: "configuration" }),
  }, "/chat", validChat, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 500);
    assert.deepEqual(responseBody, { error: "Something went wrong" });
    assert.equal(calls.nemotronClient, 1);
    assert.equal(calls.nemotron.length, 0);
  });

  await withRequest("chat", { primaryResult: error({ status: 503 }), nemotronResult: error({ status: 502 }) }, "/chat", validChat, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 500);
    assert.deepEqual(responseBody, { error: "Something went wrong" });
    assert.equal(calls.nemotron.length, 1);
  });

  await withRequest("chat", { primaryResult: groqReply("Legacy works"), nemotronResult: nvidiaReply("unused") }, "/chat", { message: "Legacy input" }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(responseBody, { reply: "Legacy works" });
    assert.equal(calls.nemotronClient, 0);
    assert.equal(calls.primary[0].payload.messages.at(-1).content, "Legacy input");
  });

  // Quiz uses the same request/response contract and keeps the existing prompt.
  const quizTopic = "Cell biology";
  await withRequest("quiz", { primaryResult: { text: validQuiz("Gemini") }, nemotronResult: nvidiaReply("unused") }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(responseBody, { quiz: validQuiz("Gemini") });
    assert.equal(calls.primary.length, 1);
    assert.equal(calls.nemotronClient, 0);
    assert.deepEqual(calls.primary[0], {
      model: require("../config/env").QUIZ_MODEL,
      contents: `Topic: ${quizTopic}`,
      config: { systemInstruction: QUIZ_SYSTEM_PROMPT },
    });
  });

  await withRequest("quiz", { primaryResult: error({ status: 503 }), nemotronResult: nvidiaReply(validQuiz("Nemotron")) }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(responseBody, { quiz: validQuiz("Nemotron") });
    assert.equal(calls.nemotron.length, 1);
    assert.deepEqual(calls.nemotron[0].payload.messages, [
      { role: "system", content: QUIZ_SYSTEM_PROMPT },
      { role: "user", content: `Topic: ${quizTopic}` },
    ]);
  });

  await withRequest("quiz", { primaryResult: { text: "" }, nemotronResult: nvidiaReply(validQuiz("Recovered")) }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 200);
    assert.deepEqual(responseBody, { quiz: validQuiz("Recovered") });
    assert.equal(calls.nemotron.length, 1);
  });

  const ordinaryBracketQuiz = validQuiz().replace(
    "Quiz question one?",
    "Which [question] describes an option and an answer?"
  );
  await withRequest("quiz", { primaryResult: { text: ordinaryBracketQuiz }, nemotronResult: nvidiaReply("unused") }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 200, "ordinary bracketed educational text remains valid");
    assert.deepEqual(responseBody, { quiz: ordinaryBracketQuiz });
    assert.equal(calls.nemotronClient, 0);
  });

  const validQuizText = validQuiz();
  const malformedQuizCases = [
    ["missing option", validQuizText.replace("D) Option delta\n", "")],
    ["duplicate question numbering", validQuizText.replace("Question 2", "Question 1")],
    ["answer text mismatch", validQuizText.replace("1. A (Option alpha)", "1. A (Wrong answer)")],
    ["placeholder question text", validQuizText.replace("Quiz question one?", "[Question text]")],
    ["question goes here", validQuizText.replace("Quiz question one?", "Question goes here")],
    ["question goes here with period", validQuizText.replace("Quiz question one?", "Question goes here.")],
    ["question goes here with exclamation", validQuizText.replace("Quiz question one?", "Question goes here!")],
    ["placeholder question with period", validQuizText.replace("Quiz question one?", "[Question text.]")],
    ["placeholder option text", validQuizText.replace("A) Option alpha", "A) [Option]")],
    ["option goes here", validQuizText.replace("A) Option alpha", "A) Option goes here")],
    ["option goes here with period", validQuizText.replace("A) Option alpha", "A) Option goes here.")],
    ["placeholder option with period", validQuizText.replace("A) Option alpha", "A) [Option.]")],
    ["placeholder answer text", validQuizText.replace("1. A (Option alpha)", "1. A ([Correct answer])")],
    ["placeholder answer with period", validQuizText.replace("1. A (Option alpha)", "1. A ([Correct answer.])")],
  ];

  for (const [label, malformedQuiz] of malformedQuizCases) {
    await withRequest("quiz", { primaryResult: { text: malformedQuiz }, nemotronResult: nvidiaReply(validQuiz("Fallback")) }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
      assert.equal(response.status, 200, `${label} from Gemini should recover`);
      assert.deepEqual(responseBody, { quiz: validQuiz("Fallback") });
      assert.equal(calls.primary.length, 1);
      assert.equal(calls.nemotron.length, 1, `${label} from Gemini invokes Nemotron exactly once`);
    });

    await withRequest("quiz", { primaryResult: error({ status: 503 }), nemotronResult: nvidiaReply(malformedQuiz) }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
      assert.equal(response.status, 500, `${label} from Nemotron must not succeed`);
      assert.deepEqual(responseBody, { error: "Quiz generation failed" });
      assert.equal(calls.nemotron.length, 1);
    });
  }

  await withRequest("quiz", { primaryResult: { text: "partial blocked quiz", promptFeedback: { blockReason: "SAFETY" } }, nemotronResult: nvidiaReply(validQuiz("must not be used")) }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 500);
    assert.deepEqual(responseBody, { error: "Quiz generation failed" });
    assert.equal(calls.nemotronClient, 0);
  });

  await withRequest("quiz", { primaryResult: error({ status: 503 }), nemotronResult: nvidiaReply("partial blocked quiz", { message: { refusal: "blocked" } }) }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 500);
    assert.deepEqual(responseBody, { error: "Quiz generation failed" });
    assert.equal(calls.nemotron.length, 1);
  });

  await withRequest("quiz", { primaryResult: { text: "", promptFeedback: { blockReason: "SAFETY" } }, nemotronResult: nvidiaReply("must not be used") }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 500);
    assert.deepEqual(responseBody, { error: "Quiz generation failed" });
    assert.equal(calls.nemotronClient, 0);
  });

  await withRequest("quiz", { primaryResult: { text: "unused" }, nemotronResult: nvidiaReply("unused") }, "/quiz", { topic: 8 }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 400);
    assert.equal(responseBody.field, "topic");
    assert.equal(calls.primary.length, 0);
    assert.equal(calls.nemotronClient, 0);
  });

  const transientGeminiErrors = [
    error({ name: "APIConnectionError" }),
    error({ name: "TimeoutError" }),
    error({ status: 408 }),
    error({ status: 429 }),
    error({ status: 503 }),
  ];
  for (const primaryResult of transientGeminiErrors) {
    await withRequest("quiz", { primaryResult, nemotronResult: nvidiaReply(validQuiz("Nemotron")) }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
      assert.equal(response.status, 200);
      assert.deepEqual(responseBody, { quiz: validQuiz("Nemotron") });
      assert.equal(calls.primary.length, 1);
      assert.equal(calls.nemotron.length, 1);
      assert.equal(calls.nemotronClient, 1);
    });
  }

  for (const status of [400, 401, 403, 404, 422]) {
    await withRequest("quiz", { primaryResult: error({ status }), nemotronResult: nvidiaReply("unused") }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
      assert.equal(response.status, 500);
      assert.deepEqual(responseBody, { error: "Quiz generation failed" });
      assert.equal(calls.nemotronClient, 0, `Gemini HTTP ${status} must not initialize fallback`);
    });
  }

  await withRequest("quiz", { primaryResult: { text: "", candidates: [{ finishReason: "SAFETY" }] }, nemotronResult: nvidiaReply("must not be used") }, "/quiz", { topic: quizTopic }, ({ response, responseBody, calls }) => {
    assert.equal(response.status, 500);
    assert.deepEqual(responseBody, { error: "Quiz generation failed" });
    assert.equal(calls.nemotronClient, 0);
  });

  console.log("providerFallbackRoutes.test.js: all assertions passed");
}

module.exports = run();
