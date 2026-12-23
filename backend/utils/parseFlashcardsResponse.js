const MAX_FLASHCARDS = 100;
const MAX_FLASHCARD_FIELD_CHARS = 4000;

function flashcardOutputError(code) {
  const error = new Error("AI returned invalid flashcard data.");
  error.code = code;
  return error;
}

function parseFlashcardsResponse(rawResponse) {
  if (typeof rawResponse !== "string" || !rawResponse.trim()) {
    throw flashcardOutputError("FLASHCARDS_EMPTY_RESPONSE");
  }

  let normalized = rawResponse.trim();
  const fenced = normalized.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) normalized = fenced[1].trim();

  let parsed;
  try {
    parsed = JSON.parse(normalized);
  } catch {
    throw flashcardOutputError("FLASHCARDS_INVALID_JSON");
  }

  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_FLASHCARDS) {
    throw flashcardOutputError("FLASHCARDS_INVALID_DECK");
  }

  const cards = parsed.map((card) => {
    if (!card || typeof card !== "object" || Array.isArray(card)) {
      throw flashcardOutputError("FLASHCARDS_INVALID_CARD");
    }
    const question = typeof card.question === "string" ? card.question.trim() : "";
    const answer = typeof card.answer === "string" ? card.answer.trim() : "";
    if (
      !question
      || !answer
      || question.length > MAX_FLASHCARD_FIELD_CHARS
      || answer.length > MAX_FLASHCARD_FIELD_CHARS
    ) {
      throw flashcardOutputError("FLASHCARDS_INVALID_CARD");
    }
    return { question, answer };
  });

  return cards;
}

module.exports = {
  MAX_FLASHCARDS,
  MAX_FLASHCARD_FIELD_CHARS,
  parseFlashcardsResponse,
};
