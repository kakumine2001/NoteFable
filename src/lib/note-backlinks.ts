import type { PageKind } from "@/lib/page-kinds";

// バックリンク（#189）：このページを指している自分のページ（ノートの「@」メンション・本文のページへのリンク、ホワイトボードの
// ページへのリンク・ページカード、スライドの文字のリンク）と、このページを使った会話（ノートの AI パネルで始めた会話、
// 発言に添付した会話）。サーバー（note-backlinks-server.ts・canvas-backlinks.ts）と画面（note-backlinks.tsx）で使う、
// prisma やホワイトボード処理を読み込まない部分。

// 一度に返す数（ページ・会話それぞれ）。
export const BACKLINK_LIMIT = 50;

export type PageBacklink = { id: string; kind: PageKind; title: string; icon: string | null };
// messageId はこのページを添付した発言（新しいもの）。ノートの AI パネルで始めただけの会話は null（会話の末尾を開く）。
export type ChatBacklink = { id: string; title: string; icon: string | null; messageId: string | null };
export type NoteBacklinks = { pages: PageBacklink[]; chats: ChatBacklink[] };

// NoteCanvas.links に残す数の上限（canvas-backlinks.ts が使う）。
export const MAX_CANVAS_LINKS = 1000;

const object = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

// 開いているページのバックリンクが古くなった合図。ページの保存・ゴミ箱への移動と、会話の変化で出す。
// detail.pageId はきっかけのページ（そのページ自身を開いている画面は読み直さない。自分へのリンクは数えない）。
export const BACKLINKS_STALE_EVENT = "notefable:backlinks-stale";

export function dispatchBacklinksStale(pageId?: string) {
  if (typeof window === "undefined" || typeof window.dispatchEvent !== "function") return;
  window.dispatchEvent(new CustomEvent<{ pageId?: string }>(BACKLINKS_STALE_EVENT, { detail: { pageId } }));
}

// 応答（GET /api/pages/:id/backlinks）を確かめる。形が違う項目は捨てる。
export function parseNoteBacklinks(value: unknown): NoteBacklinks | null {
  if (!object(value) || !Array.isArray(value.pages) || !Array.isArray(value.chats)) return null;
  const pages = value.pages.filter((page): page is PageBacklink => object(page) && typeof page.id === "string" && typeof page.title === "string"
    && (typeof page.icon === "string" || page.icon === null));
  const chats = value.chats.filter((chat): chat is ChatBacklink => object(chat) && typeof chat.id === "string" && typeof chat.title === "string"
    && (typeof chat.icon === "string" || chat.icon === null) && (typeof chat.messageId === "string" || chat.messageId === null));
  return { pages, chats };
}
