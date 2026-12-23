
const express = require("express");
const { QUIZ_SYSTEM_PROMPT } = require("../services/prompts");
const { requireString, LIMITS, sendValidationError } = require("../utils/validation");
const { getNemotronClient } = require("../services/nemotronClient");
const {
  classifyProviderError,
  createProviderOutputError,
} = require("../services/providerFallback");

const router = express.Router();
const QUIZ_NEMOTRON_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";

router.post("/quiz", async (req, res) => {
  const rawNvidiaApiKey = process.env.NVIDIA_API_KEY;
  const diagnosticSensitiveValues = [
    QUIZ_SYSTEM_PROMPT,
    rawNvidiaApiKey,
    typeof rawNvidiaApiKey === "string" ? rawNvidiaApiKey.trim() : undefined,
  ];
  try {
    const { topic } = req.body;

    let validatedTopic;
    try {
      validatedTopic = requireString(topic, "topic", LIMITS.topicChars);
    } catch (error) {
      if (sendValidationError(res, error)) return;
      throw error;
    }
    diagnosticSensitiveValues.push(validatedTopic);

    const completion = await getNemotronClient().chat.completions.create({
      model: QUIZ_NEMOTRON_MODEL,
      messages: [
        { role: "system", content: QUIZ_SYSTEM_PROMPT },
        { role: "user", content: `Topic: ${validatedTopic}` },
      ],
      stream: false,
      max_tokens: 1024,
      chat_template_kwargs: { enable_thinking: false },
    }, { maxRetries: 0 });
    const quiz = extractChatCompletionText(completion);

    res.json({
      quiz,
    });
  } catch (error) {
    const failure = classifyProviderError(error);
    console.error("QUIZ ERROR:", {
      status: failure.status,
      category: failure.category,
      ...sanitizedErrorDiagnostics(error, diagnosticSensitiveValues),
    });

    if (req.aborted || res.destroyed) return;
    res.status(500).json({
      error: "Quiz generation failed",
    });
  }
});

function sanitizeDiagnosticText(value, sensitiveValues) {
  if (typeof value !== "string") return null;

  let sanitized = value;
  for (const sensitiveValue of sensitiveValues) {
    if (typeof sensitiveValue === "string" && sensitiveValue.length > 0) {
      sanitized = sanitized.split(sensitiveValue).join("[REDACTED]");
    }
  }

  return sanitized
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:nvapi|sk|AIza)[-_][A-Za-z0-9_-]{8,}\b/gi, "[REDACTED_KEY]")
    .replace(/(["']?\b(?:authorization|x-api-key|api[_-]?key|access[_-]?token|secret|password)["']?\s*[:=]\s*["']?)[^"'\s,;}]+["']?/gi, "$1[REDACTED]")
    .replace(/(["']?\b(?:messages?|prompt|content|choices|output(?:_text)?|completion|response(?:_body)?|body|data|answer)["']?\s*[:=]\s*)(?:"(?:\\.|[^"])*"|\[[\s\S]*?\]|[^\s,;]+)/gi, "$1[REDACTED_CONTENT]")
    .replace(/\{[\s\S]*\}/g, "[structured details redacted]")
    .slice(0, 6000);
}

function sanitizedErrorDiagnostics(error, sensitiveValues) {
  const causes = [];
  const seen = new Set();
  let current = error;

  while (current && typeof current === "object" && !seen.has(current) && causes.length < 8) {
    seen.add(current);
    causes.push({
      name: sanitizeDiagnosticText(current.name, sensitiveValues),
      code: sanitizeDiagnosticText(current.code, sensitiveValues),
    });
    current = current.cause;
  }

  return {
    name: sanitizeDiagnosticText(error?.name, sensitiveValues),
    message: sanitizeDiagnosticText(error?.message, sensitiveValues),
    code: sanitizeDiagnosticText(error?.code, sensitiveValues),
    causeChain: causes,
    stack: sanitizeDiagnosticText(error?.stack, sensitiveValues),
  };
}

function extractChatCompletionText(completion) {
  const choice = completion?.choices?.[0];
  const message = choice?.message;
  const content = message?.content;
  const safetyRefusal = Boolean(message?.refusal) || choice?.finish_reason === "content_filter";

  if (safetyRefusal) {
    throw createProviderOutputError("safety_refusal");
  }
  if (typeof content !== "string" || !content.trim()) {
    throw createProviderOutputError("empty_response");
  }
  if (!isUsableQuiz(content)) {
    throw createProviderOutputError("unusable_response");
  }
  return content;
}

function isTemplatePlaceholder(value) {
  const text = value.trim();
  const bracketed = text.match(/^\[\s*(.*?)\s*\]$/);
  const normalized = (bracketed ? bracketed[1] : text)
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/u, "")
    .trim();
  const placeholders = new Set([
    "question text",
    "question goes here",
    "option",
    "option text",
    "option goes here",
    "correct answer",
    "answer text",
    "answer goes here",
  ]);

  return placeholders.has(normalized);
}

function isUsableQuiz(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trim());
  const questionHeaders = [];
  let answerKeyIndex = -1;

  for (let index = 0; index < lines.length; index += 1) {
    const header = lines[index].match(/^Question\s+([1-5])\s*[:.)-]?\s*(.*)$/i);
    if (header) questionHeaders.push({ index, number: Number(header[1]), inlineText: header[2] });
    if (/^Answer\s*Key\s*:?$/i.test(lines[index])) {
      if (answerKeyIndex !== -1) return false;
      answerKeyIndex = index;
    }
  }

  if (questionHeaders.length !== 5 || answerKeyIndex === -1) return false;
  if (questionHeaders.some((header, index) => header.number !== index + 1)) return false;
  if (questionHeaders[4].index >= answerKeyIndex) return false;

  for (let questionIndex = 0; questionIndex < questionHeaders.length; questionIndex += 1) {
    const header = questionHeaders[questionIndex];
    const endIndex = questionIndex + 1 < questionHeaders.length
      ? questionHeaders[questionIndex + 1].index
      : answerKeyIndex;
    const bodyLines = lines.slice(header.index + 1, endIndex);
    const optionLines = bodyLines.filter((line) => /^[A-D][.)]\s*\S.*$/i.test(line));
    const optionLabels = optionLines.map((line) => line[0].toUpperCase());
    const questionText = [header.inlineText, ...bodyLines.filter((line) => !/^[A-D][.)]\s*/i.test(line))]
      .filter(Boolean)
      .join(" ")
      .trim();

    if (!questionText || isTemplatePlaceholder(questionText) || optionLines.length !== 4) return false;
    if (["A", "B", "C", "D"].some((label) => optionLabels.filter((item) => item === label).length !== 1)) {
      return false;
    }
  }

  const answerEntries = lines.slice(answerKeyIndex + 1).filter(Boolean);
  if (answerEntries.length !== 5) return false;
  const parsedAnswers = answerEntries.map((line) => line.match(/^([1-5])[.)]\s*([A-D])\s*\((.+)\)$/i));
  if (parsedAnswers.some((entry) => !entry || !entry[3].trim() || isTemplatePlaceholder(entry[3]))) return false;
  const optionsByQuestion = questionHeaders.map((header, questionIndex) => {
    const endIndex = questionIndex + 1 < questionHeaders.length
      ? questionHeaders[questionIndex + 1].index
      : answerKeyIndex;
    return Object.fromEntries(lines
      .slice(header.index + 1, endIndex)
      .filter((line) => /^[A-D][.)]\s*\S.*$/i.test(line))
      .map((line) => [line[0].toUpperCase(), line.slice(2).trim()]));
  });
  if (optionsByQuestion.some((options) => Object.values(options).some(isTemplatePlaceholder))) return false;
  return parsedAnswers.every((entry, index) =>
    Number(entry[1]) === index + 1
      && optionsByQuestion[index][entry[2].toUpperCase()]?.toLowerCase() === entry[3].trim().toLowerCase()
  );
}

module.exports = router;
