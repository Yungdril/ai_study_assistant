const DEFAULT_CONCURRENCY = 2;
const DEFAULT_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 200;
const DEFAULT_DEADLINE_MS = 8 * 60 * 1000;
const MAX_COMBINE_INPUT_CHARS = 30000;

function errorChain(error) {
  const chain = [];
  const seen = new Set();
  let current = error;
  while (current && !seen.has(current) && chain.length < 5) {
    chain.push(current);
    seen.add(current);
    current = current.cause;
  }
  return chain;
}

function isTransientProviderError(error) {
  return errorChain(error).some((item) => {
    const status = Number(item?.status || item?.statusCode);
    return [408, 429, 500, 502, 503, 504].includes(status)
      || ["TimeoutError", "APIConnectionTimeoutError", "APIConnectionError"].includes(item?.name)
      || ["ETIMEDOUT", "ECONNABORTED", "ECONNRESET", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(item?.code)
      || Boolean(item?.message?.includes("DEADLINE_EXCEEDED"));
  });
}

function pageLabel(chunk) {
  if (chunk.pageStart == null) return "page unavailable";
  return chunk.pageStart === chunk.pageEnd ? `page ${chunk.pageStart}` : `pages ${chunk.pageStart}-${chunk.pageEnd}`;
}

function isPermanentProviderError(error) {
  return errorChain(error).some((item) => {
    const status = Number(item?.status || item?.statusCode);
    return [400, 401, 403, 404, 405, 422].includes(status)
      || /invalid api key|unauthorized|authentication|permission denied|(?:model|deployment).*(?:unavailable|not available|not found|unknown)|malformed request|invalid request/i.test(item?.message || "");
  });
}

async function callWithRetry(call, options = {}) {
  const retries = options.retries ?? DEFAULT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const remaining = options.deadlineAt ? options.deadlineAt - Date.now() : Infinity;
    if (remaining <= 0) throw Object.assign(new Error("PDF processing deadline exceeded"), { code: "PDF_DEADLINE_EXCEEDED", name: "TimeoutError" });
    const controller = new AbortController();
    let timer;
    try {
      const timeout = new Promise((_, reject) => {
        if (Number.isFinite(remaining)) timer = setTimeout(() => {
          const timeoutError = Object.assign(new Error("PDF provider call timed out"), { code: "PDF_PROVIDER_TIMEOUT", name: "TimeoutError" });
          controller.abort(timeoutError);
          reject(timeoutError);
        }, remaining);
      });
      const value = await (Number.isFinite(remaining) ? Promise.race([call(controller.signal), timeout]) : call(controller.signal));
      if (typeof value !== "string" || !value.trim()) throw new Error("AI provider returned an empty summary");
      return value.trim();
    } catch (error) {
      lastError = error;
      if (isTransientProviderError(error) && !isPermanentProviderError(error) && attempt < retries) {
        const delay = Math.min(retryDelayMs * (2 ** attempt), Math.max(0, (options.deadlineAt || Infinity) - Date.now()));
        if (delay > 0) await sleep(delay);
        else break;
      } else {
        break;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw lastError;
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await mapper(items[currentIndex], currentIndex);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

function lastSentenceBoundary(text, maxLength, minimum) {
  const pattern = /[.!?](?:["')\]]*)\s+/g;
  let boundary = -1;
  let match;
  while ((match = pattern.exec(text)) && pattern.lastIndex <= maxLength) {
    if (pattern.lastIndex >= minimum) boundary = pattern.lastIndex;
  }
  return boundary;
}

function splitSafeText(text, maxLength) {
  const parts = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    const minimum = Math.floor(maxLength * 0.5);
    const paragraph = remaining.lastIndexOf("\n\n", maxLength - 2);
    let boundary = paragraph >= minimum ? paragraph + 2 : -1;
    if (boundary < 0) boundary = lastSentenceBoundary(remaining, maxLength, minimum);
    if (boundary < 0) {
      for (let index = maxLength; index >= minimum; index -= 1) {
        if (/\s/.test(remaining[index - 1])) {
          boundary = index;
          break;
        }
      }
    }
    if (boundary <= 0) {
      throw new Error("An oversized section summary has no safe paragraph, sentence, or word boundary");
    }
    parts.push(remaining.slice(0, boundary));
    remaining = remaining.slice(boundary);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function packSummaryGroups(summaries, maxChars = MAX_COMBINE_INPUT_CHARS) {
  const groups = [];
  let current = [];
  let currentLength = 0;

  for (const summary of summaries) {
    const baseLabel = `[Chunk ${summary.chunk.sequence + 1}, ${pageLabel(summary.chunk)}]`;
    const textLimit = maxChars - baseLabel.length - 32;
    if (textLimit < 1) throw new Error("Combination input limit is too small for PDF section labels");
    const parts = splitSafeText(summary.summary, textLimit);
    for (let index = 0; index < parts.length; index += 1) {
      const partLabel = parts.length > 1 ? `, part ${index + 1}/${parts.length}` : "";
      const annotated = `${baseLabel.slice(0, -1)}${partLabel}]\n${parts[index]}`;
      if (annotated.length > maxChars) throw new Error("A PDF section summary exceeds the combination input limit");
      if (current.length && currentLength + annotated.length + 2 > maxChars) {
        groups.push(current);
        current = [];
        currentLength = 0;
      }
      current.push({
        ...summary,
        summary: parts[index],
        annotated,
        partIndex: index,
        partCount: parts.length,
      });
      currentLength += annotated.length + (current.length > 1 ? 2 : 0);
    }
  }
  if (current.length) groups.push(current);
  return groups;
}

function packCombinedGroups(groups, maxChars = MAX_COMBINE_INPUT_CHARS) {
  const batches = [];
  let batch = [];
  let length = 0;
  for (const group of groups) {
    const annotated = `[Combined section]\n${group.summary}`;
    if (annotated.length > maxChars) throw new Error("Combined PDF section exceeds the combination input limit");
    if (batch.length && length + annotated.length + 2 > maxChars) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push({ ...group, annotated });
    length += annotated.length + (batch.length > 1 ? 2 : 0);
  }
  if (batch.length) batches.push(batch);
  return batches;
}

function analyzeChunkRepresentation(expectedItems, finalGroups, sourceChunks) {
  const representedParts = finalGroups.flatMap((group) => group.chunks);
  const representedPartCounts = new Map();
  for (const represented of representedParts) {
    const key = `${represented.chunk.sequence}:${represented.partIndex}`;
    representedPartCounts.set(key, (representedPartCounts.get(key) || 0) + 1);
  }
  const expectedPartCounts = new Map();
  for (const item of expectedItems) {
    const key = `${item.chunk.sequence}:${item.partIndex}`;
    expectedPartCounts.set(key, (expectedPartCounts.get(key) || 0) + 1);
  }
  const expectedPartKeys = new Set(expectedPartCounts.keys());
  const unexpectedSequences = [...new Set(representedParts
    .filter((item) => !expectedPartKeys.has(`${item.chunk.sequence}:${item.partIndex}`))
    .map((item) => item.chunk.sequence))];
  const missingSequences = [...new Set(expectedItems
    .filter((item) => (representedPartCounts.get(`${item.chunk.sequence}:${item.partIndex}`) || 0) === 0)
    .map((item) => item.chunk.sequence))];
  const duplicateSequences = [...new Set(representedParts
    .filter((item) => representedPartCounts.get(`${item.chunk.sequence}:${item.partIndex}`) > 1)
    .map((item) => item.chunk.sequence))];
  const representedSequenceSet = new Set(representedParts.map((item) => item.chunk.sequence));
  const representedSequences = sourceChunks
    .map((chunk) => chunk.sequence)
    .filter((sequence, index, sequences) => representedSequenceSet.has(sequence) && sequences.indexOf(sequence) === index);
  const complete = missingSequences.length === 0
    && duplicateSequences.length === 0
    && unexpectedSequences.length === 0
    && [...expectedPartCounts].every(([key, count]) => representedPartCounts.get(key) === count);
  return { representedSequences, missingSequences, duplicateSequences, unexpectedSequences, complete };
}

async function summarizePdfDocument({
  chunks,
  summarizeChunk,
  combineSummaries,
  fallbackSummarizeChunk,
  fallbackCombineSummaries,
  concurrency = DEFAULT_CONCURRENCY,
  retries = DEFAULT_RETRIES,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  sleep,
  deadlineMs = DEFAULT_DEADLINE_MS,
}) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    throw new Error("No readable PDF sections were available for summarization");
  }
  const inputSequences = chunks.map((chunk) => chunk.sequence);
  if (new Set(inputSequences).size !== inputSequences.length) {
    const error = new Error("PDF chunks must have unique sequence identifiers");
    error.code = "PDF_DUPLICATE_CHUNK_SEQUENCE";
    throw error;
  }
  if (typeof summarizeChunk !== "function" || typeof combineSummaries !== "function") {
    throw new Error("PDF summarizer requires chunk and combination providers");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("PDF summary concurrency must be a positive integer");
  }

  if (!Number.isInteger(deadlineMs) || deadlineMs < 1000) throw new Error("PDF deadline must be at least one second");
  const deadlineAt = Date.now() + deadlineMs;
  const outcomes = await mapWithConcurrency(chunks, concurrency, async (chunk) => {
    if (Date.now() >= deadlineAt) return { status: "pending", chunk, error: new Error("PDF processing deadline exceeded") };
    const payload = {
      chunk,
      prompt: `Section ${chunk.sequence + 1} (${pageLabel(chunk)}):\n\n${chunk.text}`,
    };
    try {
      const summary = await callWithRetry(
      (signal) => summarizeChunk({ ...payload, signal }),
        { retries, retryDelayMs, sleep, deadlineAt }
      );
      return { status: "succeeded", chunk, summary, provider: "gemini" };
    } catch (error) {
      if (fallbackSummarizeChunk && isTransientProviderError(error) && !isPermanentProviderError(error)) {
        try {
          const summary = await callWithRetry(
            (signal) => fallbackSummarizeChunk({ ...payload, signal }),
            { retries: 0, retryDelayMs, sleep, deadlineAt }
          );
          return { status: "succeeded", chunk, summary, provider: "groq-fallback" };
        } catch (fallbackError) {
          return { status: Date.now() >= deadlineAt ? "pending" : "failed", chunk, error: fallbackError };
        }
      }
      return { status: Date.now() >= deadlineAt ? "pending" : "failed", chunk, error };
    }
  });

  const succeeded = outcomes.filter((outcome) => outcome.status === "succeeded");
  const failed = outcomes.filter((outcome) => outcome.status === "failed");
  const pending = outcomes.filter((outcome) => outcome.status === "pending");
  if (succeeded.length === 0) {
    const error = new Error("No PDF sections could be summarized");
    error.code = "PDF_SUMMARY_ALL_CHUNKS_FAILED";
    error.failedChunks = failed.map(({ chunk, error: failure }) => ({
      sequence: chunk.sequence,
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
      message: failure?.message,
    }));
    error.pendingChunks = pending.map(({ chunk }) => ({ sequence: chunk.sequence, pageStart: chunk.pageStart, pageEnd: chunk.pageEnd }));
    throw error;
  }

  let groups = [];
  let combineError = null;
  try {
    groups = packSummaryGroups(succeeded);
  } catch (error) {
    combineError = error;
  }
  const combinedGroups = [];
  let initialCombineFailedAt = -1;
  if (!combineError) for (const group of groups) {
    const payload = {
      summaries: group,
      prompt: group.map((item) => item.annotated).join("\n\n"),
    };
    try {
      const summary = await callWithRetry(
      (signal) => combineSummaries({ ...payload, signal }),
        { retries, retryDelayMs, sleep, deadlineAt }
      );
      combinedGroups.push({
        summary,
        chunks: group.map((item) => ({ chunk: item.chunk, partIndex: item.partIndex, partCount: item.partCount })),
      });
    } catch (error) {
      if (fallbackCombineSummaries && isTransientProviderError(error) && !isPermanentProviderError(error)) {
        try {
          const summary = await callWithRetry(
            (signal) => fallbackCombineSummaries({ ...payload, signal }),
            { retries: 0, retryDelayMs, sleep, deadlineAt }
          );
          combinedGroups.push({
            summary,
            chunks: group.map((item) => ({ chunk: item.chunk, partIndex: item.partIndex, partCount: item.partCount })),
          });
          continue;
        } catch (fallbackError) {
          combineError = fallbackError;
        }
      } else {
        combineError = error;
      }
      initialCombineFailedAt = combinedGroups.length;
      break;
    }
  }

  let finalGroups = combineError && groups.length === 0
    ? succeeded.map((outcome) => ({
      summary: outcome.summary,
      chunks: [{ chunk: outcome.chunk, partIndex: 0, partCount: 1 }],
    }))
    : combinedGroups;
  if (initialCombineFailedAt >= 0) {
    // Preserve the failed group and every group not attempted after it. A
    // successful provider result only represents the exact inputs it received.
    const uncombinedGroups = groups.slice(initialCombineFailedAt).flatMap((group) =>
      group.map((item) => ({
        summary: item.summary,
        chunks: [{ chunk: item.chunk, partIndex: item.partIndex, partCount: item.partCount }],
      }))
    );
    finalGroups = [...combinedGroups, ...uncombinedGroups];
  }
  let summary;

  let combinationPasses = 0;
  while (finalGroups.length > 1 && !combineError && combinationPasses < 8) {
    let batches;
    try {
      batches = packCombinedGroups(finalGroups);
    } catch (error) {
      combineError = error;
      break;
    }
    if (batches.length >= finalGroups.length) {
      combineError = new Error("PDF summary combination could not reduce the remaining sections");
      break;
    }
    const nextGroups = [];
    let failedBatchIndex = -1;
    for (let batchIndex = 0; batchIndex < batches.length; batchIndex += 1) {
      const batch = batches[batchIndex];
      const payload = { summaries: batch, prompt: batch.map((item) => item.annotated).join("\n\n") };
      try {
        const combined = await callWithRetry(
          (signal) => combineSummaries({ ...payload, signal }),
          { retries, retryDelayMs, sleep, deadlineAt }
        );
        nextGroups.push({ summary: combined, chunks: batch.flatMap((item) => item.chunks) });
      } catch (error) {
        if (fallbackCombineSummaries && isTransientProviderError(error) && !isPermanentProviderError(error)) {
          try {
            const combined = await callWithRetry(
              (signal) => fallbackCombineSummaries({ ...payload, signal }),
              { retries: 0, retryDelayMs, sleep, deadlineAt }
            );
            nextGroups.push({ summary: combined, chunks: batch.flatMap((item) => item.chunks) });
            continue;
          } catch (fallbackError) {
            combineError = fallbackError;
          }
        } else {
          combineError = error;
        }
        failedBatchIndex = batchIndex;
        break;
      }
    }
    if (failedBatchIndex >= 0) {
      // Keep the failed batch and later, unattempted batches in their original
      // position. Previously completed batches remain represented by nextGroups.
      finalGroups = [...nextGroups, ...batches.slice(failedBatchIndex).flat()];
      break;
    }
    finalGroups = nextGroups;
    combinationPasses += 1;
  }
  if (finalGroups.length > 1 && !combineError) combineError = new Error("PDF summary combination exceeded the maximum hierarchy depth");
  const expectedItems = groups.length ? groups.flat() : succeeded.map((outcome) => ({
    chunk: outcome.chunk,
    partIndex: 0,
    partCount: 1,
  }));
  const representation = analyzeChunkRepresentation(expectedItems, finalGroups, chunks);
  summary = finalGroups.map((group) => group.summary).join("\n\n");
  if (combineError && finalGroups.length === 0 && succeeded.length > 0) {
    summary = succeeded.map((outcome) => outcome.summary).join("\n\n");
  }

  const complete = failed.length === 0 && pending.length === 0 && !combineError && representation.complete;
  const representedCount = new Set(representation.representedSequences).size;
  if (!complete) {
    if (failed.length > 0 || pending.length > 0) {
      summary = `## Partial PDF summary\n\nThis summary covers ${representedCount} of ${chunks.length} document sections. ${failed.length} sections failed and ${pending.length} remained pending, so the result is incomplete.\n\n${summary}`;
    } else {
      summary = `## Partial PDF summary\n\n${representedCount} of ${chunks.length} section summaries are included. The final combination step failed, so the result may be less cohesive or incomplete.\n\n${summary}`;
    }
  }

  return {
    summary,
    complete,
    totalChunks: chunks.length,
    succeededChunks: succeeded.length,
    failedChunks: failed.map(({ chunk, error }) => ({
      sequence: chunk.sequence,
      pageStart: chunk.pageStart,
      pageEnd: chunk.pageEnd,
      message: error?.message || "Summary request failed",
    })),
    pendingChunks: pending.map(({ chunk }) => ({ sequence: chunk.sequence, pageStart: chunk.pageStart, pageEnd: chunk.pageEnd })),
    combination: {
      status: combineError ? "failed" : "succeeded",
      error: combineError ? { code: combineError.code, message: combineError.message } : null,
      completedGroups: combinedGroups.length,
      totalGroups: groups.length,
      passes: combinationPasses,
    },
    representedSequences: representation.representedSequences,
    missingSequences: representation.missingSequences,
    duplicateSequences: representation.duplicateSequences,
    unexpectedSequences: representation.unexpectedSequences,
    pageAware: chunks.every((chunk) => chunk.pageStart != null),
  };
}

module.exports = {
  DEFAULT_CONCURRENCY,
  DEFAULT_RETRIES,
  isTransientProviderError,
  callWithRetry,
  packSummaryGroups,
  splitSafeText,
  packCombinedGroups,
  analyzeChunkRepresentation,
  summarizePdfDocument,
};
