import { isSelectionId, MAX_SELECTION_IDS } from "@/lib/page-ai/types";
import { splitQuotedMessage } from "@/lib/chat-quote";
import type { ActivityEvent } from "@/lib/chat-activity";
import type { ChatStreamDone } from "@/lib/chat-turn-done";
import { INVALID_TOOL_RESPONSE_MESSAGE } from "@/lib/tool-markup-guard";
import { sanitizeErrorMessage } from "@/lib/upstream-errors";
import { msg } from "@/lib/i18n/translate";

export type ResponsesStreamEvent = {
  type?: string;
  delta?: string;
  annotation?: {
    type?: string;
    url?: string;
    title?: string;
  };
  error?: {
    message?: string;
  };
  response?: { error?: { message?: string } };
};

// ホワイトボード・スライドで選んだ要素・スライドの ID（JSON の文字列の配列）。無ければ空、形が違えば null（400）。
export function parseChatSelectionIds(value: FormDataEntryValue | null): string[] | null {
  if (value === null || value === "") return [];
  if (typeof value !== "string") return null;
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length > MAX_SELECTION_IDS) return null;
  if (!parsed.every(isSelectionId)) return null;
  return [...new Set(parsed as string[])];
}

// 保存済み MessageNote.selectionIds（JSON 文字列）を安全に読み戻す。壊れた値は無視する。
export function parseStoredSelectionIds(value: string | null | undefined): string[] {
  return parseChatSelectionIds(value ?? null) ?? [];
}

// 保存済みの添付ページ一覧から、所有中のページに紐付く先頭の選区 ID を取り出す。
export function storedSelectionFrom(
  notes: { noteId: string; selectionIds?: string | null }[],
  allowedIds: readonly string[],
): { pageId: string; ids: string[] } | null {
  const allowed = new Set(allowedIds);
  for (const item of notes) {
    if (!allowed.has(item.noteId)) continue;
    const ids = parseStoredSelectionIds(item.selectionIds);
    if (ids.length) return { pageId: item.noteId, ids };
  }
  return null;
}

export function makeTitle(message: string) {
  // 改行や連続スペースを 1 つの空白にして、一覧表示で崩れないタイトルにする。
  // 回答から引用して聞いた発言は、引用ではなく質問の部分から作る。
  const compact = splitQuotedMessage(message).body.replace(/\s+/g, " ").trim();
  // 長すぎるタイトルはサイドバーで読みにくいため、先頭だけを使う。
  return compact.length > 42 ? `${compact.slice(0, 42)}...` : compact || "New chat";
}

export function getWebCitation(event: ResponsesStreamEvent) {
  if (event.type !== "response.output_text.annotation.added") return null;
  const annotation = event.annotation;
  if (annotation?.type !== "url_citation" || !annotation.url) return null;

  try {
    const url = new URL(annotation.url);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return { url: url.href, title: annotation.title?.trim() || url.hostname };
  } catch {
    return null;
  }
}

export function formatWebCitations(citations: Map<string, string>) {
  if (!citations.size) return "";
  // Markdown のリンク先と表示名を安全に整えて、検索出典を保存済み本文にも残す。
  const links = [...citations].map(([url, title]) =>
    `- [${title.replace(/[\[\]\\]/g, "").replace(/\s+/g, " ")}](<${url.replace(/[<>]/g, (char) => encodeURIComponent(char))}>)`,
  );
  return `\n\nSources:\n${links.join("\n")}`;
}

export function parseResponsesDelta(data: ResponsesStreamEvent) {
  // OpenAI Responses API は SSE で複数種類のイベントを返す。
  // クライアントへ流す必要があるのは本文差分だけなので、output_text.delta 以外は無視する。
  if (data.type === "error" || data.type === "response.failed") {
    throw new Error(data.error?.message ?? data.response?.error?.message ?? msg("OpenAI stream returned an error."));
  }
  if (data.type === "response.incomplete") throw new Error(msg("OpenAI stream ended before completion. Please retry."));

  return data.type === "response.output_text.delta" ? (data.delta ?? "") : "";
}

// ループの外（この route）で決めた失敗の種類。どれも自前の登録済みの文なので、文で見分けてよい。
export function routeFailureKind(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === INVALID_TOOL_RESPONSE_MESSAGE || message === msg("AI returned an incomplete tool response. Please retry.")) return "tool_markup";
  if (message.includes("empty response")) return "empty";
  if (message.includes("ended before completion") || message.includes("was incomplete")) return "incomplete";
  return "other";
}

export function getErrorMessage(error: unknown) {
  // catch の値は Error とは限らないため、画面表示用の安全な文字列に寄せる。
  return sanitizeErrorMessage(error, "Unknown error.");
}

export function encodeTextStreamEvent(delta: string) {
  // 本番プロキシに通常テキストとして圧縮・結合されないよう、本文差分は SSE として送る。
  return `data: ${JSON.stringify(delta)}\n\n`;
}

export function encodeActivityStreamEvent(activity: ActivityEvent) {
  // 本文差分は JSON 文字列、途中経過は { activity } オブジェクトとして区別する。途中経過は回答と一緒に Message.activity へ保存する。
  return `data: ${JSON.stringify({ activity })}\n\n`;
}

export function encodeImageGeneratingStreamEvent() {
  return `data: ${JSON.stringify({ generatingImage: true })}\n\n`;
}

export function encodeDoneStreamEvent(done: ChatStreamDone) {
  // 回答を保存できたときだけ、閉じる直前に 1 回送る。古いクライアントは { activity } 以外のオブジェクトを読み飛ばす。
  return `data: ${JSON.stringify({ done })}\n\n`;
}
