const OpenAI = require("openai");
const env = require("../config/env");

const NEMOTRON_BASE_URL = "https://integrate.api.nvidia.com/v1";
const NEMOTRON_TIMEOUT_MS = 60_000;

let client;

function getNemotronClient() {
  const apiKey = typeof env.NVIDIA_API_KEY === "string"
    ? env.NVIDIA_API_KEY.trim()
    : "";

  if (!apiKey) {
    const error = new Error("NVIDIA API key is not configured");
    error.code = "NVIDIA_API_KEY_MISSING";
    error.providerCategory = "configuration";
    throw error;
  }

  if (/[\x00-\x1F\x7F]/u.test(apiKey)) {
    const error = new Error("NVIDIA API key contains invalid control characters");
    error.code = "NVIDIA_API_KEY_INVALID";
    error.providerCategory = "configuration";
    throw error;
  }

  if (!client) {
    client = new OpenAI({
      apiKey,
      baseURL: NEMOTRON_BASE_URL,
      timeout: NEMOTRON_TIMEOUT_MS,
      maxRetries: 0,
    });
  }

  return client;
}

function getNemotronModel() {
  return env.NEMOTRON_MODEL;
}

module.exports = {
  getNemotronClient,
  getNemotronModel,
  NEMOTRON_BASE_URL,
  NEMOTRON_TIMEOUT_MS,
};
