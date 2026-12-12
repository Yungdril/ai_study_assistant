
const express = require("express");
const env = require("../config/env");
const { getGeminiClient } = require("../services/geminiClient");
const { QUIZ_SYSTEM_PROMPT } = require("../services/prompts");
const { requireString, LIMITS, sendValidationError } = require("../utils/validation");
const { getNemotronClient, getNemotronModel } = require("../services/nemotronClient");
const {
  classifyProviderError,
  createProviderOutputError,
  withProviderFallback,
} = require("../services/providerFallback");

const router = express.Router();

router.post("/quiz", async (req, res) => {
  try {
    const { topic } = req.body;

    let validatedTopic;
    try {
      validatedTopic = requireString(topic, "topic", LIMITS.topicChars);
    } catch (error) {
      if (sendValidationError(res, error)) return;
      throw error;
    }

    const quiz = await withProviderFallback({
      feature: "quiz",
      primaryProvider: "gemini",
      canFallback: () => !req.aborted && !res.destroyed,
      primaryCall: async () => {
        const ai = getGeminiClient();
        const response = await ai.models.generateContent({
          model: env.QUIZ_MODEL,
          contents: `Topic: ${validatedTopic}`,
          config: {
            systemInstruction: QUIZ_SYSTEM_PROMPT,
          },
        });
        return extractQuizText(response);
      },
      fallbackCall: async () => {
        const completion = await getNemotronClient().chat.completions.create({
          model: getNemotronModel(),
          messages: [
            { role: "system", content: QUIZ_SYSTEM_PROMPT },
            { role: "user", content: `Topic: ${validatedTopic}` },
          ],
        }, { maxRetries: 0 });
        return extractChatCompletionText(completion);
      },
    });

    res.json({
      quiz,
    });
  } catch (error) {
    // Log provider status/category only. Never expose provider details or user content.
    const failure = classifyProviderError(error);
    console.error("QUIZ ERROR:", {
      status: failure.status,
      category: failure.category,
    });

    if (req.aborted || res.destroyed) return;
    res.status(500).json({
      error: "Quiz generation failed",
    });
  }
});

const SAFETY_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
  "MODEL_ARMOR",
]);

function hasGeminiSafetyRefusal(response) {
  const blockReason = response?.promptFeedback?.blockReason;
  if (blockReason && blockReason !== "BLOCK_REASON_UNSPECIFIED") return true;
  return response?.candidates?.some((candidate) =>
    SAFETY_FINISH_REASONS.has(candidate?.finishReason)
  ) || false;
}

function extractQuizText(response) {
  const safetyRefusal = hasGeminiSafetyRefusal(response);
  let text;
  try {
    text = response?.text;
  } catch {
    if (safetyRefusal) throw createProviderOutputError("safety_refusal");
    throw createProviderOutputError("empty_response");
  }

  if (safetyRefusal) {
    throw createProviderOutputError("safety_refusal");
  }
  if (typeof text !== "string" || !text.trim()) {
    throw createProviderOutputError("empty_response");
  }
  if (!isUsableQuiz(text)) {
    throw createProviderOutputError("unusable_response");
  }
  return text;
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
