import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ find: vi.fn(), url: vi.fn(), read: vi.fn() }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: async () => ({ id: "owner" }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { attachment: { findFirst: mocks.find } } }));
// 転送の作り方（storedImageRedirect）は本物を使い、署名付き URL の発行と読み出しだけ差し替える。
vi.mock("@/lib/storage", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/storage")>()), getStoredImageReadGrant: mocks.url, readStoredImage: mocks.read }));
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
    expect(mocks.url).toHaveBeenCalledWith("images/owned.png");
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("does not let the browser keep a redirect to a link that is about to expire", async () => {
    mocks.find.mockResolvedValue({ imageStoragePath: "images/owned.png", mimeType: "image/png" });
    mocks.url.mockResolvedValue({ url: "https://private.example/owned.png?old", expiresAt: Date.now() + 30 * 1000 });
    const result = await GET(new Request("http://localhost/image"), context);
    expect(result.status).toBe(302);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
  });
  it("does not grant read access for missing or other-owner attachments", async () => {
    mocks.find.mockResolvedValue(null);
    expect((await GET(new Request("http://localhost/image"), context)).status).toBe(404);
    expect(mocks.url).not.toHaveBeenCalled();
  });
});
