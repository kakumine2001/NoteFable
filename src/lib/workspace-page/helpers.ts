import type React from "react";
import type { Translate } from "@/lib/i18n/translate";
import type { Message } from "@/types/chat";

const NEW_SESSION_MESSAGES_KEY = "__new_session__";
type ErrorText = string | ((t: Translate) => string);

// 会話の発言を置くキー。会話 ID が無い新しいチャット（下書き）は draftKey（下書きを開き直すたびに替わる。new-chat-draft.ts）。
function getMessagesKey(sessionId: string | null, draftKey = NEW_SESSION_MESSAGES_KEY) {
  return sessionId ?? draftKey;
}

// 下書きのキー。0 番は今までと同じ NEW_SESSION_MESSAGES_KEY、それ以降は番号を付ける。
function draftMessagesKey(sequence: number) {
  return sequence === 0 ? NEW_SESSION_MESSAGES_KEY : `${NEW_SESSION_MESSAGES_KEY}:${sequence}`;
}

// まだ会話 ID の無い下書きのキーか（サーバーの会話 ID はこの形にならない）。
function isDraftMessagesKey(key: string) {
  return key === NEW_SESSION_MESSAGES_KEY || key.startsWith(`${NEW_SESSION_MESSAGES_KEY}:`);
}

function stripAttachmentPreviewUrls(message: Message): Message {
  // previewUrl は送信直後の楽観表示だけで使うローカル URL。
  // サーバーから再取得した履歴には API 経由の dataUrl が入るため、古い previewUrl を残さない。
  if (!message.attachments?.some((attachment) => attachment.previewUrl)) {
    return message;
  }

  return {
    ...message,
    attachments: message.attachments.map(({ previewUrl: _previewUrl, ...attachment }) => {
      void _previewUrl;
      return attachment;
    }),
  };
}

async function readJsonObject(response: Response) {
  // API 側が落ちた時に空 body や HTML が返っても、画面全体を unhandled rejection で壊さない。
  const text = await response.text();
  if (!text) return {};

  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readErrorMessage(data: Record<string, unknown>, fallback: string) {
  return typeof data.error === "string" && data.error ? data.error : fallback;
}

function hasDraggedFiles(event: React.DragEvent) {
  return Array.from(event.dataTransfer.types).includes("Files");
}

export {
  NEW_SESSION_MESSAGES_KEY,
  getMessagesKey,
  draftMessagesKey,
  isDraftMessagesKey,
  stripAttachmentPreviewUrls,
  readJsonObject,
  readErrorMessage,
  hasDraggedFiles,
};
export type { ErrorText };
