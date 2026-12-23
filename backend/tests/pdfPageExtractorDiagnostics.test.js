const assert = require("node:assert/strict");
const { extractPdfPages } = require("../utils/pdfPageExtractor");

async function run() {
  const attempts = [];
  const bytes = Buffer.from("fixture");
  const extraction = await extractPdfPages(bytes, {
    onParse: ({ attempt }) => attempts.push(attempt),
    pdfParseImpl: async (input, options) => {
      assert.deepEqual(input, bytes);
      if (options?.pagerender) throw new Error("page-aware renderer failed");
      return { text: "flat fallback text", numpages: 1 };
    },
  });

  assert.deepEqual(attempts, ["page-aware", "flat-fallback"]);
  assert.equal(extraction.extractionStatus, "fallback");
  assert.equal(extraction.pages[0].text, "flat fallback text");
  console.log("pdfPageExtractorDiagnostics.test.js: all assertions passed");
}

module.exports = run;
