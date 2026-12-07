import { Prisma } from "@/generated/prisma/client";
import { isCanvasKind, type PageKind } from "@/lib/page-kinds";
import { databaseSchema, prisma } from "@/lib/prisma";
import type { NoteRevisionDetail, NoteRevisionReason, NoteRevisionSummary } from "@/types/notes";

// ノートの編集履歴。保存のたびではなく、編集の合間に一定間隔で「変更される直前の状態」を残し、AI の編集案の適用と履歴からの復元でも直前の状態を残す。
// 1 ノートに残す件数には上限があり、古いものから消える。自動保存の履歴が AI 編集・復元の直前の履歴を押し出さないよう、上限は別々に持つ。
// ホワイトボード・スライドは 1 件が大きい（最大 2 MB）ので、残す件数を少なくし、自動保存の間隔も長くする。

export const MAX_AUTO_REVISIONS_PER_NOTE = 30;
export const MAX_MARKED_REVISIONS_PER_NOTE = 20;
export const MAX_REVISIONS_PER_NOTE = MAX_AUTO_REVISIONS_PER_NOTE + MAX_MARKED_REVISIONS_PER_NOTE;
export const AUTO_REVISION_INTERVAL_MS = 10 * 60 * 1000;
// ホワイトボード・スライドの履歴：自動保存 5 件 + AI 編集・復元の直前 5 件、自動保存は 30 分おき。
export const MAX_AUTO_REVISIONS_PER_CANVAS = 5;
export const MAX_MARKED_REVISIONS_PER_CANVAS = 5;
export const CANVAS_AUTO_REVISION_INTERVAL_MS = 30 * 60 * 1000;
// 自動保存の履歴は、件数が少なくても 90 日で消す（古い版を何年も抱えない）。
export const AUTO_REVISION_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

export function revisionLimits(kind: PageKind = "note") {
  return isCanvasKind(kind)
    ? { auto: MAX_AUTO_REVISIONS_PER_CANVAS, marked: MAX_MARKED_REVISIONS_PER_CANVAS, intervalMs: CANVAS_AUTO_REVISION_INTERVAL_MS }
    : { auto: MAX_AUTO_REVISIONS_PER_NOTE, marked: MAX_MARKED_REVISIONS_PER_NOTE, intervalMs: AUTO_REVISION_INTERVAL_MS };
}

type RevisionClient = Pick<typeof prisma, "$executeRaw" | "$executeRawUnsafe" | "noteRevision">;

// 自動保存の直前に呼ぶ（PATCH と同じトランザクションの中で、更新より前）。
// 履歴は保存済みの行から DB 側で 1 文でコピーする。本文（ホワイトボード・スライドは NoteCanvas の本体）を一度アプリに読み込んで送り返さないので、自動保存が遅くならない。
// 条件に合わなければ何も入れない：
//  - 保存済みの版が、これから上書きする版と一致しない（版の競合や、応答だけ失われた保存の再送）
//  - ノートがゴミ箱にある、または本文が空（ホワイトボードは要素、スライドはページが無い）
//  - 直前の一定時間（ノート 10 分、ホワイトボード・スライド 30 分）以内に自動保存の履歴がある
// FOR UPDATE で行を押さえ、同じ版を同時に保存する 2 つのリクエストが同じ履歴を二重に入れないようにする。
// 時刻は他の列と同じ UTC の時計（timestamp without time zone）で比べる。blocks は jsonb_typeof で配列と確かめてから比べ、式がエラーでトランザクションを壊さないようにする。
export function snapshotSql({ noteId, userId, version }: { noteId: string; userId: string; version: number }) {
  const schema = `"${databaseSchema}"`;
  const note = Prisma.raw(`${schema}."NotePage"`);
  const canvas = Prisma.raw(`${schema}."NoteCanvas"`);
  const revision = Prisma.raw(`${schema}."NoteRevision"`);
  const reason = Prisma.raw(`'AUTO'::${schema}."NoteRevisionReason"`);
  const noteInterval = Prisma.raw(`interval '${AUTO_REVISION_INTERVAL_MS / 1000} seconds'`);
  const canvasInterval = Prisma.raw(`interval '${CANVAS_AUTO_REVISION_INTERVAL_MS / 1000} seconds'`);
  return Prisma.sql`
    INSERT INTO ${revision} ("id", "noteId", "userId", "reason", "title", "icon", "blocks", "data", "version", "createdAt")
    SELECT gen_random_uuid()::text, p."id", p."userId", ${reason}, p."title", p."icon", p."blocks", c."data", p."version", (now() AT TIME ZONE 'UTC')
    FROM ${note} p
    LEFT JOIN ${canvas} c ON c."noteId" = p."id"
    WHERE p."id" = ${noteId} AND p."userId" = ${userId} AND p."version" = ${version} AND p."deletedAt" IS NULL
      AND (
        (p."kind" = 'note' AND jsonb_typeof(p."blocks") = 'array' AND p."blocks" <> '[]'::jsonb)
        OR (p."kind" = 'whiteboard' AND jsonb_typeof(c."data" -> 'elements') = 'array' AND (c."data" -> 'elements') <> '[]'::jsonb)
        OR (p."kind" = 'slides' AND jsonb_typeof(c."data" -> 'slides') = 'array' AND (c."data" -> 'slides') <> '[]'::jsonb)
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${revision} r
        WHERE r."noteId" = p."id" AND r."reason" = ${reason}
          AND r."createdAt" > (now() AT TIME ZONE 'UTC') - (CASE WHEN p."kind" = 'note' THEN ${noteInterval} ELSE ${canvasInterval} END)
      )
    FOR UPDATE OF p`;
}

// 続けて適用された AI 編集（自動適用で 1 つの回答が何度も直す）の、一連の最初の直前の履歴（＝回答の前の状態）は、上限を超えても残す。
// 一連とは、新しい順に並べて隣り合う AI_EDIT の履歴で、間が AI_RUN_GAP_MS 以内のもの（復元で切れる）。1 つの回答の中の適用は
// 数分のうちに続くので、途中の履歴が消えても残った隣どうしの間は短いまま。版の連続では見ない（途中が消えると切れてしまう）。
// 新しいほうから AI_PROTECTED_RUNS 個の一連の最初だけを守るので、残る件数は上限 + AI_PROTECTED_RUNS 件まで。
export const AI_RUN_GAP_MS = 10 * 60 * 1000;
export const AI_PROTECTED_RUNS = 2;

type MarkedRow = { id: string; reason: NoteRevisionReason; createdAt: Date };

// rows は新しい順。守る履歴の ID を返す。
export function aiRunBaselines(rows: readonly MarkedRow[]): Set<string> {
  const keep = new Set<string>();
  const time = (row: MarkedRow) => (row.createdAt instanceof Date ? row.createdAt.getTime() : Number.NaN);
  let index = 0;
  while (index < rows.length && keep.size < AI_PROTECTED_RUNS) {
    if (rows[index].reason !== "AI_EDIT") { index += 1; continue; }
    let oldest = index;
    while (oldest + 1 < rows.length && rows[oldest + 1].reason === "AI_EDIT" && time(rows[oldest]) - time(rows[oldest + 1]) <= AI_RUN_GAP_MS) oldest += 1;
    keep.add(rows[oldest].id);
    index = oldest + 1;
  }
  return keep;
}

// 自動保存の履歴は新しい順に上限件数、AI 編集・復元の直前の履歴も新しい順に上限件数だけ残し、自動保存は 90 日を過ぎたものも消す。
// AI 編集・復元の直前の履歴は、上限を超えても、続けて適用された AI 編集の一連の最初（回答の前の状態）を残す（aiRunBaselines）。
async function pruneRevisions(tx: RevisionClient, noteId: string, userId: string, kind: PageKind = "note") {
  const limits = revisionLimits(kind);
  const newestFirst = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  const staleAuto = await tx.noteRevision.findMany({
    where: { noteId, userId, reason: "AUTO" }, orderBy: newestFirst, skip: limits.auto, select: { id: true },
  });
  // 毎回ここで上限まで消すので、行は多くても上限 + 守る分 + 今回の 1 件（本文は読まない）。
  const marked = await tx.noteRevision.findMany({
    where: { noteId, userId, reason: { not: "AUTO" } }, orderBy: newestFirst, select: { id: true, reason: true, createdAt: true },
  });
  const baselines = aiRunBaselines(marked);
  const staleMarked = marked.slice(limits.marked).filter((row) => !baselines.has(row.id));
  const stale = [...staleAuto, ...staleMarked];
  if (stale.length) await tx.noteRevision.deleteMany({ where: { id: { in: stale.map((row) => row.id) }, noteId, userId } });
  await tx.noteRevision.deleteMany({ where: { noteId, userId, reason: "AUTO", createdAt: { lt: new Date(Date.now() - AUTO_REVISION_MAX_AGE_MS) } } });
}

// 履歴を入れたら true。kind はページの種類（残す件数が違う）。
// 履歴の保存は自動保存の「おまけ」なので、失敗しても保存そのものを巻き込まない。失敗した文は Postgres のトランザクション全体を使えなくするため、SAVEPOINT で閉じ込めて戻す。
export async function snapshotBeforeSave(tx: RevisionClient, input: { noteId: string; userId: string; version: number; kind?: PageKind }) {
  try {
    await tx.$executeRawUnsafe("SAVEPOINT note_snapshot");
    const inserted = await tx.$executeRaw(snapshotSql(input));
    if (inserted) await pruneRevisions(tx, input.noteId, input.userId, input.kind);
    await tx.$executeRawUnsafe("RELEASE SAVEPOINT note_snapshot");
    return Boolean(inserted);
  } catch (error) {
    console.error("Failed to save a note revision", error);
    // SAVEPOINT の前で失敗した（トランザクション自体が壊れている）ときは戻せないので、そのまま呼び出し元の次の文に任せる。
    try { await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT note_snapshot"); } catch { /* 戻せない状態なら、後続の更新が失敗として扱う。 */ }
    return false;
  }
}

// AI の編集案の適用・履歴からの復元の直前に、その時点の状態を残す（呼び出し側のトランザクションの中で。巻き戻されれば履歴も消える）。
// ホワイトボード・スライドは data に本体を入れる（blocks は空配列）。戻り値は残した履歴の ID（AI の編集を元に戻すときに使う）。
export async function createRevision(tx: RevisionClient, input: {
  noteId: string; userId: string; reason: NoteRevisionReason; title: string; icon: string | null; blocks: unknown; version: number; kind?: PageKind; data?: unknown;
}): Promise<string> {
  const row = await tx.noteRevision.create({
    data: {
      noteId: input.noteId, userId: input.userId, reason: input.reason, title: input.title, icon: input.icon,
      blocks: input.blocks as Prisma.InputJsonValue, version: input.version,
      ...(input.data === undefined || input.data === null ? {} : { data: input.data as Prisma.InputJsonValue }),
    },
    select: { id: true },
  });
  await pruneRevisions(tx, input.noteId, input.userId, input.kind);
  return row.id;
}

export const REVISION_SUMMARY_SELECT = { id: true, reason: true, title: true, version: true, createdAt: true } as const;

export function toRevisionSummary(row: { id: string; reason: NoteRevisionReason; title: string; version: number; createdAt: Date }): NoteRevisionSummary {
  return { id: row.id, reason: row.reason, title: row.title, version: row.version, createdAt: row.createdAt.toISOString() };
}

// data はホワイトボード・スライドの本体（ノートの履歴には無い）。
// kind はページの種類（プレビューを種類ごとに出すため。本体の形からは推測しない）。
export function toRevisionDetail(row: { id: string; reason: NoteRevisionReason; title: string; icon: string | null; blocks: unknown; data?: unknown; version: number; createdAt: Date; note?: { kind: PageKind } }): NoteRevisionDetail {
  return {
    ...toRevisionSummary(row), icon: row.icon, blocks: row.blocks as NoteRevisionDetail["blocks"], ...(row.note ? { kind: row.note.kind } : {}),
    ...(row.data === undefined || row.data === null ? {} : { data: row.data as NoteRevisionDetail["data"] }),
  };
}
