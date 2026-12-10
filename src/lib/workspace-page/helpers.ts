import type React from "react";
import type { Translate } from "@/lib/i18n/translate";
import type { Message } from "@/types/chat";

const NEW_SESSION_MESSAGES_KEY = "__new_session__";
type ErrorText = string | ((t: Translate) => string);

function getMessagesKey(sessionId: string | null) {
  return sessionId ?? NEW_SESSION_MESSAGES_KEY;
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
  stripAttachmentPreviewUrls,
  readJsonObject,
  readErrorMessage,
  hasDraggedFiles,
};
export type { ErrorText };
