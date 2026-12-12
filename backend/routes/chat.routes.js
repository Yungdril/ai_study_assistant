const express = require("express");
const { groq, MODEL } = require("../services/groqClient");
const { CHAT_SYSTEM_PROMPT } = require("../services/prompts");
const { validateChatMessages, sendValidationError } = require("../utils/validation");

const router = express.Router();

router.get("/chat", (req, res) => {
  res.send("Chat endpoint is working. Use POST requests.");
});

router.post("/chat", async (req, res) => {
  try {
    const { messages, message } = req.body || {};

    const incomingMessages = Array.isArray(messages)
      ? messages
      : [{ role: "user", content: message }];

    let chatMessages;
    try {
      chatMessages = validateChatMessages(incomingMessages);
    } catch (error) {
      if (sendValidationError(res, error)) return;
      throw error;
    }

    const groqMessages = [
      {
        role: "system",
        content: String(CHAT_SYSTEM_PROMPT),
      },
      ...chatMessages,
    ];

    const completion = await groq.chat.completions.create({
      messages: groqMessages,
      model: MODEL,
    });

    const reply = completion.choices[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim()) {
      throw new Error("Groq returned an empty chat response");
    }

    res.json({
      reply,
    });
  } catch (error) {
    console.error("CHAT ERROR:", error.code || error.message);

    res.status(500).json({
      error: "Something went wrong",
    });
  }
});

module.exports = router;