import { after, NextResponse } from "next/server";
import { handleUpload, type HandleUploadBody } from "@vercel/blob/client";
import { getOrCreateUser } from "@/lib/auth";
import { optionalEnv } from "@/lib/env";
import { issueUploadTicket, validateUploadMetadata, verifyUploadTicket } from "@/lib/chat-upload-ticket";
import { cleanupExpiredChatUploads, parseUploadReferences, removeChatUploads } from "@/lib/chat-uploads";
import { AttachmentValidationError } from "@/lib/files";
import { isSupportedImageMimeType } from "@/lib/image-types";
import { assertStorageRoom, scheduleStorageMaintenance, storageLimitResponse } from "@/lib/stored-files";
import { StorageLimitError } from "@/lib/usage-plans";
import { readLimitedBody } from "@/lib/note-upload";
import { msg } from "@/lib/i18n/translate";
import { MAX_UPLOAD_TOTAL_BYTES } from "@/lib/upload-limits";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const raw = await readLimitedBody(request, 64 * 1024);
    if (!raw) throw new AttachmentValidationError(msg("Upload request is too large."), 413);
    const body = JSON.parse(new TextDecoder().decode(raw));
    const user = await getOrCreateUser();
    if (body.type === "blob.generate-client-token") {
      const result = await handleUpload({
        request, body: body as HandleUploadBody,
        onBeforeGenerateToken: async (pathname, clientPayload) => {
          const claims = await verifyUploadTicket(clientPayload, user.id);
          if (pathname !== claims.path) throw new AttachmentValidationError(msg("Invalid upload destination."), 403);
          return { allowedContentTypes: [claims.type], maximumSizeInBytes: claims.size, addRandomSuffix: false, allowOverwrite: false, validUntil: Date.now() + 15 * 60 * 1000 };
        },
      });
      return NextResponse.json(result);
    }
    const metadata = validateUploadMetadata(body.files);
    if (process.env.VERCEL === "1" && !optionalEnv("BLOB_READ_WRITE_TOKEN")) throw new Error(msg("Attachment storage is unavailable."));
    // 送信のあとも残るのは画像だけ（文章・PDF は文字を取り出して消す）。画像が容量に入らなければ、送る前に断る。
    const imageBytes = metadata.filter((file) => isSupportedImageMimeType(file.type)).reduce((sum, file) => sum + file.size, 0);
    // 同じ送信で一緒に保存される、上げ済みの画像（送信のときに撮る選区画像が、利用者の添付と合わせて入るか）。
    // クライアントの申告だが、確かめが厳しくなるだけ（/api/chat が保存するときにもう一度確かめる）。
    if (imageBytes) await assertStorageRoom(user, imageBytes + pendingImageBytes(body.pendingImageBytes));
    const uploads = await Promise.all(metadata.map((file) => issueUploadTicket(user.id, file)));
    scheduleExpiredUploadCleanup(user.id);
    scheduleStorageMaintenance();
    return NextResponse.json({ uploads, mode: optionalEnv("BLOB_READ_WRITE_TOKEN") ? "blob" : "local" });
  } catch (error) {
    if (error instanceof StorageLimitError) return storageLimitResponse(error);
    return NextResponse.json({ error: error instanceof AttachmentValidationError ? error.message : msg("Unable to prepare attachment upload. Please try again.") }, { status: error instanceof AttachmentValidationError ? error.status : 400 });
  }
}

function pendingImageBytes(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), MAX_UPLOAD_TOTAL_BYTES) : 0;
}

// 置き去りの一時ファイルの片付け（Blob の list / del）は応答のあとで行い、上げる前の待ち時間に入れない。
// 入力欄はファイルを選んだ時点で 1 件ずつ上げ始めるので、同じ利用者の片付けは 5 分に 1 回まで（Blob の list は課金される）。
// 期限切れの一時ファイルは 2 時間を過ぎたら全体の後片付け（scheduleStorageMaintenance）でも消える。
const EXPIRED_UPLOAD_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const lastExpiredUploadCleanup = new Map<string, number>();

function shouldCleanupExpiredUploads(userId: string, now = Date.now()) {
  const last = lastExpiredUploadCleanup.get(userId);
  if (last !== undefined && now - last < EXPIRED_UPLOAD_CLEANUP_INTERVAL_MS) return false;
  if (lastExpiredUploadCleanup.size >= 1000) {
    for (const [id, at] of lastExpiredUploadCleanup) if (now - at >= EXPIRED_UPLOAD_CLEANUP_INTERVAL_MS) lastExpiredUploadCleanup.delete(id);
  }
  lastExpiredUploadCleanup.set(userId, now);
  return true;
}

function scheduleExpiredUploadCleanup(userId: string) {
  if (!shouldCleanupExpiredUploads(userId)) return;
  try {
    after(() => cleanupExpiredChatUploads(userId).catch((error: unknown) => console.error("Chat upload cleanup failed", error instanceof Error ? error.message : error)));
  } catch {
    // リクエストの外（テストなど）では何もしない。
  }
}

export async function DELETE(request: Request) {
  try {
    const raw = await readLimitedBody(request, 128 * 1024);
    if (!raw) throw new Error();
    const body = JSON.parse(new TextDecoder().decode(raw));
    const user = await getOrCreateUser();
    const tickets = parseUploadReferences(body.uploads);
    await removeChatUploads(tickets, user.id);
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: msg("Invalid upload cleanup request.") }, { status: 400 });
  }
}
