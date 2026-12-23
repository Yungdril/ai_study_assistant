const { randomUUID } = require("node:crypto");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requestCorrelation(req, res, next) {
  const suppliedId = req.get("x-request-id");
  const requestId = typeof suppliedId === "string" && UUID_PATTERN.test(suppliedId)
    ? suppliedId.toLowerCase()
    : randomUUID();

  req.requestId = requestId;
  res.set("X-Request-ID", requestId);
  return next();
}

module.exports = requestCorrelation;
