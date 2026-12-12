export function prepareChatRequest(messages) {
  if (!Array.isArray(messages)) {
    throw new TypeError("Chat history must be an array of messages.");
  }

  const safeMessages = [];
  const rejectedIndexes = [];

  messages.forEach((message, index) => {
    const validRole = message?.role === "user" || message?.role === "assistant";
    const validContent = typeof message?.content === "string" && message.content.trim().length > 0;

    if (!validRole || !validContent) {
      rejectedIndexes.push(index);
      return;
    }

    safeMessages.push({ role: message.role, content: message.content });
  });

  return {
    body: { messages: safeMessages },
    rejectedIndexes,
  };
}
