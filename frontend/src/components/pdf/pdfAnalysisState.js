export function createPdfRequestGuard() {
  let generation = 0;
  let mounted = true;

  return {
    activate() {
      mounted = true;
    },
    begin() {
      generation += 1;
      return generation;
    },
    snapshot() {
      return generation;
    },
    invalidate() {
      generation += 1;
    },
    isCurrent(requestGeneration) {
      return mounted && requestGeneration === generation;
    },
    dispose() {
      mounted = false;
      generation += 1;
    },
  };
}

export const PDF_ANALYSIS_STAGE = Object.freeze({
  READY: "ready",
  SUMMARY_ONLY: "summary-only",
});

export function getSummaryOutcome(summary) {
  const value = typeof summary === "string" ? summary : "";
  if (!value.trim()) return { status: "failed", summary: "" };
  return {
    status: value.trimStart().startsWith("## Partial PDF summary") ? "partial" : "complete",
    summary: value,
  };
}

export function getDocumentSessionOutcome(result) {
  const documentId = result?.documentId;
  if (typeof documentId === "string" && documentId.trim()) {
    return { stage: PDF_ANALYSIS_STAGE.READY, documentId, error: "" };
  }
  return {
    stage: PDF_ANALYSIS_STAGE.SUMMARY_ONLY,
    documentId: null,
    error: "Document study could not be started. Summary and flashcards remain available.",
  };
}
