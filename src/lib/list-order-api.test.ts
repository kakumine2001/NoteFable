import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ find: vi.fn(), sql: vi.fn(), queryRaw: vi.fn(), deleteLinks: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/prisma", () => ({
  databaseSchema: "public",
  prisma: {
    $transaction: async (work: (tx: unknown) => unknown) => work({
      session: { findMany: mocks.find },
      notePage: { findMany: mocks.find },
      chatProjectNote: { deleteMany: mocks.deleteLinks },
      $executeRaw: mocks.sql,
      $queryRaw: mocks.queryRaw,
    }),
  },
}));
import { reorderList } from "./list-order-api";
const req = (body: unknown) => new Request("http://localhost/reorder", { method: "POST", body: JSON.stringify(body) });
describe("owned list reordering", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.queryRaw.mockResolvedValue([]); });
  it("refuses another user's row without writing order", async () => {
    mocks.find.mockResolvedValue([{ id: "a", position: 1, projectId: null, parentId: null }]);
    expect((await reorderList(req({ id: "foreign", targetId: "a", after: false }), "note")).status).toBe(404);
    expect(mocks.sql).toHaveBeenCalledTimes(1); // Only the advisory lock, no update.
    expect(mocks.find.mock.calls[0][0].where).toEqual({ userId: "mine", deletedAt: null }); // ゴミ箱のノートは並べ替えの対象にしない。
  });
  it("moves a note and its subtree into the target's unified project without deleting explicit ChatProjectNote links", async () => {
    mocks.find.mockResolvedValue([
      { id: "a", position: 1, projectId: null, parentId: null },
      { id: "c1", position: 2, projectId: null, parentId: "a" },
      { id: "b", position: 3, projectId: "proj-1", parentId: null },
    ]);
    mocks.queryRaw.mockResolvedValue([{ id: "c1" }]);
    const response = await reorderList(req({ id: "a", targetId: "b", after: true }), "note");
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual([
      { id: "c1", position: 1, groupId: "proj-1", projectId: "proj-1" },
      { id: "b", position: 2 },
      { id: "a", position: 3, groupId: "proj-1", projectId: "proj-1", parentId: null },
    ]);
    expect(mocks.deleteLinks).not.toHaveBeenCalled();
  });
  it("pinning by drag retains project membership and keeps every owned row", async () => {
    mocks.find.mockResolvedValue([{ id: "a", position: 1, pinned: false, projectId: null }, { id: "b", position: 2, pinned: true, projectId: "p" }]);
    const response = await reorderList(req({ id: "a", targetId: "b", after: true }), "chat");
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual([{ id: "b", position: 1 }, { id: "a", position: 2, pinned: true, projectId: null }]);
    expect(mocks.find.mock.calls[0][0].where).toEqual({ userId: "mine" });
  });
  it("reordering pinned chats from different projects does not change their project", async () => {
    mocks.find.mockResolvedValue([{ id: "a", position: 1, pinned: true, projectId: "original" }, { id: "b", position: 2, pinned: true, projectId: "other" }]);
    const response = await reorderList(req({ id: "a", targetId: "b", after: true }), "chat");
    expect((await response.json()).items[1]).toEqual({ id: "a", position: 2, pinned: true, projectId: "original" });
  });
  it("rejects malformed input before touching database", async () => {
    expect((await reorderList(req({ id: "a", targetId: "b", after: "yes" }), "chat")).status).toBe(400);
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it("clamps a trashed target.parentId (absent from live rows) to null instead of attaching the moved page to a trashed parent", async () => {
    mocks.find.mockResolvedValue([
      { id: "a", position: 1, projectId: null, parentId: null },
      { id: "b", position: 2, projectId: "proj-1", parentId: "trashed-parent" },
    ]);
    mocks.queryRaw.mockResolvedValue([]);
    const response = await reorderList(req({ id: "a", targetId: "b", after: true }), "note");
    expect(response.status).toBe(200);
    expect((await response.json()).items).toEqual([
      { id: "b", position: 1 },
      { id: "a", position: 2, groupId: "proj-1", projectId: "proj-1", parentId: null },
    ]);
    const parentWrite = mocks.sql.mock.calls.find(([arg]) => (arg as { sql?: string }).sql?.includes('SET "parentId"'))?.[0] as { values: unknown[] };
    expect(parentWrite.values[0]).toBeNull();
  });

  it("rejects reordering next to a descendant reachable through a trashed intermediate node", async () => {
    mocks.find.mockResolvedValue([
      { id: "root", position: 1, projectId: null, parentId: null },
      { id: "grandchild", position: 2, projectId: null, parentId: "trashed-mid" },
    ]);
    mocks.queryRaw.mockImplementation(async (query: { sql: string }) => (
      query.sql.includes('c."deletedAt" IS NULL') ? [] : [{ id: "trashed-mid" }, { id: "grandchild" }]
    ));
    const response = await reorderList(req({ id: "root", targetId: "grandchild", after: true }), "note");
    expect(response.status).toBe(400);
    expect(mocks.sql).toHaveBeenCalledTimes(1); // Only the advisory lock, no writes.
  });
});
