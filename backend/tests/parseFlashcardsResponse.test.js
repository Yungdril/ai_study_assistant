const assert = require("node:assert/strict");
const { parseFlashcardsResponse } = require("../utils/parseFlashcardsResponse");

function run() {
  assert.deepEqual(
    parseFlashcardsResponse('```json\n[{"question":" Q ","answer":" A "}]\n```'),
    [{ question: "Q", answer: "A" }]
  );

  for (const [raw, code] of [
    ["", "FLASHCARDS_EMPTY_RESPONSE"],
    ["not json", "FLASHCARDS_INVALID_JSON"],
    ["{}", "FLASHCARDS_INVALID_DECK"],
    ["[]", "FLASHCARDS_INVALID_DECK"],
    [JSON.stringify(Array.from({ length: 101 }, () => ({ question: "Q", answer: "A" }))), "FLASHCARDS_INVALID_DECK"],
    [JSON.stringify([{ question: "Q", answer: " " }]), "FLASHCARDS_INVALID_CARD"],
    [JSON.stringify([{ question: "Q".repeat(4001), answer: "A" }]), "FLASHCARDS_INVALID_CARD"],
    [JSON.stringify([null]), "FLASHCARDS_INVALID_CARD"],
  ]) {
    assert.throws(() => parseFlashcardsResponse(raw), (error) => error.code === code);
  }

  console.log("parseFlashcardsResponse.test.js: all assertions passed");
}

module.exports = run;
