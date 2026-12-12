import apiClient from "./client";
import { prepareChatRequest } from "./chatPayload";

export async function sendChatMessage(messages) {
  const { body, rejectedIndexes } = prepareChatRequest(messages);
  if (rejectedIndexes.length > 0) {
    console.warn("Omitting malformed stored chat messages from the API request at indexes:", rejectedIndexes);
  }
  if (body.messages.length === 0) {
    throw new Error("No valid chat messages are available to send.");
  }

  const response = await apiClient.post("/chat", body);
  return response.data.reply;
}
