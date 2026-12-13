const assert = require("node:assert/strict");
const {
  chunkPdfPages,
  normalizePageText,
  splitOversizedText,
} = require("../utils/pageAwareChunkText");

function reconstructChunks(chunks) {
  return chunks.map((chunk, index) => chunk.text.slice(index === 0 ? 0 : chunk.overlapChars)).join("");
}

function assertChunksDoNotBisectSurrogatePairs(chunks, label) {
  assert.ok(chunks.every((chunk) => {
    const first = chunk.text.charCodeAt(0);
    const last = chunk.text.charCodeAt(chunk.text.length - 1);
    return !(first >= 0xDC00 && first <= 0xDFFF) && !(last >= 0xD800 && last <= 0xDBFF);
  }), `${label}: chunk edges do not bisect valid surrogate pairs`);
}

const whitespaceCases = [
  ["ordinary spaces", "alpha beta gamma delta ".repeat(20)],
  ["multiple spaces", "alpha     beta      gamma ".repeat(20)],
  ["newlines", "line one\nline two\nline three\n".repeat(20)],
  ["blank lines", "paragraph one\n\nparagraph two\n\n".repeat(20)],
  ["tabs", "column one\tcolumn two\t\tcolumn three ".repeat(20)],
  ["mixed paragraph boundaries", "  intro\n\n\tfirst paragraph  \n\nsecond paragraph\n".repeat(12)],
  ["long unbroken text", "x".repeat(1600)],
];

for (const [name, source] of whitespaceCases) {
  const pieces = splitOversizedText(source, 83);
  assert.ok(pieces.every((piece) => piece.length <= 83), `${name}: every split piece respects maxChars`);
  assert.equal(pieces.join(""), source, `${name}: splitting preserves every source code unit exactly`);
}

for (const supplementary of ["😀", "𝄞", "🧪"]) {
  const hardBoundaryUnicode = `${"a".repeat(9)}${supplementary}${"b".repeat(43)}`;
  const unicodePieces = splitOversizedText(hardBoundaryUnicode, 10);
  assert.ok(unicodePieces.every((piece) => piece.length <= 10), `${supplementary}: splitting never exceeds maxChars`);
  assert.equal(unicodePieces.join(""), hardBoundaryUnicode, `${supplementary}: exact reconstruction after split`);
  for (let index = 1; index < unicodePieces.length; index += 1) {
    const previousLast = unicodePieces[index - 1].charCodeAt(unicodePieces[index - 1].length - 1);
    const currentFirst = unicodePieces[index].charCodeAt(0);
    assert.ok(!(previousLast >= 0xD800 && previousLast <= 0xDBFF && currentFirst >= 0xDC00 && currentFirst <= 0xDFFF), `${supplementary}: cut never falls inside a surrogate pair`);
  }
}
assert.throws(
  () => splitOversizedText("😀", 1),
  /too small to keep a supplementary unicode character intact/i,
  "an impossible one-code-unit limit fails clearly instead of bisecting a pair"
);

const exactWhitespace = "  leading spaces\t\tand tabs\n\nblank paragraph  \ntrailing whitespace \t ";
assert.equal(normalizePageText(exactWhitespace), exactWhitespace, "normalization is intentionally identity for text content");
assert.equal(normalizePageText(null), "");

const source = "  lead  \ttext\n\nparagraph two\t\tcontinues\n".repeat(40);
const chunks = chunkPdfPages([{ pageNumber: 1, text: source }], { chunkSize: 200, overlap: 37 });
assert.ok(chunks.length > 1, "fixture is split into multiple chunks");
assert.ok(chunks.every((chunk) => chunk.text.length <= 200), "maximum chunk size remains strict");
assert.equal(chunks[0].overlapChars, 0);
for (let index = 1; index < chunks.length; index += 1) {
  const overlapChars = chunks[index].overlapChars;
  assert.ok(overlapChars > 0 && overlapChars <= 37, "overlap remains bounded by configured overlap");
  assert.equal(chunks[index].text.slice(0, overlapChars), chunks[index - 1].text.slice(-overlapChars), "duplicated prefix matches prior chunk suffix");
}
assert.equal(reconstructChunks(chunks), source, "removing only declared overlap reconstructs exact source text");

const pageTexts = [
  { pageNumber: 4, text: "page four ends with whitespace \n\n" },
  { pageNumber: 5, text: "\tpage five begins exactly here  " },
];
const multipageSource = pageTexts.map((page) => page.text).join("");
const multipageChunks = chunkPdfPages(pageTexts, { chunkSize: 200, overlap: 15 });
assert.equal(reconstructChunks(multipageChunks), multipageSource, "page boundaries add no text and lose no whitespace");
assert.ok(multipageChunks.every((chunk) => chunk.pageStart >= 4 && chunk.pageEnd <= 5));

const oversizedOverlapChunks = chunkPdfPages([{ pageNumber: 1, text: "z".repeat(510) }], {
  chunkSize: 200,
  overlap: 199,
});
assert.ok(oversizedOverlapChunks.every((chunk) => chunk.text.length <= 200));
assert.equal(reconstructChunks(oversizedOverlapChunks), "z".repeat(510), "near-limit overlap still advances and reconstructs without loss");

const boundaryPairSource = `${"c".repeat(199)}😀${"d".repeat(500)}`;
const boundaryPairChunks = chunkPdfPages([{ pageNumber: 1, text: boundaryPairSource }], { chunkSize: 200, overlap: 37 });
assert.ok(boundaryPairChunks.every((chunk) => chunk.text.length <= 200), "Unicode boundary adjustment respects strict max chunk size");
assertChunksDoNotBisectSurrogatePairs(boundaryPairChunks, "hard chunk boundary");
assert.equal(reconstructChunks(boundaryPairChunks), boundaryPairSource, "hard-boundary Unicode reconstructs exactly with overlap");

const overlapBoundarySource = `${"c".repeat(162)}😀${"d".repeat(500)}`;
const overlapBoundaryChunks = chunkPdfPages([{ pageNumber: 1, text: overlapBoundarySource }], { chunkSize: 200, overlap: 37 });
assert.ok(overlapBoundaryChunks.every((chunk) => chunk.text.length <= 200));
assertChunksDoNotBisectSurrogatePairs(overlapBoundaryChunks, "overlap start");
assert.ok(overlapBoundaryChunks.some((chunk) => chunk.overlapChars < 37), "overlap shortens when its start would split a surrogate pair");
assert.equal(reconstructChunks(overlapBoundaryChunks), overlapBoundarySource, "overlap-boundary Unicode reconstructs exactly");

const unicodeWhitespaceSource = "Lecture 😀\t term\n\n𝄞 example  🧪\n".repeat(35);
const unicodeWhitespaceChunks = chunkPdfPages([{ pageNumber: 8, text: unicodeWhitespaceSource }], { chunkSize: 200, overlap: 37 });
assert.ok(unicodeWhitespaceChunks.every((chunk) => chunk.text.length <= 200));
assert.equal(reconstructChunks(unicodeWhitespaceChunks), unicodeWhitespaceSource, "Unicode with whitespace reconstructs exactly after overlap removal");
assertChunksDoNotBisectSurrogatePairs(unicodeWhitespaceChunks, "Unicode with whitespace");

const mathSource = [
  "O(n)", "O(n²)", "Ω(n)", "Θ(n)", "Θ(n²)", "n(n-1)/2", "T₁(n)", "T₂(n)",
  "α", "β", "θ", "Θ", "Ω", "λ", "μ", "Σ", "≤", "≥", "≠", "×", "÷", "±", "∑", "∞",
  String.raw`\Theta(n^2)`, String.raw`\Omega(n)`, String.raw`\frac{n(n-1)}{2}`,
].join("  +  ");
const mathChunks = chunkPdfPages([{ pageNumber: 9, text: mathSource }], { chunkSize: 200, overlap: 37 });
assert.equal(reconstructChunks(mathChunks), mathSource, "chunking preserves all mathematical notation and operator whitespace exactly");
assert.ok(mathChunks.every((chunk, index) => chunk.sequence === index), "mathematical source chunk order remains unchanged");

const boundaryExpression = String.raw`\frac{n(n - 1)}{2} + Θ(n²) = Ω(n)`;
const boundaryMathSource = `${"lecture text ".repeat(14)}${boundaryExpression}${" concluding text".repeat(8)}`;
const boundaryMathChunks = chunkPdfPages([{ pageNumber: 10, text: boundaryMathSource }], { chunkSize: 200, overlap: 80 });
assert.ok(boundaryMathChunks.every((chunk) => chunk.text.length <= 200), "equation-aware regression retains the strict chunk maximum");
assert.equal(reconstructChunks(boundaryMathChunks), boundaryMathSource, "overlap-aware chunk reconstruction preserves the full equation and surrounding text");
assert.ok(boundaryMathChunks.some((chunk) => chunk.text.includes(boundaryExpression)), "the complete mathematical expression remains available in at least one provider chunk");

console.log("pageAwareChunkText.test.js: all assertions passed");
