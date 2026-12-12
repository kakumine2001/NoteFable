import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ create: vi.fn(), findMany: vi.fn(), findProject: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { session: { create: mocks.create, findMany: mocks.findMany }, chatProject: { findFirst: mocks.findProject } } }));
import { GET, POST } from "./route";

function post(body?: unknown) {
  return new Request("http://localhost/api/sessions", { method: "POST", ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
}

describe("creating a chat", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({ id: "s1", title: "New chat", icon: null });
  });

  it("creates an empty chat without a body, as before", async () => {
    expect((await POST(post())).status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).toEqual({ userId: "mine", title: "New chat", icon: null });
  });

  it("saves the icon picked before the first message together with the chat", async () => {
    expect((await POST(post({ icon: "📚" }))).status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data).toEqual({ userId: "mine", title: "New chat", icon: "📚" });
  });

  it.each([["🇯🇵"], ["👨‍👩‍👧"], ["👍🏽"], ["🗂️"]])("accepts the multi-codepoint emoji %s", async (icon) => {
    expect((await POST(post({ icon }))).status).toBe(201);
    expect(mocks.create.mock.calls[0][0].data.icon).toBe(icon);
  });

  it("treats a null icon or an unrelated body as no icon", async () => {
    await POST(post({ icon: null }));
    await POST(post({ other: 1 }));
    await POST(post("not json"));
    expect(mocks.create.mock.calls.map(([arg]) => arg.data.icon)).toEqual([null, null, null]);
  });

  it.each([["abc"], ["📚📚"], [""], [5]])("rejects %j as an icon without creating a chat", async (icon) => {
    expect((await POST(post({ icon }))).status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("creating a chat inside a project", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockResolvedValue({ id: "s1", title: "New chat", icon: null, projectId: "p1" });
    mocks.findProject.mockResolvedValue({ id: "p1" });
  });

  it("creates the chat in the project after checking that the project is the user's", async () => {
    const response = await POST(post({ icon: "📚", projectId: "p1" }));
    expect(response.status).toBe(201);
    expect((await response.json()).session.projectId).toBe("p1");
    expect(mocks.findProject).toHaveBeenCalledWith({ where: { id: "p1", userId: "mine" }, select: { id: true } });
    expect(mocks.create.mock.calls[0][0].data).toEqual({ userId: "mine", title: "New chat", icon: "📚", projectId: "p1" });
  });

  it("rejects a project that is foreign or missing with a clear message and creates nothing", async () => {
    mocks.findProject.mockResolvedValue(null);
    const response = await POST(post({ projectId: "someone-elses" }));
    expect(response.status).toBe(404);
    expect((await response.json()).error).toBe("Project not found.");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([[5], [""], [{}]])("rejects %j as a project ID without any lookup", async (projectId) => {
    expect((await POST(post({ projectId }))).status).toBe(400);
    expect(mocks.findProject).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("does not look up a project when none is given", async () => {
    await POST(post({ projectId: null }));
    await POST(post({ icon: "📚" }));
    expect(mocks.findProject).not.toHaveBeenCalled();
    expect(mocks.create.mock.calls.map(([arg]) => "projectId" in arg.data)).toEqual([false, false]);
  });
});

describe("listing chats", () => {
  it("lists every chat of the user, including the ones started in a note's AI panel", async () => {
    mocks.findMany.mockResolvedValue([]);
    expect((await GET(new Request("http://localhost/api/sessions"))).status).toBe(200);
    expect(mocks.findMany.mock.calls.at(-1)![0].where).toEqual({ userId: "mine", messages: { some: { active: true } } });
    expect(mocks.findMany.mock.calls.at(-1)![0].select.noteId).toBe(true);
  });

  it("lists only the user's own chats of one note, newest first, when a note is given", async () => {
    mocks.findMany.mockResolvedValue([]);
    expect((await GET(new Request("http://localhost/api/sessions?noteId=note1"))).status).toBe(200);
    expect(mocks.findMany.mock.calls.at(-1)![0].where).toEqual({ userId: "mine", noteId: "note1", messages: { some: { active: true } } });
    expect(mocks.findMany.mock.calls.at(-1)![0].orderBy).toEqual([{ updatedAt: "desc" }, { id: "desc" }]);
  });

  it("hides chats without a displayed message (an empty chat from an old app or tab), in the chat list and the page panel's list alike", async () => {
    vi.clearAllMocks();
    mocks.findMany.mockResolvedValue([{ id: "with-message", title: "Mitosis" }]);
    const response = await GET(new Request("http://localhost/api/sessions"));
    expect(await response.json()).toEqual({ sessions: [{ id: "with-message", title: "Mitosis" }] });
    await GET(new Request("http://localhost/api/sessions?noteId=note1"));
    // 一覧から外すだけで、消しはしない（リンクから直接開ける）。
    expect(mocks.findMany).toHaveBeenCalledTimes(2);
    for (const [args] of mocks.findMany.mock.calls) expect(args.where.messages).toEqual({ some: { active: true } });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
