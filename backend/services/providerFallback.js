const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
]);
const TIMEOUT_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
]);

function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;

  while (current && typeof current === "object" && !seen.has(current) && chain.length < 6) {
    chain.push(current);
    seen.add(current);
    current = current.cause;
  }

  return chain;
}

function firstStatus(chain) {
  for (const error of chain) {
    const value = Number(error.status ?? error.statusCode);
    if (Number.isInteger(value) && value >= 100 && value <= 599) return value;
  }
  return null;
}

function classifyProviderError(error) {
  const chain = errorChain(error);
  const status = firstStatus(chain);

  for (const item of chain) {
    if (item.providerCategory === "safety_refusal") {
      return { category: "safety_refusal", status, fallbackEligible: false };
    }
    if (item.providerCategory === "empty_response") {
      return { category: "empty_response", status, fallbackEligible: true };
    }
    if (item.providerCategory === "unusable_response") {
      return { category: "unusable_response", status, fallbackEligible: true };
    }
    if (item.providerCategory === "configuration") {
      return { category: "configuration", status, fallbackEligible: false };
    }
    if (item.code === "QUIZ_API_KEY_MISSING" || item.code === "NVIDIA_API_KEY_MISSING") {
      return { category: "configuration", status, fallbackEligible: false };
    }
  }

  if (status === 408) return { category: "timeout", status, fallbackEligible: true };
  if (status === 429) return { category: "rate_limit", status, fallbackEligible: true };
  if (status >= 500) return { category: "provider_server_error", status, fallbackEligible: true };
  if (status !== null) {
    const category = status === 401 || status === 403
      ? "provider_auth_error"
      : status === 404
        ? "provider_model_or_endpoint_error"
        : status === 400 || status === 422
          ? "provider_request_error"
          : "provider_non_retryable_http_error";
    return { category, status, fallbackEligible: false };
  }

  for (const item of chain) {
    if (
      item.name === "APIConnectionTimeoutError"
      || item.name === "TimeoutError"
      || item.name === "AbortError"
      || TIMEOUT_ERROR_CODES.has(item.code)
    ) {
      return { category: "timeout", status: null, fallbackEligible: true };
    }
  }

  for (const item of chain) {
    if (item.name === "APIConnectionError") {
      return { category: "network_error", status: null, fallbackEligible: true };
    }
    if (NETWORK_ERROR_CODES.has(item.code)) {
      return { category: "network_error", status: null, fallbackEligible: true };
    }
  }

  return { category: "unknown_error", status, fallbackEligible: false };
}

function createProviderOutputError(category) {
  const error = new Error(category === "safety_refusal"
    ? "Provider returned a safety refusal"
    : category === "unusable_response"
      ? "Provider returned unusable text"
      : "Provider returned no usable text");
  error.code = category === "safety_refusal"
    ? "PROVIDER_SAFETY_REFUSAL"
    : category === "unusable_response"
      ? "PROVIDER_UNUSABLE_RESPONSE"
      : "PROVIDER_EMPTY_RESPONSE";
  error.providerCategory = category;
  return error;
}

async function withProviderFallback({
  feature,
  primaryProvider,
  primaryCall,
  fallbackCall,
  canFallback = () => true,
}) {
  try {
    return await primaryCall();
  } catch (primaryError) {
    const primary = classifyProviderError(primaryError);
    const fallbackActivated = primary.fallbackEligible && canFallback();

    console.warn("AI provider attempt failed", {
      feature,
      provider: primaryProvider,
      fallbackProvider: "nvidia-nemotron",
      fallbackActivated,
      status: primary.status,
      category: primary.category,
      ...(!fallbackActivated && primary.fallbackEligible ? { fallbackSkipped: "client_disconnected" } : {}),
    });

    if (!fallbackActivated) throw primaryError;

    try {
      const result = await fallbackCall();
      console.info("AI provider fallback succeeded", {
        feature,
        primaryProvider,
        fallbackProvider: "nvidia-nemotron",
        primaryStatus: primary.status,
        primaryCategory: primary.category,
      });
      return result;
    } catch (fallbackError) {
      const fallback = classifyProviderError(fallbackError);
      console.error("AI provider fallback failed", {
        feature,
        primaryProvider,
        fallbackProvider: "nvidia-nemotron",
        primaryStatus: primary.status,
        primaryCategory: primary.category,
        fallbackStatus: fallback.status,
        fallbackCategory: fallback.category,
      });
      throw fallbackError;
    }
  }
}

module.exports = {
  classifyProviderError,
  createProviderOutputError,
  withProviderFallback,
};
