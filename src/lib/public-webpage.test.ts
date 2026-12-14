import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkDestination, pageText, publicLookup, readPublicPage } from "@/lib/public-webpage";

const mocks = vi.hoisted(() => ({ request: vi.fn(), lookup: vi.fn() }));
vi.mock("node:https", () => ({ get: mocks.request }));
vi.mock("node:dns", () => ({ lookup: mocks.lookup }));
afterEach(() => vi.resetAllMocks());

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

  it("passes only validated socket addresses and rejects mixed DNS answers", () => {
    const addresses = [{ address: "93.184.216.34", family: 4 }, { address: "2606:4700:4700::1111", family: 6 }];
    mocks.lookup.mockImplementation((_host, _options, done) => done(null, addresses));
    const done = vi.fn();
    publicLookup("example.org", { all: true }, done);
    expect(done).toHaveBeenCalledWith(null, addresses);
    publicLookup("example.org", {}, done);
    expect(done).toHaveBeenLastCalledWith(null, "93.184.216.34", 4);
    addresses.push({ address: "192.168.1.2", family: 4 });
    publicLookup("example.org", {}, done);
    expect(done).toHaveBeenLastCalledWith(expect.any(Error), "", 0);
  });
});

function respond(statusCode: number, headers: Record<string, string>, data = Buffer.alloc(0)) {
  mocks.request.mockImplementationOnce((_url, _options, done) => {
    done(Object.assign(Readable.from([data]), { statusCode, headers }));
    return { on: vi.fn() };
  });
}
const read = () => readPublicPage("https://example.org/start", new AbortController().signal);

describe("page downloads", () => {
  it("checks redirects before connecting and rejects downgrades", async () => {
    for (const location of ["http://example.org/", "https://[::1]/"]) {
      respond(302, { location });
      expect(await read()).toMatchObject({ error: expect.stringContaining("Only public") });
    }
    expect(mocks.request).toHaveBeenCalledTimes(2);
  });
  it("follows safe relative redirects without forwarding credentials and reads gzip", async () => {
    respond(301, { location: "/article", "set-cookie": "test=private" });
    respond(200, { "content-type": "text/markdown", "content-encoding": "gzip" }, gzipSync("## Example"));
    expect(await read()).toEqual({ text: "## Example" });
    const [url, options] = mocks.request.mock.calls[1];
    expect(url.href).toBe("https://example.org/article");
    expect(options).toMatchObject({ agent: false, lookup: publicLookup });
    expect(JSON.stringify(options.headers)).not.toMatch(/cookie|authorization|referer/i);
  });
  it("bounds decompressed bytes and rejects binary downloads and errors", async () => {
    respond(200, { "content-type": "text/html", "content-encoding": "gzip" }, gzipSync(Buffer.alloc(2_100_000)));
    expect(await read()).toMatchObject({ error: expect.stringContaining("download limit") });
    respond(200, { "content-type": "image/png" });
    expect(await read()).toHaveProperty("error");
    respond(403, {});
    expect(await read()).toMatchObject({ error: expect.stringContaining("403") });
  });
  it("does not connect when stopped", async () => {
    expect(await readPublicPage("https://example.org", AbortSignal.abort())).toHaveProperty("error");
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("reads XHTML self-closing tags and does not treat custom CSS properties as visibility", () => {
    const html = '<nav /><div hidden /><p style="--mobile-display:none">visible &amp; safe</p><p style="display:none">hidden</p>';
    expect(pageText(Buffer.from(html), "application/xhtml+xml")).toBe("visible & safe");
    expect(pageText(Buffer.from("<p>A&#1;B</p>"), "text/html")).toBe("AB");
    expect(pageText(Buffer.from("A\x01\x1f\x7fB\nC\tD"), "text/plain")).toBe("AB\nC\tD");
  });
  it("keeps text and titles, skipping scripts, invisible content, and boilerplate", () => {
    const html = "<title>News</title><nav>Menu</nav><article><p>A &amp; B</p><script>alert()</script>" +
      "<div hidden>secret</div><style>p {color:red}</style><p>日本語</p></article><footer>links</footer>";
    expect(pageText(Buffer.from(html), "text/html")).toBe("News\nA & B\n日本語");
    expect(pageText(Buffer.from("<script>loadApp()</script>"), "text/html")).toBe("");
    expect(pageText(Buffer.from([0x93, 0xfa, 0x96, 0x7b]), "text/plain; charset=Shift_JIS")).toBe("日本");
  });
});
