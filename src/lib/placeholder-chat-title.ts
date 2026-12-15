import { splitQuotedMessage } from "@/lib/chat-quote";
import { safeSlice } from "@/lib/page-ai/clip";

// The optimistic sidebar, chat API and image API must agree on the title
// until generation finishes. Use the question, without its quoted prefix.
export function placeholderChatTitle(message: string) {
  const compact = splitQuotedMessage(message).body.replace(/\s+/g, " ").trim();
  return compact.length > 42 ? `${safeSlice(compact, 42)}...` : compact || "New chat";
}
