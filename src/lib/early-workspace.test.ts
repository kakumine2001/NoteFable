import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  buildEarlyWorkspaceScript,
  discardEarlyWorkspace,
  EARLY_WORKSPACE_MAX_AGE_MS,
  EARLY_WORKSPACE_SCRIPT,
  earlyIdentityRequest,
  IDENTITY_HINT_KEY,
  takeEarlyWorkspaceResponse,
  type EarlyWorkspaceWindow,
} from "./early-workspace";
import { resolveAssistantMarkdownChunks } from "./early-workspace-chunks";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

// HTML に埋め込むスクリプトを、ブラウザの代わりの入れ物で動かす。fetch は URL ごとに待たせておき、テストが応答を返す。
function runScript(search: string, { hint = false, storageThrows = false } = {}) {
  const calls: string[] = [];
  const pending = new Map<string, ReturnType<typeof deferred<Response>>>();
  const window: EarlyWorkspaceWindow & Record<string, unknown> = {};
  const context = {
    window,
    location: { search },
    URLSearchParams,
    Date,
    localStorage: {
      getItem: (key: string) => {
        if (storageThrows) throw new Error("blocked");
        return hint && key === IDENTITY_HINT_KEY ? "1" : null;
      },
    },
    fetch: (url: string, init: RequestInit) => {
      expect(init).toEqual({ cache: "no-store" });
      calls.push(url);
      const next = deferred<Response>();
      pending.set(url, next);
      return next.promise;
    },
  };
  runInNewContext(EARLY_WORKSPACE_SCRIPT, context);
  return { window, calls, pending };
}

describe("early workspace script", () => {
  it("starts GET /api/sessions first as the identity-establishing request on every workspace load", () => {
    const { window, calls } = runScript("");
    expect(calls).toEqual(["/api/sessions"]);
    expect(window.__nfEarlyWorkspace?.requests.map((request) => request.url)).toEqual(["/api/sessions"]);
    expect(earlyIdentityRequest(window)).toBe(window.__nfEarlyWorkspace?.requests[0].response);
  });

  it("on a fresh browser waits for /api/sessions before fetching the page list (with the opened page)", async () => {
    const { window, calls, pending } = runScript("?view=pages&page=abc_1-2");
    expect(calls).toEqual(["/api/sessions"]);
    pending.get("/api/sessions")!.resolve(new Response("{}"));
    await flush();
    expect(calls).toEqual(["/api/sessions", "/api/pages?include=abc_1-2"]);
    const list = new Response("{\"pages\":[]}");
    pending.get("/api/pages?include=abc_1-2")!.resolve(list);
    expect(await takeEarlyWorkspaceResponse("/api/pages?include=abc_1-2", window)).toBe(list);
  });

  it("does not fetch the page list when the identity request failed (the app retries through the gate)", async () => {
    const { window, calls, pending } = runScript("?view=pages");
    pending.get("/api/sessions")!.reject(new TypeError("offline"));
    await flush();
    expect(calls).toEqual(["/api/sessions"]);
    expect(await takeEarlyWorkspaceResponse("/api/sessions", window)).toBeNull();
    expect(await takeEarlyWorkspaceResponse("/api/pages", window)).toBeNull();
  });

  it("does not fetch the page list when the identity request answered with an error", async () => {
    const { window, calls, pending } = runScript("?view=pages");
    pending.get("/api/sessions")!.resolve(new Response("{}", { status: 503 }));
    await flush();
    expect(calls).toEqual(["/api/sessions"]);
    expect(await takeEarlyWorkspaceResponse("/api/pages", window)).toBeNull();
  });

  it("with the returning-browser hint fetches the page list in parallel", () => {
    const { calls } = runScript("?view=pages&page=p1", { hint: true });
    expect(calls).toEqual(["/api/sessions", "/api/pages?include=p1"]);
  });

  it("ignores malformed page ids, other views and blocked storage", async () => {
    expect(runScript("?view=pages&page=../x", { hint: true }).calls).toEqual(["/api/sessions", "/api/pages"]);
    expect(runScript("?view=chat&page=p1", { hint: true }).calls).toEqual(["/api/sessions"]);
    expect(runScript("?page=p1", { hint: true }).calls).toEqual(["/api/sessions"]);
    // ストレージが使えない：目印なしと同じく /api/sessions の後に回す。
    const blocked = runScript("?view=pages", { storageThrows: true });
    expect(blocked.calls).toEqual(["/api/sessions"]);
    blocked.pending.get("/api/sessions")!.resolve(new Response("{}"));
    await flush();
    expect(blocked.calls).toEqual(["/api/sessions", "/api/pages"]);
  });

  it("runs only once per page", () => {
    const { window, calls } = runScript("");
    runInNewContext(EARLY_WORKSPACE_SCRIPT, { window, location: { search: "" }, URLSearchParams, Date, fetch: () => { calls.push("again"); return new Promise(() => {}); } });
    expect(calls).toEqual(["/api/sessions"]);
  });

  it("preloads assistant markdown chunks only on ?chat= (not new chat or ?view=pages) and preserves ?dpl=", () => {
    const runWithChunks = (search: string, existingScriptSrc?: string) => {
      const appended: Array<{ rel: string; as: string; href: string }> = [];
      const script = buildEarlyWorkspaceScript(["/_next/static/chunks/md-body.js"]);
      runInNewContext(script, {
        window: {},
        location: { search },
        URLSearchParams,
        Date,
        localStorage: { getItem: () => null },
        fetch: () => new Promise(() => {}),
        document: {
          querySelector: () => (existingScriptSrc ? { getAttribute: () => existingScriptSrc } : null),
          createElement: () => ({ rel: "", as: "", href: "" }),
          head: { appendChild: (el: { rel: string; as: string; href: string }) => appended.push(el) },
        },
      });
      return appended;
    };

    expect(runWithChunks("")).toEqual([]);
    expect(runWithChunks("?view=pages&chat=abc")).toEqual([]);
    expect(runWithChunks("?chat=abc")).toEqual([
      { rel: "preload", as: "script", href: "/_next/static/chunks/md-body.js" },
    ]);
    expect(runWithChunks("?chat=abc", "/_next/static/chunks/app.js?dpl=dpl_123")).toEqual([
      { rel: "preload", as: "script", href: "/_next/static/chunks/md-body.js?dpl=dpl_123" },
    ]);
  });

  it("resolves assistant markdown chunk list from built chunks directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "nf-md-chunks-"));
    try {
      writeFileSync(join(dir, "md-body.js"), 'x.displayName="NoteFableAssistantMarkdownBody";');
      writeFileSync(join(dir, "loader.js"), 'Promise.all(["static/chunks/dep.js","static/chunks/md-body.js"].map(e.l))');
      expect(resolveAssistantMarkdownChunks(dir)).toEqual([
        "/_next/static/chunks/dep.js",
        "/_next/static/chunks/md-body.js",
      ]);
      rmSync(join(dir, "loader.js"));
      expect(resolveAssistantMarkdownChunks(dir)).toEqual(["/_next/static/chunks/md-body.js"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(resolveAssistantMarkdownChunks(join(tmpdir(), "nf-missing-dir-does-not-exist"))).toEqual([]);
  });
});

describe("taking early responses", () => {
  function early(at = Date.now()) {
    const sessions = Promise.resolve(new Response("{}"));
    const pages = Promise.resolve(new Response("{\"pages\":[]}"));
    const window: EarlyWorkspaceWindow = {
      __nfEarlyWorkspace: { at, identity: sessions, requests: [{ url: "/api/sessions", at, response: sessions }, { url: "/api/pages", at, response: pages }] },
    };
    return { window, sessions, pages };
  }

  it("hands each response out once, only for the exact URL, and lets go of it", async () => {
    const { window, sessions, pages } = early();
    expect(takeEarlyWorkspaceResponse("/api/pages?include=x", window)).toBeNull();
    expect(takeEarlyWorkspaceResponse("/api/sessions", window)).toBe(sessions);
    expect(takeEarlyWorkspaceResponse("/api/sessions", window)).toBeNull();
    expect(takeEarlyWorkspaceResponse("/api/pages", window)).toBe(pages);
    expect(window.__nfEarlyWorkspace?.requests.map((request) => request.response)).toEqual([null, null]);
    // 消費しても、識別子の 1 本目としては見え続ける（閂が待つため）。
    expect(earlyIdentityRequest(window)).toBe(sessions);
    // 渡した本文は読み捨てない。
    await flush();
    expect((await pages).bodyUsed).toBe(false);
  });

  it("drops responses older than the limit and everything after an identity change, discarding their bodies", async () => {
    const stale = early(Date.now() - EARLY_WORKSPACE_MAX_AGE_MS - 1);
    expect(takeEarlyWorkspaceResponse("/api/pages", stale.window)).toBeNull();
    await flush();
    expect((await stale.pages).bodyUsed).toBe(true);
    const changed = early();
    discardEarlyWorkspace(changed.window);
    expect(takeEarlyWorkspaceResponse("/api/sessions", changed.window)).toBeNull();
    expect(takeEarlyWorkspaceResponse("/api/pages", changed.window)).toBeNull();
    // 閂が後から始まっても、前の識別子の 1 本目は使わない。
    expect(earlyIdentityRequest(changed.window)).toBeNull();
    await flush();
    expect((await changed.pages).bodyUsed).toBe(true);
    expect(takeEarlyWorkspaceResponse("/api/sessions", {})).toBeNull();
    expect(takeEarlyWorkspaceResponse("/api/sessions", undefined)).toBeNull();
    expect(earlyIdentityRequest({})).toBeNull();
  });
});
