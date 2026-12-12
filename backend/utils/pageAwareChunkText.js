const DEFAULT_SUMMARY_CHUNK_SIZE = 6000;
const DEFAULT_SUMMARY_CHUNK_OVERLAP = 400;

// No content or whitespace normalization is applied. Each page's text is
// converted to a string, then retained code-unit-for-code-unit; page texts are
// concatenated without an invented separator. Chunk overlap is represented
// explicitly by each chunk's `overlapChars` field.
function normalizePageText(text) {
  return text == null ? "" : String(text);
}

function isSurrogatePairBoundary(text, index) {
  if (index <= 0 || index >= text.length) return false;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return before >= 0xD800 && before <= 0xDBFF && after >= 0xDC00 && after <= 0xDFFF;
}

function preferredCut(text, start, hardEnd, minimumEnd) {
  if (hardEnd === text.length) return hardEnd;
  const lowerBound = Math.min(hardEnd, Math.max(start + 1, minimumEnd));

  // Prefer ending after a blank-line separator, then after any whitespace.
  for (let index = hardEnd - 1; index >= lowerBound; index -= 1) {
    if (text[index] === "\n" && text[index + 1] === "\n") {
      const cut = index + 2;
      if (cut <= hardEnd && !isSurrogatePairBoundary(text, cut)) return cut;
    }
  }
  for (let index = hardEnd - 1; index >= lowerBound; index -= 1) {
    if (/\s/.test(text[index])) {
      const cut = index + 1;
      if (!isSurrogatePairBoundary(text, cut)) return cut;
    }
  }

  let cut = hardEnd;
  if (isSurrogatePairBoundary(text, cut)) {
    cut -= 1;
    if (cut <= start) {
      throw new Error("maxChars is too small to keep a supplementary Unicode character intact");
    }
  }
  return cut;
}

function splitOversizedText(text, maxChars) {
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw new Error("maxChars must be a positive integer");
  }
  if (text.length <= maxChars) return [text];

  const parts = [];
  let start = 0;
  while (start < text.length) {
    const hardEnd = Math.min(start + maxChars, text.length);
    const minimumEnd = start + Math.floor(maxChars * 0.6);
    const end = preferredCut(text, start, hardEnd, minimumEnd);
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

function getPageReferences(pageRanges, start, end) {
  const pageNumbers = pageRanges
    .filter((range) => range.end > start && range.start < end && Number.isInteger(range.pageNumber))
    .map((range) => range.pageNumber);
  return pageNumbers.length
    ? { pageStart: Math.min(...pageNumbers), pageEnd: Math.max(...pageNumbers) }
    : { pageStart: null, pageEnd: null };
}

/**
 * Converts extracted PDF pages into ordered, page-referenced chunks for AI
 * processing. It never drops text. Page numbers remain null when the parser
 * had to use its flat-text fallback.
 */
function chunkPdfPages(pages, options = {}) {
  const chunkSize = options.chunkSize ?? DEFAULT_SUMMARY_CHUNK_SIZE;
  const overlap = options.overlap ?? DEFAULT_SUMMARY_CHUNK_OVERLAP;
  const documentId = options.documentId ?? null;

  if (!Number.isInteger(chunkSize) || chunkSize < 200) {
    throw new Error("chunkSize must be an integer of at least 200 characters");
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= chunkSize) {
    throw new Error("overlap must be a non-negative integer smaller than chunkSize");
  }

  const pageRanges = [];
  let sourceText = "";
  for (const page of pages || []) {
    const text = normalizePageText(page.text);
    const start = sourceText.length;
    sourceText += text;
    pageRanges.push({ start, end: sourceText.length, pageNumber: page.pageNumber ?? null });
  }

  const chunks = [];
  let start = 0;
  while (start < sourceText.length) {
    const hardEnd = Math.min(start + chunkSize, sourceText.length);
    // A cut must leave at least one new character after overlap, including
    // when callers configure overlap close to the maximum chunk size.
    const minimumEnd = start + Math.max(Math.floor(chunkSize * 0.6), overlap + 1);
    const end = preferredCut(sourceText, start, hardEnd, minimumEnd);
    if (end <= start || end - start > chunkSize) {
      throw new Error("Unable to create a bounded, progressing PDF text chunk");
    }
    const chunkText = sourceText.slice(start, end);
    const previousEnd = chunks.length ? chunks[chunks.length - 1]._sourceEnd : 0;
    const overlapChars = chunks.length ? previousEnd - start : 0;
    const references = getPageReferences(pageRanges, start, end);
    chunks.push({
      documentId,
      chunkId: `chunk-${chunks.length + 1}`,
      sequence: chunks.length,
      ...references,
      text: chunkText,
      overlapChars,
      _sourceEnd: end,
    });

    if (end === sourceText.length) break;
    const overlapLength = Math.min(overlap, end - start - 1);
    let nextStart = end - overlapLength;
    if (isSurrogatePairBoundary(sourceText, nextStart)) nextStart += 1;
    if (nextStart <= start || nextStart > end) nextStart = end;
    start = nextStart;
  }

  // Internal source offsets are used only while constructing chunks. Keep the
  // public chunk objects limited to their established fields plus overlapChars.
  for (const chunk of chunks) {
    delete chunk._sourceEnd;
  }
  return chunks;
}

module.exports = {
  DEFAULT_SUMMARY_CHUNK_SIZE,
  DEFAULT_SUMMARY_CHUNK_OVERLAP,
  chunkPdfPages,
  normalizePageText,
  splitOversizedText,
};
