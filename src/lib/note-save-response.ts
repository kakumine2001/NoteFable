// ノートの保存（PATCH /api/pages/:id）の応答を小さくする取り決め。サーバー（route.ts）と画面（use-note-pages.ts）の両方から使う。
// 画面が Prefer: return=minimal（RFC 7240）を付けて送ると、成功時は { version, page }（page は一覧の 1 件、本文 blocks なし）が返る。
// 付けない古い画面・アプリには従来どおり { page }（全項目）。409（競合）はどちらでも最新の全項目。
import type { NoteContent, NotePage } from "@/types/notes";

export const MINIMAL_RETURN_PREFERENCE = "return=minimal";
export const PREFERENCE_APPLIED_MINIMAL = MINIMAL_RETURN_PREFERENCE;
export const MINIMAL_SAVE_HEADERS: Readonly<Record<string, string>> = { Prefer: MINIMAL_RETURN_PREFERENCE };

// Prefer ヘッダーに return=minimal があるか（複数の指定・大文字小文字・空白・パラメーター付きも受け付ける）。
export function prefersMinimalReturn(request: Pick<Request, "headers">) {
  const header = request.headers.get("prefer");
  if (!header) return false;
  return header.split(",").some((entry) => entry.split(";")[0].replace(/\s+/g, "").toLowerCase() === MINIMAL_RETURN_PREFERENCE);
}

type SaveResponse = { version?: unknown; page: Partial<NotePage> & { blocks?: unknown } };

// 保存の応答と送った本文から、キューが持つページを作り直す（ホワイトボード・スライドの canvasSavedPage と同じ考え）。
// 応答が全項目（本文あり：Prefer を知らない古いサーバーとの入れ替わりの間など）なら、そのまま使う（今までと同じ）。
// 一覧の 1 件だけなら、題名・アイコン・カバー・版などはサーバーの値、本文は送ったもの（サーバーは検証するだけで書き換えない）。
// 題名は、送った題名をサーバーが整えただけ（前後の空白を除き、空なら Untitled）なら送った方を残す（keepSentTitle）。
export function noteSavedPage(previous: NotePage, response: SaveResponse, content: Pick<NoteContent, "blocks"> & { title?: string }): NotePage {
  if (Array.isArray(response.page.blocks)) return keepSentTitle(response.page as NotePage, content.title);
  const version = typeof response.version === "number" ? response.version : response.page.version ?? previous.version;
  return keepSentTitle({ ...previous, ...response.page, version, blocks: content.blocks } as NotePage, content.title);
}

// 保存が終わって入力が止まっていると、保存キューは保存したページの中身に入れ替える。サーバーは題名の前後の空白を除いて保存するので、
// そのまま使うと、語を打ち終えて空白を入れたところで手を止めた（自動保存が走った）ときに、その空白が入力欄から消え、次の語がくっつく。
// 送った題名をサーバーが整えただけなら、送った題名を残す（一覧・検索などはサーバーの題名のまま。次の保存でも同じく整えられる）。
export function keepSentTitle<T extends { title: string }>(page: T, sentTitle: string | undefined): T {
  if (sentTitle === undefined || sentTitle === page.title) return page;
  return (sentTitle.trim() || "Untitled") === page.title ? { ...page, title: sentTitle } : page;
}
