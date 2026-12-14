import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Private Blob の 1 枚だけを読める短い期限の URL（getStoredImageReadGrant）と、その転送（storedImageRedirect）。
const blob = vi.hoisted(() => ({ issue: vi.fn(), presign: vi.fn(), del: vi.fn(), list: vi.fn(), get: vi.fn() }));
vi.mock("@/lib/env", () => ({ optionalEnv: (key: string) => (key === "BLOB_READ_WRITE_TOKEN" ? "blob-token" : undefined) }));
vi.mock("@vercel/blob", () => ({ issueSignedToken: blob.issue, presignUrl: blob.presign, del: blob.del, list: blob.list, get: blob.get }));
import {
  deleteStoredImage, deleteStoredPrefix, getStoredImageReadGrant, getStoredImageReadUrl, READ_REDIRECT_MAX_AGE_SECONDS,
  readStoredImage, resetStoredImageReadGrants, storedImageRedirect,
} from "./storage";

const NOW = new Date("2026-12-01T00:00:00Z").getTime();
let issued = 0;

it("cancels a private image download on stop and does not start one after cancellation", async () => {
  const controller = new AbortController();
  const image = "note-files/u1/page.png";
  blob.get.mockImplementationOnce(async (_path, { abortSignal }) => {
    expect(abortSignal).toBe(controller.signal);
    controller.abort();
    abortSignal.throwIfAborted();
  });
  await expect(readStoredImage(image, 4096, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  await expect(readStoredImage(image, 4096, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(blob.get).toHaveBeenCalledOnce();
});

describe("getStoredImageReadGrant", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.clearAllMocks();
    resetStoredImageReadGrants();
    issued = 0;
    blob.issue.mockImplementation(async ({ pathname }: { pathname: string }) => `token-${pathname}-${++issued}`);
    blob.presign.mockImplementation(async (token: string, { pathname }: { pathname: string }) => ({ presignedUrl: `https://blob.example/${pathname}?sig=${token}` }));
    blob.list.mockResolvedValue({ blobs: [], hasMore: false });
  });
  afterEach(() => vi.useRealTimers());

  it("signs a 5-minute read for exactly one image and never a wildcard", async () => {
    const grant = await getStoredImageReadGrant("images/2026/12/01/a.png");
    expect(grant).toEqual({ url: "https://blob.example/images/2026/12/01/a.png?sig=token-images/2026/12/01/a.png-1", expiresAt: NOW + 5 * 60 * 1000 });
    expect(blob.issue).toHaveBeenCalledWith({ pathname: "images/2026/12/01/a.png", operations: ["get"], validUntil: NOW + 5 * 60 * 1000 });
    expect(blob.presign).toHaveBeenCalledWith(expect.any(String), { operation: "get", pathname: "images/2026/12/01/a.png", access: "private", validUntil: NOW + 5 * 60 * 1000 });
    await expect(getStoredImageReadGrant("images/*")).rejects.toThrow("Wildcard");
    await expect(getStoredImageReadGrant("../secret.png")).rejects.toThrow("Invalid storage path.");
    expect(blob.issue).toHaveBeenCalledTimes(1);
  });

  it("reuses the same signed URL while at least 90 seconds remain, then signs a new one", async () => {
    const first = await getStoredImageReadGrant("images/a.png");
    vi.setSystemTime(NOW + 210 * 1000);
    expect(await getStoredImageReadGrant("images/a.png")).toBe(first);
    // 同じ画像を別の書き方で指しても同じ鍵になる。
    expect(await getStoredImageReadGrant("images/./a.png")).toBe(first);
    expect(blob.issue).toHaveBeenCalledTimes(1);
    vi.setSystemTime(NOW + 211 * 1000);
    const second = await getStoredImageReadGrant("images/a.png");
    expect(second).not.toBe(first);
    expect(second?.expiresAt).toBe(NOW + 211 * 1000 + 5 * 60 * 1000);
    expect(blob.issue).toHaveBeenCalledTimes(2);
    // 別の画像は別の URL（1 枚ごとの権限）。
    const other = await getStoredImageReadGrant("images/b.png");
    expect(other?.url).toContain("images/b.png");
    expect(blob.issue).toHaveBeenCalledTimes(3);
  });

  it("signs concurrent requests for the same image once", async () => {
    const [a, b, c] = await Promise.all([getStoredImageReadGrant("images/a.png"), getStoredImageReadGrant("images/a.png"), getStoredImageReadUrl("images/a.png")]);
    expect(a).toBe(b);
    expect(c).toBe(a?.url);
    expect(blob.issue).toHaveBeenCalledTimes(1);
  });

  it("does not keep a failed signing", async () => {
    blob.issue.mockRejectedValueOnce(new Error("blob down"));
    await expect(getStoredImageReadGrant("images/a.png")).rejects.toThrow("blob down");
    expect(await getStoredImageReadGrant("images/a.png")).not.toBeNull();
    expect(blob.issue).toHaveBeenCalledTimes(2);
  });

  it("forgets the URL of a deleted image, a deleted folder and one deleted while signing", async () => {
    await getStoredImageReadGrant("images/a.png");
    await deleteStoredImage("images/a.png");
    await getStoredImageReadGrant("images/a.png");
    expect(blob.issue).toHaveBeenCalledTimes(2);

    await getStoredImageReadGrant("note-files/u1/x.png");
    await getStoredImageReadGrant("note-files/u10/y.png");
    await deleteStoredPrefix("note-files/u1/");
    await getStoredImageReadGrant("note-files/u1/x.png");
    await getStoredImageReadGrant("note-files/u10/y.png");
    // u1 のフォルダだけ忘れる（u10 は前方一致で巻き込まない）。
    expect(blob.issue).toHaveBeenCalledTimes(5);

    let release: (token: string) => void = () => {};
    blob.issue.mockImplementationOnce(() => new Promise<string>((resolve) => { release = resolve; }));
    const signing = getStoredImageReadGrant("images/c.png");
    await vi.waitFor(() => expect(blob.issue).toHaveBeenCalledTimes(6));
    await deleteStoredImage("images/c.png");
    release("late");
    await signing;
    await getStoredImageReadGrant("images/c.png");
    expect(blob.issue).toHaveBeenCalledTimes(7);
  });

  it("keeps at most 500 URLs, dropping the least recently used", async () => {
    await getStoredImageReadGrant("images/keep.png");
    for (let index = 0; index < 499; index += 1) await getStoredImageReadGrant(`images/${index}.png`);
    // 使ったものは新しい側へ移る。
    await getStoredImageReadGrant("images/keep.png");
    await getStoredImageReadGrant("images/overflow.png");
    expect(blob.issue).toHaveBeenCalledTimes(501);
    await getStoredImageReadGrant("images/keep.png");
    expect(blob.issue).toHaveBeenCalledTimes(501);
    // いちばん長く使っていない images/0.png が押し出された。
    await getStoredImageReadGrant("images/0.png");
    expect(blob.issue).toHaveBeenCalledTimes(502);
  });
});

describe("storedImageRedirect", () => {
  const grant = (secondsLeft: number) => ({ url: "https://blob.example/a.png?sig=x", expiresAt: NOW + secondsLeft * 1000 });

  it("lets only the browser keep the redirect, up to 240 seconds and at least 60 seconds before the link expires", () => {
    const fresh = storedImageRedirect(grant(300), NOW);
    expect(fresh.status).toBe(302);
    expect(fresh.headers.get("Location")).toBe("https://blob.example/a.png?sig=x");
    expect(fresh.headers.get("Cache-Control")).toBe(`private, max-age=${READ_REDIRECT_MAX_AGE_SECONDS}`);
    expect(fresh.headers.get("Vary")).toBe("Cookie");
    expect(fresh.headers.get("Referrer-Policy")).toBe("no-referrer");
    // 使い回しの URL は残りに合わせて短くする（期限切れの URL へ転送したままにならない）。
    expect(storedImageRedirect(grant(150), NOW).headers.get("Cache-Control")).toBe("private, max-age=90");
    expect(storedImageRedirect(grant(90), NOW).headers.get("Cache-Control")).toBe("private, max-age=30");
    expect(storedImageRedirect(grant(60), NOW).headers.get("Cache-Control")).toBe("private, no-store");
    for (const seconds of [300, 150, 60]) expect(storedImageRedirect(grant(seconds), NOW).headers.get("Cache-Control")).not.toMatch(/public|s-maxage/);
  });
});
