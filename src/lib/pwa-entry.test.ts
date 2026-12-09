import { readFileSync } from "node:fs";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  MANIFEST_PATH,
  serviceWorkerUrl,
  splitHosts,
  type SplitHosts,
  workspaceHomePath,
  WORKSPACE_HOST_MANIFEST_PATH,
  workspaceManifestRewrites,
} from "@/lib/hosts";
import { routeLocalizedRequest } from "@/lib/i18n/routing";

// PWA の入口（マニフェストの start_url と、共有を預かった後の転送先）が、ホストごとに転送なしでワークスペースに着くこと。
const hosts = splitHosts({ site: "https://notefable.com", app: "https://app.notefable.com" })!;
const publicFile = (name: string) => readFileSync(path.join(process.cwd(), "public", name), "utf8");

// その入口を開いたとき、proxy が転送せずにワークスペースの静的ページを出すか。
function landsOnWorkspace(url: string, splitConfig: SplitHosts | null = hosts) {
  const result = routeLocalizedRequest({ url, cookie: () => undefined, header: () => null }, splitConfig);
  return result.kind === "rewrite" && /^\/[A-Za-z-]+\/app$/.test(result.url.pathname);
}

describe("PWA manifests", () => {
  const single = JSON.parse(publicFile("manifest.webmanifest"));
  const workspace = JSON.parse(publicFile("workspace.webmanifest"));

  it("differ only in start_url, so the share target and icons never drift apart", () => {
    expect({ ...workspace, start_url: single.start_url }).toEqual(single);
    expect(single.start_url).toBe("/app");
    expect(workspace.start_url).toBe("/");
  });

  it("keep the installed app's identity (/app) on both hosts", () => {
    expect(single.id).toBe("/app");
    expect(workspace.id).toBe("/app");
  });

  it("start without a redirect on their hosts", () => {
    expect(landsOnWorkspace(new URL(workspace.start_url, hosts.app).href)).toBe(true);
    expect(landsOnWorkspace(new URL(single.start_url, "https://notefable-preview.vercel.app").href)).toBe(true);
    expect(landsOnWorkspace(new URL(single.start_url, "http://localhost:3000").href, null)).toBe(true);
    // 以前の start_url（/app）はワークスペースのホストでは / へ転送されていた。
    expect(landsOnWorkspace(new URL("/app", hosts.app).href)).toBe(false);
  });

  it("are switched by host with a rewrite only where the workspace host can be told apart", () => {
    const [rule] = workspaceManifestRewrites(hosts);
    expect(rule.source).toBe(MANIFEST_PATH);
    expect(rule.destination).toBe(WORKSPACE_HOST_MANIFEST_PATH);
    const host = new RegExp(`^${rule.has[0].value}$`);
    expect(host.test("app.notefable.com")).toBe(true);
    expect(host.test("notefable.com")).toBe(false);
    expect(host.test("appXnotefable.com")).toBe(false);
    expect(host.test("notefable-preview.vercel.app")).toBe(false);
    expect(workspaceManifestRewrites(null)).toEqual([]);
    expect(workspaceManifestRewrites(splitHosts({ site: "http://localhost:3000", app: "http://localhost:3001" }))).toEqual([]);
    // 転送先は public/ にある静的なファイル。
    expect(JSON.parse(publicFile(WORKSPACE_HOST_MANIFEST_PATH.slice(1)))).toEqual(workspace);
  });
});

describe("workspace entry for the service worker", () => {
  it("is / on the workspace host and /app everywhere else", () => {
    expect(workspaceHomePath(hosts, "app.notefable.com")).toBe("/");
    expect(workspaceHomePath(hosts, "notefable-preview.vercel.app")).toBe("/app");
    expect(workspaceHomePath(null, "localhost:3000")).toBe("/app");
    const local = splitHosts({ site: "http://localhost:3000", app: "http://localhost:3001" });
    expect(workspaceHomePath(local, "localhost:3001")).toBe("/");
    expect(workspaceHomePath(local, "localhost:3000")).toBe("/app");
  });

  it("keeps the old service worker URL where the entry is /app", () => {
    expect(serviceWorkerUrl("/app")).toBe("/sw.js");
    expect(serviceWorkerUrl("/")).toBe("/sw.js?home=%2F");
  });
});

// public/sw.js を、Service Worker の代わりの入れ物で動かして、共有を預かった後の転送先を見る。
async function shareRedirect(scriptUrl: string, { fail = false } = {}) {
  const handlers = new Map<string, (event: unknown) => void>();
  const store = new Map<string, unknown>();
  const cache = {
    put: async (key: string, value: unknown) => { if (fail) throw new Error("quota"); store.set(key, value); },
    keys: async () => [],
    match: async () => undefined,
    delete: async (key: string) => store.delete(key),
  };
  class FakeResponse {
    constructor(public body?: unknown, public init?: unknown) {}
    static redirect(url: string, status: number) { return { url, status }; }
  }
  const origin = new URL(scriptUrl).origin;
  runInNewContext(publicFile("sw.js"), {
    self: {
      location: { href: scriptUrl, origin },
      addEventListener: (type: string, handler: (event: unknown) => void) => handlers.set(type, handler),
      skipWaiting: () => {},
      clients: { claim: async () => {} },
    },
    caches: { open: async () => cache },
    crypto: { randomUUID: () => "uuid" },
    Response: FakeResponse,
    Blob,
    URL,
    Date,
    JSON,
    Number,
    Array,
    Set,
  });
  let responded: Promise<{ url: string; status: number }> | undefined;
  const form = new Map<string, unknown>([["title", "T"], ["text", "hello"], ["url", ""]]);
  handlers.get("fetch")!({
    request: {
      method: "POST",
      url: `${origin}/share-target`,
      formData: async () => ({ get: (key: string) => form.get(key) ?? null, getAll: () => [] }),
    },
    respondWith: (value: Promise<{ url: string; status: number }>) => { responded = value; },
  });
  return responded!;
}

describe("service worker share redirect", () => {
  it("sends shares straight to / on the workspace host", async () => {
    const redirect = await shareRedirect("https://app.notefable.com/sw.js?home=%2F");
    expect(redirect.status).toBe(303);
    expect(redirect.url).toMatch(/^\/\?share=\d+-uuid$/);
    expect(landsOnWorkspace(new URL(redirect.url, hosts.app).href)).toBe(true);
  });

  it("keeps /app where the workspace lives there (and for unknown or old registrations)", async () => {
    expect((await shareRedirect("https://notefable-preview.vercel.app/sw.js")).url).toMatch(/^\/app\?share=\d+-uuid$/);
    expect((await shareRedirect("https://app.notefable.com/sw.js?home=https%3A%2F%2Fevil.test")).url).toMatch(/^\/app\?share=/);
  });

  it("falls back to the workspace entry without a share when storing fails", async () => {
    expect(await shareRedirect("https://app.notefable.com/sw.js?home=%2F", { fail: true })).toEqual({ url: "/", status: 303 });
    expect(await shareRedirect("https://notefable-preview.vercel.app/sw.js", { fail: true })).toEqual({ url: "/app", status: 303 });
  });
});
