const assert = require("node:assert/strict");
const {
  validateChatMessages,
  requireString,
  validateQuestion,
  LIMITS,
} = require("../utils/validation");

function run() {
  assert.deepEqual(
    validateChatMessages([
      { role: "user", content: " hello " },
      { role: "assistant", content: "answer" },
    ]),
    [
      { role: "user", content: "hello" },
      { role: "assistant", content: "answer" },
    ]
  );

  assert.throws(
    () => validateChatMessages([{ role: "system", content: "not allowed" }]),
    /role is invalid/
  );
  assert.throws(
    () => validateChatMessages([{ role: "user", content: { text: "not a string" } }]),
    /content must be a string/
  );
  assert.throws(
    () => validateChatMessages([{ role: "user", content: 42 }]),
    /content must be a string/
  );
  assert.throws(
    () => validateChatMessages([
      { role: "user", content: "x".repeat(LIMITS.chatMessageChars + 1) },
    ]),
    /between/
  );
  assert.throws(
    () => requireString("", "topic", LIMITS.topicChars),
    /between/
  );
  assert.equal(validateQuestion("  What is photosynthesis?  "), "What is photosynthesis?");
  assert.throws(() => validateQuestion("x".repeat(LIMITS.questionChars + 1)), /between/);

  console.log("validation.test.js: all assertions passed");
}

run();
