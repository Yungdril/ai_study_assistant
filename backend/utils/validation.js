const LIMITS = Object.freeze({
  chatMessages: 40,
  chatMessageChars: 8000,
  chatTotalChars: 40000,
  topicChars: 500,
  subjectChars: 300,
  questionChars: 4000,
  studyChatMessages: 40,
  studyChatMessageChars: 8000,
  studyChatTotalChars: 40000,
  extractedTextChars: 2_000_000,
  documentChunks: 2000,
  maxChunkChars: 900_000,
});

function validationError(message, field) {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = "VALIDATION_ERROR";
  error.field = field;
  return error;
}

function requireString(value, field, maxLength, { minLength = 1 } = {}) {
  if (typeof value !== "string") {
    throw validationError(`${field} must be a string.`, field);
  }

  const trimmed = value.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength) {
    throw validationError(
      `${field} must be between ${minLength} and ${maxLength} characters.`,
      field
    );
  }

  return trimmed;
}

function validateChatMessages(messages, options = {}) {
  const maxMessages = options.maxMessages || LIMITS.chatMessages;
  const maxMessageChars = options.maxMessageChars || LIMITS.chatMessageChars;
  const maxTotalChars = options.maxTotalChars || LIMITS.chatTotalChars;

  if (!Array.isArray(messages) || messages.length === 0) {
    throw validationError("messages must be a non-empty array.", "messages");
  }
  if (messages.length > maxMessages) {
    throw validationError(`messages cannot contain more than ${maxMessages} items.`, "messages");
  }

  let totalChars = 0;
  const normalized = messages.map((message, index) => {
    if (!message || !["user", "assistant"].includes(message.role)) {
      throw validationError(`messages[${index}].role is invalid.`, `messages[${index}].role`);
    }
    const content = requireString(
      message.content,
      `messages[${index}].content`,
      maxMessageChars
    );
    totalChars += content.length;
    return { role: message.role, content };
  });

  if (totalChars > maxTotalChars) {
    throw validationError(`Total message content cannot exceed ${maxTotalChars} characters.`, "messages");
  }

  return normalized;
}

function validateQuestion(value, field = "question") {
  return requireString(value, field, LIMITS.questionChars);
}

function sendValidationError(res, error) {
  if (error?.code !== "VALIDATION_ERROR") return false;
  return res.status(error.statusCode || 400).json({
    error: error.message,
    field: error.field,
  });
}

module.exports = {
  LIMITS,
  requireString,
  validateChatMessages,
  validateQuestion,
  validationError,
  sendValidationError,
};
