const assert = require("node:assert/strict");
const Module = require("node:module");
const env = require("../config/env");

const servicePath = require.resolve("../services/nemotronClient");
const oldServiceCache = require.cache[servicePath];
const oldLoad = Module._load;
const previousKey = env.NVIDIA_API_KEY;
const originalOpenAIEnvKey = process.env.NVIDIA_API_KEY;
const constructed = [];

Module._load = function (request, parent, isMain) {
  if (request === "openai" && parent?.filename === servicePath) {
    return class MockOpenAI {
      constructor(options) {
        constructed.push(options);
      }
    };
  }
  return oldLoad.call(this, request, parent, isMain);
};
delete require.cache[servicePath];

try {
  const { getNemotronClient, getNemotronModel, NEMOTRON_BASE_URL, NEMOTRON_TIMEOUT_MS } = require(servicePath);

  env.NVIDIA_API_KEY = undefined;
  assert.throws(
    () => getNemotronClient(),
    (error) => error.code === "NVIDIA_API_KEY_MISSING" && error.providerCategory === "configuration"
  );
  assert.equal(constructed.length, 0, "missing NVIDIA credentials must not construct a client");

  env.NVIDIA_API_KEY = "test-key-not-used-for-network";
  const client = getNemotronClient();
  assert.equal(getNemotronClient(), client, "client should be lazily cached");
  assert.equal(constructed.length, 1);
  assert.deepEqual(constructed[0], {
    apiKey: "test-key-not-used-for-network",
    baseURL: NEMOTRON_BASE_URL,
    timeout: NEMOTRON_TIMEOUT_MS,
    maxRetries: 0,
  });
  assert.equal(getNemotronModel(), env.NEMOTRON_MODEL);
  assert.equal(NEMOTRON_BASE_URL, "https://integrate.api.nvidia.com/v1");
  assert.equal(NEMOTRON_TIMEOUT_MS, 15000);

  console.log("nemotronClient.test.js: all assertions passed");
} finally {
  Module._load = oldLoad;
  env.NVIDIA_API_KEY = previousKey;
  if (originalOpenAIEnvKey === undefined) delete process.env.NVIDIA_API_KEY;
  else process.env.NVIDIA_API_KEY = originalOpenAIEnvKey;
  delete require.cache[servicePath];
  if (oldServiceCache) require.cache[servicePath] = oldServiceCache;
}
