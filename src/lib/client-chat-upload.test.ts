import { afterEach, describe, expect, it, vi } from "vitest";
const sdk = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock("@vercel/blob/client", () => ({ upload: sdk.upload }));
import { uploadChatFiles, uploadChatFilesWithSelection } from "./client-chat-upload";
import { StorageLimitError } from "./usage-plans";

describe("direct client attachment uploads", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
  it("keeps binaries out of the ticket request and uses private Blob for files over 4.5MB", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ mode: "blob", uploads: [{ path: "private/path", ticket: "signed" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(6 * 1024 * 1024)], "photo.png", { type: "image/png" });
    sdk.upload.mockResolvedValue({});
    const result = await uploadChatFiles([file], vi.fn());
    expect(result).toEqual(["signed"]);
    const init = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(init).toEqual({ files: [{ name: "photo.png", type: "image/png", size: file.size }] });
    expect(fetchMock.mock.calls[0][1].body.length).toBeLessThan(200);
    expect(sdk.upload).toHaveBeenCalledWith(
      "private/path",
      file,
      expect.objectContaining({
        access: "private",
        clientPayload: "signed",
        multipart: true,
        abortSignal: expect.any(AbortSignal),
        onUploadProgress: expect.any(Function),
      }),
    );
  });
  it("uploads small pasted images with a single non-streaming PUT instead of multipart/duplex streaming", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ mode: "blob", uploads: [{ path: "private/small", ticket: "signed-small" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(12 * 1024)], "image.png", { type: "image/png" });
    sdk.upload.mockResolvedValue({});
    const progress = vi.fn();
    const result = await uploadChatFiles([file], progress);
    expect(result).toEqual(["signed-small"]);
    expect(sdk.upload).toHaveBeenCalledTimes(1);
    const options = sdk.upload.mock.calls[0][2];
    expect(options).toEqual(expect.objectContaining({
      access: "private",
      clientPayload: "signed-small",
      contentType: "image/png",
      multipart: false,
      abortSignal: expect.any(AbortSignal),
    }));
    expect(options.onUploadProgress).toBeUndefined();
    expect(progress.mock.calls).toEqual([
      ["image.png", 1, 1, 0],
      ["image.png", 1, 1, 100],
    ]);
  });
  it("ignores late throttled onUploadProgress callbacks after uploadChatFiles resolves", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ mode: "blob", uploads: [{ path: "private/mid", ticket: "signed-mid" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(1024 * 1024)], "screen.png", { type: "image/png" });
    sdk.upload.mockImplementationOnce((_path: string, _body: File, opts: { onUploadProgress?: (e: { loaded: number; total: number; percentage: number }) => void }) => {
      setTimeout(() => opts.onUploadProgress?.({ loaded: file.size, total: file.size, percentage: 100 }), 100);
      return Promise.resolve({});
    });
    const progress = vi.fn();
    await expect(uploadChatFiles([file], progress)).resolves.toEqual(["signed-mid"]);
    const callsAtResolve = progress.mock.calls.length;
    await vi.advanceTimersByTimeAsync(200);
    expect(progress.mock.calls.length).toBe(callsAtResolve);
  });
  it("falls back with a fresh upload destination when streaming stalls, cleans up superseded tickets, and gives large uploads enough time", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/large-1", ticket: "signed-large-1" }] }))
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/large-2", ticket: "signed-large-2" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(20 * 1024 * 1024)], "large.png", { type: "image/png" });
    let resolveFallback!: () => void;
    let fallbackSignal!: AbortSignal;
    sdk.upload
      .mockImplementationOnce((_path: string, _body: File, opts: { abortSignal?: AbortSignal }) => new Promise((_resolve, reject) => {
        opts.abortSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }))
      .mockImplementationOnce((_path: string, _body: File, opts: { abortSignal?: AbortSignal }) => new Promise<void>((resolve, reject) => {
        fallbackSignal = opts.abortSignal!;
        resolveFallback = resolve;
        opts.abortSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      }));

    const promise = uploadChatFiles([file], vi.fn());
    await vi.advanceTimersByTimeAsync(15_000);
    // 20 MiB on a 2 Mbps uplink (~84s) must not be aborted by a 60s cap.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fallbackSignal.aborted).toBe(false);
    resolveFallback();

    await expect(promise).resolves.toEqual(["signed-large-2"]);
    expect(sdk.upload).toHaveBeenCalledTimes(2);
    expect(sdk.upload.mock.calls[0][0]).toBe("private/large-1");
    expect(sdk.upload.mock.calls[0][2].onUploadProgress).toEqual(expect.any(Function));
    expect(sdk.upload.mock.calls[1][0]).toBe("private/large-2");
    expect(sdk.upload.mock.calls[1][2].clientPayload).toBe("signed-large-2");
    expect(sdk.upload.mock.calls[1][2].onUploadProgress).toBeUndefined();
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-large-1"] }) }));
  });
  it("preserves StorageLimitError when a fallback ticket request hits the storage limit", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/large-1", ticket: "signed-large-1" }] }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Storage full", code: "storage_limit", tier: "member", used: 100, limit: 100 }), { status: 413, headers: { "Content-Type": "application/json" } }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(1024 * 1024)], "screen.png", { type: "image/png" });
    sdk.upload.mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await expect(uploadChatFiles([file], vi.fn())).rejects.toBeInstanceOf(StorageLimitError);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-large-1"] }) }));
  });
  it("chunks cleanup requests to stay within MAX_UPLOAD_FILES when a 10-file upload fails after a retry replacement", async () => {
    const initialSlots = Array.from({ length: 10 }, (_, idx) => ({ path: `private/p${idx}`, ticket: `t${idx}` }));
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: initialSlots }))
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/p0-retry", ticket: "t0-retry" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const files = Array.from({ length: 10 }, (_, idx) => new File([new Uint8Array(1024 * 1024)], `f${idx}.png`, { type: "image/png" }));
    sdk.upload
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new Error("fallback failed"));

    await expect(uploadChatFiles(files, vi.fn())).rejects.toThrow("try sending again");
    const deleteBodies = fetchMock.mock.calls
      .filter((call) => call[0] === "/api/uploads" && call[1]?.method === "DELETE")
      .map((call) => JSON.parse(String(call[1].body)).uploads as string[]);
    expect(deleteBodies.length).toBe(2);
    expect(deleteBodies.every((batch) => batch.length <= 10)).toBe(true);
    expect(deleteBodies.flat().sort()).toEqual([...initialSlots.map((slot) => slot.ticket), "t0-retry"].sort());
  });
  it("does not fall back on non-network server errors and cleans up temporary uploads", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/path", ticket: "signed" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(1024 * 1024)], "screen.png", { type: "image/png" });
    sdk.upload.mockRejectedValue(new Error("Vercel Blob: Access denied"));
    await expect(uploadChatFiles([file], vi.fn())).rejects.toThrow("try sending again");
    expect(sdk.upload).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed"] }) }));
  });
  it("times out a hanging upload even if the underlying SDK ignores abortSignal", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/hang", ticket: "signed-hang" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(12 * 1024)], "image.png", { type: "image/png" });
    sdk.upload.mockReturnValue(new Promise(() => {}));

    const promise = uploadChatFiles([file], vi.fn());
    const handled = expect(promise).rejects.toThrow("try sending again");
    await vi.advanceTimersByTimeAsync(30_000);
    await handled;
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-hang"] }) }));
  });
  it("cleans temporary uploads and reports failure without submitting a chat", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/path", ticket: "signed" }] })).mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    sdk.upload.mockRejectedValue(new Error("network unavailable"));
    await expect(uploadChatFiles([new File(["data"], "notes.txt", { type: "text/plain" })], vi.fn())).rejects.toThrow("try sending again");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed"] }) }));
  });
});

const makeFile = (name: string, size: number) => new File([new Uint8Array(size)], name, { type: "image/png" });

describe("uploadChatFilesWithSelection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("checks user attachments and selection screenshot together, and drops only the screenshot when combined storage exceeds the limit", async () => {
    const seenBatches: string[][] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/uploads" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { files: { name: string; size: number }[] };
        seenBatches.push(parsed.files.map((item) => item.name));
        const total = parsed.files.reduce((sum, item) => sum + item.size, 0);
        if (total > 100) {
          return new Response(
            JSON.stringify({ error: "Storage full", code: "storage_limit", tier: "member", used: 90, limit: 100 }),
            { status: 413, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            mode: "local",
            uploads: parsed.files.map((item, idx) => ({ path: `/tmp/${item.name}`, ticket: `t_${idx}_${item.name}` })),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.startsWith("/api/uploads/local?")) {
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Combined 70 + 40 = 110 > 100, user file alone 70 <= 100 -> drops only selection screenshot.
    const result = await uploadChatFilesWithSelection([makeFile("photo.png", 70)], makeFile("selection.png", 40), () => {});
    expect(result).toEqual({ tickets: ["t_0_photo.png"], selectionDropped: true });
    expect(seenBatches).toEqual([["photo.png", "selection.png"], ["photo.png"]]);

    // When only the selection screenshot exceeds remaining storage (no manual files), degrade cleanly to text-only.
    seenBatches.length = 0;
    const textOnly = await uploadChatFilesWithSelection([], makeFile("selection.png", 120), () => {});
    expect(textOnly).toEqual({ tickets: [], selectionDropped: true });
    expect(seenBatches).toEqual([["selection.png"]]);

    // When the user's own file exceeds storage on its own, propagate StorageLimitError.
    await expect(
      uploadChatFilesWithSelection([makeFile("huge.png", 120)], makeFile("selection.png", 40), () => {}),
    ).rejects.toBeInstanceOf(StorageLimitError);
  });
});
