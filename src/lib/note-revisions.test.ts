import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ raw: vi.fn(), unsafe: vi.fn(), create: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ databaseSchema: "notefable", prisma: {} }));
import {
  AI_PROTECTED_RUNS, AI_RUN_MAX_BRIDGES, aiRunBaselines, AUTO_REVISION_INTERVAL_MS, AUTO_REVISION_MAX_AGE_MS, CANVAS_AUTO_REVISION_INTERVAL_MS, createRevision, MAX_AUTO_REVISIONS_PER_CANVAS, MAX_AUTO_REVISIONS_PER_NOTE, MAX_LISTED_REVISIONS, MAX_MARKED_REVISIONS_PER_CANVAS, MAX_MARKED_REVISIONS_PER_NOTE, MAX_REVISIONS_PER_NOTE, revisionLimits, revisionsKeptPastLimit, snapshotBeforeSave, snapshotSql, toRevisionDetail, toRevisionSummary,
} from "./note-revisions";

const tx = { $executeRaw: mocks.raw, $executeRawUnsafe: mocks.unsafe, noteRevision: { create: mocks.create, findMany: mocks.findMany, deleteMany: mocks.deleteMany } } as unknown as Parameters<typeof snapshotBeforeSave>[0];
const input = { noteId: "n1", userId: "mine", version: 7 };
const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

describe("auto-save snapshot SQL", () => {
  it("is one INSERT ... SELECT from the live note, qualified with the database schema", () => {
    const { sql, values } = snapshotSql(input);
    const text = flat(sql);
    expect(text).toContain('INSERT INTO "notefable"."NoteRevision" ("id", "noteId", "userId", "reason", "title", "icon", "blocks", "data", "version", "createdAt")');
    expect(text).toContain('FROM "notefable"."NotePage" p LEFT JOIN "notefable"."NoteCanvas" c ON c."noteId" = p."id"');
    expect(text).toContain("gen_random_uuid()::text");
    expect(text).toContain(`'AUTO'::"notefable"."NoteRevisionReason"`);
    expect(text).toContain('p."title", p."icon", p."blocks", c."data", p."version"');
    expect(values).toEqual(["n1", "mine", 7]);
  });

  it("copies only an owned, live note whose stored version is the one being overwritten, skipping locked canvases", () => {
    const text = flat(snapshotSql(input).sql);
    expect(text).toContain('WHERE p."id" = ? AND p."userId" = ? AND p."version" = ? AND p."deletedAt" IS NULL');
    expect(text).toContain(`AND (p."kind" = 'note' OR p."locked" = false)`);
  });

  it("skips empty notes without risking an error on a non-array blocks value", () => {
    const text = flat(snapshotSql(input).sql);
    expect(text).toContain(`(p."kind" = 'note' AND jsonb_typeof(p."blocks") = 'array' AND p."blocks" <> '[]'::jsonb)`);
    expect(text).not.toContain("jsonb_array_length");
  });

  it("copies a whiteboard or slide deck from its separate content row, skipping empty ones", () => {
    const text = flat(snapshotSql(input).sql);
    // 種類はページの kind で分ける（本体の外枠のキーから推測しない）。
    expect(text).toContain(`(p."kind" = 'whiteboard' AND jsonb_typeof(c."data" -> 'elements') = 'array' AND (c."data" -> 'elements') <> '[]'::jsonb)`);
    expect(text).toContain(`(p."kind" = 'slides' AND jsonb_typeof(c."data" -> 'slides') = 'array' AND (c."data" -> 'slides') <> '[]'::jsonb)`);
  });

  it("skips the copy when an auto revision of the note is newer than 10 minutes, comparing in UTC", () => {
    expect(AUTO_REVISION_INTERVAL_MS).toBe(10 * 60 * 1000);
    const text = flat(snapshotSql(input).sql);
    expect(CANVAS_AUTO_REVISION_INTERVAL_MS).toBe(30 * 60 * 1000);
    expect(text).toContain(`NOT EXISTS ( SELECT 1 FROM "notefable"."NoteRevision" r WHERE r."noteId" = p."id" AND r."reason" = 'AUTO'::"notefable"."NoteRevisionReason" AND r."createdAt" > (now() AT TIME ZONE 'UTC') - (CASE WHEN p."kind" = 'note' THEN interval '600 seconds' ELSE interval '1800 seconds' END) )`);
    expect(text).toContain(`(now() AT TIME ZONE 'UTC')`);
  });

  it("locks the note row so two saves of the same version cannot both snapshot", () => {
    expect(flat(snapshotSql(input).sql)).toMatch(/FOR UPDATE OF p$/);
  });
});

describe("snapshotBeforeSave and createRevision", () => {
  // createRevision は残した履歴の ID を返す（AI の編集を元に戻すときに使う）。
  beforeEach(() => { vi.clearAllMocks(); mocks.findMany.mockResolvedValue([]); mocks.create.mockResolvedValue({ id: "rev1" }); });

  it("reports false and does not prune when nothing was inserted", async () => {
    mocks.raw.mockResolvedValue(0);
    expect(await snapshotBeforeSave(tx, input)).toBe(false);
    expect(mocks.findMany).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("keeps separate budgets for auto-saves and for AI-edit / restore snapshots", async () => {
    mocks.raw.mockResolvedValue(1);
    const at = new Date("2026-11-01T00:00:00Z");
    const markedRows = Array.from({ length: 21 }, (_, index) => ({ id: `m${index + 1}`, reason: "RESTORE", version: 100 - index, createdAt: at }));
    mocks.findMany.mockResolvedValueOnce([{ id: "a31" }]).mockResolvedValueOnce(markedRows);
    expect(await snapshotBeforeSave(tx, input)).toBe(true);
    expect(MAX_AUTO_REVISIONS_PER_NOTE).toBe(30);
    expect(MAX_MARKED_REVISIONS_PER_NOTE).toBe(20);
    expect(MAX_REVISIONS_PER_NOTE).toBe(50);
    // 一覧は上限の外に残る分（守る一連の最初・つなぐ行・復元）まで含めて返す。
    expect(MAX_LISTED_REVISIONS).toBe(MAX_REVISIONS_PER_NOTE + AI_PROTECTED_RUNS * 2 + AI_RUN_MAX_BRIDGES);
    const order = [{ createdAt: "desc" }, { id: "desc" }];
    expect(mocks.findMany).toHaveBeenNthCalledWith(1, { where: { noteId: "n1", userId: "mine", reason: "AUTO" }, orderBy: order, skip: 30, select: { id: true } });
    expect(mocks.findMany).toHaveBeenNthCalledWith(2, { where: { noteId: "n1", userId: "mine", reason: { not: "AUTO" } }, orderBy: order, select: { id: true, reason: true, createdAt: true } });
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["a31", "m21"] }, noteId: "n1", userId: "mine" } });
  });

  it("keeps fewer revisions of a whiteboard or slide deck (5 auto-saves + 5 marked), since each copy can be 2 MB", async () => {
    mocks.raw.mockResolvedValue(1);
    expect(revisionLimits("whiteboard")).toEqual({ auto: 5, marked: 5, intervalMs: 30 * 60 * 1000 });
    expect(revisionLimits("slides")).toEqual(revisionLimits("whiteboard"));
    expect(revisionLimits("note")).toEqual({ auto: 30, marked: 20, intervalMs: 10 * 60 * 1000 });
    expect(MAX_AUTO_REVISIONS_PER_CANVAS + MAX_MARKED_REVISIONS_PER_CANVAS).toBe(10);
    await snapshotBeforeSave(tx, { ...input, kind: "whiteboard" });
    const order = [{ createdAt: "desc" }, { id: "desc" }];
    expect(mocks.findMany).toHaveBeenNthCalledWith(1, { where: { noteId: "n1", userId: "mine", reason: "AUTO" }, orderBy: order, skip: 5, select: { id: true } });
    expect(mocks.findMany).toHaveBeenNthCalledWith(2, { where: { noteId: "n1", userId: "mine", reason: { not: "AUTO" } }, orderBy: order, select: { id: true, reason: true, createdAt: true } });
  });

  it("keeps the state before a chain of auto-applied AI edits even past the limit, so the pre-answer version can be restored", async () => {
    // 1 つの回答が白板を 8 回続けて直した：版 10→18。上限 5 件でも、最初の直前（版 10）を残す。
    const start = new Date("2026-11-01T00:00:00Z").getTime();
    const chain = Array.from({ length: 8 }, (_, index) => ({ id: `ai${10 + index}`, reason: "AI_EDIT", version: 10 + index, createdAt: new Date(start + index * 20_000) })).reverse();
    // 前の日の回答（2 回の適用）と、その前の復元。
    const earlier = [
      { id: "old6", reason: "AI_EDIT", version: 6, createdAt: new Date(start - 86_400_000 + 5_000) },
      { id: "old5", reason: "AI_EDIT", version: 5, createdAt: new Date(start - 86_400_000) },
      { id: "restore", reason: "RESTORE", version: 4, createdAt: new Date(start - 2 * 86_400_000) },
    ];
    mocks.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([...chain, ...earlier]);
    await createRevision(tx, { noteId: "n1", userId: "mine", reason: "AI_EDIT", title: "Board", icon: null, blocks: [], data: {}, version: 17, kind: "whiteboard" });
    const deleted = mocks.deleteMany.mock.calls[0][0].where.id.in as string[];
    // 新しい 5 件（版 17〜13）と、2 つの一連の最初（版 10 と版 5）が残る。
    expect(deleted.sort()).toEqual(["ai11", "ai12", "old6", "restore"].sort());
  });

  it("finds a chain of AI edits by short gaps between them, and a restore ends it", () => {
    const at = (minutes: number) => new Date(Date.UTC(2026, 10, 1, 0, minutes));
    // 間が 10 分以内なら、途中の履歴が消えて版が飛んでいても同じ一連。
    expect([...aiRunBaselines([
      { id: "c", reason: "AI_EDIT", createdAt: at(14) },
      { id: "b", reason: "AI_EDIT", createdAt: at(5) },
      { id: "a", reason: "AI_EDIT", createdAt: at(0) },
    ])]).toEqual(["a"]);
    // 間が長い → 別の一連。復元で切れる。守るのは新しい 2 つまで。
    expect([...aiRunBaselines([
      { id: "d", reason: "AI_EDIT", createdAt: at(200) },
      { id: "c", reason: "AI_EDIT", createdAt: at(100) },
      { id: "r", reason: "RESTORE", createdAt: at(99) },
      { id: "b", reason: "AI_EDIT", createdAt: at(98) },
    ])]).toEqual(["d", "c"]);
    expect(aiRunBaselines([{ id: "r", reason: "RESTORE", createdAt: at(0) }]).size).toBe(0);
  });

  it("keeps the pre-answer state through many prunes of a long auto-applied chain", async () => {
    // 1 つの回答が 12 回続けて直す（20 秒おき）。毎回の作成で上限まで消しても、最初の直前は残り続ける。
    const rows: { id: string; reason: "AI_EDIT"; createdAt: Date }[] = [];
    mocks.findMany.mockImplementation(async ({ where }: { where: { reason: unknown } }) => (where.reason === "AUTO" ? [] : [...rows].reverse()));
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id?: { in: string[] } } }) => {
      for (const id of where.id?.in ?? []) rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { count: 0 };
    });
    for (let step = 0; step < 12; step++) {
      rows.push({ id: `r${step}`, reason: "AI_EDIT", createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, step * 20)) });
      await createRevision(tx, { noteId: "n1", userId: "mine", reason: "AI_EDIT", title: "Board", icon: null, blocks: [], data: {}, version: step + 1, kind: "slides" });
    }
    expect(rows.map((row) => row.id)).toEqual(["r0", "r7", "r8", "r9", "r10", "r11"]);
    mocks.findMany.mockReset();
    mocks.deleteMany.mockReset();
  });

  it("does not split a chain longer than the gap when its middle is pruned, so its first state stays protected", async () => {
    // 続けて送った回答が 90 秒おきに直し続ける（30 分近く）。途中を消すと残った隣どうしの間が 10 分を超え、一連が切れて最初の直前が消えていた。
    const rows: { id: string; reason: "AI_EDIT"; createdAt: Date }[] = [];
    mocks.findMany.mockImplementation(async ({ where }: { where: { reason: unknown } }) => (where.reason === "AUTO" ? [] : [...rows].reverse()));
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id?: { in: string[] } } }) => {
      for (const id of where.id?.in ?? []) rows.splice(rows.findIndex((row) => row.id === id), 1);
      return { count: 0 };
    });
    for (let step = 0; step < 20; step++) {
      rows.push({ id: `r${step}`, reason: "AI_EDIT", createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, step * 90)) });
      await createRevision(tx, { noteId: "n1", userId: "mine", reason: "AI_EDIT", title: "Deck", icon: null, blocks: [], data: {}, version: step + 1, kind: "slides" });
      expect(rows[0].id).toBe("r0");
    }
    // 新しい 5 件と最初の直前、間をつなぐ 2 件だけ。
    expect(rows.map((row) => row.id)).toEqual(["r0", "r6", "r12", "r15", "r16", "r17", "r18", "r19"]);
    expect([...aiRunBaselines([...rows].reverse())]).toEqual(["r0"]);
    // さらに長く続いても、上限の外に残る件数は決まった数まで。
    for (let step = 20; step < 80; step++) {
      rows.push({ id: `r${step}`, reason: "AI_EDIT", createdAt: new Date(Date.UTC(2026, 10, 1, 0, 0, step * 90)) });
      await createRevision(tx, { noteId: "n1", userId: "mine", reason: "AI_EDIT", title: "Deck", icon: null, blocks: [], data: {}, version: step + 1, kind: "slides" });
    }
    expect(rows.length).toBeLessThanOrEqual(MAX_MARKED_REVISIONS_PER_CANVAS + AI_PROTECTED_RUNS * 2 + AI_RUN_MAX_BRIDGES);
    mocks.findMany.mockReset();
    mocks.deleteMany.mockReset();
  });

  it("keeps the restore that ends a protected chain when pruning it would merge two chains", () => {
    const at = (seconds: number) => new Date(Date.UTC(2026, 10, 1, 0, 0, seconds));
    // 新しい回答（a5〜a0）の前に復元があり、その直前にも AI 編集（b2〜b0）。間はどれも 10 分以内。
    const rows = [
      ...Array.from({ length: 6 }, (_, index) => ({ id: `a${5 - index}`, reason: "AI_EDIT" as const, createdAt: at(400 - index * 30) })),
      { id: "restore", reason: "RESTORE" as const, createdAt: at(200) },
      ...Array.from({ length: 3 }, (_, index) => ({ id: `b${2 - index}`, reason: "AI_EDIT" as const, createdAt: at(150 - index * 30) })),
    ];
    const keep = revisionsKeptPastLimit(rows, 5);
    expect([...keep].sort()).toEqual(["a0", "b0", "restore"]);
    const survivors = rows.filter((row, index) => index < 5 || keep.has(row.id));
    expect([...aiRunBaselines(survivors)]).toEqual(["a0", "b0"]);
  });

  it("stores the content of a whiteboard or slide deck in data and prunes with its limits", async () => {
    const data = { elements: [{ id: "e1", type: "text", text: "Hi" }] };
    mocks.findMany.mockResolvedValue([]);
    await createRevision(tx, { noteId: "n1", userId: "mine", reason: "RESTORE", title: "Board", icon: null, blocks: [], data, version: 2, kind: "whiteboard" });
    expect(mocks.create).toHaveBeenCalledWith({ select: { id: true }, data: { noteId: "n1", userId: "mine", reason: "RESTORE", title: "Board", icon: null, blocks: [], data, version: 2 } });
    expect(mocks.findMany.mock.calls[0][0].skip).toBe(5);
  });

  it("drops auto-saves older than 90 days after a snapshot was inserted", async () => {
    mocks.raw.mockResolvedValue(1);
    const before = Date.now();
    await snapshotBeforeSave(tx, input);
    const call = mocks.deleteMany.mock.calls.map(([arg]) => arg).find((arg) => arg.where.createdAt);
    expect(call.where).toMatchObject({ noteId: "n1", userId: "mine", reason: "AUTO" });
    expect(call.where.createdAt.lt.getTime()).toBeGreaterThanOrEqual(before - AUTO_REVISION_MAX_AGE_MS);
    expect(call.where.createdAt.lt.getTime()).toBeLessThanOrEqual(Date.now() - AUTO_REVISION_MAX_AGE_MS);
  });

  it("wraps the snapshot in a savepoint and releases it on success", async () => {
    mocks.raw.mockResolvedValue(0);
    await snapshotBeforeSave(tx, input);
    expect(mocks.unsafe.mock.calls.map(([sql]) => sql)).toEqual(["SAVEPOINT note_snapshot", "RELEASE SAVEPOINT note_snapshot"]);
  });

  it("never fails the save when the snapshot errors: it rolls back to the savepoint and reports false", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.raw.mockRejectedValue(new Error("boom"));
    expect(await snapshotBeforeSave(tx, input)).toBe(false);
    expect(mocks.unsafe.mock.calls.map(([sql]) => sql)).toEqual(["SAVEPOINT note_snapshot", "ROLLBACK TO SAVEPOINT note_snapshot"]);
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("creates an explicit revision with the given reason and prunes", async () => {
    const blocks = [{ id: "b", type: "paragraph", props: {}, content: [], children: [] }];
    mocks.findMany.mockResolvedValueOnce([{ id: "old" }]).mockResolvedValueOnce([]);
    await createRevision(tx, { noteId: "n1", userId: "mine", reason: "AI_EDIT", title: "Before", icon: "📚", blocks, version: 4 });
    expect(mocks.create).toHaveBeenCalledWith({ select: { id: true }, data: { noteId: "n1", userId: "mine", reason: "AI_EDIT", title: "Before", icon: "📚", blocks, version: 4 } });
    expect(mocks.create.mock.invocationCallOrder[0]).toBeLessThan(mocks.findMany.mock.invocationCallOrder[0]);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["old"] }, noteId: "n1", userId: "mine" } });
  });
});

describe("revision views for the browser", () => {
  const row = { id: "r1", reason: "RESTORE" as const, title: "T", icon: null, blocks: [], version: 3, createdAt: new Date("2026-10-15T01:02:03.000Z") };

  it("lists a revision without its blocks and with an ISO time", () => {
    expect(toRevisionSummary(row)).toEqual({ id: "r1", reason: "RESTORE", title: "T", version: 3, createdAt: "2026-10-15T01:02:03.000Z" });
    expect(toRevisionSummary(row)).not.toHaveProperty("blocks");
  });

  it("returns the full content for one revision", () => {
    expect(toRevisionDetail(row)).toEqual({ id: "r1", reason: "RESTORE", title: "T", icon: null, blocks: [], version: 3, createdAt: "2026-10-15T01:02:03.000Z" });
    expect(toRevisionDetail({ ...row, data: null })).not.toHaveProperty("data");
  });

  it("adds the whiteboard or slide content as data, with the page's kind", () => {
    const data = { slides: [{ id: "s1" }] };
    expect(toRevisionDetail({ ...row, data, note: { kind: "slides" } })).toMatchObject({ blocks: [], data, kind: "slides" });
  });
});
