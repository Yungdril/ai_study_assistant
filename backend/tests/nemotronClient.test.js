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

function loadClientForKey(key) {
  env.NVIDIA_API_KEY = key;
  constructed.length = 0;
  delete require.cache[servicePath];
  return require(servicePath);
}

function assertInvalidKey(key, expectedCode) {
  const { getNemotronClient } = loadClientForKey(key);
  assert.throws(
    () => getNemotronClient(),
    (error) => error.code === expectedCode && error.providerCategory === "configuration"
  );
  assert.equal(constructed.length, 0, "invalid NVIDIA credentials must not construct a client");
}

try {
  const plainKey = "dummy-nvidia-key-for-unit-tests";
  const {
    getNemotronClient,
    getNemotronModel,
    NEMOTRON_BASE_URL,
    NEMOTRON_TIMEOUT_MS,
  } = loadClientForKey(plainKey);
  const client = getNemotronClient();
  assert.equal(getNemotronClient(), client, "client should be lazily cached");
  assert.equal(constructed.length, 1);
  assert.deepEqual(constructed[0], {
    apiKey: plainKey,
    baseURL: NEMOTRON_BASE_URL,
    timeout: NEMOTRON_TIMEOUT_MS,
    maxRetries: 0,
  });

  const normalizedKey = "dummy-surrounded-key-for-unit-tests";
  const surrounded = loadClientForKey(` \t${normalizedKey}\r\n`);
  surrounded.getNemotronClient();
  assert.equal(constructed.length, 1);
  assert.equal(constructed[0].apiKey, normalizedKey, "only the trimmed key is passed to OpenAI");

  for (const emptyKey of [undefined, "", " \t\r\n"]) {
    assertInvalidKey(emptyKey, "NVIDIA_API_KEY_MISSING");
  }
  for (const invalidKey of [
    "dummy\rkey",
    "dummy\nkey",
    `dummy${String.fromCharCode(0)}key`,
  ]) {
    assertInvalidKey(invalidKey, "NVIDIA_API_KEY_INVALID");
  }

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
