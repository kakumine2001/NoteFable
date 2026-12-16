import { after } from "next/server";
import { Prisma, type StoredFileKind } from "@/generated/prisma/client";
import { APP_ICON_ROOT } from "@/lib/account-app-icon";
import { msg } from "@/lib/i18n/translate";
import { NoteValidationError } from "@/lib/note-document";
import { noteFileKeyParts } from "@/lib/note-file-keys";
import { noteFilePaths } from "@/lib/note-files";
import { databaseSchema, prisma } from "@/lib/prisma";
import { deleteStoredImage, listStoredFiles, sharesForeignStorage, storedFileMetadata, writeStoredImageAt, type StoredFileListing } from "@/lib/storage";
import { usageTier } from "@/lib/usage-limits";
import { STORAGE_LIMITS, STORAGE_LIMIT_CODE, StorageLimitError, type UsageTier } from "@/lib/usage-plans";
import { AVATAR_ROOT } from "@/lib/user-profile";

// ファイル置き場（Private Vercel Blob、ローカル開発は NOTEFABLE_STORAGE_DIR）のファイルを StoredFile の行で記録する。
// 1. 容量の上限: 利用者ごとに行の size を足して数え、新しいファイルの前に空きを確かめる（usage-plans.ts の STORAGE_LIMITS）。
// 2. 後片付け: どこからも参照されなくなったファイルを、猶予（FILE_GRACE_MS）のあとで消す（collectUnusedFiles）。
// ファイルは必ず「行を作ってから書く」。書く前に落ちても行だけが残り（参照がないので後片付けが消す）、記録のないファイルは生まれない。
// ホワイトボード・スライドの画像はノートと同じ note-files（NOTE_FILE）に置き、本体と履歴の本体を NOTE_FILE_SOURCES で調べる。
// 新しい種類のファイルを置くときは、StoredFileKind に種類を足し、
// STORED_FILE_PREFIXES に保存先、REFERENCE_CHECKS（ノートと同じ参照の仕方なら NOTE_FILE_SOURCES）に参照の調べ方を足す。
// 置くときは storeFile、保存のたびに使用中へ戻すのは claimStoredFiles を使う。docs/architecture/database.md の StoredFile。

export type StorageOwner = { id: string; googleSub: string | null; verifiedEmail?: string | null; appleSub?: string | null; plan?: string | null; subscriptionProvider?: string | null; subscriptionPeriodEnd?: Date | null };
type Db = Prisma.TransactionClient | typeof prisma;

// 種類ごとの保存先（"/" で終わるフォルダ）。ファイル置き場の棚卸しはこのフォルダを見る。
export const STORED_FILE_PREFIXES: Record<StoredFileKind, string> = {
  NOTE_FILE: "note-files/",
  NOTE_COVER: "page-covers/",
  CHAT_IMAGE: "images/",
  AVATAR: `${AVATAR_ROOT}/`,
  APP_ICON: `${APP_ICON_ROOT}/`,
  PROPOSAL_IMAGE: "proposal-images/",
  PROJECT_FILE: "project-files/",
};
const KINDS = Object.keys(STORED_FILE_PREFIXES) as StoredFileKind[];
// 保存先のパスに持ち主の ID が入っている種類（"<フォルダ>/<利用者 ID>/..."）。チャットの画像だけは日付のフォルダ。
const USER_FOLDER_KINDS = new Set<StoredFileKind>(["NOTE_FILE", "NOTE_COVER", "AVATAR", "APP_ICON", "PROPOSAL_IMAGE", "PROJECT_FILE"]);

// 参照されなくなってから消すまでの猶予。別のタブの下書きや、競合時の「新しいページとして保存」が、
// 置き換える前のファイルをまだ使えるようにする。
export const FILE_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

// ---------- 容量の上限 ----------

export function storageLimitFor(owner: Pick<StorageOwner, "googleSub" | "verifiedEmail" | "appleSub" | "plan" | "subscriptionProvider" | "subscriptionPeriodEnd">): { tier: UsageTier; limit: number } {
  const tier = usageTier(owner);
  return { tier, limit: STORAGE_LIMITS[tier] };
}

// 使っている容量（バイト）。削除を始めたファイルは数えない。大きさの分からない古い行は 0 として数える。
export async function storageUsed(userId: string, db: Db = prisma) {
  const rows = await db.$queryRaw<{ used: bigint | number | null }[]>(Prisma.sql`
    SELECT COALESCE(SUM("size"), 0)::bigint AS used FROM ${Prisma.raw(`"${databaseSchema}"."StoredFile"`)}
    WHERE "userId" = ${userId} AND "deletingAt" IS NULL
  `);
  return Number(rows[0]?.used ?? 0);
}

// 設定の「プラン」に出す使用量。
export async function storageSummary(owner: StorageOwner) {
  const { limit } = storageLimitFor(owner);
  return { used: await storageUsed(owner.id), limit };
}

// 上限で断るときの文。アップグレードの案内は各画面が出す（サーバーの文では勧めない。未ログインにはログインを勧める）。
export function storageLimitMessage(tier: UsageTier) {
  return tier === "guest"
    ? msg("There isn't enough storage space left. Sign in for more space, or delete files you no longer need.")
    : msg("There isn't enough storage space left. Delete files you no longer need to free up space.");
}

// 413 { error, code: "storage_limit", tier, used, limit }。画面は code と tier を見て、ログインやアップグレードを勧める。
export function storageLimitResponse(error: StorageLimitError) {
  return Response.json({ error: error.message, code: STORAGE_LIMIT_CODE, tier: error.tier, used: error.used, limit: error.limit }, { status: 413 });
}

const limitError = (tier: UsageTier, used: number, limit: number) => new StorageLimitError(storageLimitMessage(tier), tier, used, limit);

async function ownerRow(owner: StorageOwner | string): Promise<StorageOwner> {
  if (typeof owner !== "string") return owner;
  const row = await prisma.user.findUnique({ where: { id: owner }, select: { id: true, googleSub: true, verifiedEmail: true, appleSub: true, plan: true, subscriptionProvider: true, subscriptionPeriodEnd: true } });
  if (!row) throw new Error("Storage owner not found.");
  return row;
}

// 空きを確かめるだけ（行は作らない）。これから受け取るバイト数が入るか。0 は「大きさがまだ分からないもの（これから作る画像）」で、
// 上限に達していなければ通す。アップロードを受け取る前や、生成を始める前に断るために使う。最後の確認は storeFile がする。
export async function assertStorageRoom(owner: StorageOwner | string, incomingBytes: number) {
  const row = await ownerRow(owner);
  const { tier, limit } = storageLimitFor(row);
  const used = await storageUsed(row.id);
  if (used + incomingBytes > limit || used >= limit) throw limitError(tier, used, limit);
}

export type StoreOptions = {
  // false は上限を確かめない（生成し終えた画像や、1 枚を置き換えるだけのプロフィール画像。費用はもう掛かっている）。
  enforce?: boolean;
  // true は同じリクエストのうちに参照を付けるファイル（チャットの添付・生成画像、プロフィール画像、AI の提案に入れるコピー）。
  // 最初から使用中として記録する（使われずに終わったら、後片付けの巡回が解放の時刻を付けて猶予のあとで消す）。
  // false（既定）はアップロードだけで、参照はあとの保存で付く（ノートのファイル・カバー）。
  held?: boolean;
};

// 空きを確かめて、ファイルの行を作る。同じ利用者の同時のアップロードは 1 つずつ数える（合わせて上限を超えないように）。
export async function reserveStoredFile(owner: StorageOwner | string, file: { path: string; kind: StoredFileKind; size: number }, { enforce = true, held = false }: StoreOptions = {}) {
  const row = await ownerRow(owner);
  const { tier, limit } = storageLimitFor(row);
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`notefable-storage:${row.id}`}))`);
    if (enforce) {
      const used = await storageUsed(row.id, tx);
      if (used + file.size > limit) throw limitError(tier, used, limit);
    }
    // アップロードだけのファイルは、まだどこからも参照されていない。参照が付けば保存の処理か後片付けが使用中に戻す。
    await tx.storedFile.create({ data: { path: file.path, userId: row.id, kind: file.kind, size: file.size, releasedAt: held ? null : new Date() } });
  });
}

// 空きを確かめて記録し、ファイルを書く。上限なら StorageLimitError。書けなかったら行を「削除中」にして（後片付けが片付ける）投げ直す。
export async function storeFile(owner: StorageOwner | string, file: { path: string; kind: StoredFileKind; buffer: Buffer; mimeType: string }, options?: StoreOptions) {
  await reserveStoredFile(owner, { path: file.path, kind: file.kind, size: file.buffer.byteLength }, options);
  let written: string;
  try {
    written = await writeStoredImageAt(file.path, file.buffer, file.mimeType);
  } catch (error) {
    const now = new Date();
    await prisma.storedFile.updateMany({ where: { path: file.path }, data: { releasedAt: now, deletingAt: now } }).catch(() => {});
    throw error;
  }
  // 転送の間にアカウント削除がファイルの掃除まで終えていたら、遅れて届いたファイルも消す。
  // 記録の確認自体に失敗したときは、削除の根拠がないので書き込み失敗の処理にも入れない。
  const row = await prisma.storedFile.findUnique({ where: { path: file.path }, select: { userId: true, deletingAt: true } });
  if (row?.userId && row.userId !== (typeof owner === "string" ? owner : owner.id)) throw new NoteValidationError(msg("File not found."), 404);
  if (!row || row.userId === null || row.deletingAt !== null) {
    try {
      await deleteStoredImage(file.path);
    } catch (error) {
      // アカウント削除で行も消えていたら、次の巡回が再試行できるよう削除中の記録を戻す。
      const now = new Date();
      await prisma.storedFile.createMany({
        data: [{ path: file.path, kind: file.kind, size: file.buffer.byteLength, userId: null, releasedAt: now, deletingAt: now }],
        skipDuplicates: true,
      });
      throw error;
    }
    throw new NoteValidationError(msg("File not found."), 404);
  }
  return written;
}

// 置いたのに使わなかったファイル（DB に保存する前に失敗した添付）や、置き換えた古いプロフィール画像を消す。
// ファイルを消してから行を消す。消せなかったものは「削除中」のまま残し、後片付けがやり直す。
export async function discardStoredFiles(paths: string[]) {
  const unique = [...new Set(paths.filter(Boolean))];
  if (!unique.length) return;
  const now = new Date();
  await prisma.storedFile.updateMany({ where: { path: { in: unique }, deletingAt: null }, data: { releasedAt: now, deletingAt: now } }).catch(() => {});
  for (const path of unique) {
    try {
      await deleteStoredImage(path);
      await prisma.storedFile.deleteMany({ where: { path } });
    } catch (error) {
      console.error("Failed to delete a stored file; the cleanup will retry", error instanceof Error ? error.message : error);
    }
  }
}

// アップロード直後に取り込みが中止・失敗した未使用の NOTE_FILE を、本人の分かつ未参照のものに限ってすぐ消す。
// どのページ・履歴・提案からも参照されず、まだ使用中へ戻されていない（releasedAt != null）行だけを削除中にする。
// claimStoredFiles と同じ利用者単位のトランザクションロックを取り、同時のページ作成・保存と競合しないようにする。
export async function discardUnreferencedNoteFiles(userId: string, paths: string[]) {
  const prefix = `${STORED_FILE_PREFIXES.NOTE_FILE}${userId}/`;
  const unique = [...new Set(paths.filter((path) => path.startsWith(prefix)))];
  if (!unique.length) return 0;
  const now = new Date();
  const toDelete = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`notefable-note-files:${userId}`}))`);
    const rows = await tx.storedFile.findMany({
      where: { path: { in: unique }, userId, kind: "NOTE_FILE", releasedAt: { not: null }, deletingAt: null },
      select: { path: true, userId: true, kind: true },
    });
    if (!rows.length) return [];
    const used = await referencedPaths(rows, tx);
    const unused = rows.filter((row) => !used.has(row.path)).map((row) => row.path);
    if (!unused.length) return [];
    const marked = await tx.storedFile.updateManyAndReturn({
      where: { path: { in: unused }, userId, kind: "NOTE_FILE", releasedAt: { not: null }, deletingAt: null },
      data: { deletingAt: now },
      select: { path: true },
    });
    return marked.map((row) => row.path);
  });
  let deleted = 0;
  for (const path of toDelete) {
    try {
      await deleteStoredImage(path);
      await prisma.storedFile.deleteMany({ where: { path, userId, deletingAt: { not: null } } });
      deleted += 1;
    } catch (error) {
      console.error("Failed to delete an unreferenced note file; the cleanup will retry", error instanceof Error ? error.message : error);
    }
  }
  return deleted;
}

// ---------- 参照を付けるとき ----------

// ページのカバー・アイコンを保存する処理の中で呼ぶ（同じトランザクション）。行を「使用中」に戻す。
// 後片付けがすでに削除を始めていた（または行がない）なら false（呼び出し側が保存を断り、消える画像を参照させない）。
export async function claimStoredFile(tx: Db, path: string, userId: string) {
  const claimed = await tx.storedFile.updateMany({ where: { path, userId, deletingAt: null }, data: { releasedAt: null } });
  return claimed.count > 0;
}

type ReleasedFile = { path: string; deletingAt: Date | null };

// 巡回は利用者ロックを取らない。読んだ後に削除中になった行や、行ごと消えたファイルも保存させない。
// すでに巡回が使用中に戻していたら、その行も更新して数える。
async function claimReleasedFiles(tx: Db, rows: ReleasedFile[], userId: string) {
  if (!rows.length) return;
  if (rows.some((row) => row.deletingAt !== null)) throw new NoteValidationError(msg("Stored image not found."), 400);
  const claimed = await tx.storedFile.updateMany({
    where: { path: { in: rows.map((row) => row.path) }, userId, kind: "NOTE_FILE", deletingAt: null },
    data: { releasedAt: null },
  });
  if (claimed.count !== rows.length) throw new NoteValidationError(msg("Stored image not found."), 400);
}

// 記録のないファイルを新しく参照するときだけ実在を確認し、棚卸しと同様に登録する。
// 既存のページに残る参照は、そのファイルがなくてもほかの箇所の編集を妨げない。
type ExistingFiles = () => Promise<string[]>;

async function adoptNoteFiles(tx: Db, missing: string[], userId: string, existingFiles?: ExistingFiles) {
  const existing = new Set(await existingFiles?.());
  const paths = missing.filter((path) => !existing.has(path));
  if (!paths.length) return;
  if (paths.some((path) => noteFileKeyParts(path)?.ownerId !== userId)) throw new NoteValidationError(msg("Stored image not found."), 400);
  const rows: Prisma.StoredFileCreateManyInput[] = [];
  for (let start = 0; start < paths.length; start += 4) {
    const files = await Promise.all(paths.slice(start, start + 4).map((path) => storedFileMetadata(path)));
    for (const file of files) {
      if (!file) throw new NoteValidationError(msg("Stored image not found."), 400);
      rows.push({ path: file.path, userId, kind: "NOTE_FILE", size: file.size, createdAt: file.uploadedAt });
    }
  }
  const added = await tx.storedFile.createMany({ data: rows, skipDuplicates: true });
  // 同時に棚卸しが先に登録した行も、削除中でないと確認して確保する。
  if (added.count !== rows.length) await claimReleasedFiles(tx, paths.map((path) => ({ path, deletingAt: null })), userId);
}

// 登録済みのファイルは DB の一括照会だけ。使用中の行は書き直さない。
export async function claimStoredFiles(tx: Db, paths: string[], userId: string, existingFiles?: ExistingFiles) {
  const unique = [...new Set(paths)];
  if (!unique.length) return;
  await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`notefable-note-files:${userId}`}))`);
  const rows = await tx.storedFile.findMany({
    where: { path: { in: unique }, userId, kind: "NOTE_FILE" },
    select: { path: true, releasedAt: true, deletingAt: true },
  });
  await claimReleasedFiles(tx, rows.filter((row) => row.releasedAt !== null || row.deletingAt !== null), userId);
  if (rows.length !== unique.length) {
    const known = new Set(rows.map((row) => row.path));
    await adoptNoteFiles(tx, unique.filter((path) => !known.has(path)), userId, existingFiles);
  }
}

// 保存するノートの本文に入っている自分のファイルを、同じトランザクションで「使用中」に戻す（後片付けに消させない）。
// assertNoteFilesOwner を通したあとで呼ぶ。
export async function claimNoteFiles(tx: Db, blocks: unknown, userId: string, existingFiles?: ExistingFiles) {
  await claimStoredFiles(tx, noteFilePaths(blocks), userId, existingFiles);
}

// ホワイトボード・スライドの本体（NoteCanvas.data）が参照するファイルを、DB の中で取り出して使用中に戻す（最大 2 MB の本体をアプリに読み込まない）。
// 複製のように本体を DB の中で写すときに、写す前に呼ぶ（保存・作成・復元は validateCanvasData が集めたパスを claimStoredFiles に渡す）。
// 行を書き換えるので、写している間に元のページからファイルが外されても、後片付けの「削除中」への切り替えはこの複製の確定を待つ。
export async function claimCanvasFiles(tx: Db, noteIds: string[], userId: string) {
  if (!noteIds.length) return;
  const rows = await tx.$queryRaw<ReleasedFile[]>(Prisma.sql`
    SELECT f."path", f."deletingAt" FROM ${table("StoredFile")} f
    WHERE f."userId" = ${userId} AND f."kind" = 'NOTE_FILE' AND (f."releasedAt" IS NOT NULL OR f."deletingAt" IS NOT NULL)
      AND lower(substring(f."path" from ${NOTE_FILE_ID_SQL})) IN (
        SELECT ${noteFileIdSql()} FROM ${table("NoteCanvas")} c
        JOIN ${table("NotePage")} p ON p."id" = c."noteId" AND p."userId" = ${userId}
        CROSS JOIN LATERAL regexp_matches(c."data"::text, ${NOTE_FILE_REFERENCE}, 'gi') AS m
        WHERE c."noteId" IN (${Prisma.join(noteIds)}) AND p."deletedAt" IS NULL
      )`);
  await claimReleasedFiles(tx, rows, userId);
}

// ---------- 参照の確認 ----------

type Candidate = { path: string; userId: string | null; kind: StoredFileKind };

const table = (name: string) => Prisma.raw(`"${databaseSchema}"."${name}"`);

// ノートのファイルの URL（/api/pages/files?key=note-files%2F<利用者>%2F<UUID>.<拡張子>）に入る UUID。
// URLSearchParams は区切りだけでなく、キーのどの文字も % エンコードされた状態で受け取る。
// 保存済みの本文・履歴・提案にもそのまま残るので、読み取りと同じく混在も許す。
const noteFileFolder = [..."note-files"].map((char) => `(?:${char}|%${char.charCodeAt(0).toString(16)})`).join("");
export const NOTE_FILE_REFERENCE = `${noteFileFolder}(?:%2F|/)(?:[a-z0-9]|%[367][0-9a-f]){1,64}(?:%2F|/)((?:[0-9a-f-]|%3[0-9]|%6[1-6]|%2d){36})`;
const NOTE_FILE_ID = /^note-files\/[a-z0-9]{1,64}\/([0-9a-f-]{36})\./;
// 同じ取り出しを SQL の substring(... from ...) で使う形（括弧の中が返る）。
const NOTE_FILE_ID_SQL = "^note-files/[a-z0-9]{1,64}/([0-9a-f-]{36})\\.";

// regexp_matches の第 1 キャプチャ。UUID 自体に % があるときだけ、許された文字を元に戻す。
function noteFileIdSql() {
  let decoded = Prisma.sql`regexp_replace(lower(m[1]), '%3([0-9])', '\\1', 'g')`;
  for (const char of "abcdef-") {
    decoded = Prisma.sql`replace(${decoded}, ${`%${char.charCodeAt(0).toString(16)}`}, ${char})`;
  }
  return Prisma.sql`CASE WHEN strpos(m[1], '%') > 0 THEN ${decoded} ELSE lower(m[1]) END`;
}

// ノートのファイルを参照しうる場所（持ち主の行だけを見る。ゴミ箱のノートと編集履歴も、復元で戻るので参照に数える）。
// 白板やスライドなど、別の表にファイルの URL を持つ内容を足したら、ここにその表を足す。
export const NOTE_FILE_SOURCES: ((userId: string) => Prisma.Sql)[] = [
  (userId) => Prisma.sql`SELECT "blocks"::text AS body FROM ${table("NotePage")} WHERE "userId" = ${userId}`,
  (userId) => Prisma.sql`SELECT "blocks"::text AS body FROM ${table("NoteRevision")} WHERE "userId" = ${userId}`,
  // ホワイトボード・スライドの本体（NoteCanvas は userId を持たないので、ページで持ち主を見る）と、その編集履歴の本体。
  (userId) => Prisma.sql`SELECT c."data"::text AS body FROM ${table("NoteCanvas")} c JOIN ${table("NotePage")} p ON p."id" = c."noteId" WHERE p."userId" = ${userId}`,
  (userId) => Prisma.sql`SELECT "data"::text AS body FROM ${table("NoteRevision")} WHERE "userId" = ${userId} AND "data" IS NOT NULL`,
  // 適用を待っている AI の提案（チャットの画像をノート用にコピーしたもの）。適用・破棄したものは数えない。
  (userId) => Prisma.sql`SELECT "payload"::text AS body FROM ${table("NoteProposal")} WHERE "userId" = ${userId} AND "status" = 'PENDING'`,
];

async function noteFileReferences(candidates: Candidate[], db: Db = prisma) {
  const found = new Set<string>();
  const byUser = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    if (!candidate.userId) continue;
    byUser.set(candidate.userId, [...(byUser.get(candidate.userId) ?? []), candidate]);
  }
  for (const [userId, files] of byUser) {
    const sources = Prisma.join(NOTE_FILE_SOURCES.map((source) => source(userId)), " UNION ALL ");
    const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
      SELECT DISTINCT ${noteFileIdSql()} AS id FROM (
        SELECT regexp_matches(s.body, ${NOTE_FILE_REFERENCE}, 'gi') AS m FROM (${sources}) s
      ) found
    `);
    const ids = new Set(rows.map((row) => row.id));
    for (const file of files) {
      const id = NOTE_FILE_ID.exec(file.path)?.[1];
      if (id && ids.has(id.toLowerCase())) found.add(file.path);
    }
  }
  return found;
}

async function coverReferences(candidates: Candidate[], db: Db = prisma) {
  // ページのアイコンにも同じ形の画像を使う。編集履歴のアイコンも、復元で使えるよう参照として数える。
  const keys = candidates.map((candidate) => `upload:${candidate.path}`);
  const [pages, revisions] = await Promise.all([
    db.notePage.findMany({ where: { OR: [{ cover: { in: keys } }, { icon: { in: keys } }] }, select: { cover: true, icon: true } }),
    db.noteRevision.findMany({ where: { icon: { in: keys } }, select: { icon: true } }),
  ]);
  const found = new Set<string>();
  for (const value of [...pages.flatMap((page) => [page.cover, page.icon]), ...revisions.map((revision) => revision.icon)]) {
    if (value && keys.includes(value)) found.add(value.slice("upload:".length));
  }
  return found;
}

async function chatImageReferences(candidates: Candidate[], db: Db = prisma) {
  // 版の切り替えで戻せる（表示していない）発言の添付も参照に数える。会話を消すと添付の行が消える。
  const rows = await db.attachment.findMany({
    where: { imageStoragePath: { in: candidates.map((candidate) => candidate.path) } },
    select: { imageStoragePath: true }, distinct: ["imageStoragePath"],
  });
  return new Set(rows.map((row) => row.imageStoragePath).filter((path): path is string => Boolean(path)));
}

// チャットの画像のうち、どの添付の行からも指されていないもの。発言を保存できなかった・取り消した送信の画像を消す前に確かめる
// （保存の確定だけが伝わらなかったときは、保存された発言の添付が指している）。
export async function unreferencedChatImages(paths: readonly string[], db: Db = prisma) {
  if (!paths.length) return [];
  const used = await chatImageReferences(paths.map((path) => ({ path, userId: null, kind: "CHAT_IMAGE" as const })), db);
  return paths.filter((path) => !used.has(path));
}

function userColumnReferences(column: "avatarImage" | "appIconImage") {
  return async (candidates: Candidate[], db: Db = prisma) => {
    const ids = [...new Set(candidates.map((candidate) => candidate.userId).filter((id): id is string => Boolean(id)))];
    if (!ids.length) return new Set<string>();
    const rows = await db.user.findMany({ where: { id: { in: ids } }, select: { avatarImage: true, appIconImage: true } });
    return new Set(rows.map((row) => row[column]).filter((path): path is string => Boolean(path)));
  };
}

// AI の提案の縮小画像。状態（待確認・適用・破棄・元に戻した）によらず、提案が残っている間はカードに出るので使用中。
// 提案は会話・アカウントと一緒に消える。そのあとは参照が無くなり、猶予のあとで消える。
async function proposalImageReferences(candidates: Candidate[], db: Db = prisma) {
  const found = new Set<string>();
  const byUser = new Map<string, string[]>();
  for (const candidate of candidates) {
    if (candidate.userId) byUser.set(candidate.userId, [...(byUser.get(candidate.userId) ?? []), candidate.path]);
  }
  for (const [userId, paths] of byUser) {
    // 提案の images の path だけを、持ち主ごとに 1 回で取り出す（本文全体を文字列にして探さない）。
    const rows = await db.$queryRaw<{ path: string }[]>(Prisma.sql`
      SELECT DISTINCT e->>'path' AS "path"
      FROM ${table("NoteProposal")} p
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(p."payload" -> 'images') = 'array' THEN p."payload" -> 'images' ELSE '[]'::jsonb END) AS e
      WHERE p."userId" = ${userId} AND e->>'path' = ANY(${paths}::text[])`);
    for (const row of rows) found.add(row.path);
  }
  return found;
}

async function projectFileReferences(candidates: Candidate[], db: Db = prisma) {
  const rows = await db.chatProjectFile.findMany({
    where: { storagePath: { in: candidates.map((candidate) => candidate.path) } },
    select: { storagePath: true },
    distinct: ["storagePath"],
  });
  return new Set(rows.map((row) => row.storagePath).filter((path): path is string => Boolean(path)));
}

const REFERENCE_CHECKS: Record<StoredFileKind, (candidates: Candidate[], db: Db) => Promise<Set<string>>> = {
  NOTE_FILE: noteFileReferences,
  NOTE_COVER: coverReferences,
  CHAT_IMAGE: chatImageReferences,
  AVATAR: userColumnReferences("avatarImage"),
  APP_ICON: userColumnReferences("appIconImage"),
  PROPOSAL_IMAGE: proposalImageReferences,
  PROJECT_FILE: projectFileReferences,
};

// 候補のうち、どこかから参照されているもののパス。持ち主のいない（アカウントを消した）ファイルは参照なし。
export async function referencedPaths(candidates: Candidate[], db: Db = prisma) {
  const found = new Set<string>();
  for (const kind of KINDS) {
    const group = candidates.filter((candidate) => candidate.kind === kind && candidate.userId);
    if (!group.length) continue;
    const paths = new Set(group.map((candidate) => candidate.path));
    for (const path of await REFERENCE_CHECKS[kind](group, db)) {
      if (paths.has(path)) found.add(path);
    }
  }
  return found;
}

// ---------- 後片付け ----------

const SCAN_PAGE = 500;
const SCAN_PAGES = 4;
const CLEANUP_LIMIT = 200;
// ノートのファイルは持ち主ごとにノート・履歴の全文を調べるので、1 回にまとめて調べる持ち主の数を抑える（残りは次の巡回）。
export const NOTE_FILE_OWNERS_PER_BATCH = 20;

// 候補から、ノートのファイルの持ち主が NOTE_FILE_OWNERS_PER_BATCH 人に収まる分だけを残す（ほかの種類は全部残す）。
export function limitNoteFileOwners<T extends Candidate>(rows: T[]) {
  const owners = new Set<string>();
  return rows.filter((row) => {
    // 提案の縮小画像も、持ち主ごとに提案の表を読むので同じく数を抑える。
    if ((row.kind !== "NOTE_FILE" && row.kind !== "PROPOSAL_IMAGE") || !row.userId || owners.has(row.userId)) return true;
    if (owners.size >= NOTE_FILE_OWNERS_PER_BATCH) return false;
    owners.add(row.userId);
    return true;
  });
}

// どこからも参照されなくなったファイルを消す。ページの保存と同じ行を取り合って決めるので、消えるファイルを参照するページは残らない。
// 1. 使用中の行を、確かめたのが古い順に巡回し、参照がなければ解放の時刻を記録する（猶予はここから数える）。
//    記録したあとにもう一度確かめ、同時に付いた参照があれば使用中に戻す。
// 2. 猶予を過ぎても参照がないものを「削除中」にする。保存（claim）が先なら条件が外れて消さず、こちらが先なら保存の確保が失敗する。
// 3. 削除中のファイルを消し、消せたら行を消す。失敗したものは次の実行でやり直す。
// deadline を過ぎたら、その段階で区切る（続きは次の実行）。
export async function collectUnusedFiles(now = Date.now(), deadline = Number.POSITIVE_INFINITY) {
  const nowDate = new Date(now);
  const select = { path: true, userId: true, kind: true } as const;

  // 持ち主がいない（アカウントを消した）ファイルは猶予なしで消す。アカウントの削除が消し損ねた分もここで拾う。
  await prisma.storedFile.updateMany({ where: { userId: null, deletingAt: null }, data: { releasedAt: nowDate, deletingAt: nowDate } });

  let released = 0;
  for (let page = 0; page < SCAN_PAGES && Date.now() < deadline; page += 1) {
    const page_ = await prisma.storedFile.findMany({
      where: { releasedAt: null, deletingAt: null, OR: [{ checkedAt: null }, { checkedAt: { lt: nowDate } }] },
      select, orderBy: [{ checkedAt: { sort: "asc", nulls: "first" } }, { path: "asc" }], take: SCAN_PAGE,
    });
    if (!page_.length) break;
    // 確かめなかった行は確認時刻を付けないので、次の巡回の先頭に残る。
    const held = limitNoteFileOwners(page_);
    await prisma.storedFile.updateMany({ where: { path: { in: held.map((file) => file.path) } }, data: { checkedAt: nowDate } });
    const referenced = await referencedPaths(held);
    const unused = held.filter((file) => !referenced.has(file.path));
    if (unused.length) {
      const marked = await prisma.storedFile.updateMany({ where: { path: { in: unused.map((file) => file.path) }, releasedAt: null, deletingAt: null }, data: { releasedAt: nowDate } });
      const reclaimed = [...await referencedPaths(unused)];
      if (reclaimed.length) await prisma.storedFile.updateMany({ where: { path: { in: reclaimed }, deletingAt: null }, data: { releasedAt: null } });
      released += Math.max(0, marked.count - reclaimed.length);
    }
    if (page_.length < SCAN_PAGE || held.length < page_.length) break;
  }

  const cutoff = new Date(now - FILE_GRACE_MS);
  let started = 0;
  if (Date.now() < deadline) {
    const expired = limitNoteFileOwners(await prisma.storedFile.findMany({
      where: { releasedAt: { lt: cutoff }, deletingAt: null }, select, orderBy: { releasedAt: "asc" }, take: CLEANUP_LIMIT,
    }));
    const stillUsed = await referencedPaths(expired);
    for (const { path } of expired) {
      if (stillUsed.has(path)) {
        await prisma.storedFile.updateMany({ where: { path, deletingAt: null }, data: { releasedAt: null } });
        continue;
      }
      started += (await prisma.storedFile.updateMany({ where: { path, releasedAt: { lt: cutoff }, deletingAt: null }, data: { deletingAt: nowDate } })).count;
    }
  }

  let deleted = 0;
  if (Date.now() < deadline) {
    const deleting = await prisma.storedFile.findMany({ where: { deletingAt: { not: null } }, select: { path: true }, orderBy: { deletingAt: "asc" }, take: CLEANUP_LIMIT });
    for (const { path } of deleting) {
      if (Date.now() >= deadline) break;
      try {
        await deleteStoredImage(path);
        await prisma.storedFile.deleteMany({ where: { path, deletingAt: { not: null } } });
        deleted += 1;
      } catch (error) {
        console.error("Failed to delete a stored file", error instanceof Error ? error.message : error);
      }
    }
  }
  return { released, started, deleted };
}

// ---------- 棚卸し ----------

// この表より前から置き場にある（記録のない）ファイルを記録に加え、大きさの分からない行に大きさを補う。
// 持ち主がこの DB で分かるものだけを加える（利用者のフォルダならその利用者がいる、チャットの画像ならこの DB の添付が指している）。
// 別の環境が同じ置き場に置いたファイルには触れない。加えたファイルは使用中・未確認として記録し、次の巡回で参照を確かめる
// （参照がなければそこから猶予を数え始めるので、使われているファイルが猶予なしで消えることはない）。
export type InventoryState = { index: number; cursor?: string; finishedAt?: string };

async function ownersOf(kind: StoredFileKind, files: StoredFileListing[]) {
  const owners = new Map<string, string>();
  if (USER_FOLDER_KINDS.has(kind)) {
    const prefix = STORED_FILE_PREFIXES[kind];
    const idOf = (path: string) => /^([a-z0-9]{1,64})\//.exec(path.slice(prefix.length))?.[1];
    const ids = [...new Set(files.map((file) => idOf(file.path)).filter((id): id is string => Boolean(id)))];
    const users = new Set((await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((user) => user.id));
    for (const file of files) {
      const id = idOf(file.path);
      if (id && users.has(id)) owners.set(file.path, id);
    }
    return owners;
  }
  const rows = await prisma.attachment.findMany({
    where: { imageStoragePath: { in: files.map((file) => file.path) } },
    select: { imageStoragePath: true, message: { select: { session: { select: { userId: true } } } } },
  });
  for (const row of rows) if (row.imageStoragePath) owners.set(row.imageStoragePath, row.message.session.userId);
  return owners;
}

async function adoptListedFiles(kind: StoredFileKind, files: StoredFileListing[], deadline: number) {
  if (!files.length) return true;
  const existing = await prisma.storedFile.findMany({ where: { path: { in: files.map((file) => file.path) } }, select: { path: true, size: true } });
  const known = new Map(existing.map((row) => [row.path, row.size]));
  for (const file of files) {
    if (known.has(file.path) && known.get(file.path) === null) {
      await prisma.storedFile.updateMany({ where: { path: file.path, size: null }, data: { size: file.size } });
    }
  }
  const missing = files.filter((file) => !known.has(file.path));
  if (!missing.length) return true;
  const owners = await ownersOf(kind, missing);
  const candidates = missing.filter((file) => owners.has(file.path));
  // 一覧を取った直後に破棄されたファイルを登録し直さない。時間切れなら同じページから続ける。
  for (let start = 0; start < candidates.length; start += 8) {
    if (Date.now() >= deadline) return false;
    const checked = await Promise.all(candidates.slice(start, start + 8).map((file) => storedFileMetadata(file.path)));
    const rows = checked.flatMap((file) => file ? [{
      path: file.path, userId: owners.get(file.path)!, kind, size: file.size, releasedAt: null, checkedAt: null, createdAt: file.uploadedAt,
    }] : []);
    if (rows.length) await prisma.storedFile.createMany({ data: rows, skipDuplicates: true });
  }
  return true;
}

// 種類のフォルダを 1 ページ（最大 1,000 件）ずつ見ていく。deadline を過ぎたら、どこまで見たかを返して次の実行で続ける。
// onProgress は 1 ページ終わるごとに、そこまでの位置を受け取る（途中で止まっても、次の実行がそこから続けられるよう保存する）。
export async function inventoryStoredFiles(
  state: InventoryState | null | undefined, deadline: number, now = new Date(), onProgress?: (state: InventoryState) => Promise<void>,
): Promise<InventoryState> {
  let index = state?.index ?? 0;
  let cursor = state?.cursor;
  while (index < KINDS.length && Date.now() < deadline) {
    const kind = KINDS[index];
    const page = await listStoredFiles(STORED_FILE_PREFIXES[kind], cursor);
    if (!await adoptListedFiles(kind, page.files, deadline)) break;
    cursor = page.cursor;
    if (!cursor) index += 1;
    if (index < KINDS.length) await onProgress?.({ index, cursor });
  }
  return index >= KINDS.length ? { index: 0, finishedAt: now.toISOString() } : { index, cursor };
}

// ---------- 置き去りの一時ファイル ----------

// チャットの添付は chat-uploads/<利用者>/ に直接送られ、送信のときに読んで消す。送信されなかったものは、
// 受け付けの期限（1 時間）を十分に過ぎた 2 時間後に消す（その利用者の次のアップロードでも消している）。
export const STALE_CHAT_UPLOAD_MS = 2 * 60 * 60 * 1000;

async function reapStaleChatUploads(now: number, deadline: number) {
  let cursor: string | undefined;
  let removed = 0;
  for (let page = 0; page < 3 && Date.now() < deadline; page += 1) {
    const result = await listStoredFiles("chat-uploads/", cursor);
    for (const file of result.files) {
      if (Date.now() >= deadline) return removed;
      if (file.uploadedAt.getTime() >= now - STALE_CHAT_UPLOAD_MS) continue;
      await deleteStoredImage(file.path).then(() => { removed += 1; }, () => {});
    }
    cursor = result.cursor;
    if (!cursor) break;
  }
  return removed;
}

// ---------- 定期の後片付け ----------

const JOB = "storage";
// 前の実行から次の実行まで空ける時間と、1 回の実行の持ち時間（リクエストの後で動くので短く区切る）。
const RUN_EVERY_MS = 6 * 60 * 60 * 1000;
const INVENTORY_EVERY_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_MS = 10 * 60 * 1000;
const BUDGET_MS = 20_000;

type JobState = { inventory?: InventoryState };

// cron の代わりに、アップロードなどのリクエストの後（after）で呼ぶ。前の実行から RUN_EVERY_MS 経つまでは何もしない。
// 同時に 1 つだけ動く（MaintenanceJob の行で順番を取る）。ローカル開発が本番と同じファイル置き場を使っているときは動かない
// （ローカルの DB に無いファイルを、使われていないと見なして消さないように）。
export async function runStorageMaintenance(now = Date.now()) {
  if (sharesForeignStorage()) return null;
  const nowDate = new Date(now);
  await prisma.maintenanceJob.createMany({ data: [{ name: JOB, runAfter: nowDate }], skipDuplicates: true });
  const acquired = await prisma.maintenanceJob.updateMany({
    where: { name: JOB, runAfter: { lte: nowDate }, OR: [{ lockedUntil: null }, { lockedUntil: { lt: nowDate } }] },
    data: { lockedUntil: new Date(now + LOCK_MS) },
  });
  if (!acquired.count) return null;
  const job = await prisma.maintenanceJob.findUnique({ where: { name: JOB }, select: { state: true } });
  const state: JobState = job?.state && typeof job.state === "object" && !Array.isArray(job.state) ? job.state as JobState : {};
  const deadline = Date.now() + BUDGET_MS;
  // 段階ごとに失敗を閉じ込める（一覧の取得が続けて失敗しても、使われなくなったファイルの回収は止めない）。
  const attempt = async <T>(label: string, step: () => Promise<T>) => {
    try {
      return await step();
    } catch (error) {
      console.error(`Storage maintenance: ${label} failed`, error instanceof Error ? error.message : error);
      return null;
    }
  };
  const saveProgress = async (inventory: InventoryState) => {
    await prisma.maintenanceJob.update({ where: { name: JOB }, data: { state: { ...state, inventory } as Prisma.InputJsonValue } });
  };
  try {
    const reaped = await attempt("reaping temporary uploads", () => reapStaleChatUploads(now, deadline));
    const finished = state.inventory?.finishedAt ? Date.parse(state.inventory.finishedAt) : Number.NaN;
    if (!(now - finished < INVENTORY_EVERY_MS)) {
      const inventory = await attempt("inventory", () => inventoryStoredFiles(state.inventory, deadline, nowDate, async (progress) => {
        state.inventory = progress;
        await saveProgress(progress);
      }));
      if (inventory) state.inventory = inventory;
    }
    const collected = await attempt("collection", () => collectUnusedFiles(now, deadline));
    return { reaped: reaped ?? 0, released: 0, started: 0, deleted: 0, ...collected };
  } finally {
    await prisma.maintenanceJob.update({
      where: { name: JOB },
      data: { lockedUntil: null, runAfter: new Date(now + RUN_EVERY_MS), state: state as Prisma.InputJsonValue },
    }).catch((error: unknown) => console.error("Failed to record storage maintenance", error instanceof Error ? error.message : error));
  }
}

// 応答を返したあとで後片付けを試す（ほとんどの呼び出しは「まだ時間ではない」ですぐ終わる）。失敗はログだけ。
export function scheduleStorageMaintenance() {
  try {
    after(() => runStorageMaintenance().catch((error: unknown) => console.error("Storage maintenance failed", error instanceof Error ? error.message : error)));
  } catch {
    // リクエストの外（テストなど）では何もしない。
  }
}
