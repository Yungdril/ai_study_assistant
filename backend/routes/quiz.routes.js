
const express = require("express");
const env = require("../config/env");
const { getGeminiClient } = require("../services/geminiClient");
const { QUIZ_SYSTEM_PROMPT } = require("../services/prompts");
const { requireString, LIMITS, sendValidationError } = require("../utils/validation");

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

    const ai = getGeminiClient();

    const response = await ai.models.generateContent({
      model: env.QUIZ_MODEL,
      contents: `Topic: ${validatedTopic}`,
      config: {
        systemInstruction: QUIZ_SYSTEM_PROMPT,
      },
    });

    const quiz = response.text;
    if (typeof quiz !== "string" || !quiz.trim()) {
      throw new Error("Gemini returned an empty quiz response");
    }

    res.json({
      quiz,
    });
  } catch (error) {
    // Log diagnostic information without exposing prompts or user content.
    console.error("QUIZ ERROR:", {
      code: error.code,
      status: error.status,
      message: error.message,
    });

    res.status(500).json({
      error: "Quiz generation failed",
    });
  }
});

module.exports = router;
