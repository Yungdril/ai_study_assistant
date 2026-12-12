function errorHandler(err, req, res, next) {
  console.error("Unhandled error:", {
    code: err.code || "unknown",
    status: err.statusCode || 500,
    method: req.method,
    path: req.path,
  });
  if (res.headersSent) return next(err);
  res.status(err.statusCode || 500).json({
    error: err.statusCode && err.statusCode < 500 ? err.message : "Something went wrong",
  });
}

module.exports = errorHandler;
