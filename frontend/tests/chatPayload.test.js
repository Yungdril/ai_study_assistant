import assert from "node:assert/strict";
import test from "node:test";
import { prepareChatRequest } from "../src/api/chatPayload.js";

test("chat request uses a messages array with string roles and content", () => {
  const history = [
    { id: "a", role: "user", content: "Earlier question" },
    { id: "b", role: "assistant", content: "Earlier answer" },
    { role: "user", content: "Current question" },
  ];

  const result = prepareChatRequest(history);

  assert.deepEqual(result.body, {
    messages: [
      { role: "user", content: "Earlier question" },
      { role: "assistant", content: "Earlier answer" },
      { role: "user", content: "Current question" },
    ],
  });
  assert.deepEqual(result.rejectedIndexes, []);
  assert.ok(result.body.messages.every((message) =>
    typeof message.role === "string" && typeof message.content === "string"
  ));
});

test("malformed historical content is excluded without coercing objects into strings", () => {
  const result = prepareChatRequest([
    { role: "user", content: "Keep this valid message" },
    { role: "assistant", content: { text: "not a string" } },
    { role: "user", content: 42 },
    { role: { name: "assistant" }, content: "invalid role" },
    null,
    { role: "assistant", content: "Keep this answer" },
  ]);

  assert.deepEqual(result.body, {
    messages: [
      { role: "user", content: "Keep this valid message" },
      { role: "assistant", content: "Keep this answer" },
    ],
  });
  assert.deepEqual(result.rejectedIndexes, [1, 2, 3, 4]);
  assert.ok(result.body.messages.every((message) => typeof message.content === "string"));
  assert.ok(!JSON.stringify(result.body).includes("[object Object]"));
});

test("non-array conversation history is rejected instead of coerced", () => {
  assert.throws(() => prepareChatRequest({ role: "user", content: "hello" }), /must be an array/i);
});
