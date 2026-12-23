const express = require("express");
const { groq, MODEL } = require("../services/groqClient");
const {
  TOPIC_FLASHCARDS_SYSTEM_PROMPT,
} = require("../services/prompts");
const { parseFlashcardsResponse } = require("../utils/parseFlashcardsResponse");

const router = express.Router();
const MAX_TOPIC_CHARS = 500;

function topicError(res, status, message) {
  return res.status(status).json({ error: message });
}

router.post("/flashcards/generate", async (req, res) => {
  const topic = typeof req.body?.topic === "string" ? req.body.topic.trim() : "";
  if (!topic) return topicError(res, 400, "Enter a study topic first.");
  if (topic.length > MAX_TOPIC_CHARS) {
    return topicError(res, 400, "Topics can be up to 500 characters.");
  }

  try {
    const completion = await groq.chat.completions.create({
      messages: [
        { role: "system", content: TOPIC_FLASHCARDS_SYSTEM_PROMPT },
        { role: "user", content: `Create study flashcards about: ${topic}` },
      ],
      model: MODEL,
    });
    const flashcards = parseFlashcardsResponse(completion.choices[0]?.message?.content);
    return res.json({ flashcards });
  } catch (error) {
    console.error("TOPIC FLASHCARD GENERATION ERROR:", error.code || "topic_flashcards_failed");
    return res.status(502).json({
      error: "Flashcards could not be generated right now. Please try again.",
    });
  }
});

module.exports = router;
