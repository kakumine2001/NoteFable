import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string, vars?: Record<string, unknown>) =>
    key.replace(/\{(\w+)\}/g, (match, name: string) => String(vars?.[name] ?? match)),
}));

import { ChatRecentNotes } from "./chat-recent-notes";
import { clearDialogCaches, resetDialogCaches } from "@/lib/dialog-cache";
import { PAGE_LIST_SYNC_TIMING, receiveRemotePageListChangeForTests, resetPageListSyncForTests } from "@/lib/page-list-sync";
import { IDENTITY_CHANGE_STORAGE_KEY, resetWebIdentityForTests } from "@/lib/web-identity";

// All titles are made up for this test.
type Reply = { status: number; titles?: string[] } | "network-error";
type Pending = { resolve: (reply: Reply) => void };

const RETRY_FIRST = PAGE_LIST_SYNC_TIMING.failureRetryMs[0];
const RETRY_SECOND = PAGE_LIST_SYNC_TIMING.failureRetryMs[1];

function pagesOf(titles: string[]) {
  return titles.map((title, index) => ({
    id: `page-${title.toLowerCase().replace(/\W+/g, "-")}`,
    kind: "note",
    title,
    icon: "🧪",
    cover: index === 0 ? "gradient-1" : null,
    coverPosition: null,
    updatedAt: `2026-12-0${9 - index}T00:00:00.000Z`,
  }));
}

describe("ChatRecentNotes", () => {
  let root: Root;
  let dom: ReturnType<typeof parseHTML>;
  let fetches: Pending[];
  let autoReplies: Reply[];
  let visibility: "visible" | "hidden";
  let flushes: number;
  let honorAbort: boolean;
  const lastEditor = { flush: async () => { flushes += 1; return true; } };

  function respond(reply: Reply): Promise<Response> {
    if (reply === "network-error") return Promise.reject(new TypeError("Failed to fetch"));
    return Promise.resolve(Response.json({ pages: pagesOf(reply.titles ?? []) }, { status: reply.status }));
  }

  async function tick(ms = 0) {
    await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  }

  function text() {
    return dom.document.body.textContent ?? "";
  }

  function render() {
    root.render(
      <ChatRecentNotes selected={[]} disabled={false} lastEditor={lastEditor}
        onToggle={() => {}} onOpen={() => {}} onViewAll={() => {}} />,
    );
  }

  async function mount() {
    await act(async () => { render(); });
    await tick();
  }

  // Another tab signed out / switched accounts (web-identity listens to this storage key).
  async function otherTabChangedIdentity() {
    await act(async () => {
      dom.window.dispatchEvent(Object.assign(new dom.window.Event("storage"), { key: IDENTITY_CHANGE_STORAGE_KEY }));
    });
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-12-13T00:00:00.000Z") });
    dom = parseHTML("<!doctype html><html><body></body></html>");
    visibility = "visible";
    Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });
    const storage = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() { return storage.size; },
      key: (index: number) => Array.from(storage.keys())[index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    fetches = [];
    autoReplies = [];
    flushes = 0;
    honorAbort = true;
    vi.stubGlobal("fetch", vi.fn((url: string, init: RequestInit = {}) => {
      if (url !== "/api/pages?recent=1") return Promise.reject(new Error(`unexpected ${url}`));
      const auto = autoReplies.shift();
      if (auto) {
        fetches.push({ resolve: () => {} });
        return respond(auto);
      }
      return new Promise<Response>((resolve, reject) => {
        fetches.push({ resolve: (reply) => { respond(reply).then(resolve, reject); } });
        // Like a browser, an aborted request rejects — unless the test simulates a reply that was already on its way.
        if (honorAbort) init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    }));
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    resetDialogCaches();
    resetWebIdentityForTests();
    resetPageListSyncForTests();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("retries a failed cold start at 3 s and 10 s, then shows the cards", async () => {
    autoReplies = [{ status: 503 }, "network-error", { status: 200, titles: ["Fixture Alpha"] }];
    await mount();
    expect(fetches).toHaveLength(1);
    expect(text()).not.toContain("Fixture Alpha");
    await tick(RETRY_FIRST);
    expect(fetches).toHaveLength(2);
    await tick(RETRY_SECOND);
    expect(fetches).toHaveLength(3);
    expect(text()).toContain("Fixture Alpha");
    await tick(120_000);
    expect(fetches).toHaveLength(3);
  });

  it("retries a failed background refresh, keeps the cards meanwhile, and bounds each independent failure cycle", async () => {
    autoReplies = [{ status: 200, titles: ["Fixture Alpha"] }];
    await mount();
    expect(text()).toContain("Fixture Alpha");

    // Cycle 1: another tab changed the list; the refresh fails twice, then succeeds on the second retry.
    await tick(5000);
    autoReplies = [{ status: 500 }, "network-error", { status: 200, titles: ["Fixture Beta", "Fixture Alpha"] }];
    receiveRemotePageListChangeForTests();
    await tick(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(fetches).toHaveLength(2);
    expect(text()).toContain("Fixture Alpha");
    await tick(RETRY_FIRST);
    expect(fetches).toHaveLength(3);
    await tick(RETRY_SECOND);
    expect(fetches).toHaveLength(4);
    expect(text()).toContain("Fixture Beta");

    // Cycle 2: everything fails; one read and two retries, then it waits for the next trigger.
    await tick(5000);
    autoReplies = [{ status: 502 }, { status: 502 }, { status: 502 }, { status: 502 }];
    receiveRemotePageListChangeForTests();
    await tick(PAGE_LIST_SYNC_TIMING.debounceMs);
    await tick(RETRY_FIRST);
    await tick(RETRY_SECOND);
    expect(fetches).toHaveLength(7);
    await tick(120_000);
    expect(fetches).toHaveLength(7);
    expect(text()).toContain("Fixture Beta");

    // Cycle 3: a later notice gets its own retries again.
    autoReplies = [{ status: 502 }, { status: 502 }, { status: 200, titles: ["Fixture Gamma"] }];
    receiveRemotePageListChangeForTests();
    await tick(PAGE_LIST_SYNC_TIMING.debounceMs);
    await tick(RETRY_FIRST);
    await tick(RETRY_SECOND);
    expect(fetches).toHaveLength(10);
    expect(text()).toContain("Fixture Gamma");
    await tick(120_000);
    expect(fetches).toHaveLength(10);
  });

  it("clears the previous account's cards at once, drops its late reply and loads for the new account", async () => {
    autoReplies = [{ status: 200, titles: ["Account A Secret"] }];
    await mount();
    expect(text()).toContain("Account A Secret");
    expect(dom.document.querySelector(".chat-recent-cover")).not.toBeNull();
    expect(flushes).toBe(1);

    // A refresh for account A is in flight when another tab signs out; its reply is already on the way.
    honorAbort = false;
    await act(async () => { dom.window.dispatchEvent(new dom.window.CustomEvent("notefable:page-updated")); });
    await tick();
    expect(fetches).toHaveLength(2);
    expect(flushes).toBe(2);
    honorAbort = true;
    await otherTabChangedIdentity();
    expect(text()).not.toContain("Account A Secret");
    expect(dom.document.querySelector(".chat-recent")).toBeNull();

    // A's reply arrives late and is not shown.
    fetches[1].resolve({ status: 200, titles: ["Account A Late Secret"] });
    await tick();
    expect(text()).not.toContain("Account A");

    // The new account's list loads on the usual schedule, without sending A's editor queue first.
    await tick(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(fetches).toHaveLength(3);
    fetches[2].resolve({ status: 200, titles: ["Account B Note"] });
    await tick();
    expect(text()).toContain("Account B Note");
    expect(text()).not.toContain("Account A");
    expect(flushes).toBe(2);

    // Later refreshes keep working for B (no permanent gate), still without flushing A's editor.
    await tick(5000);
    autoReplies = [{ status: 200, titles: ["Account B Second"] }];
    receiveRemotePageListChangeForTests();
    await tick(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(text()).toContain("Account B Second");
    expect(flushes).toBe(2);
  });

  it("waits until a hidden tab comes back before loading for the new account", async () => {
    autoReplies = [{ status: 200, titles: ["Account A Secret"] }];
    await mount();
    visibility = "hidden";
    await otherTabChangedIdentity();
    expect(text()).not.toContain("Account A Secret");
    await tick(60_000);
    expect(fetches).toHaveLength(1);
    visibility = "visible";
    autoReplies = [{ status: 200, titles: ["Account B Note"] }];
    await act(async () => { dom.document.dispatchEvent(new dom.window.Event("visibilitychange")); });
    await tick(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(fetches).toHaveLength(2);
    expect(text()).toContain("Account B Note");
  });

  it("treats an account switch found in this tab the same way", async () => {
    autoReplies = [{ status: 200, titles: ["Account A Secret"] }];
    await mount();
    await act(async () => { clearDialogCaches(); });
    expect(text()).not.toContain("Account A Secret");
    autoReplies = [{ status: 200, titles: ["Account B Note"] }];
    await tick(PAGE_LIST_SYNC_TIMING.focusedIntervalMs);
    expect(text()).toContain("Account B Note");
    expect(flushes).toBe(1);
  });

  it("does not retry after unmounting or for a reply that a newer load replaced", async () => {
    await mount();
    expect(fetches).toHaveLength(1);
    // A newer load replaces the first; the first one's failure is not retried.
    await act(async () => { dom.window.dispatchEvent(new dom.window.CustomEvent("notefable:page-created")); });
    await tick();
    expect(fetches).toHaveLength(2);
    fetches[0].resolve({ status: 500 });
    fetches[1].resolve({ status: 200, titles: ["Fixture Alpha"] });
    await tick();
    expect(text()).toContain("Fixture Alpha");
    await tick(120_000);
    expect(fetches).toHaveLength(2);

    // A failure followed by unmount stops the retries.
    await tick(5000);
    autoReplies = [{ status: 500 }];
    receiveRemotePageListChangeForTests();
    await tick(PAGE_LIST_SYNC_TIMING.debounceMs);
    expect(fetches).toHaveLength(3);
    await act(async () => { root.unmount(); });
    await tick(120_000);
    expect(fetches).toHaveLength(3);
    root = createRoot(dom.document.createElement("div"));
  });
});
