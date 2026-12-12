const express = require("express");
const { groq, MODEL } = require("../services/groqClient");
const { CHAT_SYSTEM_PROMPT } = require("../services/prompts");
const { validateChatMessages, sendValidationError } = require("../utils/validation");
const { getNemotronClient, getNemotronModel } = require("../services/nemotronClient");
const {
  classifyProviderError,
  createProviderOutputError,
  withProviderFallback,
} = require("../services/providerFallback");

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

    const reply = await withProviderFallback({
      feature: "chat",
      primaryProvider: "groq",
      canFallback: () => !req.aborted && !res.destroyed,
      primaryCall: async () => {
        const completion = await groq.chat.completions.create({
          messages: groqMessages,
          model: MODEL,
        }, { maxRetries: 0 });
        return extractChatReply(completion);
      },
      fallbackCall: async () => {
        const completion = await getNemotronClient().chat.completions.create({
          messages: groqMessages,
          model: getNemotronModel(),
        }, { maxRetries: 0 });
        return extractChatReply(completion);
      },
    });

    res.json({
      reply,
    });
  } catch (error) {
    const failure = classifyProviderError(error);
    console.error("CHAT ERROR:", {
      status: failure.status,
      category: failure.category,
    });

    if (req.aborted || res.destroyed) return;
    res.status(500).json({
      error: "Something went wrong",
    });
  }
});

function extractChatReply(completion) {
  const choice = completion?.choices?.[0];
  const message = choice?.message;
  const content = message?.content;
  const safetyRefusal = Boolean(message?.refusal) || choice?.finish_reason === "content_filter";

  if (safetyRefusal) {
    if (typeof content === "string" && content.trim()) return content;
    throw createProviderOutputError("safety_refusal");
  }
  if (typeof content !== "string" || !content.trim()) {
    throw createProviderOutputError("empty_response");
  }

  return content;
}

module.exports = router;