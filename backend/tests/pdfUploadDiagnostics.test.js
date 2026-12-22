const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { getPdfByteDiagnostics } = require("../utils/pdfUploadDiagnostics");

async function run() {
  const bytes = Buffer.from("%PDF-1.7\nprivate-topic-content\n%%EOF", "utf8");
  const diagnostics = getPdfByteDiagnostics(bytes);

  assert.deepEqual(Object.keys(diagnostics).sort(), ["byteLength", "sha256"]);
  assert.equal(diagnostics.byteLength, bytes.length);
  assert.equal(
    diagnostics.sha256,
    createHash("sha256").update(bytes).digest("hex")
  );
  assert.equal(JSON.stringify(diagnostics).includes("private-topic-content"), false);

  console.log("pdfUploadDiagnostics.test.js: all assertions passed");
}

module.exports = run;
