import { useEffect, useRef, useState } from "react";
import {
  summarizePdf,
  generateFlashcardsFromPdf,
  createDocumentSession,
  askDocumentQuestion,
  explainDocument,
  studyChat,
} from "../../api/pdfService";
import PdfUpload from "./PdfUpload";
import PdfDocumentCard from "./PdfDocumentCard";
import PdfProcessingState from "./PdfProcessingState";
import PdfStudyActions from "./PdfStudyActions";
import PdfSummary from "./PdfSummary";
import PdfFlashcardsResult from "./PdfFlashcardsResult";
import PdfAskQuestion from "./PdfAskQuestion";
import PdfExplain from "./PdfExplain";
import PdfStudyChat from "./PdfStudyChat";
import { createPdfRequestGuard, getDocumentSessionOutcome, getSummaryOutcome } from "./pdfAnalysisState";

// Stages of the PDF workspace. "selected" and "ready" both keep the File
// object in state (see `pdfFile` below) so the user never has to reselect
// the same file for a later action (requirement: document session) — this
// is plain React state, no new schema or persistence layer.
const STAGE = {
  UPLOAD: "upload",
  SELECTED: "selected",
  PROCESSING: "processing",
  READY: "ready",
  SUMMARY_ONLY: "summary-only",
};

export default function PdfSummaryPanel() {
  const [stage, setStage] = useState(STAGE.UPLOAD);
  const [pdfFile, setPdfFile] = useState(null);
  const [error, setError] = useState("");

  const [summary, setSummary] = useState("");
  const [summaryStatus, setSummaryStatus] = useState("idle");
  const [summaryError, setSummaryError] = useState("");
  const [flashcards, setFlashcards] = useState(null); // null = not fetched yet
  const [activeActionId, setActiveActionId] = useState(null);
  const [actionLoading, setActionLoading] = useState(false);
  const flashcardRequestGeneration = useRef(null);

  // PDF Intelligence v2 — document-aware Q&A session state. Entirely
  // separate from summary/flashcards: a failure here never blocks or
  // clears them, and vice versa. Kept in React state only, per spec (no
  // persistence, no Firestore).
  const [documentId, setDocumentId] = useState(null);
  const [documentSessionError, setDocumentSessionError] = useState("");
  const [qaMessages, setQaMessages] = useState([]);
  const [qaLoading, setQaLoading] = useState(false);

  // Milestone 4 — "Explain this document". Separate history/loading state
  // from the Q&A panel above: the two features share the same documentId
  // and session, but keep independent conversations in React state.
  const [explainMessages, setExplainMessages] = useState([]);
  const [explainLoading, setExplainLoading] = useState(false);

  // Milestone 5, Phase 1 — Study Chat. Unlike qaMessages/explainMessages
  // above (which store {question, answer} pairs purely for display),
  // studyChatMessages stores the actual {role, content} conversation in
  // the exact shape the backend expects, since the full history is resent
  // on every turn. Lives here (the parent) rather than inside
  // PdfStudyChat so it survives switching to another study action and
  // back, for as long as this document session is open.
  const [studyChatMessages, setStudyChatMessages] = useState([]);
  const [studyChatLoading, setStudyChatLoading] = useState(false);
  const requestGeneration = useRef(createPdfRequestGuard());

  useEffect(() => {
    const guard = requestGeneration.current;
    guard.activate();
    return () => guard.dispose();
  }, []);

  const isCurrentRequest = (generation) => requestGeneration.current.isCurrent(generation);

  const resetResults = () => {
    requestGeneration.current.invalidate();
    setSummary("");
    setSummaryStatus("idle");
    setSummaryError("");
    setFlashcards(null);
    setActiveActionId(null);
    setActionLoading(false);
    flashcardRequestGeneration.current = null;
    setError("");
    setDocumentId(null);
    setDocumentSessionError("");
    setQaMessages([]);
    setQaLoading(false);
    setExplainMessages([]);
    setExplainLoading(false);
    setStudyChatMessages([]);
    setStudyChatLoading(false);
  };

  const handleFileSelected = (file) => {
    setPdfFile(file);
    resetResults();
    setStage(STAGE.SELECTED);
  };

  const handleRemove = () => {
    setPdfFile(null);
    resetResults();
    setStage(STAGE.UPLOAD);
  };

  // Summary and document-study session resolve independently. A created
  // session opens the study workspace even if summary generation fails.
  const handleAnalyze = async () => {
    setStage(STAGE.PROCESSING);
    setError("");
    setSummary("");
    setSummaryStatus("loading");
    setSummaryError("");
    setActiveActionId("summarize");
    setDocumentId(null);
    setDocumentSessionError("");
    const generation = requestGeneration.current.begin();

    const summaryRequest = summarizePdf(pdfFile).then((value) => {
      if (!isCurrentRequest(generation)) return;
      const outcome = getSummaryOutcome(value);
      setSummary(outcome.summary);
      setSummaryStatus(outcome.status);
      setSummaryError(outcome.status === "failed" ? "PDF summarization returned no summary." : "");
    }).catch((reason) => {
      if (!isCurrentRequest(generation)) return;
      console.log(reason);
      setSummary("");
      setSummaryStatus("failed");
      setSummaryError("PDF summary generation failed. You can still study this document if its study session is available.");
    });

    const documentRequest = createDocumentSession(pdfFile).then((value) => {
      if (!isCurrentRequest(generation)) return;
      const outcome = getDocumentSessionOutcome(value);
      setDocumentId(outcome.documentId);
      setDocumentSessionError(outcome.error);
      setStage(outcome.stage === STAGE.READY ? STAGE.READY : STAGE.SUMMARY_ONLY);
    }).catch((reason) => {
      if (!isCurrentRequest(generation)) return;
      console.log(reason);
      setDocumentId(null);
      setDocumentSessionError("Document study could not be started. Summary and flashcards remain available.");
      setStage(STAGE.SUMMARY_ONLY);
    });

    await Promise.all([summaryRequest, documentRequest]);
  };

  // Routes a question through the document session's dedicated endpoint
  // (POST /documents/:documentId/chat) — never the general /chat endpoint.
  // History is appended locally so multiple questions can be asked in the
  // same session; nothing is persisted beyond this component's state.
  const handleAskQuestion = async (questionText) => {
    if (!documentId) return;
    const generation = requestGeneration.current.snapshot();
    setQaLoading(true);
    try {
      const result = await askDocumentQuestion(documentId, questionText);
      if (!isCurrentRequest(generation)) return;
      setQaMessages((prev) => [
        ...prev,
        { question: questionText, answer: result.answer },
      ]);
    } catch (err) {
      if (!isCurrentRequest(generation)) return;
      console.log(err);
      setQaMessages((prev) => [
        ...prev,
        {
          question: questionText,
          answer: "Sorry, I couldn't answer that question. Please try again.",
        },
      ]);
    } finally {
      if (isCurrentRequest(generation)) setQaLoading(false);
    }
  };

  // Routes an explanation request through POST /documents/:documentId/explain
  // — a dedicated, tutor-style endpoint, separate from the Q&A chat above.
  // Same pattern as handleAskQuestion: history appended locally, errors
  // shown as a student-friendly message in place of an answer rather than
  // breaking the panel.
  const handleAskExplanation = async (questionText) => {
    if (!documentId) return;
    const generation = requestGeneration.current.snapshot();
    setExplainLoading(true);
    try {
      const result = await explainDocument(documentId, questionText);
      if (!isCurrentRequest(generation)) return;
      setExplainMessages((prev) => [
        ...prev,
        { question: questionText, answer: result.answer },
      ]);
    } catch (err) {
      if (!isCurrentRequest(generation)) return;
      console.log(err);
      setExplainMessages((prev) => [
        ...prev,
        {
          question: questionText,
          answer: "Sorry, I couldn't explain that. Please try again.",
        },
      ]);
    } finally {
      if (isCurrentRequest(generation)) setExplainLoading(false);
    }
  };

  // Routes a Study Chat turn through POST /documents/:documentId/study-chat.
  // Unlike the Q&A and Explain handlers above, the full conversation
  // (including the new user message) is sent on every call — the backend
  // is stateless beyond the document's chunks, so the client is the source
  // of truth for the conversation itself.
  const handleSendStudyChatMessage = async (text) => {
    if (!documentId) return;
    const generation = requestGeneration.current.snapshot();
    const historyWithNewMessage = [...studyChatMessages, { role: "user", content: text }];
    setStudyChatMessages(historyWithNewMessage);
    setStudyChatLoading(true);
    try {
      const result = await studyChat(documentId, historyWithNewMessage);
      if (!isCurrentRequest(generation)) return;
      setStudyChatMessages((prev) => [...prev, { role: "assistant", content: result.answer }]);
    } catch (err) {
      if (!isCurrentRequest(generation)) return;
      console.log(err);
      setStudyChatMessages((prev) => [
        ...prev,
        {
          role: "assistant",
          content: "Sorry, I couldn't answer that. Please try again.",
        },
      ]);
    } finally {
      if (isCurrentRequest(generation)) setStudyChatLoading(false);
    }
  };

  // "summarize" and "flashcards" fetch immediately on selection.
  // "explain" and "studyChat" need no fetch here — they just show their
  // panel, which fetches per-turn via their own handler above, same as the
  // Ask-about-document panel does. The Study Actions grid already prevents
  // comingSoon cards (currently just "quiz") from calling this at all.
  const handleSelectAction = async (actionId) => {
    const generation = requestGeneration.current.snapshot();
    setActiveActionId(actionId);

    if (actionId === "flashcards" && flashcards === null) {
      if (flashcardRequestGeneration.current === generation) return;
      flashcardRequestGeneration.current = generation;
      setActionLoading(true);
      setError("");
      try {
        const result = await generateFlashcardsFromPdf(pdfFile);
        if (!isCurrentRequest(generation)) return;
        setFlashcards(result);
      } catch (err) {
        if (!isCurrentRequest(generation)) return;
        console.log(err);
        setError("Generating flashcards failed. Please try again.");
        setFlashcards([]);
      } finally {
        if (isCurrentRequest(generation)) {
          if (flashcardRequestGeneration.current === generation) flashcardRequestGeneration.current = null;
          setActionLoading(false);
        }
      }
    }
  };

  return (
    <div className="flex-1 flex flex-col overflow-hidden">
      <div className="flex-1 overflow-y-auto">
        {stage === STAGE.UPLOAD && <PdfUpload onFileSelected={handleFileSelected} />}

        {stage === STAGE.SELECTED && (
          <div className="flex-1 flex flex-col">
            <PdfDocumentCard
              file={pdfFile}
              onRemove={handleRemove}
              onAnalyze={handleAnalyze}
              analyzing={false}
            />
            {error && (
              <p className="text-xs text-red-400 text-center -mt-4 mb-6">{error}</p>
            )}
          </div>
        )}

        {stage === STAGE.PROCESSING && <PdfProcessingState />}

        {(stage === STAGE.READY || stage === STAGE.SUMMARY_ONLY) && (
          <div className="max-w-2xl mx-auto w-full p-4 md:p-6 space-y-5">
            <div className="text-center">
              <div className="w-12 h-12 mx-auto rounded-2xl bg-gradient-to-br from-blue-500 to-purple-600 flex items-center justify-center text-xl mb-3 shadow-lg shadow-blue-900/30">
                📄
              </div>
              <p className="text-sm font-medium text-slate-200 truncate">{pdfFile?.name}</p>
              <p className={`text-xs mt-1 ${stage === STAGE.READY ? "text-emerald-400" : "text-amber-400"}`}>
                {stage === STAGE.READY ? "Document study session ready" : "Document study session unavailable"}
              </p>
            </div>

            {stage === STAGE.READY ? (
              <PdfStudyActions activeActionId={activeActionId} onSelectAction={handleSelectAction} />
            ) : (
              <button
                onClick={() => handleSelectAction("flashcards")}
                className="w-full rounded-xl border border-slate-700 bg-slate-800/60 px-4 py-3 text-sm text-slate-200 hover:bg-slate-700/60"
              >
                Generate flashcards
              </button>
            )}

            {documentSessionError && stage === STAGE.SUMMARY_ONLY && (
              <p role="status" className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                {documentSessionError}
              </p>
            )}
            {summaryStatus === "loading" && <p role="status" className="text-sm text-slate-400 text-center">Generating PDF summary...</p>}
            {summaryStatus === "failed" && summaryError && (
              <p role="alert" className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{summaryError}</p>
            )}
            {summaryStatus === "partial" && activeActionId === "summarize" && (
              <p role="status" className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                This is a partial summary. Review the section failure and coverage details below.
              </p>
            )}

            {error && (
              <p className="text-xs text-red-400 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">{error}</p>
            )}

            {actionLoading && (
              <p className="text-sm text-slate-500 text-center py-4">Generating flashcards...</p>
            )}

            {!actionLoading && activeActionId === "summarize" && summary && (
              <PdfSummary summary={summary} />
            )}

            {!actionLoading && activeActionId === "flashcards" && flashcards?.length > 0 && (
              <PdfFlashcardsResult flashcards={flashcards} />
            )}

            {stage === STAGE.READY && activeActionId === "explain" && (
              <PdfExplain documentId={documentId} messages={explainMessages} onAskExplanation={handleAskExplanation} loading={explainLoading} sessionError={documentSessionError} />
            )}

            {stage === STAGE.READY && activeActionId === "studyChat" && (
              <PdfStudyChat documentId={documentId} messages={studyChatMessages} onSendMessage={handleSendStudyChatMessage} loading={studyChatLoading} sessionError={documentSessionError} />
            )}

            {stage === STAGE.READY && <PdfAskQuestion documentId={documentId} messages={qaMessages} onAskQuestion={handleAskQuestion} loading={qaLoading} sessionError={documentSessionError} />}

            <button onClick={handleRemove} className="w-full text-xs text-slate-500 hover:text-slate-300 transition-colors py-2">
              Upload a different PDF
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
