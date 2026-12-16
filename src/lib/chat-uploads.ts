import { head, list, del } from "@vercel/blob";
import { optionalEnv } from "@/lib/env";
import { verifyUploadTicket } from "@/lib/chat-upload-ticket";
import { AttachmentValidationError, validateAttachmentFiles } from "@/lib/files";
import { readStoredImage, deleteStoredImage, sharesForeignStorage } from "@/lib/storage";
import { MAX_UPLOAD_FILES } from "@/lib/upload-limits";
import { msg } from "@/lib/i18n/translate";

export function parseUploadReferences(value: unknown): string[] {
  if (value == null || value === "") return [];
  let parsed: unknown;
  try { parsed = typeof value === "string" ? JSON.parse(value) : value; } catch { throw new AttachmentValidationError(msg("Invalid attachment references.")); }
  if (!Array.isArray(parsed) || parsed.length > MAX_UPLOAD_FILES || parsed.some((item) => typeof item !== "string") || new Set(parsed).size !== parsed.length) throw new AttachmentValidationError(msg("Invalid attachment references."));
  return parsed;
}

export async function removeChatUploads(tickets: string[], userId: string) {
  await Promise.allSettled(tickets.map(async (ticket) => {
    const claims = await verifyUploadTicket(ticket, userId);
    await deleteStoredImage(claims.path);
  }));
}

// 一時ファイルの確認（head）と読み出しを同時にいくつ走らせるか。Blob への往復を重ねて、送信の待ち時間を縮める。
export const CHAT_UPLOAD_READ_CONCURRENCY = 4;

export async function loadChatUploads(tickets: string[], userId: string, legacy: File[] = []) {
  const claims = await Promise.all(tickets.map((ticket) => verifyUploadTicket(ticket, userId)));
  // Check the complete set before reading any file content.
  const metadata = claims.map((item) => ({ name: item.name, type: item.type, size: item.size } as File));
  validateAttachmentFiles([...legacy, ...metadata]);
  try {
    const loaded = await mapWithConcurrency(claims, CHAT_UPLOAD_READ_CONCURRENCY, async (item) => {
      if (optionalEnv("BLOB_READ_WRITE_TOKEN")) {
        const info = await head(item.path);
        if (info.size !== item.size || info.contentType !== item.type) throw new AttachmentValidationError(msg("Uploaded file does not match its attachment metadata."));
      }
      const buffer = await readStoredImage(item.path, item.size);
      if (buffer.length !== item.size) throw new AttachmentValidationError(msg("Incomplete attachment upload. Please try again."));
      return new File([new Uint8Array(buffer)], item.name, { type: item.type });
    });
    // 送られた順のまま（並列に読んでも、添付の番号はずれない）。
    return [...legacy, ...loaded];
  } finally {
    await removeChatUploads(tickets, userId);
  }
}

// 最大 limit 件ずつ並列に処理し、結果は items と同じ順で返す。1 件でも失敗したら、まだ始めていない分は始めずに失敗を返す
// （始めた分が終わるのを待ってから返すので、呼び出し側の後片付けと読み出しが重ならない）。
export async function mapWithConcurrency<T, R>(items: readonly T[], limit: number, run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (!failure && next < items.length) {
      const index = next++;
      try {
        results[index] = await run(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}

// Reap abandoned uploads for this user on the next upload. Keep the scope narrow.
export async function cleanupExpiredChatUploads(userId: string) {
  if (!optionalEnv("BLOB_READ_WRITE_TOKEN") || sharesForeignStorage()) return;
  let cursor: string | undefined;
  for (let page = 0; page < 3; page++) {
    const result = await list({ prefix: `chat-uploads/${userId}/`, limit: 1000, cursor });
    const stale = result.blobs.filter((blob) => blob.uploadedAt.getTime() < Date.now() - 2 * 60 * 60 * 1000);
    if (stale.length) await del(stale.map((blob) => blob.pathname));
    if (!result.hasMore) break;
    cursor = result.cursor;
  }
}
