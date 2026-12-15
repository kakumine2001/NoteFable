import { afterEach, describe, expect, it, vi } from "vitest";
const sdk = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock("@vercel/blob/client", () => ({ upload: sdk.upload }));
import { cleanupClientUploads, setBlobClientLoaderForTests, uploadChatFile, uploadOptionalChatFile } from "./client-chat-upload";
import { StorageLimitError } from "./usage-plans";

describe("direct client attachment uploads", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
  it("keeps binaries out of the ticket request and uses private Blob for files over 4.5MB", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ mode: "blob", uploads: [{ path: "private/path", ticket: "signed" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(6 * 1024 * 1024)], "photo.png", { type: "image/png" });
    sdk.upload.mockResolvedValue({});
    const result = await uploadChatFile(file);
    expect(result).toEqual({ ticket: "signed", path: "private/path" });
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
    const result = await uploadChatFile(file, { onProgress: progress });
    expect(result).toEqual({ ticket: "signed-small", path: "private/small" });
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
    // 小さいファイルは進み具合を返さない（タイルは輪が回るだけで、上がり終わると消える）。
    expect(progress).not.toHaveBeenCalled();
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
    await expect(uploadChatFile(file, { onProgress: progress })).resolves.toEqual({ ticket: "signed-mid", path: "private/mid" });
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

    const promise = uploadChatFile(file);
    await vi.advanceTimersByTimeAsync(15_000);
    // 20 MiB on a 2 Mbps uplink (~84s) must not be aborted by a 60s cap.
    await vi.advanceTimersByTimeAsync(90_000);
    expect(fallbackSignal.aborted).toBe(false);
    resolveFallback();

    await expect(promise).resolves.toEqual({ ticket: "signed-large-2", path: "private/large-2" });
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

    await expect(uploadChatFile(file)).rejects.toBeInstanceOf(StorageLimitError);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-large-1"] }) }));
  });
  it("chunks cleanup requests to stay within MAX_UPLOAD_FILES", async () => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const tickets = Array.from({ length: 11 }, (_, idx) => `t${idx}`);
    await cleanupClientUploads([...tickets, "t0", ""]);
    const deleteBodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1].body)).uploads as string[]);
    expect(deleteBodies.map((batch) => batch.length)).toEqual([10, 1]);
    expect(deleteBodies.flat().sort()).toEqual([...tickets].sort());
    expect(fetchMock.mock.calls.every((call) => call[1].keepalive === true)).toBe(true);
  });
  it("does not fall back on non-network server errors and cleans up temporary uploads", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/path", ticket: "signed" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(1024 * 1024)], "screen.png", { type: "image/png" });
    sdk.upload.mockRejectedValue(new Error("Vercel Blob: Access denied"));
    await expect(uploadChatFile(file)).rejects.toThrow("try sending again");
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

    const promise = uploadChatFile(file);
    const handled = expect(promise).rejects.toThrow("try sending again");
    await vi.advanceTimersByTimeAsync(30_000);
    await handled;
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-hang"] }) }));
  });
  it("cleans temporary uploads and reports failure without submitting a chat", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/path", ticket: "signed" }] })).mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    sdk.upload.mockRejectedValue(new Error("network unavailable"));
    await expect(uploadChatFile(new File(["data"], "notes.txt", { type: "text/plain" }))).rejects.toThrow("try sending again");
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed"] }) }));
  });
});

describe("cancelling an eager upload", () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it("does nothing when already cancelled", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    controller.abort();
    await expect(uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }), { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts the transfer, does not fall back, and deletes the issued ticket", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/cancel", ticket: "signed-cancel" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File([new Uint8Array(1024 * 1024)], "screen.png", { type: "image/png" });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    sdk.upload.mockImplementationOnce((_path: string, _body: File, opts: { abortSignal?: AbortSignal }) => new Promise((_resolve, reject) => {
      started();
      opts.abortSignal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    const controller = new AbortController();
    const progress = vi.fn();
    const promise = uploadChatFile(file, { signal: controller.signal, onProgress: progress });
    await startedPromise;
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(sdk.upload).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-cancel"] }) }));
    expect(progress).not.toHaveBeenCalled();
  });

  it("deletes the ticket when the transfer finishes just as it is cancelled", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/race", ticket: "signed-race" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    // SDK が中止を無視して完了を返す（行き違い）。
    sdk.upload.mockImplementationOnce(async () => { controller.abort(); return {}; });
    await expect(uploadChatFile(new File([new Uint8Array(10)], "a.png", { type: "image/png" }), { signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-race"] }) }));
  });

  it("cancels a pending ticket request", async () => {
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const promise = uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }), { signal: controller.signal });
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(sdk.upload).not.toHaveBeenCalled();
  });

  it("cancels a ticket response whose body stalls after the headers arrived", async () => {
    // 本物の fetch と同じく、中止すると読みかけの本文もエラーになる。
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => new Response(new ReadableStream({
      start(stream) {
        init.signal?.addEventListener("abort", () => stream.error(new DOMException("Aborted", "AbortError")));
      },
    }), { headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const promise = uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }), { signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(sdk.upload).not.toHaveBeenCalled();
  });

  it("aborts a local-mode PUT", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/uploads" && init?.method === "POST") return Response.json({ mode: "local", uploads: [{ path: "local/path", ticket: "signed-local" }] });
      if (url.startsWith("/api/uploads/local?")) {
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
      }
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    const promise = uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }), { signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock.mock.calls.some((call) => String(call[0]).startsWith("/api/uploads/local?"))).toBe(true));
    controller.abort();
    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["signed-local"] }) }));
  });
});

describe("uploadOptionalChatFile", () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it("drops a selection screenshot when the account changes during ticket preparation", async () => {
    const slot = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method === "POST" ? slot.promise : Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const identity = new AbortController();
    const file = new File(["private"], "selection.png", { type: "image/png" });
    const pending = uploadOptionalChatFile(file, [], identity.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    identity.abort();
    slot.resolve(Response.json({ mode: "local", uploads: [{ path: "private/file", ticket: "temp" }] }));
    await expect(pending).resolves.toBeNull();
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual(["POST", "DELETE"]);
    expect(sdk.upload).not.toHaveBeenCalled();
  });

  it("rechecks the other image bytes when a selection screenshot retries on a fresh slot", async () => {
    const sizes: number[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") return Response.json({ ok: true });
      const parsed = JSON.parse(String(init?.body));
      sizes.push(parsed.pendingImageBytes);
      if (sizes.length > 1 && parsed.pendingImageBytes) return Response.json({
        error: "Storage full", code: "storage_limit", tier: "member", used: 90, limit: 100,
      }, { status: 413 });
      return Response.json({ mode: "blob", uploads: [{ path: "private/file", ticket: "temp" }] });
    });
    vi.stubGlobal("fetch", fetchMock);
    sdk.upload.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue({});
    const selection = new File([new Uint8Array(600_000)], "selection.png", { type: "image/png" });
    const attached = new File(["12345"], "photo.png", { type: "image/png" });
    expect(await uploadOptionalChatFile(selection, [attached])).toBeNull();
    expect(sizes).toEqual([5, 5]);
    expect(sdk.upload).toHaveBeenCalledTimes(1);
  });

  it("returns the ticket, or null when the selection screenshot does not fit or fails", async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/uploads" && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body)) as { files: { name: string; size: number }[] };
        if (parsed.files[0].size > 100) {
          return new Response(JSON.stringify({ error: "Storage full", code: "storage_limit", tier: "member", used: 90, limit: 100 }), { status: 413, headers: { "Content-Type": "application/json" } });
        }
        return Response.json({ mode: "local", uploads: [{ path: "/tmp/selection", ticket: "t_selection" }] });
      }
      if (url.startsWith("/api/uploads/local?")) return new Response(null, { status: 200 });
      return Response.json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchMock);
    const makeFile = (size: number) => new File([new Uint8Array(size)], "selection.png", { type: "image/png" });
    await expect(uploadOptionalChatFile(makeFile(40))).resolves.toBe("t_selection");
    await expect(uploadOptionalChatFile(makeFile(120))).resolves.toBeNull();
    // 同じ送信の画像の大きさも申告する（合わせて入らなければ選区画像だけを外す）。文字のファイルは数えない。
    fetchMock.mockClear();
    const sent = [new File([new Uint8Array(30)], "a.png", { type: "image/png" }), new File([new Uint8Array(70)], "b.txt", { type: "text/plain" })];
    await uploadOptionalChatFile(makeFile(40), sent);
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(body.pendingImageBytes).toBe(30);
  });
});

describe("lazy @vercel/blob/client loading", () => {
  afterEach(() => {
    setBlobClientLoaderForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("releases a stalled module load, cleans up its slot and allows a fresh retry", async () => {
    vi.useFakeTimers();
    const loader = vi.fn<() => Promise<{ upload: typeof sdk.upload }>>()
      .mockReturnValueOnce(new Promise(() => {})).mockResolvedValue({ upload: sdk.upload });
    setBlobClientLoaderForTests(loader);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "DELETE"
      ? Response.json({ ok: true })
      : Response.json({ mode: "blob", uploads: [{ path: "private/test", ticket: "temporary" }] }));
    vi.stubGlobal("fetch", fetchMock);
    const file = new File(["a"], "a.txt", { type: "text/plain" });
    const failure = vi.fn();
    void uploadChatFile(file).catch(failure);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(failure).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("try sending again") }));
    expect(fetchMock).toHaveBeenLastCalledWith("/api/uploads", expect.objectContaining({ method: "DELETE" }));
    expect(sdk.upload).not.toHaveBeenCalled();
    sdk.upload.mockResolvedValue({});
    await expect(uploadChatFile(file)).resolves.toMatchObject({ ticket: "temporary" });
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it("loads the upload client once across concurrent uploads and starts it in parallel with slot preparation", async () => {
    let resolveSlot1!: (res: Response) => void;
    let resolveSlot2!: (res: Response) => void;
    let slotCall = 0;
    const fetchMock = vi.fn(() => {
      slotCall += 1;
      return new Promise<Response>((resolve) => {
        if (slotCall === 1) resolveSlot1 = resolve;
        else resolveSlot2 = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    let resolveModule!: (mod: { upload: typeof sdk.upload }) => void;
    const loader = vi.fn(() => new Promise<{ upload: typeof sdk.upload }>((resolve) => { resolveModule = resolve; }));
    setBlobClientLoaderForTests(loader);
    sdk.upload.mockResolvedValue({});

    const uploadA = uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }));
    const uploadB = uploadChatFile(new File(["b"], "b.txt", { type: "text/plain" }));

    // 両方のスロット確保が完了する前から 1 回だけ読み込みが始まっている。
    expect(loader).toHaveBeenCalledTimes(1);

    resolveSlot1(Response.json({ mode: "blob", uploads: [{ path: "private/a", ticket: "ticket-a" }] }));
    resolveSlot2(Response.json({ mode: "blob", uploads: [{ path: "private/b", ticket: "ticket-b" }] }));
    resolveModule({ upload: sdk.upload });

    await expect(Promise.all([uploadA, uploadB])).resolves.toEqual([
      { ticket: "ticket-a", path: "private/a" },
      { ticket: "ticket-b", path: "private/b" },
    ]);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(sdk.upload).toHaveBeenCalledTimes(2);
  });

  it("clears the cached promise on load failure, asks to reload the page, and retries loading on the next upload", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/first", ticket: "ticket-first" }] }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/second", ticket: "ticket-second" }] }));
    vi.stubGlobal("fetch", fetchMock);

    const loader = vi.fn<() => Promise<{ upload: typeof sdk.upload }>>()
      // Turbopack の実行時がチャンクをダウンロードできなかったときと同じ形の Error。
      .mockRejectedValueOnce(Object.assign(new Error("Failed to load chunk /_next/static/chunks/blob.js"), { name: "ChunkLoadError" }))
      .mockResolvedValueOnce({ upload: sdk.upload });
    setBlobClientLoaderForTests(loader);
    sdk.upload.mockResolvedValue({});

    // 実行時は失敗したチャンクを覚えたままにするので、送り直しではなく再読み込みを勧める。
    await expect(uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }))).rejects.toThrow("Check your connection, then reload the page.");
    expect(loader).toHaveBeenCalledTimes(1);
    expect(sdk.upload).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/uploads",
      expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["ticket-first"] }) }),
    );

    // 失敗を記憶しないので、次の試行で再度読み込みが走って成功する。
    await expect(uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }))).resolves.toEqual({
      ticket: "ticket-second",
      path: "private/second",
    });
    expect(loader).toHaveBeenCalledTimes(2);
    expect(sdk.upload).toHaveBeenCalledTimes(1);
  });

  it("keeps the upload error when the upload client fails for another reason than a download", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/other", ticket: "ticket-other" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    // モジュールの実行中に投げられたエラー（コードの不具合）は、ダウンロードの失敗ではない。
    setBlobClientLoaderForTests(() => Promise.reject(new TypeError("x is not a function")));
    await expect(uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }))).rejects.toThrow("try sending again");
  });

  it("aborts cleanly while the upload client module is still loading and does not load when already aborted", async () => {
    const loader = vi.fn(() => new Promise<{ upload: typeof sdk.upload }>(() => {}));
    setBlobClientLoaderForTests(loader);

    // すでに中止済みならモジュール読み込み自体を始めない。
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }), { signal: preAborted.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(loader).not.toHaveBeenCalled();

    // スロット確保後、モジュール読み込み待ち中に中止しても即座に AbortError で終わり、取得済みチケットを片付ける。
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ mode: "blob", uploads: [{ path: "private/wait", ticket: "ticket-wait" }] }))
      .mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);

    const controller = new AbortController();
    const promise = uploadChatFile(new File(["a"], "a.txt", { type: "text/plain" }), { signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    controller.abort();

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(sdk.upload).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/uploads",
      expect.objectContaining({ method: "DELETE", body: JSON.stringify({ uploads: ["ticket-wait"] }) }),
    );
  });
});
