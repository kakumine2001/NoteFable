import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  aggregate: vi.fn(), create: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn(), findFiles: vi.fn(), discard: vi.fn(),
  lock: vi.fn(), queryRaw: vi.fn(), setMeta: vi.fn(), setGroup: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/stored-files", () => ({ discardStoredFiles: mocks.discard }));
// 親子とプロジェクトの書き込み（生の SQL）は note-tree-server に任せる。ここではどう呼ぶかだけを確かめる。
vi.mock("@/lib/note-tree-server", () => ({ lockNoteOrder: async () => {}, setPageMeta: mocks.setMeta, setSubtreeGroup: mocks.setGroup }));
vi.mock("@/lib/prisma", () => {
  const chatProject = { aggregate: mocks.aggregate, create: mocks.create, updateMany: mocks.updateMany, deleteMany: mocks.deleteMany };
  const chatProjectFile = { findMany: mocks.findFiles };
  return {
    databaseSchema: "notefable",
    prisma: {
      chatProject,
      chatProjectFile,
      $transaction: async (fn: (tx: unknown) => unknown) => fn({ chatProject, $executeRaw: mocks.lock, $queryRaw: mocks.queryRaw }),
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
    mocks.findFiles.mockResolvedValue([]);
  });

  it("creates a unified project at the end of the user's list under the per-user lock with a cleaned name", async () => {
    mocks.aggregate.mockResolvedValue({ _count: 2, _max: { position: 5 } });
    mocks.create.mockImplementation(async ({ data }) => ({ id: "g9", name: data.name, position: data.position }));
    const response = await POST(json({ name: "  Work   notes " }));
    expect(response.status).toBe(201);
    expect(mocks.lock).toHaveBeenCalledOnce();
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

  it("renames and deletes only the user's own unified project, discarding its uploaded files on delete", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });
    expect((await PATCH(json({ name: "Ideas" }, "PATCH"), groupContext)).status).toBe(200);
    expect(mocks.updateMany).toHaveBeenCalledWith({ where: { id: "g1", userId: "mine" }, data: { name: "Ideas" } });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    expect((await PATCH(json({ name: "Ideas" }, "PATCH"), groupContext)).status).toBe(404);

    // Deleting another user's or missing project returns 404 and does not discard files.
    mocks.deleteMany.mockResolvedValue({ count: 0 });
    expect((await DELETE(json({}, "DELETE"), groupContext)).status).toBe(404);
    expect(mocks.discard).not.toHaveBeenCalled();

    // Deleting an owned project removes it and hands its uploaded project files to storage cleanup.
    mocks.findFiles.mockResolvedValue([{ storagePath: "project-files/mine/doc.pdf" }, { storagePath: null }]);
    mocks.deleteMany.mockResolvedValue({ count: 1 });
    expect((await DELETE(json({}, "DELETE"), groupContext)).status).toBe(200);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: "g1", userId: "mine" } });
    expect(mocks.discard).toHaveBeenCalledWith(["project-files/mine/doc.pdf"]);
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
