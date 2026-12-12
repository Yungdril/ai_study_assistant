import assert from "node:assert/strict";
import test from "node:test";
import { createPdfRequestGuard, getDocumentSessionOutcome, getSummaryOutcome, PDF_ANALYSIS_STAGE } from "../src/components/pdf/pdfAnalysisState.js";

test("request generations invalidate previous PDFs and unmounted component work", () => {
  const guard = createPdfRequestGuard();
  const firstPdfRequest = guard.begin();
  assert.equal(guard.isCurrent(firstPdfRequest), true);

  guard.invalidate();
  const replacementPdfRequest = guard.begin();
  assert.equal(guard.isCurrent(firstPdfRequest), false, "old PDF responses are ignored after replacement/removal");
  assert.equal(guard.isCurrent(replacementPdfRequest), true);

  guard.dispose();
  assert.equal(guard.isCurrent(replacementPdfRequest), false, "unmount invalidates outstanding callbacks");
  guard.activate();
  const strictModeRequest = guard.begin();
  assert.equal(guard.isCurrent(strictModeRequest), true, "effect reactivation remains safe in StrictMode");
});

test("partial summary is identified separately from a successful document session", () => {
  assert.equal(getSummaryOutcome("## Partial PDF summary\n\nSome content").status, "partial");
  assert.deepEqual(getDocumentSessionOutcome({ documentId: "doc-123" }), {
    stage: PDF_ANALYSIS_STAGE.READY,
    documentId: "doc-123",
    error: "",
  });
});

test("summary failure does not prevent document study workspace readiness", () => {
  const outcome = getDocumentSessionOutcome({ documentId: "doc-456" });
  assert.equal(outcome.stage, PDF_ANALYSIS_STAGE.READY);
  assert.equal(getSummaryOutcome("").status, "failed");
});

test("failed document session never reports ready, while a successful summary remains usable", () => {
  const outcome = getDocumentSessionOutcome({});
  assert.equal(outcome.stage, PDF_ANALYSIS_STAGE.SUMMARY_ONLY);
  assert.equal(outcome.documentId, null);
  assert.match(outcome.error, /could not be started/i);
  assert.equal(getSummaryOutcome("Complete summary").status, "complete");
});
