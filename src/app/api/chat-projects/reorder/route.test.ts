import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(),
  sql: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "mine" }) }));
vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable",
  prisma: {
    $transaction: async (work: (tx: unknown) => unknown) => work({
      chatProject: { findMany: mocks.findMany },
      $executeRaw: mocks.sql,
    }),
  },
}));
import { POST } from "./route";

const req = (body: unknown) => new Request("http://localhost/api/chat-projects/reorder", { method: "POST", body: JSON.stringify(body) });

describe("POST /api/chat-projects/reorder", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("reorders owned projects and updates pinned when moved across the pinned boundary", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "p1", position: 0, pinned: true },
      { id: "p2", position: 1, pinned: false },
      { id: "p3", position: 2, pinned: false },
    ]);
    const response = await POST(req({ id: "p3", targetId: "p1", after: false }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      items: [
        { id: "p3", position: 1, pinned: true },
        { id: "p1", position: 2 },
        { id: "p2", position: 3 },
      ],
    });
    expect(mocks.findMany.mock.calls[0][0].where).toEqual({ userId: "mine" });
    // lock + position update + pinned update
    expect(mocks.sql).toHaveBeenCalledTimes(3);
  });

  it("refuses another user's project without writing order", async () => {
    mocks.findMany.mockResolvedValue([{ id: "p1", position: 0, pinned: false }]);
    const response = await POST(req({ id: "foreign", targetId: "p1", after: true }));
    expect(response.status).toBe(404);
    expect(mocks.sql).toHaveBeenCalledTimes(1); // advisory lock only
  });

  it("rejects malformed input before touching the database", async () => {
    for (const body of [{ id: "", targetId: "p1", after: true }, { id: "p1", targetId: "p2", after: "yes" }]) {
      expect((await POST(req(body))).status).toBe(400);
    }
    expect(mocks.findMany).not.toHaveBeenCalled();
  });
});
