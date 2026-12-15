import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ find: vi.fn(), url: vi.fn(), read: vi.fn(), stream: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "owner" }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { attachment: { findFirst: mocks.find } } }));
// 転送の作り方（storedImageRedirect）は本物を使い、署名付き URL の発行と読み出しだけ差し替える。
vi.mock("@/lib/storage", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/storage")>()), getStoredImageReadGrant: mocks.url, readStoredImage: mocks.read, openStoredImageStream: mocks.stream }));
import { StoredImageNotFoundError } from "@/lib/storage";
import { GET } from "./route";
const context = { params: Promise.resolve({ attachmentId: "attachment" }) };
describe("private attachment image reads", () => {
  beforeEach(() => vi.clearAllMocks());
  it("checks owner before issuing a read redirect and does not proxy large bytes", async () => {
    mocks.find.mockResolvedValue({ imageStoragePath: "images/owned.png", mimeType: "image/png" });
    mocks.url.mockResolvedValue({ url: "https://private.example/owned.png?short-lived-signature", expiresAt: Date.now() + 5 * 60 * 1000 });
    const result = await GET(new Request("http://localhost/image"), context);
    expect(mocks.find.mock.calls[0][0].where.message.session.userId).toBe("owner");
    expect(mocks.find.mock.invocationCallOrder[0]).toBeLessThan(mocks.url.mock.invocationCallOrder[0]);
    expect(result.status).toBe(302);
    expect(result.headers.get("location")).toBe("https://private.example/owned.png?short-lived-signature");
    // 同じ画面で何度も描かれても往復しないよう、ブラウザ自身のキャッシュにだけ少しの間残す。共有キャッシュには載せない。
    const cacheControl = result.headers.get("cache-control") ?? "";
    expect(cacheControl).toMatch(/^private, max-age=(23\d|240)$/);
    expect(cacheControl).not.toMatch(/public|s-maxage/);
    expect(result.headers.get("vary")).toBe("Cookie");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mocks.url).toHaveBeenCalledWith("images/owned.png", { fresh: false });
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("does not let the browser keep a redirect to a link that is about to expire", async () => {
    mocks.find.mockResolvedValue({ imageStoragePath: "images/owned.png", mimeType: "image/png" });
    mocks.url.mockResolvedValue({ url: "https://private.example/owned.png?old", expiresAt: Date.now() + 30 * 1000 });
    const result = await GET(new Request("http://localhost/image"), context);
    expect(result.status).toBe(302);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
  });
  it.each([
    ["", 500, true], ["?retry=1", 120_000, true], ["?retry=x", 120_000, true], ["?retry=&direct=0", 60_000, false],
  ] as const)("uses fresh redirects for new or retried images (%s, %i ms)", async (query, age, fresh) => {
    mocks.find.mockResolvedValue({ imageStoragePath: "images/new.png", mimeType: "image/png", createdAt: new Date(Date.now() - age) });
    mocks.url.mockResolvedValue({ url: "https://private.example/new.png", expiresAt: Date.now() + 300_000 });
    const res = await GET(new Request("http://localhost/image" + query), context);
    expect(mocks.find.mock.calls[0][0].select.createdAt).toBe(true);
    expect(mocks.url).toHaveBeenCalledWith("images/new.png", { fresh });
    expect(res.status).toBe(302);
    expect(res.headers.get("Cache-Control")).toMatch(fresh ? /^private, no-store$/ : /^private, max-age=/);
    expect(res.headers.get("Vary")).toBe("Cookie");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    expect(mocks.stream).not.toHaveBeenCalled();
  });

  it.each([["image/png", "image/png"], ["text/html", "application/octet-stream"]])("streams owned bytes for direct reads of %s", async (mimeType, expected) => {
    mocks.find.mockResolvedValue({ imageStoragePath: "images/owned.png", mimeType });
    const req = new Request("http://localhost/image?retry=2&direct=1");
    const stream = new Response("image bytes").body;
    mocks.stream.mockResolvedValue(stream);
    const res = await GET(req, context);
    expect(mocks.find.mock.invocationCallOrder[0]).toBeLessThan(mocks.stream.mock.invocationCallOrder[0]);
    expect(mocks.stream).toHaveBeenCalledWith("images/owned.png", req.signal);
    expect(mocks.url).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
    expect(res.body).toBe(stream);
    expect(res.headers.get("content-type")).toBe(expected);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toBe("Cookie");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
  });

  it("returns non-cacheable 404 for missing blobs and 503 for transient storage errors", async () => {
    mocks.find.mockResolvedValue({ imageStoragePath: "images/owned.png", mimeType: "image/png" });
    mocks.stream.mockRejectedValueOnce(new StoredImageNotFoundError("missing"));
    const missing = await GET(new Request("http://localhost/image?direct=1"), context);
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control")).toBe("private, no-store");
    expect(missing.headers.get("vary")).toBe("Cookie");

    mocks.stream.mockRejectedValueOnce(new Error("blob upstream 500"));
    const failed = await GET(new Request("http://localhost/image?direct=1"), context);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("cache-control")).toBe("private, no-store");
    expect(failed.headers.get("vary")).toBe("Cookie");
  });

  it.each(["", "?retry=1", "?direct=1"])("denies missing, inactive or other-owner attachments %s", async (query) => {
    mocks.find.mockResolvedValue(null);
    expect((await GET(new Request("http://localhost/image" + query), context)).status).toBe(404);
    expect(mocks.find.mock.calls[0][0].where).toEqual({
      id: "attachment", message: { active: true, session: { userId: "owner" } }, imageStoragePath: { not: null },
    });
    expect(mocks.read).not.toHaveBeenCalled();
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.url).not.toHaveBeenCalled();
  });
});
