import { msg } from "@/lib/i18n/translate";
import { keepDraftsForReload } from "@/lib/pending-draft";

// Turbopack の実行時は、チャンク（JS・CSS）をダウンロードできなかった import() を name が "ChunkLoadError" の Error で拒否する
// （メッセージは "Failed to load chunk …"）。実行時は失敗したチャンクを覚えたままにするので（src/lib/chunk-retry.ts のやり直しや
// 404 での打ち切りの後）、同じページでやり直しても読めない。だから利用者には再読み込みを勧める。
// モジュールを実行している途中に投げられたエラー（コードの不具合）はこれに当たらず、各画面の既存の失敗表示のままにする。
export function isChunkLoadError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "ChunkLoadError";
}

export const CHUNK_LOAD_FAILED_MESSAGE = msg("Check your connection, then reload the page.");

// 失敗の表示に出す文。ChunkLoadError なら再読み込みを勧める文（その再読み込みの間は入力欄の本文を預ける。pending-draft.ts）、
// ほかのエラーならその画面の既存の文。エラー自身の文（英語の "Failed to load chunk …" など）は出さない。
export function chunkLoadErrorMessage<T extends string>(error: unknown, fallback: T): T | typeof CHUNK_LOAD_FAILED_MESSAGE {
  if (!isChunkLoadError(error)) return fallback;
  keepDraftsForReload();
  return CHUNK_LOAD_FAILED_MESSAGE;
}

// 状態として持ち回った失敗の文が、ダウンロードの失敗（再読み込みを勧める文）か。そうなら「もう一度」の操作は効かないので、
// その代わりに「ページを再読み込み」を出す。
export function isChunkLoadFailedMessage(text: string | null | undefined): boolean {
  return text === CHUNK_LOAD_FAILED_MESSAGE;
}

// 「ページを再読み込み」。入力欄の本文は再読み込みの間だけ預かる（pending-draft.ts の useKeepDraftOnReload）。
export function reloadPage() {
  keepDraftsForReload();
  window.location.reload();
}
