import { Prisma, type NotePage } from "@/generated/prisma/client";
import { NoteValidationError } from "@/lib/note-document";
import { databaseSchema, prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

// サブページ・お気に入り・ページ設定のサーバー側の処理。
// 位置・親・プロジェクト・お気に入り・設定はメタデータなので、本文の版（version）も updatedAt も変えない（並べ替えと同じく生の SQL で書く）。

type Tx = Prisma.TransactionClient;

// 一覧（GET /api/pages）と、一覧へ 1 件足す応答が読む項目。旧列 groupId は読まず、projectId から groupId / projectId を組み立てる。
export const PAGE_SUMMARY_SELECT = {
  id: true, kind: true, position: true, title: true, icon: true, cover: true, coverPosition: true, version: true, projectId: true, parentId: true, favoritedAt: true,
  fullWidth: true, smallText: true, font: true, locked: true, shareEnabled: true, shareExpiresAt: true, aiUpdatedAt: true, createdAt: true, updatedAt: true,
} satisfies Prisma.NotePageSelect;

// ページ 1 件の全スカラー列（旧列 groupId だけは読まない）。スキーマに列を足したらコンパイル時に検知する。
export const PAGE_FULL_SELECT = {
  id: true,
  userId: true,
  title: true,
  position: true,
  kind: true,
  icon: true,
  cover: true,
  coverPosition: true,
  blocks: true,
  version: true,
  projectId: true,
  deletedAt: true,
  parentId: true,
  favoritedAt: true,
  fullWidth: true,
  smallText: true,
  font: true,
  locked: true,
  shareToken: true,
  shareEnabled: true,
  shareIncludeSubpages: true,
  shareExpiresAt: true,
  shareExcludeFromParent: true,
  aiUpdatedAt: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Record<Exclude<keyof NotePage, "groupId">, true>;

// DB 行の projectId を互換フィールド groupId にも写す。旧列 groupId は読まない。
export function serializePageRow<T extends Record<string, unknown>>(row: T): T & { groupId: string | null; projectId: string | null } {
  if ("projectId" in row) {
    const projectId = (row.projectId as string | null | undefined) ?? null;
    return { ...row, groupId: projectId, projectId };
  }
  return row as T & { groupId: string | null; projectId: string | null };
}

// フル行やリプレイ行から一覧用の要約（blocks / deletedAt なし）を組み立て、groupId と projectId をそろえる。
export function pickPageSummary<T extends Record<string, unknown>>(page: T) {
  const picked = Object.fromEntries(
    Object.keys(PAGE_SUMMARY_SELECT)
      .filter((key) => key in page)
      .map((key) => [key, page[key]]),
  );
  if ("projectId" in page) {
    const projectId = (page.projectId as string | null | undefined) ?? null;
    return { ...picked, groupId: projectId, projectId };
  }
  if ("groupId" in page) {
    const groupId = (page.groupId as string | null | undefined) ?? null;
    return { ...picked, groupId, projectId: groupId };
  }
  return picked;
}

export const PAGE_FONTS = ["default", "serif", "mono"] as const;

const table = () => Prisma.raw(`"${databaseSchema}"."NotePage"`);

// 自分の、ゴミ箱に入っていないページの子孫（自分は含めない）。live: false ならゴミ箱の子孫も含める。
export async function descendantIds(tx: Tx, userId: string, rootId: string, { live = true }: { live?: boolean } = {}): Promise<string[]> {
  const liveFilter = live ? Prisma.sql`AND c."deletedAt" IS NULL` : Prisma.empty;
  const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
    WITH RECURSIVE tree AS (
      SELECT c."id" FROM ${table()} c WHERE c."parentId" = ${rootId} AND c."userId" = ${userId} ${liveFilter}
      UNION
      SELECT c."id" FROM ${table()} c JOIN tree ON c."parentId" = tree."id" WHERE c."userId" = ${userId} ${liveFilter}
    )
    SELECT "id" FROM tree`);
  return rows.map((row) => row.id).filter((id) => id !== rootId);
}

// 並べ替え・移動・作成・複製で、同じ利用者の一覧の操作を順番に行う（並べ替えの API と同じ鍵）。
export async function lockNoteOrder(tx: Tx, userId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`note-order:${userId}`}))`;
}

// 親として使えるか確かめ、その親のプロジェクトを返す。自分自身・自分の子孫は親にできない（輪になる）。
export async function resolveParent(tx: Tx, userId: string, pageId: string | null, parentId: string) {
  if (pageId && parentId === pageId) throw new NoteValidationError(msg("A page cannot be moved into itself."));
  const parent = await tx.notePage.findFirst({ where: { id: parentId, userId, deletedAt: null }, select: { id: true, projectId: true } });
  if (!parent) throw new NoteValidationError(msg("Page not found."), 404);
  if (pageId && (await descendantIds(tx, userId, pageId)).includes(parentId)) throw new NoteValidationError(msg("A page cannot be moved into its own sub-page."));
  return parent;
}

// ページとその子孫のプロジェクトをそろえる（子は最上位の祖先と同じプロジェクトに属する）。
// プロジェクトへ入れたページに、同じプロジェクトへの手動参照（ChatProjectNote）が残っていれば重複なので外す。
export async function setSubtreeGroup(tx: Tx, userId: string, pageId: string, projectId: string | null) {
  const ids = [pageId, ...await descendantIds(tx, userId, pageId)];
  await tx.$executeRaw(Prisma.sql`UPDATE ${table()} SET "projectId" = ${projectId} WHERE "id" = ANY(${ids}::text[]) AND "userId" = ${userId}`);
  if (projectId !== null && typeof tx.chatProjectNote?.deleteMany === "function") {
    await tx.chatProjectNote.deleteMany({ where: { projectId, noteId: { in: ids } } });
  }
  return ids;
}

// メタデータだけを書く（版と updatedAt は変えない）。
export async function setPageMeta(tx: Tx, userId: string, pageId: string, data: { parentId?: string | null; favoritedAt?: Date | null; fullWidth?: boolean; smallText?: boolean; font?: string; locked?: boolean }) {
  const sets = Object.entries(data).filter(([, value]) => value !== undefined).map(([key, value]) => Prisma.sql`${Prisma.raw(`"${key}"`)} = ${value}`);
  if (!sets.length) return 0;
  return tx.$executeRaw(Prisma.sql`UPDATE ${table()} SET ${Prisma.join(sets, ", ")} WHERE "id" = ${pageId} AND "userId" = ${userId} AND "deletedAt" IS NULL`);
}

// 一覧全体の並びを書き直す（生の SQL：版と updatedAt を変えない）。
export async function writeOrder(tx: Tx, userId: string, ids: string[]) {
  await tx.$executeRaw(Prisma.sql`UPDATE ${table()} AS t SET "position" = ordering.pos FROM unnest(${ids}::text[]) WITH ORDINALITY AS ordering(id,pos) WHERE t."id" = ordering.id AND t."userId" = ${userId}`);
}

export async function liveOrderIds(tx: Tx, userId: string) {
  const rows = await tx.notePage.findMany({ where: { userId, deletedAt: null }, orderBy: [{ position: "asc" }, { createdAt: "desc" }, { id: "desc" }], select: { id: true } });
  return rows.map((row) => row.id);
}

export async function pageSummary(userId: string, pageId: string) {
  const row = await prisma.notePage.findFirst({ where: { id: pageId, userId, deletedAt: null }, select: PAGE_SUMMARY_SELECT });
  return row ? serializePageRow(row) : null;
}
