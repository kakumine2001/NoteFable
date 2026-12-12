import { msg } from "@/lib/i18n/translate";

// Turbopack の実行時は、チャンク（JS・CSS）をダウンロードできなかった import() を name が "ChunkLoadError" の Error で拒否する
// （メッセージは "Failed to load chunk …"）。実行時は失敗したチャンクを覚えたままにするので（src/lib/chunk-retry.ts のやり直しや
// 404 での打ち切りの後）、同じページでやり直しても読めない。だから利用者には再読み込みを勧める。
// モジュールを実行している途中に投げられたエラー（コードの不具合）はこれに当たらず、各画面の既存の失敗表示のままにする。
export function isChunkLoadError(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { name?: unknown }).name === "ChunkLoadError";
}

export const CHUNK_LOAD_FAILED_MESSAGE = msg("Check your connection, then reload the page.");
