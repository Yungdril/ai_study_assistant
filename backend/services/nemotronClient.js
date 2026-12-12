const OpenAI = require("openai");
const env = require("../config/env");

const NEMOTRON_BASE_URL = "https://integrate.api.nvidia.com/v1";
const NEMOTRON_TIMEOUT_MS = 15_000;

let client;

function getNemotronClient() {
  if (!env.NVIDIA_API_KEY) {
    const error = new Error("NVIDIA API key is not configured");
    error.code = "NVIDIA_API_KEY_MISSING";
    error.providerCategory = "configuration";
    throw error;
  }

  if (!client) {
    client = new OpenAI({
      apiKey: env.NVIDIA_API_KEY,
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
