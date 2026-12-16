import type { Prisma } from "@/generated/prisma/client";
import { deletedAccountKeys, DELETED_ACCOUNT_RETENTION_DAYS } from "@/lib/deleted-accounts";
import { lockEmailLogin } from "@/lib/email-login-lock";
import { prisma } from "@/lib/prisma";
import { deleteStoredImage, deleteStoredPrefix } from "@/lib/storage";
import { AVATAR_ROOT } from "@/lib/user-profile";
import { APP_ICON_ROOT } from "@/lib/account-app-icon";

// 利用者ごとのフォルダ（保存先のパスに利用者 ID を含むもの）。チャットの画像だけは日付フォルダなので行から集める。
// 新しく利用者ごとのフォルダを作ったら、ここにも足す。
export function userStoragePrefixes(userId: string) {
  return [`note-files/${userId}/`, `page-covers/${userId}/`, `${AVATAR_ROOT}/${userId}/`, `chat-uploads/${userId}/`, `${APP_ICON_ROOT}/${userId}/`, `proposal-images/${userId}/`, `project-files/${userId}/`];
}

// アカウントを完全に削除する（Google Play のアカウント削除要件）。利用者の行を消すと、チャット・メッセージ・ノート・
// 履歴・グループ・プロジェクト・提案は外部キーの onDelete: Cascade でまとめて消える。ファイルの記録（StoredFile）は
// 削除中の印を付けて残し（持ち主は null になる）、ファイルを消せたら消す。
// 同じトランザクションで削除の印（deleted-accounts.ts）を付ける。返す cleanup は保存したファイルを消す処理で、
// 応答を返したあとに呼ぶ（失敗しても行は戻さず、残ったパスを返す。行が無いのでもう誰からも読めない）。
// tx を渡すと、その接続（呼び出し側のトランザクション）の中で消す（課金のロックの中で消すとき。接続を余分に取らない）。
export async function deleteAccount(user: { id: string }, tx?: Prisma.TransactionClient): Promise<{ cleanup(): Promise<string[]> }> {
  if (!tx) return prisma.$transaction((db) => deleteAccount(user, db));
  const [attachments, stored] = await Promise.all([
    tx.attachment.findMany({
      where: { message: { session: { userId: user.id } }, imageStoragePath: { not: null } },
      select: { imageStoragePath: true },
    }),
    // 記録のあるファイル（StoredFile）。行は利用者を消しても残り（持ち主が null になる）、消し終えたら消す。
    tx.storedFile.findMany({ where: { userId: user.id }, select: { path: true } }),
  ]);
  const files = [...new Set([...attachments.map((row) => row.imageStoragePath), ...stored.map((row) => row.path)].filter((path): path is string => Boolean(path)))];
  // 消し損ねたファイルは、ファイルの後片付け（stored-files.ts）がやり直す。
  const deletingAt = new Date();
  await tx.storedFile.updateMany({ where: { userId: user.id, deletingAt: null }, data: { releasedAt: deletingAt, deletingAt } });
  // 課金を止める間にも Google / メールの紐付けが加わる。実際に削除した行のログイン ID を全て無効にする。
  const removed = await tx.user.delete({
    where: { id: user.id },
    select: { googleSub: true, appleSub: true, verifiedEmail: true },
  });
  if (removed.verifiedEmail) {
    await lockEmailLogin(tx, removed.verifiedEmail);
    await tx.emailLoginCode.deleteMany({ where: { email: removed.verifiedEmail } });
  }
  await tx.usageCounter.deleteMany({ where: { key: `user:${user.id}` } });
  const deletedAt = new Date();
  for (const key of deletedAccountKeys(removed)) {
    await tx.deletedAccount.upsert({ where: { key }, create: { key, deletedAt }, update: { deletedAt } });
  }
  const expired = new Date(deletedAt.getTime() - DELETED_ACCOUNT_RETENTION_DAYS * 24 * 60 * 60 * 1000);
  await tx.deletedAccount.deleteMany({ where: { deletedAt: { lt: expired } } });

  return {
    async cleanup() {
      const failed: string[] = [];
      const removed: string[] = [];
      for (let start = 0; start < files.length; start += 20) {
        await Promise.all(files.slice(start, start + 20).map((path) => deleteStoredImage(path).then(() => { removed.push(path); }, () => { failed.push(path); })));
      }
      for (const prefix of userStoragePrefixes(user.id)) await deleteStoredPrefix(prefix).catch(() => { failed.push(prefix); });
      // 消せたファイルの行を消す（残った行は後片付けがファイルを消してから消す）。
      for (let start = 0; start < removed.length; start += 500) {
        await prisma.storedFile.deleteMany({ where: { path: { in: removed.slice(start, start + 500) }, deletingAt: { not: null } } }).catch(() => {});
      }
      return failed;
    },
  };
}
