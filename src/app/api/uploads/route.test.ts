import type * as NextServer from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  after: [] as Array<() => unknown>,
  cleanup: vi.fn(),
  room: vi.fn(),
  maintenance: vi.fn(),
  optionalEnv: vi.fn(),
  userId: "owner",
}));
vi.mock("next/server", async (load) => ({ ...(await load<typeof NextServer>()), after: (task: () => unknown) => { mocks.after.push(task); } }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: mocks.userId }) }));
vi.mock("@/lib/env", () => ({ optionalEnv: mocks.optionalEnv, getCookieSecret: () => "upload-route-secret" }));
vi.mock("@/lib/chat-uploads", async (load) => ({
  ...(await load<typeof import("@/lib/chat-uploads")>()),
  cleanupExpiredChatUploads: mocks.cleanup,
}));
vi.mock("@/lib/stored-files", () => ({
  assertStorageRoom: mocks.room,
  scheduleStorageMaintenance: mocks.maintenance,
  storageLimitResponse: (error: { message: string }) => Response.json({ error: error.message, code: "storage_limit" }, { status: 413 }),
}));
import { StorageLimitError } from "@/lib/usage-plans";
import { POST } from "./route";

const post = (files: unknown, extra: Record<string, unknown> = {}) =>
  POST(new Request("http://localhost/api/uploads", { method: "POST", body: JSON.stringify({ files, ...extra }) }));
let users = 0;

describe("POST /api/uploads", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.after.length = 0;
    mocks.optionalEnv.mockReturnValue("token");
    mocks.room.mockResolvedValue(undefined);
    // 利用者ごとの片付けは 5 分に 1 回なので、テストごとに別の利用者にする。
    mocks.userId = `owner-${++users}`;
  });

  it("issues tickets without waiting for the expired-upload sweep, which runs after the response", async () => {
    // Blob の list / del が遅くても（ここでは終わらない）凭证はすぐ返る。
    mocks.cleanup.mockReturnValue(new Promise(() => {}));
    const response = await post([{ name: "photo.png", type: "image/png", size: 10 }]);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.uploads).toHaveLength(1);
    expect(body.uploads[0].path).toMatch(new RegExp(`^chat-uploads/${mocks.userId}/`));
    expect(mocks.cleanup).not.toHaveBeenCalled();
    expect(mocks.after).toHaveLength(1);
    void mocks.after[0]();
    expect(mocks.cleanup).toHaveBeenCalledWith(mocks.userId);
    expect(mocks.maintenance).toHaveBeenCalled();
  });

  it("sweeps a user's expired uploads at most once every few minutes, even when files upload one by one", async () => {
    for (const name of ["a.txt", "b.txt", "c.txt"]) {
      expect((await post([{ name, type: "text/plain", size: 10 }])).status).toBe(200);
    }
    expect(mocks.after).toHaveLength(1);
    mocks.userId = `owner-${++users}`;
    await post([{ name: "d.txt", type: "text/plain", size: 10 }]);
    expect(mocks.after).toHaveLength(2);
  });

  it("logs a failed sweep instead of failing anything", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.cleanup.mockRejectedValue(new Error("blob down"));
    const response = await post([{ name: "notes.txt", type: "text/plain", size: 10 }]);
    expect(response.status).toBe(200);
    await mocks.after[0]();
    expect(error).toHaveBeenCalledWith("Chat upload cleanup failed", "blob down");
    error.mockRestore();
  });

  it("still checks storage room for images before issuing tickets", async () => {
    mocks.room.mockRejectedValue(new StorageLimitError("Storage is full.", "guest", 100, 100));
    const response = await post([{ name: "photo.png", type: "image/png", size: 10 }]);
    expect(response.status).toBe(413);
    expect((await response.json()).code).toBe("storage_limit");
    expect(mocks.room).toHaveBeenCalledWith({ id: mocks.userId }, 10);
    expect(mocks.after).toHaveLength(0);
  });

  it("counts images already uploaded for the same send so a selection screenshot is refused when both do not fit", async () => {
    await post([{ name: "selection.png", type: "image/png", size: 10 }], { pendingImageBytes: 500 });
    expect(mocks.room).toHaveBeenCalledWith({ id: mocks.userId }, 510);
    // 文字だけのファイルは容量に数えないので、申告があっても確かめない。おかしな値は無視する。
    mocks.room.mockClear();
    await post([{ name: "notes.txt", type: "text/plain", size: 10 }], { pendingImageBytes: 500 });
    expect(mocks.room).not.toHaveBeenCalled();
    await post([{ name: "photo.png", type: "image/png", size: 10 }], { pendingImageBytes: "lots" });
    await post([{ name: "photo.png", type: "image/png", size: 10 }], { pendingImageBytes: -5 });
    expect(mocks.room.mock.calls.map((call) => call[1])).toEqual([10, 10]);
  });
});
