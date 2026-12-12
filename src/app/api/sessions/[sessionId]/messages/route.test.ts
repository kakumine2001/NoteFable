import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  loadPublicSessionMessages: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { session: { findFirst: mocks.findFirst } } }));
vi.mock("@/lib/session-messages", () => ({ loadPublicSessionMessages: mocks.loadPublicSessionMessages }));

import { GET } from "./route";

const context = { params: Promise.resolve({ sessionId: "s1" }) };

describe("GET /api/sessions/[sessionId]/messages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("checks ownership before loading messages and rejects foreign or missing sessions with 404", async () => {
    mocks.findFirst.mockResolvedValue(null);
    const response = await GET(new Request("http://localhost/api/sessions/s1/messages"), context);
    expect(response.status).toBe(404);
    expect(mocks.findFirst).toHaveBeenCalledWith({ where: { id: "s1", userId: "mine" }, select: { id: true } });
    expect(mocks.loadPublicSessionMessages).not.toHaveBeenCalled();
  });

  it("returns messages with branch versions for an owned session", async () => {
    mocks.findFirst.mockResolvedValue({ id: "s1" });
    mocks.loadPublicSessionMessages.mockResolvedValue([{ id: "m1", content: "Hello" }]);
    const response = await GET(new Request("http://localhost/api/sessions/s1/messages"), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ messages: [{ id: "m1", content: "Hello" }] });
    expect(mocks.loadPublicSessionMessages).toHaveBeenCalledExactlyOnceWith("mine", "s1", { includeVersions: true });
  });

  it("still opens an owned chat that has no messages (hidden from the lists) by direct link", async () => {
    mocks.findFirst.mockResolvedValue({ id: "s1" });
    mocks.loadPublicSessionMessages.mockResolvedValue([]);
    const response = await GET(new Request("http://localhost/api/sessions/s1/messages"), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ messages: [] });
    // 開くときの所有者確認は、発言の有無を見ない。
    expect(mocks.findFirst).toHaveBeenCalledWith({ where: { id: "s1", userId: "mine" }, select: { id: true } });
  });
});
