import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ head: vi.fn(), read: vi.fn(), remove: vi.fn(), optionalEnv: vi.fn() }));
vi.mock("@vercel/blob", () => ({ head: mocks.head, list: vi.fn(), del: vi.fn() }));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.read, deleteStoredImage: mocks.remove }));
vi.mock("@/lib/env", () => ({ optionalEnv: mocks.optionalEnv, getCookieSecret: () => "upload-test-secret" }));
import { issueUploadTicket } from "@/lib/chat-upload-ticket";
import { CHAT_UPLOAD_READ_CONCURRENCY, loadChatUploads, mapWithConcurrency, parseUploadReferences, removeChatUploads } from "@/lib/chat-uploads";

describe("private attachment resolution", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.optionalEnv.mockReturnValue("configured"); mocks.remove.mockResolvedValue(undefined); });
  const metadata = { name: "notes.txt", type: "text/plain", size: 8 };
  it("loads only signed owner references and deletes the temporary original", async () => {
    const { ticket, path } = await issueUploadTicket("owner", metadata);
    mocks.head.mockResolvedValue({ size: 8, contentType: "text/plain" });
    mocks.read.mockResolvedValue(Buffer.from("abcdefgh"));
    const files = await loadChatUploads([ticket], "owner");
    expect(await files[0].text()).toBe("abcdefgh");
    expect(mocks.read).toHaveBeenCalledWith(path, 8);
    expect(mocks.remove).toHaveBeenCalledWith(path);
  });
  it("blocks other users, forged refs, duplicates and totals before reading", async () => {
    const { ticket } = await issueUploadTicket("owner", metadata);
    await expect(loadChatUploads([ticket], "other")).rejects.toThrow();
    await removeChatUploads([ticket], "other");
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.remove).not.toHaveBeenCalled();
    expect(() => parseUploadReferences(JSON.stringify([ticket, ticket]))).toThrow();
    expect(() => parseUploadReferences("not-json")).toThrow();
    const large = await issueUploadTicket("owner", { ...metadata, size: 20 * 1024 * 1024 });
    const legacy = Array.from({ length: 5 }, () => ({ name: "x.txt", type: "text/plain", size: 20 * 1024 * 1024 } as File));
    await expect(loadChatUploads([large.ticket], "owner", legacy)).rejects.toThrow("Total upload");
    expect(mocks.head).not.toHaveBeenCalled();
  });
  it("rejects actual size/type mismatches and cleans up after read failures", async () => {
    const { ticket } = await issueUploadTicket("owner", metadata);
    mocks.head.mockResolvedValue({ size: 9, contentType: "text/plain" });
    await expect(loadChatUploads([ticket], "owner")).rejects.toThrow("metadata");
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.remove).toHaveBeenCalled();
    mocks.head.mockResolvedValue({ size: 8, contentType: "text/plain" });
    mocks.read.mockResolvedValue(Buffer.from("short"));
    await expect(loadChatUploads([ticket], "owner")).rejects.toThrow("Incomplete");
  });
});

describe("parallel attachment reads", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.optionalEnv.mockReturnValue("configured"); mocks.remove.mockResolvedValue(undefined); });

  it("reads several uploads at once (at most 4) and keeps their order", async () => {
    const issued = await Promise.all(Array.from({ length: 6 }, (_, index) => issueUploadTicket("owner", { name: `f${index}.txt`, type: "text/plain", size: 2 })));
    let inFlight = 0;
    let peak = 0;
    const gates = new Map<string, () => void>();
    mocks.head.mockImplementation(async () => ({ size: 2, contentType: "text/plain" }));
    mocks.read.mockImplementation((path: string) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<Buffer>((resolve) => {
        gates.set(path, () => { inFlight -= 1; resolve(Buffer.from(String(issued.findIndex((item) => item.path === path)).padStart(2, "0"))); });
      });
    });
    const loading = loadChatUploads(issued.map((item) => item.ticket), "owner", [new File(["legacy"], "legacy.txt", { type: "text/plain" })]);
    await vi.waitFor(() => expect(gates.size).toBe(4));
    // 後ろのものから終わっても、順番は送られた順。
    for (const path of [...gates.keys()].reverse()) gates.get(path)!();
    await vi.waitFor(() => expect(gates.size).toBe(6));
    for (const item of issued.slice(4).reverse()) gates.get(item.path)!();
    const files = await loading;
    expect(peak).toBe(CHAT_UPLOAD_READ_CONCURRENCY);
    expect(files.map((file) => file.name)).toEqual(["legacy.txt", "f0.txt", "f1.txt", "f2.txt", "f3.txt", "f4.txt", "f5.txt"]);
    expect(await Promise.all(files.slice(1).map((file) => file.text()))).toEqual(["00", "01", "02", "03", "04", "05"]);
    expect(mocks.remove).toHaveBeenCalledTimes(6);
  });

  it("stops starting new reads after a failure and still removes every temporary upload", async () => {
    const issued = await Promise.all(Array.from({ length: 6 }, (_, index) => issueUploadTicket("owner", { name: `f${index}.txt`, type: "text/plain", size: 2 })));
    mocks.head.mockImplementation(async () => ({ size: 2, contentType: "text/plain" }));
    mocks.read.mockImplementation(async (path: string) => {
      if (path === issued[1].path) throw new Error("blob read failed");
      return Buffer.from("ok");
    });
    await expect(loadChatUploads(issued.map((item) => item.ticket), "owner")).rejects.toThrow("blob read failed");
    expect(mocks.read.mock.calls.length).toBeLessThan(6);
    expect(mocks.remove).toHaveBeenCalledTimes(6);
  });
});

describe("mapWithConcurrency", () => {
  it("returns results in input order and handles empty input", async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
    expect(await mapWithConcurrency([30, 10, 20], 2, (value) => new Promise((resolve) => setTimeout(() => resolve(value / 10), value)))).toEqual([3, 1, 2]);
  });
});
