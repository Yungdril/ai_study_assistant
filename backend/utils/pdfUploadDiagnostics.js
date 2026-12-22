const { createHash } = require("node:crypto");

function getPdfByteDiagnostics(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

  return {
    byteLength: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
  };
}

module.exports = { getPdfByteDiagnostics };
