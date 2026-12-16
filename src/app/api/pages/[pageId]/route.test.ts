import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  find: vi.fn(), update: vi.fn(), purge: vi.fn(), raw: vi.fn(), unsafe: vi.fn(), queryRaw: vi.fn(), revisionFind: vi.fn(), revisionDelete: vi.fn(), after: vi.fn(),
}));
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: mocks.after };
});
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
// サブページの探索（再帰の SQL）は note-tree-server に任せる。ここでは子が 1 つあるものとして扱う。
vi.mock("@/lib/note-tree-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/note-tree-server")>();
  return { ...actual, lockNoteOrder: async () => {}, descendantIds: async () => ["c1"] };
});
vi.mock("@/lib/prisma", () => {
  const notePage = { findFirst: mocks.find, updateMany: mocks.update, deleteMany: mocks.purge };
  const noteRevision = { findMany: mocks.revisionFind, deleteMany: mocks.revisionDelete };
  const tx = { notePage, noteRevision, $executeRaw: mocks.raw, $executeRawUnsafe: mocks.unsafe, $queryRaw: mocks.queryRaw };
  return { databaseSchema: "notefable", prisma: { notePage, $queryRaw: mocks.queryRaw, $transaction: async (fn: (tx: unknown) => unknown) => fn(tx) } };
});
import { DELETE, GET, PATCH } from "./route";
import { PAGE_FULL_SELECT, PAGE_SUMMARY_SELECT } from "@/lib/note-tree-server";

const context = { params: Promise.resolve({ pageId: "p1" }) };
const page = { id: "p1", title: "Saved", icon: null, cover: null, coverPosition: null, blocks: [], version: 2 };
function request(version = 1, title = "Mine") { return new Request("http://localhost/api/pages/p1", { method: "PATCH", body: JSON.stringify({ title, blocks: [], version }) }); }

describe("page ownership and save concurrency", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.raw.mockResolvedValue(0); mocks.purge.mockResolvedValue({ count: 0 }); mocks.revisionFind.mockResolvedValue([]); });

  it("does not read or trash a page from another device", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    mocks.update.mockResolvedValue({ count: 0 });
    expect((await GET(request(), context)).status).toBe(404);
    expect((await DELETE(request(), context)).status).toBe(404);
    const query = mocks.queryRaw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(query.sql).toContain('FROM "notefable"."NotePage" p');
    expect(query.sql).toContain('LEFT JOIN "notefable"."NoteCanvas" c ON c."noteId" = p."id" AND p."kind" <> \'note\'');
    expect(query.sql).toContain('p."userId" =');
    expect(query.sql).toContain('p."deletedAt" IS NULL');
    expect(query.values).toEqual(["p1", "mine"]);
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: "p1", userId: "mine", deletedAt: null }, data: { deletedAt: expect.any(Date) } });
    // 何も捨てていないなら、子ページも触らず掃除も予約しない。
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.purge).not.toHaveBeenCalled();
  });

  it("reads a note page via the single query without adding data or canvasData", async () => {
    mocks.queryRaw.mockResolvedValue([{ ...page, kind: "note", canvasData: null }]);
    const response = await GET(request(), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    const body = await response.json();
    expect(body.page).toEqual({ ...page, kind: "note" });
    expect("data" in body.page).toBe(false);
    expect("canvasData" in body.page).toBe(false);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it("rejects stale writes and returns the latest owned page", async () => {
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValue(page);
    const result = await PATCH(request(), context);
    expect(result.status).toBe(409);
    expect((await result.json()).page).toEqual(page);
    expect(mocks.update.mock.calls[0][0].where).toEqual({ id: "p1", userId: "mine", version: 1, deletedAt: null });
  });

  it("accepts an identical retry after a lost response", async () => {
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValue(page);
    expect((await PATCH(request(1, "Saved"), context)).status).toBe(200);
  });

  it("recognizes identical JSONB content even when object keys are reordered", async () => {
    const blocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "你好", styles: {} }], children: [] }];
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValue({ ...page, blocks: [{ children: [], content: [{ styles: {}, text: "你好", type: "text" }], props: {}, type: "paragraph", id: "b1" }] });
    const retry = new Request("http://localhost/api/pages/p1", { method: "PATCH", body: JSON.stringify({ title: "Saved", blocks, version: 1 }) });
    expect((await PATCH(retry, context)).status).toBe(200);
  });

  it("does not leak a foreign page through a conflict response", async () => {
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValue(null);
    const result = await PATCH(request(), context);
    expect(result.status).toBe(404);
    expect(await result.json()).not.toHaveProperty("page");
  });

  it("updates title and blocks together", async () => {
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.find.mockResolvedValue(page);
    const response = await PATCH(request(), context);
    expect(response.status).toBe(200);
    expect(mocks.update.mock.calls[0][0].data).toEqual({ title: "Mine", blocks: [], version: { increment: 1 } });
    // Prefer を付けない古い画面・アプリには、今までどおり本文を含む全項目を返す。
    expect(await response.json()).toEqual({ page });
    expect(response.headers.get("Preference-Applied")).toBeNull();
    expect(mocks.find.mock.calls.at(-1)![0].select).toEqual(PAGE_FULL_SELECT);
  });

  it("rejects versions past PostgreSQL INT4 max with 400 without writing", async () => {
    mocks.find.mockResolvedValue({ kind: "note" });
    const response = await PATCH(request(2_147_483_648), context);
    expect(response.status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe("slim note save response (Prefer: return=minimal)", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.raw.mockResolvedValue(0); mocks.purge.mockResolvedValue({ count: 0 }); mocks.revisionFind.mockResolvedValue([]); });
  const minimal = (version = 1, title = "Mine", blocks: unknown[] = []) => new Request("http://localhost/api/pages/p1", {
    method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ title, blocks, version }),
  });
  const summary = { id: "p1", kind: "note", title: "Mine", icon: null, cover: null, coverPosition: null, version: 2, projectId: null, locked: false };

  it("answers a successful save with the version and the list row only, reading no blocks back", async () => {
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.find.mockResolvedValueOnce({ kind: "note" }).mockResolvedValueOnce(summary);
    const response = await PATCH(minimal(), context);
    expect(response.status).toBe(200);
    expect(response.headers.get("Preference-Applied")).toBe("return=minimal");
    const body = await response.json();
    expect(body).toEqual({ version: 2, page: { ...summary, groupId: null, projectId: null } });
    expect(body.page).not.toHaveProperty("blocks");
    expect(mocks.find.mock.calls[1][0].select).toEqual(PAGE_SUMMARY_SELECT);
  });

  it("answers an identical retry after a lost response without echoing the blocks", async () => {
    const blocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "hi", styles: {} }], children: [] }];
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValue({ ...page, title: "Mine", blocks, shareToken: "secret", userId: "mine", deletedAt: null });
    const response = await PATCH(minimal(1, "Mine", blocks), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.version).toBe(2);
    expect(body.page).not.toHaveProperty("blocks");
    expect(body.page).not.toHaveProperty("shareToken");
    expect(body.page).not.toHaveProperty("userId");
    expect(body.page).toMatchObject({ id: "p1", title: "Mine", version: 2 });
  });

  it("still answers a conflict with the full latest page so the conflict can be resolved", async () => {
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValue(page);
    const response = await PATCH(minimal(1, "Different"), context);
    expect(response.status).toBe(409);
    expect((await response.json()).page).toEqual(page);
    expect(mocks.find.mock.calls.at(-1)![0].select).toEqual(PAGE_FULL_SELECT);
  });

  it("still answers 404 when the page disappeared during the save", async () => {
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.find.mockResolvedValueOnce({ kind: "note" }).mockResolvedValueOnce(null);
    expect((await PATCH(minimal(), context)).status).toBe(404);
  });
});

describe("trashed notes", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.raw.mockResolvedValue(0); mocks.purge.mockResolvedValue({ count: 0 }); mocks.revisionFind.mockResolvedValue([]); });

  it("moves a note and its sub-pages to the trash by stamping one deletedAt, leaving position and group alone, and schedules expired-trash purge via after()", async () => {
    mocks.update.mockResolvedValue({ count: 1 });
    const before = Date.now();
    const response = await DELETE(request(), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ids: ["p1", "c1"] });
    const [rootCall, childrenCall] = mocks.update.mock.calls.map(([args]) => args);
    expect(rootCall.where).toEqual({ id: "p1", userId: "mine", deletedAt: null });
    expect(childrenCall.where).toEqual({ id: { in: ["c1"] }, userId: "mine", deletedAt: null });
    expect(Object.keys(rootCall.data)).toEqual(["deletedAt"]);
    expect(childrenCall.data.deletedAt).toBe(rootCall.data.deletedAt);
    expect((rootCall.data.deletedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    // 掃除は応答を待たずに after() へ積まれる。
    expect(mocks.purge).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledTimes(1);
    const task = mocks.after.mock.calls[0][0] as () => Promise<number>;
    await task();
    // 保持期間（30 日）より前に捨てた、自分のノートだけを消す。
    const purge = mocks.purge.mock.calls[0][0].where;
    expect(purge.userId).toBe("mine");
    const cutoff = (purge.deletedAt.lt as Date).getTime();
    expect(Math.abs(Date.now() - 30 * 24 * 60 * 60 * 1000 - cutoff)).toBeLessThan(60_000);
    expect(mocks.purge).toHaveBeenCalledTimes(1);
  });

  it("stops before trashing live children when the unguarded DELETE targets an already-trashed root", async () => {
    // ルート p1 はすでにゴミ箱（count: 0）でも、子 c1 を誤ってゴミ箱へ移さない。
    mocks.update.mockResolvedValue({ count: 0 });
    const response = await DELETE(request(), context);
    expect(response.status).toBe(404);
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: "p1", userId: "mine", deletedAt: null }, data: { deletedAt: expect.any(Date) } });
    expect(mocks.after).not.toHaveBeenCalled();
  });

  const guardedDelete = (query: string) => DELETE(new Request("http://localhost/api/pages/p1?" + query, { method: "DELETE" }), context);

  it("checks the rejected draft version atomically before trashing any descendants", async () => {
    mocks.update.mockResolvedValue({ count: 1 });
    const response = await guardedDelete("version=0");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, ids: ["p1", "c1"] });
    const [root, children] = mocks.update.mock.calls.map(([args]) => args);
    expect(root.where).toEqual({ id: "p1", userId: "mine", version: 0, deletedAt: null });
    expect(children.where).toEqual({ id: { in: ["c1"] }, userId: "mine", deletedAt: null });
    expect(children.data.deletedAt).toBe(root.data.deletedAt);
  });

  it.each([true, false])("stops before touching children when the root version does not match (owned=%s)", async (owned) => {
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValueOnce(owned ? { id: "p1" } : null);
    const response = await guardedDelete("version=1");
    expect(response.status).toBe(owned ? 409 : 404);
    expect(mocks.find).toHaveBeenCalledWith({ where: { id: "p1", userId: "mine", deletedAt: null }, select: { id: true } });
    expect(mocks.update).toHaveBeenCalledOnce();
    expect(mocks.after).not.toHaveBeenCalled();
  });

  it.each(["version=", "version=-1", "version=1.1", "version=2147483648", "version=1&version=2"])("rejects malformed deletion guards (%s)", async (query) => {
    expect((await guardedDelete(query)).status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("still succeeds when scheduling or running the expired-notes purge fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.purge.mockRejectedValue(new Error("db hiccup"));
    expect((await DELETE(request(), context)).status).toBe(200);
    const task = mocks.after.mock.calls[0][0] as () => Promise<number>;
    expect(await task()).toBe(0);

    mocks.after.mockImplementationOnce(() => { throw new Error("outside request scope"); });
    expect((await DELETE(request(), context)).status).toBe(200);
  });

  it("answers 404 for a trashed note and refuses to save into it", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    mocks.find.mockResolvedValue(null);
    mocks.update.mockResolvedValue({ count: 0 });
    expect((await GET(request(), context)).status).toBe(404);
    const saved = await PATCH(request(), context);
    expect(saved.status).toBe(404);
    // 種類を読む時点でゴミ箱のノートは見つからないので、書き込みまで進まない。
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.find).toHaveBeenLastCalledWith({ where: { id: "p1", userId: "mine", deletedAt: null }, select: { kind: true } });
  });
});

describe("edit history snapshot on save", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.raw.mockResolvedValue(0); mocks.purge.mockResolvedValue({ count: 0 }); mocks.revisionFind.mockResolvedValue([]); });

  it("snapshots the stored version before the update, inside the same transaction", async () => {
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.find.mockResolvedValue(page);
    expect((await PATCH(request(1), context)).status).toBe(200);
    expect(mocks.raw).toHaveBeenCalledTimes(1);
    const sql = mocks.raw.mock.calls[0][0] as { sql: string; values: unknown[] };
    expect(sql.sql).toContain('INSERT INTO "notefable"."NoteRevision"');
    expect(sql.values).toEqual(expect.arrayContaining(["p1", "mine", 1]));
    expect(mocks.raw.mock.invocationCallOrder[0]).toBeLessThan(mocks.update.mock.invocationCallOrder[0]);
  });

  it("keeps the 409 and the idempotent resend as they were when nothing was snapshotted", async () => {
    mocks.raw.mockResolvedValue(0);
    mocks.update.mockResolvedValue({ count: 0 });
    mocks.find.mockResolvedValue(page);
    expect((await PATCH(request(1), context)).status).toBe(409);
    expect((await PATCH(request(1, "Saved"), context)).status).toBe(200);
    expect(mocks.revisionFind).not.toHaveBeenCalled();
  });

  it("prunes old revisions only after a snapshot was actually inserted", async () => {
    mocks.raw.mockResolvedValue(1);
    // AI 編集・復元の直前の履歴は全部を新しい順に読み、上限（20 件）を超えた分を消す。
    const marked = Array.from({ length: 21 }, (_, index) => ({ id: index === 20 ? "old2" : `m${index}`, reason: "RESTORE", createdAt: new Date(Date.UTC(2026, 10, 1, 0, 30 - index)) }));
    mocks.revisionFind.mockResolvedValueOnce([{ id: "old1" }]).mockResolvedValueOnce(marked);
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.find.mockResolvedValue(page);
    expect((await PATCH(request(1), context)).status).toBe(200);
    expect(mocks.revisionFind).toHaveBeenCalledWith(expect.objectContaining({ where: { noteId: "p1", userId: "mine", reason: "AUTO" }, skip: 30 }));
    expect(mocks.revisionDelete).toHaveBeenCalledWith({ where: { id: { in: ["old1", "old2"] }, noteId: "p1", userId: "mine" } });
  });

  it("still saves the note when the snapshot statement fails, and rolls the savepoint back", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.raw.mockRejectedValue(new Error("snapshot failed"));
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.find.mockResolvedValue(page);
    expect((await PATCH(request(1), context)).status).toBe(200);
    expect(mocks.unsafe).toHaveBeenCalledWith("SAVEPOINT note_snapshot");
    expect(mocks.unsafe).toHaveBeenCalledWith("ROLLBACK TO SAVEPOINT note_snapshot");
    expect(mocks.update).toHaveBeenCalledTimes(1);
  });

  it("does not snapshot a rejected request (invalid cover owner)", async () => {
    const foreign = new Request("http://localhost/api/pages/p1", { method: "PATCH", body: JSON.stringify({
      title: "T", cover: "upload:page-covers/someone/0e111e3a-9e25-4944-ade7-b460580fa925.png", blocks: [], version: 1,
    }) });
    expect((await PATCH(foreign, context)).status).toBe(400);
    expect(mocks.raw).not.toHaveBeenCalled();
  });
});

describe("page metadata from older clients", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.raw.mockResolvedValue(0); mocks.purge.mockResolvedValue({ count: 0 }); });

  it("keeps saved icon and cover when a request omits them, and updates them when present", async () => {
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.find.mockResolvedValue(page);
    const legacy = new Request("http://localhost/api/pages/p1", { method: "PATCH", body: JSON.stringify({ title: "T", icon: "📚", blocks: [], version: 1 }) });
    expect((await PATCH(legacy, context)).status).toBe(200);
    expect(mocks.update.mock.calls[0][0].data).toEqual({ title: "T", icon: "📚", blocks: [], version: { increment: 1 } });
  });

  it("rejects another user's uploaded cover key", async () => {
    const foreign = new Request("http://localhost/api/pages/p1", { method: "PATCH", body: JSON.stringify({
      title: "T", cover: "upload:page-covers/someone/0e111e3a-9e25-4944-ade7-b460580fa925.png", blocks: [], version: 1,
    }) });
    expect((await PATCH(foreign, context)).status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
