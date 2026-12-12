import { tryLockAttachmentCopies } from "@/lib/chat-branch-store";
import { logHarness, safeErrorFields } from "@/lib/harness-log";
import { prisma } from "@/lib/prisma";
import { discardStoredFiles, unreferencedChatImages } from "@/lib/stored-files";

// false だけが再送しても重複しない。確定が届かなければ null のまま返す。
export type TurnStored = boolean | null;

// PostgreSQL の直列化失敗・デッドロックは必ずロールバックされる。接続断の場合は確定済みの可能性がある。
export function rolledBack(error: unknown) {
  if (!error || typeof error !== "object") return false;
  const { code } = error as { code?: unknown };
  return code === "P2034" || code === "40001" || code === "40P01";
}

// 検証・同意・利用制限など保存前の断りにも、元の JSON とヘッダーを保って印を付ける。
export async function rejectedSend(response: Response) {
  const data = await response.json();
  return Response.json({ turnStored: false, ...data }, { status: response.status, headers: response.headers });
}

// 発言の取り消しとは別の短い取引。複製中、または確認できないときは後片付けに任せる。
// 保存先はアップロードごとに新しい。最後の添付が消えたあとは、新しく写す元もない。
export async function releaseUnsavedImages(paths: readonly string[], sessionId?: string) {
  if (!paths.length) return;
  try {
    const unused = sessionId
      ? await prisma.$transaction(async (tx) => await tryLockAttachmentCopies(tx, sessionId) ? unreferencedChatImages(paths, tx) : [])
      : await unreferencedChatImages(paths);
    if (unused.length) await discardStoredFiles(unused);
  } catch (error) {
    logHarness("chat.unsaved_images_kept", { images: paths.length, ...safeErrorFields(error) }, "error");
  }
}
