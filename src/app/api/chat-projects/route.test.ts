import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
  find: vi.fn(), findOne: vi.fn(), aggregate: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn(), lock: vi.fn(), findFiles: vi.fn(), release: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/prisma", () => {
  const chatProject = { findMany: mocks.find, findFirst: mocks.findOne, aggregate: mocks.aggregate, create: mocks.create, updateMany: mocks.update, deleteMany: mocks.remove };
  const chatProjectFile = { findMany: mocks.findFiles };
  const tx = { chatProject, chatProjectFile, storedFile: { updateMany: mocks.release }, $executeRaw: mocks.lock };
  return { databaseSchema: "notefable", prisma: { ...tx, $transaction: async (work: (tx: unknown) => unknown) => work(tx) } };
});
import { GET, POST } from "./route";
import { PATCH, DELETE } from "./[projectId]/route";
const context = { params: Promise.resolve({ projectId: "p" }) };
const request = (body: unknown) => new Request("http://localhost/api/chat-projects", { method: "POST", body: JSON.stringify(body) });

describe("private chat projects", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.aggregate.mockResolvedValue({ _count: 0, _max: { position: null } });
    mocks.create.mockImplementation(async ({ data }) => ({ id: "p", name: data.name, position: data.position }));
    mocks.update.mockResolvedValue({ count: 1 });
    mocks.remove.mockResolvedValue({ count: 1 });
    mocks.findFiles.mockResolvedValue([]);
    mocks.findOne.mockResolvedValue({ id: "p", name: "Work", position: 0, instructions: null, _count: { notes: 0, pages: 0, files: 0 } });
  });

  it("lists only the current owner's projects in unified order", async () => {
    mocks.find.mockResolvedValue([]);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(mocks.find.mock.calls[0][0].where).toEqual({ userId: "mine" });
    expect(mocks.find.mock.calls[0][0].orderBy).toEqual([{ pinned: "desc" }, { position: "asc" }, { createdAt: "asc" }, { id: "asc" }]);
  });

  it("lists live reference notes, in-project pages, files, deduplicated knowledgeCount, position, and instructions flag", async () => {
    mocks.find
      .mockResolvedValueOnce([
        // One linked note lives inside project "a" (must not be double-counted in knowledgeCount), one is external.
        { id: "a", name: "A", position: 0, notes: [{ note: { projectId: "a" } }, { note: { projectId: "other" } }], _count: { notes: 2, pages: 4, files: 1 } },
        { id: "b", name: "B", position: 1, notes: [], _count: { notes: 0, pages: 1, files: 0 } },
      ])
      .mockResolvedValueOnce([{ id: "a" }]);
    const response = await GET();
    expect(await response.json()).toEqual({ projects: [
      { id: "a", name: "A", position: 0, description: null, icon: null, color: null, pinned: false, noteCount: 2, pageCount: 4, fileCount: 1, knowledgeCount: 6, hasInstructions: true },
      { id: "b", name: "B", position: 1, description: null, icon: null, color: null, pinned: false, noteCount: 0, pageCount: 1, fileCount: 0, knowledgeCount: 1, hasInstructions: false },
    ] });
    // ゴミ箱のページは数えず、指示の本文は一覧のために読み込まない。
    expect(mocks.find.mock.calls[0][0].select._count).toEqual({
      select: { notes: { where: { note: { deletedAt: null } } }, pages: { where: { deletedAt: null } }, files: true },
    });
    expect(mocks.find.mock.calls[0][0].select.notes).toEqual({
      where: { note: { deletedAt: null } },
      select: { note: { select: { projectId: true } } },
    });
    expect(mocks.find.mock.calls[1][0]).toEqual({ where: { userId: "mine", instructions: { not: null } }, select: { id: true } });
  });

  it("creates a project for the current owner appended at max(position) + 1", async () => {
    mocks.aggregate.mockResolvedValue({ _count: 3, _max: { position: 4 } });
    const response = await POST(request({ name: " Study ", icon: "flask", color: "orange", description: "My notes", pinned: true }));
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({
      project: { id: "p", name: "Study", position: 5, description: null, icon: null, color: null, pinned: false, noteCount: 0, pageCount: 0, fileCount: 0, knowledgeCount: 0, hasInstructions: false },
    });
    expect(mocks.create.mock.calls[0][0].data).toEqual({ name: "Study", userId: "mine", position: 5, description: "My notes", icon: "flask", color: "orange", pinned: true });
    expect(mocks.lock).toHaveBeenCalledOnce();
  });

  it("enforces the unified project limit inside the locked transaction", async () => {
    mocks.aggregate.mockResolvedValue({ _count: 50, _max: { position: 49 } });
    expect((await POST(request({ name: "Study" }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each(["", "x".repeat(61)])("rejects invalid names", async (name) => {
    expect((await POST(request({ name }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("renames only owned projects", async () => {
    const response = await PATCH(request({ name: "Work" }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      project: { id: "p", name: "Work", position: 0, description: null, icon: null, color: null, pinned: false, noteCount: 0, pageCount: 0, fileCount: 0, knowledgeCount: 0, hasInstructions: false },
    });
    expect(mocks.update).toHaveBeenCalledWith({ where: { id: "p", userId: "mine" }, data: { name: "Work" } });
    // 名前だけの変更では参照ノートに触らない（ロックも取らない）。
    expect(mocks.lock).not.toHaveBeenCalled();
  });

  it("deletes the owned project, keeps chats and pages, and releases uploaded project files", async () => {
    mocks.findFiles.mockResolvedValue([{ storagePath: "project-files/mine/a.pdf" }, { storagePath: null }]);
    expect((await DELETE(request({}), context)).status).toBe(200);
    expect(mocks.remove).toHaveBeenCalledWith({ where: { id: "p", userId: "mine" } });
    expect(mocks.release).toHaveBeenCalledWith({
      where: { userId: "mine", kind: "PROJECT_FILE", path: { in: ["project-files/mine/a.pdf"] }, deletingAt: null },
      data: { releasedAt: expect.any(Date) },
    });
  });

  it("returns 404 for another user's project without releasing files", async () => {
    mocks.findFiles.mockResolvedValue([]);
    mocks.remove.mockResolvedValue({ count: 0 });
    expect((await DELETE(request({}), context)).status).toBe(404);
    expect(mocks.release).not.toHaveBeenCalled();
  });
});
