import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findProject: vi.fn(), updateProject: vi.fn(), deleteProject: vi.fn(), findFiles: vi.fn(), releaseFiles: vi.fn(),
  findNotes: vi.fn(), deleteLinks: vi.fn(), createLinks: vi.fn(), lock: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/prisma", () => {
  const tx = {
    chatProject: { findFirst: mocks.findProject, updateMany: mocks.updateProject, deleteMany: mocks.deleteProject },
    chatProjectFile: { findMany: mocks.findFiles },
    storedFile: { updateMany: mocks.releaseFiles },
    notePage: { findMany: mocks.findNotes },
    chatProjectNote: { deleteMany: mocks.deleteLinks, createMany: mocks.createLinks },
    $executeRaw: mocks.lock,
  };
  return { prisma: { ...tx, $transaction: async (work: (client: unknown) => unknown) => work(tx) } };
});
import { DELETE, GET, PATCH } from "./route";

const context = { params: Promise.resolve({ projectId: "p" }) };
const patch = (body: unknown) => PATCH(new Request("http://localhost/api/chat-projects/p", { method: "PATCH", body: typeof body === "string" ? body : JSON.stringify(body) }), context);
const summary = { id: "p", name: "Work", position: 0, instructions: "Be brief", _count: { notes: 2, pages: 1, files: 0 } };
// 検証が失敗した要求は、トランザクション内で何も書き込まない。
const wrote = () => mocks.updateProject.mock.calls.length + mocks.deleteLinks.mock.calls.length + mocks.createLinks.mock.calls.length;

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findProject.mockResolvedValue(summary);
  mocks.updateProject.mockResolvedValue({ count: 1 });
  mocks.findNotes.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({ id, projectId: null })));
});

describe("reading a project's settings", () => {
  it("returns the instructions, live notes, in-project pages, and uploaded files in order", async () => {
    mocks.findProject.mockResolvedValue({
      id: "p",
      name: "Work",
      position: 2,
      description: "Notes",
      icon: "flask",
      color: "orange",
      pinned: true,
      instructions: "Be brief",
      notes: [
        { note: { id: "n2", title: "B", icon: "📚", projectId: null } },
        { note: { id: "n1", title: "A", icon: null, projectId: "other" } },
        // Explicit links for in-project pages stay valid and carry inProject: true.
        { note: { id: "own1", title: "Own", icon: null, projectId: "p" } },
      ],
      pages: [
        { id: "own1", kind: "note", title: "Own", icon: null, parentId: null, position: 1, updatedAt: new Date("2026-12-02T00:00:00.000Z") },
      ],
      files: [{ id: "f1", filename: "spec.pdf", mimeType: "application/pdf", size: 1200, extractedText: "hello", createdAt: new Date("2026-12-01T00:00:00.000Z") }],
    });
    const response = await GET(new Request("http://localhost/api/chat-projects/p"), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      project: {
        id: "p",
        name: "Work",
        position: 2,
        description: "Notes",
        icon: "flask",
        color: "orange",
        pinned: true,
        instructions: "Be brief",
        notes: [
          { id: "n2", title: "B", icon: "📚", inProject: false },
          { id: "n1", title: "A", icon: null, inProject: false },
          { id: "own1", title: "Own", icon: null, inProject: true },
        ],
        pages: [{ id: "own1", kind: "note", title: "Own", icon: null, parentId: null, position: 1, updatedAt: "2026-12-02T00:00:00.000Z" }],
        files: [{ id: "f1", filename: "spec.pdf", mimeType: "application/pdf", size: 1200, hasText: true, isImage: false, createdAt: "2026-12-01T00:00:00.000Z" }],
      },
    });
    const query = mocks.findProject.mock.calls[0][0];
    expect(query.where).toEqual({ id: "p", userId: "mine" });
    expect(query.select.notes.where).toEqual({ note: { userId: "mine", deletedAt: null } });
    expect(query.select.notes.orderBy).toEqual([{ position: "asc" }, { createdAt: "asc" }]);
    expect(query.select.pages.where).toEqual({ userId: "mine", deletedAt: null });
  });

  it("returns 404 for a project that is not the user's", async () => {
    mocks.findProject.mockResolvedValue(null);
    expect((await GET(new Request("http://localhost/api/chat-projects/p"), context)).status).toBe(404);
  });
});

describe("saving a project's instructions and reference notes", () => {
  it("saves trimmed instructions and returns the summary", async () => {
    const response = await patch({ instructions: "  Answer in Japanese.\n" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      project: { id: "p", name: "Work", position: 0, description: null, icon: null, color: null, pinned: false, noteCount: 2, pageCount: 1, fileCount: 0, knowledgeCount: 3, hasInstructions: true },
    });
    expect(mocks.updateProject).toHaveBeenCalledWith({ where: { id: "p", userId: "mine" }, data: { instructions: "Answer in Japanese." } });
    expect(mocks.deleteLinks).not.toHaveBeenCalled();
  });

  it.each([[""], ["   \n"], [null]])("clears the instructions for %j", async (instructions) => {
    expect((await patch({ instructions })).status).toBe(200);
    expect(mocks.updateProject.mock.calls[0][0].data).toEqual({ instructions: null });
  });

  it("changes name and instructions together", async () => {
    await patch({ name: " Mail ", instructions: "Polite." });
    expect(mocks.updateProject.mock.calls[0][0].data).toEqual({ name: "Mail", instructions: "Polite." });
  });

  it("accepts exactly 4000 characters and rejects 4001", async () => {
    expect((await patch({ instructions: "x".repeat(4000) })).status).toBe(200);
    mocks.updateProject.mockClear();
    expect((await patch({ instructions: "x".repeat(4001) })).status).toBe(400);
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("accepts 4000 characters that grow when JSON-escaped", async () => {
    expect((await patch({ instructions: '"\n'.repeat(2000) })).status).toBe(200);
  });

  it.each([[5], [{}], ["a\u0000b"]])("rejects instructions %j", async (instructions) => {
    expect((await patch({ instructions })).status).toBe(400);
    expect(wrote()).toBe(0);
  });

  it("replaces the reference notes in the order given, in one locked transaction", async () => {
    const response = await patch({ noteIds: ["n2", "n1"] });
    expect(response.status).toBe(200);
    expect(mocks.lock).toHaveBeenCalledOnce();
    // 自分の生きたノートかを自分の ID で確かめる。
    expect(mocks.findNotes).toHaveBeenCalledWith({ where: { id: { in: ["n2", "n1"] }, userId: "mine", deletedAt: null }, select: { id: true } });
    expect(mocks.deleteLinks).toHaveBeenCalledWith({ where: { projectId: "p" } });
    expect(mocks.createLinks).toHaveBeenCalledWith({ data: [{ projectId: "p", noteId: "n2", position: 0 }, { projectId: "p", noteId: "n1", position: 1 }] });
    expect(mocks.updateProject).not.toHaveBeenCalled();
  });

  it("keeps explicit links for pages that also live inside the same project", async () => {
    mocks.findNotes.mockResolvedValue([{ id: "in-proj" }, { id: "ext-1" }]);
    const response = await patch({ noteIds: ["in-proj", "ext-1"] });
    expect(response.status).toBe(200);
    expect(mocks.deleteLinks).toHaveBeenCalledWith({ where: { projectId: "p" } });
    expect(mocks.createLinks).toHaveBeenCalledWith({
      data: [
        { projectId: "p", noteId: "in-proj", position: 0 },
        { projectId: "p", noteId: "ext-1", position: 1 },
      ],
    });
  });

  it("clears every reference note with an empty list", async () => {
    expect((await patch({ noteIds: [] })).status).toBe(200);
    expect(mocks.deleteLinks).toHaveBeenCalledWith({ where: { projectId: "p" } });
    expect(mocks.createLinks).not.toHaveBeenCalled();
    expect(mocks.findNotes).not.toHaveBeenCalled();
  });

  it("writes nothing when one of the notes is foreign, unknown or in the trash", async () => {
    // 他人・存在しない・ゴミ箱のノートは、所有と deletedAt の条件で見つからない。
    mocks.findNotes.mockResolvedValue([{ id: "n1" }]);
    const response = await patch({ name: "New name", instructions: "Hi", noteIds: ["n1", "someone-elses"] });
    expect(response.status).toBe(404);
    expect(wrote()).toBe(0);
  });

  it.each([
    [["a", "b", "c", "d", "e", "f"]],
    [["a", "a"]],
    [["a", ""]],
    [["a", 1]],
    [["x".repeat(101)]],
    ["a"],
    [null],
  ])("rejects the note list %j without touching the database", async (noteIds) => {
    expect((await patch({ noteIds })).status).toBe(400);
    expect(mocks.findNotes).not.toHaveBeenCalled();
    expect(wrote()).toBe(0);
  });

  it("allows five notes", async () => {
    expect((await patch({ noteIds: ["a", "b", "c", "d", "e"] })).status).toBe(200);
    expect(mocks.createLinks.mock.calls[0][0].data).toHaveLength(5);
  });

  it("returns 404 for another user's project and writes nothing", async () => {
    mocks.findProject.mockResolvedValue(null);
    expect((await patch({ instructions: "Hi", noteIds: ["n1"] })).status).toBe(404);
    expect(mocks.findProject.mock.calls[0][0].where).toEqual({ id: "p", userId: "mine" });
    expect(mocks.findNotes).not.toHaveBeenCalled();
    expect(wrote()).toBe(0);
  });

  it.each([[{}], [{ other: 1 }], ["not json"], ["[]"]])("rejects the request %j that changes nothing", async (body) => {
    expect((await patch(body)).status).toBe(400);
    expect(wrote()).toBe(0);
  });

  it("rejects an oversized request body", async () => {
    expect((await patch({ instructions: "x".repeat(20000) })).status).toBe(413);
  });
});

describe("deleting a unified project via /api/chat-projects/:id", () => {
  it("starts the grace period for project files only after an owned project is deleted", async () => {
    mocks.findFiles.mockResolvedValue([{ storagePath: "project-files/mine/doc.pdf" }, { storagePath: null }]);
    mocks.deleteProject.mockResolvedValue({ count: 0 });
    expect((await DELETE(new Request("http://localhost/api/chat-projects/p", { method: "DELETE" }), context)).status).toBe(404);
    expect(mocks.releaseFiles).not.toHaveBeenCalled();

    mocks.deleteProject.mockClear();
    mocks.deleteProject.mockResolvedValue({ count: 1 });
    mocks.lock.mockClear();
    const response = await DELETE(new Request("http://localhost/api/chat-projects/p", { method: "DELETE" }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    // ページの移動・複製・並べ替え・復元と同じロック順で直列化してから削除する。
    expect(mocks.lock.mock.calls.map(call => call[1])).toEqual(["note-order:mine", "p", "notefable-project-files:p"]);
    expect(mocks.lock.mock.invocationCallOrder[2]).toBeLessThan(mocks.deleteProject.mock.invocationCallOrder[0]);
    expect(mocks.deleteProject).toHaveBeenCalledWith({ where: { id: "p", userId: "mine" } });
    expect(mocks.findFiles).toHaveBeenCalledWith({ where: { projectId: "p", project: { userId: "mine" } }, select: { storagePath: true } });
    expect(mocks.releaseFiles).toHaveBeenCalledExactlyOnceWith({
      where: { userId: "mine", kind: "PROJECT_FILE", path: { in: ["project-files/mine/doc.pdf"] }, deletingAt: null },
      data: { releasedAt: expect.any(Date) },
    });
  });
});
