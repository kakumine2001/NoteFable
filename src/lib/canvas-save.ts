import type { CanvasData } from "@/lib/canvas-document";
import type { PageKind } from "@/lib/page-kinds";
import { keepSentTitle } from "@/lib/note-save-response";
import type { NoteContent, NotePage } from "@/types/notes";

// ホワイトボード・スライドの保存（画面側）。ノートと同じ保存キュー（NoteSaveQueue）に載せ、送る形だけを変える
// （docs/architecture/notes-flow.md の「页面类型」）。このファイルは画面だけで使う（prisma を読み込まない）。

// ブラウザに残す、保存できていないホワイトボード・スライドの下書き。ノートの下書き（notefable:page-draft:v1:）とは別の名前にする
// （古い画面はホワイトボード・スライドを開くとノートの下書きを消すので、同じ名前だと新しい下書きまで消される）。
export const CANVAS_DRAFT_PREFIX = "notefable:canvas-draft:v1:";

// PATCH /api/pages/:id の本文。本体（data）は、最後に保存できた本体（saved）から変わったときだけ送る（題名だけの変更で 2 MB を送らない）。
export function canvasSaveBody(content: Pick<NoteContent, "title" | "icon" | "data">, version: number, saved: CanvasData | undefined) {
  const sendData = content.data !== undefined && content.data !== saved;
  return { title: content.title, icon: content.icon, ...(sendData ? { data: content.data } : {}), version };
}

// 保存の応答（{ version, page }。page は一覧の 1 件で本体を含まない）と送った本体から、キューが持つページを作り直す。
// 本体を送らなかったときは、それまでの本体（saved）のまま。
export function canvasSavedPage(previous: NotePage, response: { version?: unknown; page: Partial<NotePage> }, content: Pick<NoteContent, "data"> & { title?: string }, saved: CanvasData | undefined): NotePage {
  const sent = content.data !== undefined && content.data !== saved;
  const version = typeof response.version === "number" ? response.version : response.page.version ?? previous.version;
  // 題名は、送った題名をサーバーが整えただけなら送った方を残す（入力中の前後の空白を消さない。note-save-response.ts）。
  return keepSentTitle({ ...previous, ...response.page, version, blocks: [], cover: null, coverPosition: null, data: sent ? content.data : saved }, content.title);
}

// 新規作成の本文（POST /api/pages）。ホワイトボード・スライドは { kind, title, icon, data? }、ノートは従来どおり。
// parentId があればそのページの中（プロジェクトは親に従うので groupId は送らない）、なければ groupId のプロジェクトの最上位。
export function newPageBody(kind: PageKind, content: Pick<NoteContent, "title" | "icon" | "cover" | "coverPosition" | "blocks" | "data">, parentId: string | null, groupId: string | null = null) {
  const parent = parentId ? { parentId } : groupId ? { groupId } : {};
  if (kind === "note") return { title: content.title, icon: content.icon, cover: content.cover, coverPosition: content.coverPosition, blocks: content.blocks, ...parent };
  return { kind, title: content.title, icon: content.icon, ...(content.data !== undefined ? { data: content.data } : {}), ...parent };
}

