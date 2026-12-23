const pdfParse = require("pdf-parse");

function renderPageText(pageData) {
  return pageData.getTextContent({
    normalizeWhitespace: false,
    disableCombineTextItems: false,
  }).then((textContent) => {
    // Keep whitespace-only PDF.js items: whitespace is source text, even when
    // its placement is also reflected in the following item's x coordinate.
    const items = (textContent.items || []).filter((item) => typeof item.str === "string");
    if (items.length === 0) return { text: "", suspiciousColumns: false };
    let previousItem;
    let lastX;
    let lastWidth = 0;
    let lineY;
    let lineFontSize = 1;
    let suspiciousColumns = false;
    let text = "";
    for (const item of items) {
      const x = item.transform?.[4];
      const y = item.transform?.[5];
      const hasCurrentPosition = Number.isFinite(x) && Number.isFinite(y);
      const hasPreviousPosition = Number.isFinite(lastX)
        && Number.isFinite(previousItem?.transform?.[5]);
      const transform = item.transform;
      const fontSize = Math.max(Math.abs(transform?.[0] || 0), Math.abs(transform?.[3] || 0), 1);
      // A small baseline offset commonly represents a superscript or subscript,
      // not a new paragraph. Compare against the first baseline on this line so
      // successive small offsets cannot accumulate into an invented line break.
      const baselineTolerance = Math.max(1, Math.max(lineFontSize, fontSize) * 0.55);
      const verticalLineChange = hasCurrentPosition && hasPreviousPosition
        && Number.isFinite(lineY) && Math.abs(y - lineY) > baselineTolerance;
      const newLine = previousItem && (
        verticalLineChange
        || previousItem.hasEOL === true
      );
      const currentText = item.str;
      if (newLine && !text.endsWith("\n") && !currentText.startsWith("\n")) text += "\n";

      if (newLine) {
        lineY = hasCurrentPosition ? y : undefined;
        lineFontSize = fontSize;
      } else if (hasCurrentPosition) {
        if (!Number.isFinite(lineY)) lineY = y;
        lineFontSize = Math.max(lineFontSize, fontSize);
      }

      // Non-monotonic x positions, or an unusually large same-line gap,
      // suggest columns/tables or uncertain visual ordering. Do not reorder.
      const suspiciousGapThreshold = Math.max(40, fontSize * 3);
      const horizontalGap = Number.isFinite(x) && Number.isFinite(lastX) ? x - (lastX + lastWidth) : 0;
      const sameLine = !newLine && hasCurrentPosition && hasPreviousPosition
        && Number.isFinite(lineY) && Math.abs(y - lineY) <= baselineTolerance;
      if (sameLine && (x < lastX - 40 || horizontalGap > suspiciousGapThreshold)) {
        suspiciousColumns = true;
      }

      const previousText = previousItem?.str || "";
      const startsPunctuation = /^[,.;:!?%)}\]»”’]/u.test(currentText);
      const endsWithOpeningPunctuation = /[(\[{«“‘]$/u.test(previousText);
      const endsWithWhitespace = /\s$/u.test(text);
      const startsWithWhitespace = /^\s/u.test(currentText);
      // Without valid coordinates, preserve PDF.js strings verbatim. The source
      // does not provide enough layout information to infer missing spaces.
      // PDF.js may encode a word separator only as a geometric gap. Add one
      // space for a normal same-line gap, but never around existing whitespace
      // or before closing punctuation. Very large gaps remain suspicious and
      // are not joined speculatively, triggering flat-text fallback upstream.
      if (sameLine && horizontalGap > Math.max(1, fontSize * 0.15)
        && horizontalGap <= suspiciousGapThreshold
        && !endsWithWhitespace && !startsWithWhitespace && !startsPunctuation
        && !endsWithOpeningPunctuation
        && previousText.length > 0 && currentText.length > 0) {
        text += " ";
      }
      text += currentText;
      previousItem = item;
      lastX = x;
      lastWidth = Number.isFinite(item.width) ? Math.max(0, item.width) : 0;
    }
    return { text, suspiciousColumns };
  });
}

function countUnicodeReplacementCharacters(pages) {
  return (pages || []).reduce((count, page) => {
    const matches = page.text?.match(/\uFFFD/gu);
    return count + (matches ? matches.length : 0);
  }, 0);
}

/**
 * Extracts a PDF page-by-page through pdf-parse's documented pagerender hook.
 * If that path fails, preserves the parser's flat output without inventing page
 * ranges. Callers can still process every available character safely.
 */
async function extractPdfPages(dataBuffer, { pdfParseImpl = pdfParse, onParse } = {}) {
  const pages = [];
  const pageErrors = [];
  let pageNumber = 0;
  let pageAwareIssue = null;

  try {
    onParse?.({ attempt: "page-aware" });
    const parsed = await pdfParseImpl(dataBuffer, {
      pagerender: async (pageData) => {
        pageNumber += 1;
        try {
          const rendered = await renderPageText(pageData);
          const result = typeof rendered === "string" ? { text: rendered, suspiciousColumns: false } : rendered;
          const text = result.text;
          pages.push({ pageNumber, text, extractionStatus: text.trim() ? "extracted" : "empty" });
          if (result.suspiciousColumns) pageAwareIssue = "Possible multi-column reading-order ambiguity";
          if (!text.trim()) pageAwareIssue = "One or more pages returned no extractable text";
          return text;
        } catch (error) {
          pageErrors.push({ pageNumber, error });
          pages.push({ pageNumber, text: "", extractionStatus: "failed" });
          pageAwareIssue = "One or more pages failed text extraction";
          return "";
        }
      },
    });

    // pdf-parse invokes pagerender serially for every page. A renderer error is
    // swallowed by the dependency, so use its normal output as an honest
    // fallback instead of claiming that missing pages were extracted.
    if (pageErrors.length > 0 || pages.length !== parsed.numpages || pages.some((page) => page.extractionStatus !== "extracted") || pageAwareIssue) {
      throw new Error(pageAwareIssue || "Page-aware PDF extraction was incomplete");
    }

    return {
      pages,
      pageCount: parsed.numpages || pages.length,
      pageAware: true,
      fallbackReason: null,
      extractionStatus: "complete",
      unicodeReplacementCount: countUnicodeReplacementCharacters(pages),
    };
  } catch (pageAwareError) {
    onParse?.({ attempt: "flat-fallback" });
    const parsed = await pdfParseImpl(dataBuffer);
    const text = typeof parsed.text === "string" ? parsed.text : "";

    return {
      pages: text ? [{ pageNumber: null, text, extractionStatus: "flat-fallback" }] : [],
      pageCount: parsed.numpages || 0,
      pageAware: false,
      fallbackReason: pageAwareError.message,
      extractionStatus: text ? "fallback" : "failed",
      unicodeReplacementCount: text.match(/\uFFFD/gu)?.length || 0,
    };
  }
}

function getExtractedTextLength(pages) {
  return pages.reduce((total, page) => total + (page.text?.length || 0), 0);
}

module.exports = {
  extractPdfPages,
  getExtractedTextLength,
  renderPageText,
};
