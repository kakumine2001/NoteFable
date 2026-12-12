import { describe, expect, it, vi } from "vitest";
import { EAGER_UPLOAD_MAX_AGE_MS, EagerUploads, failedStorageLimit, failedUploadMessage, hasPendingUploads, type EagerUploader } from "./eager-uploads";
import { StorageLimitError } from "./usage-plans";

type Call = {
  file: File;
  signal: AbortSignal;
  progress: (percentage: number) => void;
  resolve: (ticket?: string) => void;
  reject: (error: unknown) => void;
};

function harness(options: { concurrency?: number } = {}) {
  const calls: Call[] = [];
  const cleaned: string[] = [];
  const storageLimits: StorageLimitError[] = [];
  let clock = 1_000_000;
  let tickets = 0;
  const upload: EagerUploader = (file, { signal, onProgress }) => new Promise((resolve, reject) => {
    calls.push({
      file,
      signal,
      progress: onProgress,
      resolve: (ticket = `ticket-${++tickets}`) => resolve({ ticket, path: `chat-uploads/u/${ticket}` }),
      reject,
    });
  });
  const uploads = new EagerUploads({
    upload,
    cleanup: (list) => cleaned.push(...list),
    concurrency: options.concurrency,
    now: () => clock,
    onStorageLimit: (error) => storageLimits.push(error),
  });
  return {
    uploads,
    calls,
    cleaned,
    storageLimits,
    advance: (ms: number) => { clock += ms; },
  };
}

const file = (name: string) => new File([name], name, { type: "text/plain" });
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("eager composer uploads", () => {
  it("starts uploading right away, at most three at a time, and reports progress", async () => {
    const { uploads, calls } = harness();
    const listener = vi.fn();
    uploads.subscribe(listener);
    for (const id of ["a", "b", "c", "d"]) uploads.start(id, file(id));
    expect(calls.map((call) => call.file.name)).toEqual(["a", "b", "c"]);
    expect(uploads.get("d")).toEqual({ status: "uploading", progress: null });
    calls[0].progress(41.6);
    expect(uploads.get("a")).toEqual({ status: "uploading", progress: 42 });
    calls[0].resolve();
    await flush();
    // 1 件終わると、待っていた 4 件目が始まる。
    expect(calls.map((call) => call.file.name)).toEqual(["a", "b", "c", "d"]);
    expect(uploads.get("a")).toMatchObject({ status: "ready", ticket: "ticket-1" });
    expect(hasPendingUploads(uploads.getSnapshot(), ["a"])).toBe(false);
    expect(hasPendingUploads(uploads.getSnapshot(), ["a", "b"])).toBe(true);
    expect(listener).toHaveBeenCalled();
  });

  it("ignores duplicate starts for the same attachment", () => {
    const { uploads, calls } = harness();
    uploads.start("a", file("a"));
    uploads.start("a", file("a"));
    expect(calls).toHaveLength(1);
  });

  it("removing an uploading tile aborts it and deletes a ticket that finished racing the abort", async () => {
    const { uploads, calls, cleaned } = harness();
    uploads.start("a", file("a"));
    uploads.remove("a");
    expect(calls[0].signal.aborted).toBe(true);
    expect(uploads.get("a")).toBeUndefined();
    calls[0].resolve("late-ticket");
    await flush();
    expect(cleaned).toEqual(["late-ticket"]);
    expect(uploads.get("a")).toBeUndefined();
  });

  it("removing a queued tile never starts it", async () => {
    const { uploads, calls } = harness({ concurrency: 1 });
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    uploads.remove("b");
    calls[0].resolve();
    await flush();
    expect(calls).toHaveLength(1);
  });

  it("removing a ready tile deletes its temporary upload in the background", async () => {
    const { uploads, calls, cleaned } = harness();
    uploads.start("a", file("a"));
    calls[0].resolve("ready-ticket");
    await flush();
    uploads.remove("a");
    expect(cleaned).toEqual(["ready-ticket"]);
  });

  it("marks a failed tile and retries just that file", async () => {
    const { uploads, calls } = harness();
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    calls[0].reject(new Error("offline"));
    calls[1].resolve();
    await flush();
    expect(uploads.get("a")).toEqual({ status: "failed", error: "offline", storageLimit: null });
    expect(uploads.allReady(["a", "b"])).toBe(false);
    uploads.retry("a");
    expect(calls).toHaveLength(3);
    expect(calls[2].file.name).toBe("a");
    calls[2].resolve();
    await flush();
    expect(uploads.allReady(["a", "b"])).toBe(true);
  });

  it("reports the storage limit once and keeps the tile failed", async () => {
    const { uploads, calls, storageLimits } = harness();
    uploads.start("a", file("a"));
    const limit = new StorageLimitError("Storage is full.", "member", 100, 100);
    calls[0].reject(limit);
    await flush();
    expect(storageLimits).toEqual([limit]);
    expect(uploads.get("a")).toMatchObject({ status: "failed", storageLimit: limit });
  });

  it("sync uploads only attachments the current model can use and cleans up removed ones", async () => {
    const { uploads, calls, cleaned } = harness();
    const a = { id: "a", file: new File(["a"], "a.png", { type: "image/png" }) };
    const b = { id: "b", file: file("b.txt") };
    const textOnly = (item: File) => !item.type.startsWith("image/");
    uploads.sync([a, b], textOnly);
    expect(calls.map((call) => call.file.name)).toEqual(["b.txt"]);
    expect(uploads.get("a")).toBeUndefined();
    // 画像を読めるモデルに戻したら上げる。
    uploads.sync([a, b], () => true);
    expect(calls.map((call) => call.file.name)).toEqual(["b.txt", "a.png"]);
    calls[0].resolve("b-ticket");
    await flush();
    uploads.sync([a], () => true);
    expect(cleaned).toEqual(["b-ticket"]);
  });

  it("prepareSend waits for uploads still running and returns tickets in attachment order", async () => {
    const { uploads, calls } = harness();
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    const sending = uploads.prepareSend(["a", "b"]);
    calls[1].resolve("second");
    calls[0].resolve("first");
    await expect(sending).resolves.toEqual({ ok: true, tickets: ["first", "second"] });
  });

  it("prepareSend re-uploads tickets about to expire instead of failing with an expired attachment", async () => {
    const { uploads, calls, cleaned, advance } = harness();
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    calls[0].resolve("old-a");
    await flush();
    advance(EAGER_UPLOAD_MAX_AGE_MS + 1);
    calls[1].resolve("fresh-b");
    await flush();
    const sending = uploads.prepareSend(["a", "b"]);
    expect(cleaned).toEqual(["old-a"]);
    expect(uploads.get("a")).toEqual({ status: "uploading", progress: null });
    expect(calls).toHaveLength(3);
    calls[2].resolve("new-a");
    await expect(sending).resolves.toEqual({ ok: true, tickets: ["new-a", "fresh-b"] });
  });

  it("prepareSend refuses to send when a tile failed or was removed meanwhile", async () => {
    const { uploads, calls } = harness();
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    calls[0].reject(new Error("offline"));
    await flush();
    await expect(uploads.prepareSend(["a"])).resolves.toEqual({ ok: false, reason: "failed" });
    const waiting = uploads.prepareSend(["b"]);
    uploads.remove("b");
    await expect(waiting).resolves.toEqual({ ok: false, reason: "removed" });
  });

  it("detach hands the tickets to the send: removing the tile afterwards does not delete them, and sync does not re-upload", async () => {
    const { uploads, calls, cleaned } = harness();
    const a = { id: "a", file: file("a") };
    uploads.start(a.id, a.file);
    calls[0].resolve("sent-ticket");
    await flush();
    const taken = uploads.detach(["a"]);
    expect([...taken.values()].map((item) => item.state.ticket)).toEqual(["sent-ticket"]);
    uploads.remove("a");
    uploads.sync([a], () => true);
    expect(cleaned).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("reattach returns tickets to attachments still in the composer and deletes the rest", async () => {
    const { uploads, calls, cleaned } = harness();
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    calls[0].resolve("ticket-a");
    calls[1].resolve("ticket-b");
    await flush();
    const taken = uploads.detach(["a", "b"]);
    uploads.reattach(taken, (id) => id === "a");
    expect(uploads.get("a")).toMatchObject({ status: "ready", ticket: "ticket-a" });
    expect(uploads.get("b")).toBeUndefined();
    expect(cleaned).toEqual(["ticket-b"]);
    // 戻した凭证も、古くなれば元のファイルで上げ直せる。
    const sending = uploads.prepareSend(["a"], -1);
    expect(calls[2].file.name).toBe("a");
    calls[2].resolve("ticket-a2");
    await expect(sending).resolves.toEqual({ ok: true, tickets: ["ticket-a2"] });
  });

  it("reattach after an identity change deletes the old tickets and re-uploads attachments still in the composer", async () => {
    const { uploads, calls, cleaned } = harness();
    uploads.start("a", file("a"));
    calls[0].resolve("old-identity");
    await flush();
    const taken = uploads.detach(["a"]);
    expect(uploads.isSending("a")).toBe(true);
    // 送る前の待ちの間に、別タブでログインした（片付けて新しい身元で使えるようにする）。
    uploads.dispose();
    uploads.activate();
    uploads.reattach(taken, () => true);
    expect(uploads.isSending("a")).toBe(false);
    expect(cleaned).toEqual(["old-identity"]);
    expect(uploads.get("a")).toEqual({ status: "uploading", progress: null });
    expect(calls).toHaveLength(2);
    calls[1].resolve("new-identity");
    await flush();
    await expect(uploads.prepareSend(["a"])).resolves.toEqual({ ok: true, tickets: ["new-identity"] });
  });

  it("prepareSend with a failed tile leaves expiring tickets alone instead of queueing uploads nobody starts", async () => {
    const { uploads, calls, cleaned, advance } = harness();
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    calls[0].resolve("ticket-a");
    calls[1].reject(new Error("offline"));
    await flush();
    advance(EAGER_UPLOAD_MAX_AGE_MS + 1);
    await expect(uploads.prepareSend(["a", "b"])).resolves.toEqual({ ok: false, reason: "failed" });
    expect(uploads.get("a")).toMatchObject({ status: "ready", ticket: "ticket-a" });
    expect(cleaned).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("needsWait is true while a tile uploads or a ticket must be refreshed before sending", async () => {
    const { uploads, calls, advance } = harness();
    uploads.start("a", file("a"));
    expect(uploads.needsWait(["a"])).toBe(true);
    calls[0].resolve();
    await flush();
    expect(uploads.needsWait(["a"])).toBe(false);
    advance(EAGER_UPLOAD_MAX_AGE_MS + 1);
    expect(uploads.needsWait(["a"])).toBe(true);
  });

  it("a turn rejected before using the files (429, network) re-uploads them when they return to the composer", async () => {
    const { uploads, calls } = harness();
    const a = { id: "a", file: file("a") };
    uploads.start(a.id, a.file);
    calls[0].resolve("consumed");
    await flush();
    uploads.detach(["a"]);
    // サーバーは受け取った一時ファイルを消している。戻った添付は sync で新しく上がる。
    uploads.release(["a"]);
    uploads.sync([a], () => true);
    expect(calls).toHaveLength(2);
    calls[1].resolve("fresh");
    await flush();
    await expect(uploads.prepareSend(["a"])).resolves.toEqual({ ok: true, tickets: ["fresh"] });
  });

  it("dispose aborts running uploads, deletes ready tickets, and ignores late results", async () => {
    const { uploads, calls, cleaned } = harness();
    uploads.start("a", file("a"));
    uploads.start("b", file("b"));
    calls[0].resolve("ready-a");
    await flush();
    uploads.dispose();
    expect(calls[1].signal.aborted).toBe(true);
    expect(cleaned).toEqual(["ready-a"]);
    calls[1].resolve("late-b");
    await flush();
    expect(cleaned).toEqual(["ready-a", "late-b"]);
    uploads.start("c", file("c"));
    expect(calls).toHaveLength(2);
    uploads.activate();
    uploads.start("c", file("c"));
    expect(calls).toHaveLength(3);
  });

  it("failedStorageLimit finds a tile refused for storage so sending can show the storage prompt again", () => {
    const limit = new StorageLimitError("Storage is full.", "guest", 100, 100);
    expect(failedStorageLimit([undefined, { status: "ready", ticket: "t", path: "p", uploadedAt: 0 }])).toBeNull();
    expect(failedStorageLimit([{ status: "failed", error: "offline", storageLimit: null }])).toBeNull();
    expect(failedStorageLimit([{ status: "uploading", progress: null }, { status: "failed", error: "full", storageLimit: limit }])).toBe(limit);
  });

  it("failedUploadMessage asks to reload when a tile failed because the upload code could not be downloaded", () => {
    expect(failedUploadMessage([{ status: "failed", error: "Unable to upload attachments. Check your connection and try sending again.", storageLimit: null }]))
      .toBe("Attachment upload failed. Please try again.");
    expect(failedUploadMessage([undefined, { status: "ready", ticket: "t", path: "p", uploadedAt: 0 }])).toBe("Attachment upload failed. Please try again.");
    expect(failedUploadMessage([
      { status: "failed", error: "offline", storageLimit: null },
      { status: "failed", error: "Check your connection, then reload the page.", storageLimit: null },
    ])).toBe("Check your connection, then reload the page.");
  });

  it("subscribeStatus ignores pure progress updates and hasPending flips only at real transitions", async () => {
    const { uploads, calls } = harness();
    const statusListener = vi.fn();
    const unsubscribe = uploads.subscribeStatus(statusListener);

    let attached: string[] = [];
    expect(uploads.hasPending(attached)).toBe(false);

    // 1 件目: 開始 → 多数の進み具合更新 → 完了
    attached = ["a"];
    uploads.start("a", file("a"));
    const afterStart = uploads.hasPending(attached);
    expect(afterStart).toBe(true);
    expect(statusListener).toHaveBeenCalledTimes(1);

    for (let pct = 0; pct <= 100; pct += 5) {
      calls[0].progress(pct);
      expect(Object.is(uploads.hasPending(attached), afterStart)).toBe(true);
    }
    // 進み具合の更新だけでは subscribeStatus を呼ばない。
    expect(statusListener).toHaveBeenCalledTimes(1);

    calls[0].resolve("ticket-a");
    await flush();
    expect(statusListener).toHaveBeenCalledTimes(2);
    expect(uploads.hasPending(attached)).toBe(false);

    // 2 件目: 開始 → 進み具合更新 → 失敗 → 再試行 → 進み具合更新 → 削除
    attached = ["a", "b"];
    uploads.start("b", file("b"));
    const afterStartB = uploads.hasPending(attached);
    expect(afterStartB).toBe(true);
    expect(statusListener).toHaveBeenCalledTimes(3);

    for (const pct of [10, 25, 60, 88]) {
      calls[1].progress(pct);
      expect(Object.is(uploads.hasPending(attached), afterStartB)).toBe(true);
    }
    expect(statusListener).toHaveBeenCalledTimes(3);

    calls[1].reject(new Error("offline"));
    await flush();
    expect(statusListener).toHaveBeenCalledTimes(4);
    expect(Object.is(uploads.hasPending(attached), afterStartB)).toBe(true);

    uploads.retry("b");
    expect(statusListener).toHaveBeenCalledTimes(5);
    expect(Object.is(uploads.hasPending(attached), afterStartB)).toBe(true);

    for (const pct of [5, 30, 75]) {
      calls[2].progress(pct);
      expect(Object.is(uploads.hasPending(attached), afterStartB)).toBe(true);
    }
    expect(statusListener).toHaveBeenCalledTimes(5);

    uploads.remove("b");
    attached = ["a"];
    expect(statusListener).toHaveBeenCalledTimes(6);
    expect(uploads.hasPending(attached)).toBe(false);

    unsubscribe();
    uploads.start("c", file("c"));
    expect(statusListener).toHaveBeenCalledTimes(6);
  });

  it("subscribeFile notifies only the changed file and keeps other files' snapshots referentially identical", async () => {
    const { uploads, calls } = harness();
    const listenerA = vi.fn();
    const listenerB = vi.fn();
    const unsubA = uploads.subscribeFile("a", listenerA);
    const unsubB = uploads.subscribeFile("b", listenerB);

    expect(EagerUploads.emptyFileSnapshot()).toBeUndefined();
    expect(uploads.get("a")).toBeUndefined();
    expect(uploads.get("b")).toBeUndefined();

    uploads.start("a", file("a"));
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(0);

    uploads.start("b", file("b"));
    expect(listenerA).toHaveBeenCalledTimes(1);
    expect(listenerB).toHaveBeenCalledTimes(1);

    const snapshotB = uploads.get("b");
    for (const pct of [1, 25, 50, 99]) {
      const beforeA = uploads.get("a");
      calls[0].progress(pct);
      expect(Object.is(uploads.get("a"), beforeA)).toBe(false);
      expect(uploads.get("a")).toEqual({ status: "uploading", progress: pct });
      expect(Object.is(uploads.get("b"), snapshotB)).toBe(true);
    }
    expect(listenerA).toHaveBeenCalledTimes(5);
    expect(listenerB).toHaveBeenCalledTimes(1);

    calls[0].resolve("ticket-a");
    await flush();
    expect(listenerA).toHaveBeenCalledTimes(6);
    expect(listenerB).toHaveBeenCalledTimes(1);
    expect(Object.is(uploads.get("b"), snapshotB)).toBe(true);

    // detach / reattach / dispose も該当 ID の購読だけへ知らせる。
    const detached = uploads.detach(["a"]);
    expect(listenerA).toHaveBeenCalledTimes(7);
    expect(listenerB).toHaveBeenCalledTimes(1);
    expect(uploads.get("a")).toBeUndefined();

    uploads.reattach(detached, () => true);
    expect(listenerA).toHaveBeenCalledTimes(8);
    expect(listenerB).toHaveBeenCalledTimes(1);
    expect(uploads.get("a")).toMatchObject({ status: "ready", ticket: "ticket-a" });

    uploads.dispose();
    expect(listenerA).toHaveBeenCalledTimes(9);
    expect(listenerB).toHaveBeenCalledTimes(2);
    expect(uploads.get("a")).toBeUndefined();
    expect(uploads.get("b")).toBeUndefined();

    unsubA();
    unsubB();
    uploads.activate();
    uploads.start("a", file("a"));
    expect(listenerA).toHaveBeenCalledTimes(9);
  });
});
