import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDestination, readPublicPage } from "@/lib/public-webpage";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), lookup: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
beforeEach(() => {
  vi.stubEnv("TAVILY_API_KEY", "test-only");
  vi.stubGlobal("fetch", mocks.fetch);
  mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

const url = "https://example.org/start?q=1";
const read = (link = url) => readPublicPage(link, new AbortController().signal);

describe("public page destinations", () => {
  it.each([
    "file:///tmp/a", "http://localhost", "http://localhost./", "http://foo.local../", "https://host.internal",
    "http://0x7f000001", "http://10.0.0.1", "http://100.64.0.1", "http://169.254.169.254",
    "http://168.63.129.16", "http://[::]", "http://[::1]", "https://[::ffff:10.0.0.1]",
    "http://[64:ff9b::a00:1]", "http://[2001:db8::1]", "http://[fe80::1]", "http://[fc00::1]",
    "http://example.com:8888", "https://user@example.com",
  ])("rejects %s", (url) => {
    expect(() => checkDestination(new URL(url))).toThrow("Only public");
  });

  it.each([
    "https://notefable.com/s/private", "https://notefable.com/%2fc/private", "https://notefable.com//C/id",
    "https://notefable.com/ja/app", "https://notefable.com/note-embed?page=id", "https://notefable.com/api/files",
    "https://notefable.com/?share=id", "https://example.org/?q=%93%26token%3Dprivate",
    "https://app.notefable.com/c/private", "https://example.org/verify-email/private",
    "https://example.org/?access_token=private", "https://example.org/?X-Amz-Signature=private",
    "https://example.org/?api%5Fkey=private", "https://example.org/?session_id=private",
    "https://example.org/?redirect=https%3A%2F%2Fsite.org%2F%3Ftoken%3Dprivate",
    "https://example.org/?sig=private", "https://user:pass@example.org/",
  ])("keeps private URLs out of the extraction request (%s)", async (link) => {
    expect(await read(link)).toHaveProperty("error");
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("protects custom Workspace and share origins", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_ORIGIN", "https://site.example.org");
    vi.stubEnv("NEXT_PUBLIC_APP_ORIGIN", "https://work.example.org");
    expect(await read("https://site.example.org/s/token")).toHaveProperty("error");
    expect(await read("https://work.example.org/")).toHaveProperty("error");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each(["https://example.org/50%-off?q=100%", "https://example.org/?q=%93%FA%96%7B"])(
    "preserves the original URL for %s", async (link) => {
      mocks.fetch.mockResolvedValue(Response.json({ results: [{ raw_content: "日本語" }] }));
      expect(await read(link)).toEqual({ text: "日本語" });
      expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).urls).toEqual([link]);
    });

  it("does not share links with mixed public and private DNS answers", async () => {
    mocks.lookup.mockResolvedValue([{ address: "93.184.216.34" }, { address: "192.168.1.2" }]);
    expect(await read()).toHaveProperty("error");
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("Tavily Extract", () => {
  it("sends only the selected URL and fixed advanced options and reads Markdown", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ results: [{ url, raw_content: "  ## 日本語\x01\n\nContent  " }] }));
    expect(await read(url + "#private")).toEqual({ text: "## 日本語\n\nContent" });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    const [endpoint, options] = mocks.fetch.mock.calls[0];
    expect(endpoint).toBe("https://api.tavily.com/extract");
    expect(options).toMatchObject({ method: "POST", redirect: "error", cache: "no-store", signal: expect.any(AbortSignal) });
    expect(options.headers).toEqual({ Authorization: "Bearer test-only", "Content-Type": "application/json" });
    expect(JSON.parse(options.body)).toEqual({ urls: [url], extract_depth: "advanced", format: "markdown", timeout: 10 });
  });
  it.each(["", "  ", "Loading...", "Quotes to Scrape\nQuotes to Scrape\nLogin", "Verify you are human", null, 42])(
    "rejects empty, challenge or malformed content (%s)", async (raw_content) => {
      mocks.fetch.mockResolvedValue(Response.json({ results: [{ url, raw_content }] }));
      expect(await read()).toHaveProperty("error");
    });
  it("keeps provider details out of errors, including 200 responses with failed URLs", async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ results: [], failed_results: [{ url, error: "private detail" }] }))
      .mockResolvedValueOnce(new Response("invalid JSON with private detail"))
      .mockRejectedValueOnce(new Error("private detail"));
    for (let i = 0; i < 3; i++) {
      expect(await read()).toEqual({ error: expect.not.stringContaining("private detail") });
    }
  });
  it.each([401, 429, 432, 500])("does not retry or fall back on HTTP %s", async (status) => {
    mocks.fetch.mockResolvedValue(new Response("private detail", { status }));
    expect(await read()).toEqual({ error: expect.stringContaining("Do not retry") });
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });
  it("bounds the response even without a Content-Length", async () => {
    mocks.fetch.mockResolvedValue(Response.json({ results: [{ url, raw_content: "x".repeat(2_100_000) }] }));
    expect(await read()).toEqual({ error: expect.stringContaining("download limit") });
  });
  it("does not connect when unconfigured or stopped", async () => {
    expect(await readPublicPage(url, AbortSignal.abort())).toHaveProperty("error");
    vi.stubEnv("TAVILY_API_KEY", "");
    expect(await read()).toHaveProperty("error");
    expect(mocks.lookup).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it("cancels during DNS lookup without starting extraction", async () => {
    const stop = new AbortController();
    mocks.lookup.mockReturnValue(new Promise(() => {}));
    const pending = readPublicPage(url, stop.signal);
    stop.abort();
    expect(await pending).toEqual({ error: expect.stringContaining("stopped") });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});
