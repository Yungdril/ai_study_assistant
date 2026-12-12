const assert = require("node:assert/strict");
const {
  classifyProviderError,
  createProviderOutputError,
  withProviderFallback,
} = require("../services/providerFallback");

function providerError({ name, status, code, cause } = {}) {
  const error = new Error("diagnostic text must not affect classification", { cause });
  if (name) error.name = name;
  if (status !== undefined) error.status = status;
  if (code) error.code = code;
  return error;
}

async function run() {
  const transientCases = [
    ["connection error", providerError({ name: "APIConnectionError" }), "network_error"],
    ["nested connection error", providerError({ cause: providerError({ code: "ECONNRESET" }) }), "network_error"],
    ["nested timeout cause", providerError({ name: "APIConnectionError", cause: providerError({ code: "ETIMEDOUT" }) }), "timeout"],
    ["timeout error", providerError({ name: "APIConnectionTimeoutError" }), "timeout"],
    ["request timeout status", providerError({ status: 408 }), "timeout"],
    ["provider rate limit", providerError({ status: 429 }), "rate_limit"],
    ["provider server error", providerError({ status: 503 }), "provider_server_error"],
    ["empty output", createProviderOutputError("empty_response"), "empty_response"],
  ];

  for (const [label, error, category] of transientCases) {
    const result = classifyProviderError(error);
    assert.equal(result.category, category, `${label} category`);
    assert.equal(result.fallbackEligible, true, `${label} eligible`);

    let primaryCalls = 0;
    let fallbackCalls = 0;
    const reply = await withProviderFallback({
      feature: "test",
      primaryProvider: "mock-primary",
      primaryCall: async () => {
        primaryCalls += 1;
        throw error;
      },
      fallbackCall: async () => {
        fallbackCalls += 1;
        return "fallback text";
      },
    });
    assert.equal(reply, "fallback text", `${label} returns fallback`);
    assert.equal(primaryCalls, 1, `${label} calls primary once`);
    assert.equal(fallbackCalls, 1, `${label} calls fallback once`);
  }

  for (const status of [400, 401, 403, 404, 422]) {
    const result = classifyProviderError(providerError({ status }));
    assert.equal(result.fallbackEligible, false, `HTTP ${status} must not fall back`);
  }

  for (const code of ["QUIZ_API_KEY_MISSING", "NVIDIA_API_KEY_MISSING"]) {
    const result = classifyProviderError(providerError({ code }));
    assert.equal(result.category, "configuration");
    assert.equal(result.fallbackEligible, false);
  }

  const refusal = classifyProviderError(createProviderOutputError("safety_refusal"));
  assert.equal(refusal.category, "safety_refusal");
  assert.equal(refusal.fallbackEligible, false);

  let fallbackCalls = 0;
  await assert.rejects(
    withProviderFallback({
      feature: "test",
      primaryProvider: "mock-primary",
      primaryCall: async () => { throw providerError({ status: 503 }); },
      fallbackCall: async () => {
        fallbackCalls += 1;
        throw providerError({ status: 502 });
      },
    }),
    (error) => error.status === 502
  );
  assert.equal(fallbackCalls, 1, "fallback failure must not trigger another attempt");

  fallbackCalls = 0;
  await assert.rejects(
    withProviderFallback({
      feature: "test",
      primaryProvider: "mock-primary",
      primaryCall: async () => { throw providerError({ status: 503 }); },
      canFallback: () => false,
      fallbackCall: async () => { fallbackCalls += 1; },
    }),
    (error) => error.status === 503
  );
  assert.equal(fallbackCalls, 0, "disconnected client must skip fallback");

  console.log("providerFallback.test.js: all assertions passed");
}

module.exports = run();
