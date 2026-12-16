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
      AND (p."kind" = 'note' OR p."locked" = false)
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
// 一連とは、新しい順に並べて隣り合う AI_EDIT の履歴で、間が AI_RUN_GAP_MS 以内のもの（復元で切れる）。版の連続では見ない（途中が消えると切れてしまう）。
// 一連は残った行どうしの間で見るので、途中を消して間が AI_RUN_GAP_MS を超えると次の整理で一連が切れ、最初の直前が守られなくなる
// （続けて送った回答の一連が 10 分を超えて続くとき）。そのため上限の外でも、間をつなぐのに要る途中の行（合計 AI_RUN_MAX_BRIDGES 件まで）と、
// 守る一連を終わらせた復元の履歴（消えると前後の AI 編集が 1 つの一連に見える）を残す。
// 新しいほうから AI_PROTECTED_RUNS 個の一連だけを守るので、上限を超えて残るのは AI_PROTECTED_RUNS × 2 + AI_RUN_MAX_BRIDGES 件まで。
export const AI_RUN_GAP_MS = 10 * 60 * 1000;
export const AI_PROTECTED_RUNS = 2;
export const AI_RUN_MAX_BRIDGES = 4;
// 一覧（GET /api/pages/:id/revisions）で返す件数：ノートで残りうる最大の件数（ホワイトボード・スライドはこれより少ない）。
export const MAX_LISTED_REVISIONS = MAX_REVISIONS_PER_NOTE + AI_PROTECTED_RUNS * 2 + AI_RUN_MAX_BRIDGES;

type MarkedRow = { id: string; reason: NoteRevisionReason; createdAt: Date };
type AiRun = { start: number; end: number };

const rowTime = (row: MarkedRow) => (row.createdAt instanceof Date ? row.createdAt.getTime() : Number.NaN);

// rows は新しい順。新しいほうから AI_PROTECTED_RUNS 個の一連（rows の添字の範囲、end が一連の最初）。
function aiRuns(rows: readonly MarkedRow[]): AiRun[] {
  const runs: AiRun[] = [];
  let index = 0;
  while (index < rows.length && runs.length < AI_PROTECTED_RUNS) {
    if (rows[index].reason !== "AI_EDIT") { index += 1; continue; }
    let end = index;
    while (end + 1 < rows.length && rows[end + 1].reason === "AI_EDIT" && rowTime(rows[end]) - rowTime(rows[end + 1]) <= AI_RUN_GAP_MS) end += 1;
    runs.push({ start: index, end });
    index = end + 1;
  }
  return runs;
}

// rows は新しい順。守る一連の最初（回答の前の状態）の ID を返す。
export function aiRunBaselines(rows: readonly MarkedRow[]): Set<string> {
  return new Set(aiRuns(rows).map((run) => rows[run.end].id));
}

// rows は新しい順。新しい limit 件の外でも残す行の ID：守る一連の最初、一連の間をつなぐ行、一連を終わらせた復元。
// 残した行どうしの間は元の一連と同じく AI_RUN_GAP_MS 以内になるので、次の整理でも同じ一連・同じ最初が見つかる。
export function revisionsKeptPastLimit(rows: readonly MarkedRow[], limit: number): Set<string> {
  const runs = aiRuns(rows);
  const keep = new Set(runs.map((run) => rows[run.end].id));
  const kept = (index: number) => index < limit || keep.has(rows[index].id);
  let bridges = 0;
  for (const run of runs) {
    let anchor = -1;
    for (let index = run.start; index < run.end && bridges < AI_RUN_MAX_BRIDGES; index++) {
      if (kept(index)) { anchor = index; continue; }
      // この行を消すと、残る新しい側の行から次の行までが AI_RUN_GAP_MS を超えるときだけ残す。
      if (anchor >= 0 && rowTime(rows[anchor]) - rowTime(rows[index + 1]) > AI_RUN_GAP_MS) { keep.add(rows[index].id); bridges += 1; anchor = index; }
    }
  }
  for (const run of runs) {
    const separator = run.end + 1;
    if (separator < limit || separator >= rows.length || rows[separator].reason === "AI_EDIT") continue;
    let older = separator + 1;
    while (older < rows.length && !kept(older)) older += 1;
    if (older < rows.length && rows[older].reason === "AI_EDIT" && rowTime(rows[run.end]) - rowTime(rows[older]) <= AI_RUN_GAP_MS) keep.add(rows[separator].id);
  }
  return keep;
}

// 自動保存の履歴は新しい順に上限件数、AI 編集・復元の直前の履歴も新しい順に上限件数だけ残し、自動保存は 90 日を過ぎたものも消す。
// AI 編集・復元の直前の履歴は、上限を超えても、続けて適用された AI 編集の一連の最初（回答の前の状態）を残す（revisionsKeptPastLimit）。
async function pruneRevisions(tx: RevisionClient, noteId: string, userId: string, kind: PageKind = "note") {
  const limits = revisionLimits(kind);
  const newestFirst = [{ createdAt: "desc" as const }, { id: "desc" as const }];
  const staleAuto = await tx.noteRevision.findMany({
    where: { noteId, userId, reason: "AUTO" }, orderBy: newestFirst, skip: limits.auto, select: { id: true },
  });
  // 毎回ここで上限まで消すので、行は多くても上限 + 上限の外で残す分 + 今回の 1 件（本文は読まない）。
  const marked = await tx.noteRevision.findMany({
    where: { noteId, userId, reason: { not: "AUTO" } }, orderBy: newestFirst, select: { id: true, reason: true, createdAt: true },
  });
  const keep = revisionsKeptPastLimit(marked, limits.marked);
  const staleMarked = marked.slice(limits.marked).filter((row) => !keep.has(row.id));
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
