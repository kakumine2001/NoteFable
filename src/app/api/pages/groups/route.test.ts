import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  aggregate: vi.fn(), create: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn(), discard: vi.fn(),
  lockNoteOrder: vi.fn(), executeRaw: vi.fn(), queryRaw: vi.fn(), setMeta: vi.fn(), setGroup: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/stored-files", () => ({ discardStoredFiles: mocks.discard }));
// 親子とプロジェクトの書き込み（生の SQL）は note-tree-server に任せる。ここではどう呼ぶかだけを確かめる。
vi.mock("@/lib/note-tree-server", () => ({ lockNoteOrder: mocks.lockNoteOrder, setPageMeta: mocks.setMeta, setSubtreeGroup: mocks.setGroup }));
vi.mock("@/lib/prisma", () => {
  const chatProject = { aggregate: mocks.aggregate, create: mocks.create, findFirst: mocks.findFirst, updateMany: mocks.updateMany, deleteMany: mocks.deleteMany };
  return {
    databaseSchema: "notefable",
    prisma: {
      chatProject,
      $transaction: async (fn: (tx: unknown) => unknown) => fn({ chatProject, $executeRaw: mocks.executeRaw, $queryRaw: mocks.queryRaw }),
    },
  };
});
import { PUT } from "../[pageId]/group/route";
import { DELETE, PATCH } from "./[groupId]/route";
import { POST } from "./route";

const json = (body: unknown, method = "POST") => new Request("http://localhost/api/pages/groups", { method, body: JSON.stringify(body) });
const groupContext = { params: Promise.resolve({ groupId: "g1" }) };
const pageContext = { params: Promise.resolve({ pageId: "p1" }) };

describe("legacy group endpoints backed by unified ChatProject", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lockNoteOrder.mockResolvedValue(undefined);
  });

  it("creates a unified project at the end of the user's list under the per-user lock with a cleaned name", async () => {
    mocks.aggregate.mockResolvedValue({ _count: 2, _max: { position: 5 } });
    mocks.create.mockImplementation(async ({ data }) => ({ id: "g9", name: data.name, position: data.position }));
    const response = await POST(json({ name: "  Work   notes " }));
    expect(response.status).toBe(201);
    expect(mocks.executeRaw).toHaveBeenCalledOnce();
    expect(mocks.create.mock.calls[0][0].data).toEqual({ userId: "mine", name: "Work notes", position: 6 });
    expect((await response.json()).group).toEqual({ id: "g9", name: "Work notes", position: 6 });
  });

  it("rejects empty, over-long and non-string names, and a 51st unified project", async () => {
    for (const name of ["", "   ", "x".repeat(61), 5, null]) expect((await POST(json({ name }))).status).toBe(400);
    expect((await POST(new Request("http://localhost/x", { method: "POST", body: "not json" }))).status).toBe(400);
    mocks.aggregate.mockResolvedValue({ _count: 50, _max: { position: 49 } });
    expect((await POST(json({ name: "one more" }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("renames only the user's own unified project", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    expect((await PATCH(json({ name: "Ideas" }, "PATCH"), groupContext)).status).toBe(200);
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "g1", userId: "mine" }, data: { name: "Ideas" } });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    expect((await PATCH(json({ name: "Ideas" }, "PATCH"), groupContext)).status).toBe(404);
  });

  it("deletes a Workspace-only project with no chat-side data under locks and returns 404 when missing/foreign", async () => {
    mocks.queryRaw.mockResolvedValue([]);
    expect((await DELETE(json({}, "DELETE"), groupContext)).status).toBe(404);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.discard).not.toHaveBeenCalled();

    mocks.queryRaw.mockResolvedValue([{ id: "g1" }]);
    mocks.findFirst.mockResolvedValue({ instructions: null, _count: { sessions: 0, files: 0, notes: 0 } });
    mocks.deleteMany.mockResolvedValue({ count: 1 });
    const response = await DELETE(json({}, "DELETE"), groupContext);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.lockNoteOrder).toHaveBeenCalledWith(expect.anything(), "mine");
    const lockSql = mocks.queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(lockSql.sql).toContain('"notefable"."ChatProject"');
    expect(lockSql.sql).toContain("FOR UPDATE");
    expect(lockSql.values).toEqual(["g1", "mine"]);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: "g1", userId: "mine" } });
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it.each([
    ["sessions", { instructions: null, _count: { sessions: 2, files: 0, notes: 0 } }],
    ["instructions", { instructions: "Answer in Japanese", _count: { sessions: 0, files: 0, notes: 0 } }],
    ["files", { instructions: null, _count: { sessions: 0, files: 1, notes: 0 } }],
    ["linked notes", { instructions: null, _count: { sessions: 0, files: 0, notes: 1 } }],
  ])("preserves a project with chat-side %s on legacy Workspace delete, only detaching its pages without discarding blobs", async (_kind, state) => {
    mocks.queryRaw.mockResolvedValue([{ id: "g1" }]);
    mocks.findFirst.mockResolvedValue(state);
    const response = await DELETE(json({}, "DELETE"), groupContext);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(mocks.lockNoteOrder).toHaveBeenCalledWith(expect.anything(), "mine");
    expect(mocks.deleteMany).not.toHaveBeenCalled();
    expect(mocks.discard).not.toHaveBeenCalled();
    const updateSql = mocks.executeRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(updateSql.sql).toContain('UPDATE "notefable"."NotePage"');
    expect(updateSql.sql).toContain('SET "projectId" = NULL');
    expect(updateSql.values).toEqual(["mine", "g1"]);
  });

  it("moves a page (and its sub-pages) only into the user's own unified project locked FOR KEY SHARE, or out of any project", async () => {
    mocks.setMeta.mockResolvedValue(1);
    mocks.setGroup.mockResolvedValue(["p1", "c1"]);
    mocks.queryRaw.mockResolvedValue([]);
    expect((await PUT(json({ groupId: "someone-elses" }, "PUT"), pageContext)).status).toBe(404);
    expect(mocks.setMeta).not.toHaveBeenCalled();

    mocks.queryRaw.mockResolvedValue([{ id: "g1" }]);
    const moved = await PUT(json({ groupId: "g1" }, "PUT"), pageContext);
    expect(moved.status).toBe(200);
    expect(await moved.json()).toEqual({ id: "p1", groupId: "g1", projectId: "g1", parentId: null, ids: ["p1", "c1"] });
    const lockSql = mocks.queryRaw.mock.calls.at(-1)![0] as { sql: string; values: unknown[] };
    expect(lockSql.sql).toContain('"notefable"."ChatProject"');
    expect(lockSql.sql).toContain("FOR KEY SHARE");
    expect(lockSql.values).toEqual(["g1", "mine"]);
    expect(mocks.setMeta).toHaveBeenLastCalledWith(expect.anything(), "mine", "p1", { parentId: null });
    expect(mocks.setGroup).toHaveBeenLastCalledWith(expect.anything(), "mine", "p1", "g1");

    // Also accepts projectId alias.
    const movedByAlias = await PUT(json({ projectId: "g1" }, "PUT"), pageContext);
    expect(movedByAlias.status).toBe(200);
    expect(await movedByAlias.json()).toEqual({ id: "p1", groupId: "g1", projectId: "g1", parentId: null, ids: ["p1", "c1"] });

    expect((await PUT(json({ groupId: null }, "PUT"), pageContext)).status).toBe(200);
    expect(mocks.setGroup).toHaveBeenLastCalledWith(expect.anything(), "mine", "p1", null);

    // ゴミ箱のノート・他人のノートは動かさない（setPageMeta が 0 行）。
    mocks.setMeta.mockResolvedValue(0);
    mocks.setGroup.mockClear();
    expect((await PUT(json({ groupId: null }, "PUT"), pageContext)).status).toBe(404);
    expect(mocks.setGroup).not.toHaveBeenCalled();
    expect((await PUT(json({ groupId: 7 }, "PUT"), pageContext)).status).toBe(400);
    expect((await PUT(json({}, "PUT"), pageContext)).status).toBe(400);
  });
});
