const assert = require("node:assert/strict");
const {
  chunkPdfPages,
  splitOversizedText,
} = require("../utils/pageAwareChunkText");
const { extractPdfPages, renderPageText } = require("../utils/pdfPageExtractor");
const {
  callWithRetry,
  isTransientProviderError,
  packSummaryGroups,
  analyzeChunkRepresentation,
  summarizePdfDocument,
} = require("../services/pdfHierarchicalSummarizer");
const {
  PDF_CHUNK_SUMMARY_SYSTEM_PROMPT,
  PDF_COMBINED_SUMMARY_SYSTEM_PROMPT,
} = require("../services/prompts");

function pageText(pageNumber) {
  return `Page ${pageNumber}: ` + `lecture concept ${pageNumber}, definition and example. `.repeat(30);
}

function build33PagePdf() {
  const pageCount = 33;
  const objects = [];
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  const kids = Array.from({ length: pageCount }, (_, index) => `${4 + index * 2} 0 R`).join(" ");
  objects[2] = `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
  for (let index = 0; index < pageCount; index += 1) {
    const pageObject = 4 + index * 2;
    const contentObject = pageObject + 1;
    const lectureLine = Array.from({ length: 25 }, (_, topic) =>
      `Page ${index + 1} lecture topic ${topic + 1}, definition, example, and key learning outcome.`
    ).join(" ");
    const stream = `BT /F1 12 Tf 72 720 Td (${lectureLine}) Tj ET`;
    objects[pageObject] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObject} 0 R >>`;
    objects[contentObject] = `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`;
  }
  const chunks = [Buffer.from("%PDF-1.4\n")];
  const offsets = [0];
  let length = chunks[0].length;
  for (let id = 1; id < objects.length; id += 1) {
    const object = Buffer.from(`${id} 0 obj\n${objects[id]}\nendobj\n`);
    offsets[id] = length;
    chunks.push(object);
    length += object.length;
  }
  const xrefOffset = length;
  let xref = `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) xref += `${String(offsets[id]).padStart(10, "0")} 00000 n \n`;
  const trailer = `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  chunks.push(Buffer.from(xref + trailer));
  return Buffer.concat(chunks);
}

async function parserForPages(pages, options) {
  if (options?.pagerender) {
    for (const items of pages) {
      await options.pagerender({
        getTextContent: async () => ({ items }),
      });
    }
  }
  return { numpages: pages.length, text: pages.map((items) => items.map((item) => item.str).join(" ")).join("\n") };
}

async function run() {
  // Parse a structurally valid 33-page lecture PDF through the installed parser.
  const fixturePages = Array.from({ length: 33 }, (_, index) => {
    const text = pageText(index + 1);
    return [{ str: text, transform: [1, 0, 0, 1, 10, 700] }];
  });
  const extracted = await extractPdfPages(build33PagePdf());
  assert.equal(extracted.pageCount, 33);
  assert.equal(extracted.pageAware, true);
  assert.equal(extracted.pages.length, 33);
  assert.equal(extracted.pages[32].pageNumber, 33);

  const chunks = chunkPdfPages(extracted.pages, { chunkSize: 1200, overlap: 250 });
  assert.ok(chunks.length > 33, "33 pages should become multiple bounded sections");
  assert.ok(chunks.every((chunk) => chunk.text.length <= 1200), "strict chunk size is enforced");
  assert.deepEqual(chunks.map((chunk) => chunk.sequence), chunks.map((_, index) => index));
  assert.ok(chunks.every((chunk) => Number.isInteger(chunk.pageStart) && Number.isInteger(chunk.pageEnd)));
  assert.ok(chunks.every((chunk) => chunk.pageStart <= chunk.pageEnd));
  assert.ok(chunks.some((chunk) => chunk.pageStart < chunk.pageEnd || chunks.filter((other) => other.pageStart === chunk.pageStart).length > 1));
  for (let i = 1; i < chunks.length; i += 1) {
    assert.ok(chunks[i].pageStart >= chunks[i - 1].pageStart, "page references must not move backward");
  }
  assert.ok(splitOversizedText("x".repeat(5000), 500).every((part) => part.length <= 500));

  const missingPageFixture = fixturePages.map((page, index) => index === 9 ? [] : page);
  const fallback = await extractPdfPages(Buffer.from("fixture"), {
    pdfParseImpl: (_buffer, options) => parserForPages(missingPageFixture, options),
  });
  assert.equal(fallback.pageAware, false);
  assert.equal(fallback.extractionStatus, "fallback");
  assert.match(fallback.fallbackReason, /no extractable text/i);
  assert.equal(fallback.pages[0].pageNumber, null, "flat fallback must not invent page references");

  const columns = await renderPageText({
    getTextContent: async () => ({ items: [
      { str: "left column", width: 50, transform: [1, 0, 0, 1, 20, 700] },
      { str: "right column", width: 50, transform: [1, 0, 0, 1, 300, 700] },
    ] }),
  });
  assert.equal(columns.suspiciousColumns, true);

  const renderItems = (items) => renderPageText({
    getTextContent: async () => ({ items }),
  });
  const spacedWords = await renderItems([
    { str: "Separate", width: 40, transform: [10, 0, 0, 10, 10, 700] },
    { str: "words", width: 25, transform: [10, 0, 0, 10, 53, 700] },
  ]);
  assert.equal(spacedWords.text, "Separate words", "a normal x-coordinate gap reconstructs a word separator");
  const punctuation = await renderItems([
    { str: "Hello", width: 25, transform: [10, 0, 0, 10, 10, 700] },
    { str: ",", width: 3, transform: [10, 0, 0, 10, 35, 700] },
    { str: " world", width: 30, transform: [10, 0, 0, 10, 38, 700] },
  ]);
  assert.equal(punctuation.text, "Hello, world", "punctuation and explicit whitespace are not duplicated");
  const openingPunctuation = await renderItems([
    { str: "(", width: 4, transform: [10, 0, 0, 10, 10, 700] },
    { str: "word", width: 20, transform: [10, 0, 0, 10, 20, 700] },
  ]);
  assert.equal(openingPunctuation.text, "(word", "no inferred space is inserted after opening punctuation");
  const explicitLineBreak = await renderItems([
    { str: "first\n", width: 25, transform: [10, 0, 0, 10, 10, 700] },
    { str: "second", width: 30, transform: [10, 0, 0, 10, 10, 680] },
  ]);
  assert.equal(explicitLineBreak.text, "first\nsecond", "position changes do not duplicate an existing newline");
  const explicitWhitespace = await renderItems([
    { str: "two  ", width: 25, transform: [10, 0, 0, 10, 10, 700] },
    { str: "  spaces", width: 35, transform: [10, 0, 0, 10, 50, 700] },
  ]);
  assert.equal(explicitWhitespace.text, "two    spaces", "all existing consecutive spaces are preserved exactly");
  const separateLines = await renderItems([
    { str: "first", width: 25, transform: [10, 0, 0, 10, 10, 700] },
    { str: "second", width: 30, transform: [10, 0, 0, 10, 10, 680] },
  ]);
  assert.equal(separateLines.text, "first\nsecond", "vertical position changes preserve line boundaries");
  const largeGap = await renderItems([
    { str: "column one", width: 50, transform: [10, 0, 0, 10, 10, 700] },
    { str: "column two", width: 50, transform: [10, 0, 0, 10, 300, 700] },
  ]);
  assert.equal(largeGap.text, "column onecolumn two", "large gaps do not cause speculative reconstruction");
  assert.equal(largeGap.suspiciousColumns, true, "large same-line gaps retain suspicious-layout detection");
  const noPosition = await renderItems([
    { str: "unaltered  " },
    { str: "text\twith\nwhitespace" },
  ]);
  assert.equal(noPosition.text, "unaltered  text\twith\nwhitespace", "missing geometry preserves source strings without invented separators");
  const missingX = await renderItems([
    { str: "no", width: 10, transform: [10, 0, 0, 10, 10, 700] },
    { str: "x", width: 10, transform: [10, 0, 0, 10, undefined, 700] },
    { str: "coordinates", width: 50, transform: [10, 0, 0, 10, 40, 700] },
  ]);
  assert.equal(missingX.text, "noxcoordinates", "missing x coordinates do not trigger invented spacing");
  const missingY = await renderItems([
    { str: "same", width: 20, transform: [10, 0, 0, 10, 10, 700] },
    { str: "line", width: 20, transform: [10, 0, 0, 10, 40, undefined] },
  ]);
  assert.equal(missingY.text, "sameline", "missing y coordinates do not trigger invented spaces or line breaks");
  const missingTransform = await renderItems([
    { str: "no" },
    { str: "transform", width: 40 },
  ]);
  assert.equal(missingTransform.text, "notransform", "missing transform data preserves only the provided strings");
  const whitespaceOnly = await renderItems([
    { str: "one", width: 20, transform: [10, 0, 0, 10, 10, 700] },
    { str: " ", width: 3, transform: [10, 0, 0, 10, 30, 700] },
    { str: "two", width: 20, transform: [10, 0, 0, 10, 33, 700] },
  ]);
  assert.equal(whitespaceOnly.text, "one two", "whitespace-only items are retained without duplicate inferred spaces");
  const paragraphText = await renderItems([
    { str: "paragraph one", width: 60, transform: [10, 0, 0, 10, 10, 700] },
    { str: "paragraph two", width: 60, transform: [10, 0, 0, 10, 10, 680] },
  ]);
  assert.equal(paragraphText.text, "paragraph one\nparagraph two");

  const mathNotation = [
    "O(n)", "O(n²)", "Ω(n)", "Θ(n)", "Θ(n²)", "n(n-1)/2", "T₁(n)", "T₂(n)",
    "α", "β", "θ", "Θ", "Ω", "λ", "μ", "Σ", "≤", "≥", "≠", "×", "÷", "±", "∑", "∞",
    String.raw`\Theta(n^2)`, String.raw`\Omega(n)`, String.raw`\frac{n(n-1)}{2}`,
  ].join(" | ");
  const unicodeMath = await renderItems([
    { str: mathNotation, width: mathNotation.length * 5, transform: [10, 0, 0, 10, 10, 700] },
  ]);
  assert.equal(unicodeMath.text, mathNotation, "Unicode symbols, punctuation, and LaTeX source survive page reconstruction byte-for-byte");

  const baselineShiftedMath = await renderItems([
    { str: "T", width: 7, transform: [10, 0, 0, 10, 10, 700] },
    { str: "1", width: 3, transform: [7, 0, 0, 7, 17, 696] },
    { str: "(n) + Θ(n²)", width: 60, transform: [10, 0, 0, 10, 20, 700] },
    { str: "Normal paragraph follows.", width: 120, transform: [10, 0, 0, 10, 10, 680] },
  ]);
  assert.equal(baselineShiftedMath.text, "T1(n) + Θ(n²)\nNormal paragraph follows.", "small script baseline shifts stay on the formula line while paragraph changes remain line breaks");

  const replacementText = "Extracted math: Θ(n) �";
  const replacementExtraction = await extractPdfPages(Buffer.from("fixture"), {
    pdfParseImpl: (_buffer, options) => parserForPages([[
      { str: replacementText, transform: [10, 0, 0, 10, 10, 700] },
    ]], options),
  });
  assert.equal(replacementExtraction.pages[0].text, replacementText, "unrecoverable source glyphs are not replaced or discarded");
  assert.equal(replacementExtraction.unicodeReplacementCount, 1, "explicit Unicode replacement glyphs are counted for safe diagnostics");

  assert.match(PDF_CHUNK_SUMMARY_SYSTEM_PROMPT, /preserve relevant mathematical expressions exactly as they appear in the source/i);
  assert.match(PDF_CHUNK_SUMMARY_SYSTEM_PROMPT, /Greek letters, operators, fractions, equations, inequalities, superscripts, subscripts, and LaTeX/i);
  assert.match(PDF_CHUNK_SUMMARY_SYSTEM_PROMPT, /Never invent, alter, simplify, normalize, or silently omit/i);
  assert.match(PDF_CHUNK_SUMMARY_SYSTEM_PROMPT, /unclear.*quote the available notation rather than guessing/i);
  assert.match(PDF_COMBINED_SUMMARY_SYSTEM_PROMPT, /preserve relevant mathematical expressions exactly as represented in the supplied section summaries/i);
  assert.match(PDF_COMBINED_SUMMARY_SYSTEM_PROMPT, /Never invent, alter, simplify, normalize, or silently omit/i);
  assert.match(PDF_COMBINED_SUMMARY_SYSTEM_PROMPT, /do not remove distinct formulas or calculation steps/i);

  const mathChunkPrompt = [];
  const mathCombinePrompt = [];
  const notationFlow = await summarizePdfDocument({
    chunks: [{ sequence: 0, pageStart: 1, pageEnd: 1, text: mathNotation }],
    retries: 0,
    summarizeChunk: async ({ prompt }) => {
      mathChunkPrompt.push(prompt);
      return `Key lecture notation: ${mathNotation}`;
    },
    combineSummaries: async ({ prompt }) => {
      mathCombinePrompt.push(prompt);
      return `Final lecture summary: ${prompt}`;
    },
  });
  assert.equal(notationFlow.complete, true);
  assert.ok(mathChunkPrompt[0].includes(mathNotation), "the complete extracted notation reaches the chunk provider payload");
  assert.ok(mathCombinePrompt[0].includes(mathNotation), "preserved chunk notation reaches the final combination provider payload");
  assert.ok(mathCombinePrompt[0].includes("T₁(n)"), "combined stage receives subscripts as provided by the successful chunk summary");
  assert.ok(mathCombinePrompt[0].includes(String.raw`\frac{n(n-1)}{2}`), "combined stage receives LaTeX expressions intact");
  assert.ok(notationFlow.summary.includes("Ω(n)"), "the final mocked summary retains the expressions it was given");

  const regularSummaries = [
    { chunk: { sequence: 0, pageStart: 1, pageEnd: 1 }, summary: "First section." },
    { chunk: { sequence: 1, pageStart: 2, pageEnd: 2 }, summary: "Second section." },
  ];
  const regularGroups = packSummaryGroups(regularSummaries, 500);
  assert.equal(regularGroups.length, 1, "normal section summaries share a bounded group");
  assert.deepEqual(regularGroups.flat().map((item) => item.summary), ["First section.", "Second section."]);
  assert.ok(regularGroups.flat().every((item) => item.annotated.length <= 500));

  const longSectionText = `${"Paragraph one sentence. ".repeat(900)}\n\n${"Paragraph two sentence. ".repeat(900)}`;
  const splitGroups = packSummaryGroups([
    { chunk: { sequence: 4, pageStart: 5, pageEnd: 5 }, summary: longSectionText },
  ], 30000);
  const splitItems = splitGroups.flat();
  assert.ok(splitItems.length > 1, "one oversized section is split into safe pieces");
  assert.ok(splitItems.every((item) => item.annotated.length <= 30000));
  assert.equal(splitItems.map((item) => item.summary).join(""), longSectionText, "splitting neither drops nor duplicates content");
  assert.ok(splitItems.every((item, index) => item.chunk.sequence === 4 && item.annotated.includes(`part ${index + 1}/${splitItems.length}`)));

  assert.throws(() => packSummaryGroups([
    { chunk: { sequence: 0, pageStart: 1, pageEnd: 1 }, summary: "x".repeat(31000) },
  ]), /no safe paragraph, sentence, or word boundary/i);

  const splitPartChunk = { sequence: 12, pageStart: 13, pageEnd: 13 };
  const expectedSplitParts = [
    { chunk: splitPartChunk, partIndex: 0, partCount: 2 },
    { chunk: splitPartChunk, partIndex: 1, partCount: 2 },
  ];
  const lostSplitPart = analyzeChunkRepresentation(expectedSplitParts, [{
    summary: "only the first part survived",
    chunks: [{ chunk: splitPartChunk, partIndex: 0, partCount: 2 }],
  }], [splitPartChunk]);
  assert.equal(lostSplitPart.complete, false, "a lost split part cannot be reported complete");
  assert.deepEqual(lostSplitPart.missingSequences, [12]);
  assert.deepEqual(lostSplitPart.duplicateSequences, []);
  const duplicatedSplitPart = analyzeChunkRepresentation([expectedSplitParts[0]], [
    { summary: "copy one", chunks: [{ chunk: splitPartChunk, partIndex: 0, partCount: 1 }] },
    { summary: "copy two", chunks: [{ chunk: splitPartChunk, partIndex: 0, partCount: 1 }] },
  ], [splitPartChunk]);
  assert.equal(duplicatedSplitPart.complete, false, "a duplicated split part cannot be reported complete");
  assert.deepEqual(duplicatedSplitPart.missingSequences, []);
  assert.deepEqual(duplicatedSplitPart.duplicateSequences, [12]);
  const unexpectedSplitPart = analyzeChunkRepresentation(expectedSplitParts, [{
    summary: "both expected parts plus an extra",
    chunks: [
      ...expectedSplitParts,
      { chunk: splitPartChunk, partIndex: 2, partCount: 3 },
    ],
  }], [splitPartChunk]);
  assert.equal(unexpectedSplitPart.complete, false, "an unexpected extra part prevents completion even when expected parts are present");
  assert.deepEqual(unexpectedSplitPart.missingSequences, []);
  assert.deepEqual(unexpectedSplitPart.duplicateSequences, []);
  assert.deepEqual(unexpectedSplitPart.unexpectedSequences, [12]);

  let summaryCalls = 0;
  let combineCalls = 0;
  let activeSummaries = 0;
  let maxActiveSummaries = 0;
  const summary = await summarizePdfDocument({
    chunks: chunks.slice(0, 8),
    concurrency: 2,
    summarizeChunk: async ({ chunk }) => {
      summaryCalls += 1;
      activeSummaries += 1;
      maxActiveSummaries = Math.max(maxActiveSummaries, activeSummaries);
      await Promise.resolve();
      activeSummaries -= 1;
      return `summary-${chunk.sequence}`;
    },
    combineSummaries: async ({ prompt }) => {
      combineCalls += 1;
      return `combined ${prompt}`;
    },
  });
  assert.equal(summary.complete, true);
  assert.equal(summary.succeededChunks, 8);
  assert.equal(summaryCalls, 8);
  assert.deepEqual(summary.representedSequences, chunks.slice(0, 8).map((chunk) => chunk.sequence));
  assert.deepEqual(summary.missingSequences, []);
  assert.deepEqual(summary.duplicateSequences, []);
  assert.ok(maxActiveSummaries <= 2, "provider concurrency remains bounded");
  assert.ok(combineCalls >= 1);
  assert.equal(summary.combination.status, "succeeded");

  const boundedCombineInputs = [];
  const multiLevel = await summarizePdfDocument({
    chunks: chunks.slice(0, 6),
    retries: 0,
    summarizeChunk: async () => "S".repeat(16000),
    combineSummaries: async ({ prompt }) => {
      boundedCombineInputs.push(prompt.length);
      return `short-${boundedCombineInputs.length}`;
    },
  });
  assert.equal(multiLevel.complete, true);
  assert.ok(boundedCombineInputs.length >= 4, "multiple initial groups and a final hierarchy pass are combined");
  assert.ok(boundedCombineInputs.every((length) => length <= 30000), "every combination request respects its input cap");
  assert.ok(multiLevel.combination.passes >= 1);

  let noProgressCombineCalls = 0;
  const noProgressInputs = [];
  const noProgressOutputs = [];
  const noProgress = await summarizePdfDocument({
    chunks: chunks.slice(0, 2),
    retries: 0,
    summarizeChunk: async () => "S".repeat(16000),
    combineSummaries: async ({ prompt }) => {
      noProgressCombineCalls += 1;
      noProgressInputs.push(prompt);
      const output = `COMBINED-${noProgressCombineCalls}-${"C".repeat(16000)}`;
      noProgressOutputs.push(output);
      return output;
    },
  });
  assert.equal(noProgressCombineCalls, 2, "no extra recursive provider calls are made for singleton batches");
  assert.ok(noProgressInputs.every((prompt) => prompt.length <= 30000));
  assert.ok(noProgressOutputs.every((output) => `[Combined section]\n${output}`.length <= 30000), "each remaining group individually fits the combine limit");
  assert.ok(noProgressOutputs.join("\n\n").length > 30000, "the remaining groups cannot be packed together");
  assert.equal(noProgress.complete, false);
  assert.equal(noProgress.combination.status, "failed");
  assert.match(noProgress.combination.error.message, /could not reduce/i);
  assert.deepEqual(noProgress.representedSequences, [0, 1]);
  assert.deepEqual(noProgress.missingSequences, []);
  assert.deepEqual(noProgress.duplicateSequences, []);
  for (const output of noProgressOutputs) assert.ok(noProgress.summary.includes(output), "every successful group summary remains available");
  assert.ok(noProgress.summary.indexOf("COMBINED-1-") < noProgress.summary.indexOf("COMBINED-2-"), "successful summaries remain present in original order");

  const splitRepresentation = await summarizePdfDocument({
    chunks: chunks.slice(0, 1),
    retries: 0,
    summarizeChunk: async () => "Sentence. ".repeat(4000),
    combineSummaries: async ({ prompt }) => `Combined ${prompt.length}`,
  });
  assert.equal(splitRepresentation.complete, true);
  assert.deepEqual(splitRepresentation.representedSequences, [0], "split summary parts aggregate to one original chunk sequence");
  assert.deepEqual(splitRepresentation.missingSequences, []);
  assert.deepEqual(splitRepresentation.duplicateSequences, [], "distinct split parts are not counted as duplicate representations");
  await assert.rejects(() => summarizePdfDocument({
    chunks: [{ ...chunks[0], sequence: 7 }, { ...chunks[1], sequence: 7 }],
    summarizeChunk: async () => "summary",
    combineSummaries: async () => "combined",
  }), (error) => error.code === "PDF_DUPLICATE_CHUNK_SEQUENCE");

  let initialCombinationCalls = 0;
  let recursiveCombinationCalls = 0;
  const recursiveFailure = await summarizePdfDocument({
    chunks: chunks.slice(0, 6),
    retries: 0,
    summarizeChunk: async ({ chunk }) => `SECTION-${chunk.sequence} ${"S".repeat(16000)}`,
    combineSummaries: async ({ prompt }) => {
      if (prompt.includes("[Chunk ")) {
        initialCombinationCalls += 1;
        return `Initial-${initialCombinationCalls} ${"I".repeat(11000)}`;
      }
      recursiveCombinationCalls += 1;
      if (recursiveCombinationCalls === 5) {
        throw Object.assign(new Error("deep combination unavailable"), { status: 503 });
      }
      return `Recursive-${recursiveCombinationCalls} ${"R".repeat(11000)}`;
    },
  });
  assert.ok(initialCombinationCalls > 1, "fixture requires several initial combination groups");
  assert.equal(recursiveCombinationCalls, 5, "failure occurs in a later recursive pass after successful batches");
  assert.equal(recursiveFailure.complete, false);
  assert.equal(recursiveFailure.combination.status, "failed");
  assert.equal(recursiveFailure.succeededChunks, 6);
  assert.deepEqual(recursiveFailure.failedChunks, []);
  assert.deepEqual(recursiveFailure.pendingChunks, []);
  assert.deepEqual(recursiveFailure.representedSequences, [0, 1, 2, 3, 4, 5]);
  assert.equal(new Set(recursiveFailure.representedSequences).size, 6, "recursive recovery has no duplicated section references");
  assert.match(recursiveFailure.summary, /Partial PDF summary/);
  assert.match(recursiveFailure.summary, /Recursive-/);
  assert.match(recursiveFailure.combination.error.message, /deep combination unavailable/);

  let partialCombinationCalls = 0;
  const partiallyCombined = await summarizePdfDocument({
    chunks: chunks.slice(0, 4),
    retries: 0,
    summarizeChunk: async ({ chunk }) => `SOURCE-${chunk.sequence}-${"S".repeat(16000)}`,
    combineSummaries: async () => {
      partialCombinationCalls += 1;
      if (partialCombinationCalls === 2) throw Object.assign(new Error("second group unavailable"), { status: 503 });
      return "SUCCESSFULLY-COMBINED-FIRST-GROUP";
    },
  });
  assert.equal(partialCombinationCalls, 2, "later initial groups are not attempted after combination failure");
  assert.equal(partiallyCombined.complete, false);
  assert.deepEqual(partiallyCombined.representedSequences, [0, 1, 2, 3]);
  assert.ok(partiallyCombined.summary.includes("SUCCESSFULLY-COMBINED-FIRST-GROUP"));
  for (const sequence of [1, 2, 3]) {
    assert.ok(partiallyCombined.summary.includes(`SOURCE-${sequence}-`), `failed/unattempted section ${sequence} remains available`);
  }

  let partialPackCalls = 0;
  const unsafeCombine = await summarizePdfDocument({
    chunks: chunks.slice(0, 2),
    retries: 0,
    summarizeChunk: async ({ chunk }) => chunk.sequence === 0 ? "x".repeat(31000) : "safe section",
    combineSummaries: async () => { partialPackCalls += 1; return "unexpected"; },
  });
  assert.equal(unsafeCombine.complete, false);
  assert.equal(unsafeCombine.combination.status, "failed");
  assert.deepEqual(unsafeCombine.representedSequences, [0, 1], "packing failure still represents raw successful sections");
  assert.equal(partialPackCalls, 0, "unsafe inputs are never sent to combination provider");

  const partial = await summarizePdfDocument({
    chunks: chunks.slice(0, 3),
    retries: 0,
    summarizeChunk: async ({ chunk }) => {
      if (chunk.sequence === 1) throw Object.assign(new Error("bad request"), { status: 400 });
      return `summary-${chunk.sequence}`;
    },
    combineSummaries: async () => "combined partial",
  });
  assert.equal(partial.complete, false);
  assert.equal(partial.failedChunks.length, 1);
  assert.deepEqual(partial.representedSequences, [0, 2], "only successful sections are represented, in original document order");
  assert.deepEqual(partial.missingSequences, []);
  assert.deepEqual(partial.duplicateSequences, []);
  assert.match(partial.summary, /Partial PDF summary/);

  const combineFailure = await summarizePdfDocument({
    chunks: chunks.slice(0, 2),
    summarizeChunk: async ({ chunk }) => `summary-${chunk.sequence}`,
    combineSummaries: async () => { throw Object.assign(new Error("invalid credentials"), { status: 401 }); },
  });
  assert.equal(combineFailure.complete, false);
  assert.equal(combineFailure.combination.status, "failed");
  assert.match(combineFailure.combination.error.message, /credentials/);
  assert.deepEqual(combineFailure.representedSequences, [0, 1], "initial combination failure keeps all raw section summaries represented");
  assert.ok(combineFailure.summary.includes("summary-0"));
  assert.ok(combineFailure.summary.includes("summary-1"));

  let credentialCalls = 0;
  await assert.rejects(() => callWithRetry(async () => {
    credentialCalls += 1;
    throw Object.assign(new Error("invalid credentials"), { status: 401 });
  }, { retries: 3 }), /invalid credentials/);
  assert.equal(credentialCalls, 1, "invalid credentials are never retried");
  assert.equal(isTransientProviderError({ status: 503 }), true);
  assert.equal(isTransientProviderError({ status: 404 }), false);

  let timeoutSignal;
  await assert.rejects(() => callWithRetry((signal) => {
    timeoutSignal = signal;
    return new Promise(() => {});
  }, {
    retries: 0,
    deadlineAt: Date.now() + 25,
  }), /timed out/i);
  assert.equal(timeoutSignal.aborted, true, "deadline aborts provider operations that support AbortSignal");

  const sdkTimeout = Object.assign(new Error("connection timed out"), { name: "APIConnectionTimeoutError" });
  assert.equal(isTransientProviderError(sdkTimeout), true);
  const sdkConnection = Object.assign(new Error("connection failed"), {
    name: "APIConnectionError",
    cause: Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
  });
  assert.equal(isTransientProviderError(sdkConnection), true);

  let retryCalls = 0;
  const retryResult = await callWithRetry(async () => {
    retryCalls += 1;
    if (retryCalls === 1) throw sdkTimeout;
    return "retried";
  }, { retries: 1, sleep: async () => {} });
  assert.equal(retryResult, "retried");
  assert.equal(retryCalls, 2, "SDK timeout errors receive the bounded retry");

  const fallbackFromSdkConnection = await summarizePdfDocument({
    chunks: chunks.slice(0, 1),
    retries: 0,
    summarizeChunk: async () => { throw sdkConnection; },
    fallbackSummarizeChunk: async () => "Groq recovered section",
    combineSummaries: async () => "Groq recovered final",
  });
  assert.equal(fallbackFromSdkConnection.complete, true, "transient SDK connection errors safely fall back");

  const protectedAuth = Object.assign(new Error("request failed"), {
    name: "APIConnectionError",
    cause: Object.assign(new Error("Invalid API key"), { status: 401 }),
  });
  let protectedCalls = 0;
  let protectedFallbackCalls = 0;
  await assert.rejects(() => summarizePdfDocument({
    chunks: chunks.slice(0, 1),
    retries: 3,
    summarizeChunk: async () => { protectedCalls += 1; throw protectedAuth; },
    fallbackSummarizeChunk: async () => { protectedFallbackCalls += 1; return "unsafe"; },
    combineSummaries: async () => "unreachable",
  }), (error) => error.code === "PDF_SUMMARY_ALL_CHUNKS_FAILED");
  assert.equal(protectedCalls, 1, "wrapped authentication errors are not retried");
  assert.equal(protectedFallbackCalls, 0, "wrapped authentication errors do not trigger provider fallback");

  const fallbackOnTimeout = await summarizePdfDocument({
    chunks: chunks.slice(0, 1),
    retries: 0,
    summarizeChunk: async () => { throw Object.assign(new Error("temporary"), { status: 503 }); },
    fallbackSummarizeChunk: async () => "fallback section",
    combineSummaries: async () => "fallback final",
  });
  assert.equal(fallbackOnTimeout.complete, true);

  await assert.rejects(() => summarizePdfDocument({
    chunks: chunks.slice(0, 2),
    retries: 0,
    deadlineMs: 1000,
    summarizeChunk: () => new Promise(() => {}),
    combineSummaries: async () => "unreachable",
  }), (error) => {
    assert.equal(error.code, "PDF_SUMMARY_ALL_CHUNKS_FAILED");
    assert.equal(error.pendingChunks.length, 2, "deadline-expired work is reported as pending, not failed or complete");
    return true;
  });

  console.log("pdfHierarchicalSummarizer.test.js: all assertions passed");
}

module.exports = run();
