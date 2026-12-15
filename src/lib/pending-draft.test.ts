import { afterEach, describe, expect, it, vi } from "vitest";
import { hasPendingDraft, keepRejectedDraft, savePendingDraft, takePendingDraft, takePendingDraftSelection } from "./pending-draft";

function stubStorage() {
  const session = new Map<string, string>();
  const local = new Map<string, string>();
  const make = (store: Map<string, string>) => ({
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  });
  vi.stubGlobal("window", { sessionStorage: make(session), localStorage: make(local) });
  return { session, local };
}

describe("pending draft", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("hands the saved text back once per scope", () => {
    stubStorage();
    savePendingDraft("chat", "hello");
    savePendingDraft("note:1", "fix it");
    expect(takePendingDraft("chat")).toBe("hello");
    expect(takePendingDraft("chat")).toBe("");
    expect(takePendingDraft("note:1")).toBe("fix it");
  });

  it("clears the slot for blank text and survives unavailable storage", () => {
    const { session, local } = stubStorage();
    savePendingDraft("chat", "x");
    savePendingDraft("chat", "  ");
    expect(session.size).toBe(0);
    savePendingDraft("note:1", "y", { persistent: true });
    expect(local.size).toBe(1);
    savePendingDraft("note:1", "  ", { persistent: true });
    expect(local.size).toBe(0);
    vi.stubGlobal("window", { get sessionStorage(): Storage { throw new Error("blocked"); }, get localStorage(): Storage { throw new Error("blocked"); } });
    expect(() => savePendingDraft("chat", "x")).not.toThrow();
    expect(() => savePendingDraft("chat", "x", { persistent: true })).not.toThrow();
    expect(takePendingDraft("chat")).toBe("");
  });

  it("persists rejected native WebView drafts in localStorage across sessionStorage resets and expires stale entries", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-24T12:00:00Z"));
    const { session, local } = stubStorage();
    savePendingDraft("note:p1", "keep me across sign-in", { persistent: true });
    expect(session.size).toBe(0);
    expect(local.size).toBe(1);
    // Simulate WebView destruction/recreation: sessionStorage is wiped, localStorage survives.
    session.clear();
    expect(takePendingDraft("note:p1")).toBe("keep me across sign-in");
    expect(takePendingDraft("note:p1")).toBe("");

    savePendingDraft("slides-image:p1", "expired prompt", { persistent: true });
    vi.advanceTimersByTime(3 * 60 * 60 * 1000);
    expect(takePendingDraft("slides-image:p1")).toBe("");
  });

  it("keeps the handwritten text when the quoted session backup is too large", () => {
    const { session } = stubStorage();
    const quotePrefix = "> " + "x".repeat(128) + "\n\n";
    const text = quotePrefix + "Explain this";
    window.sessionStorage.setItem = (key, value) => {
      if (value.length > text.length) throw new Error("Full");
      session.set(key, value);
    };
    savePendingDraft("note:one", text, { quotePrefix, selectionIds: ["selection"] });
    expect(takePendingDraft("note:one")).toBe("Explain this");
  });

  it("restores an exact generated excerpt from earlier selection metadata only when it matches", () => {
    const { session } = stubStorage();
    const prefix = "> Excerpt\n\n";
    const scope = "notefable-pending-draft:note:one";
    for (const text of [prefix + "Explain this", "> My own text\n\nExplain this"]) {
      session.set(scope, text);
      session.set(scope + ":selection", JSON.stringify({ ids: ["old"], quotePrefix: prefix }));
      const onQuote = vi.fn();
      expect(takePendingDraft("note:one", onQuote)).toBe(text);
      expect(onQuote).toHaveBeenCalledTimes(text.startsWith(prefix) ? 1 : 0);
      expect(takePendingDraftSelection("note:one")).toEqual(["old"]);
    }
  });

  it("uses the available space for the question even if selection metadata cannot fit", () => {
    const { session, local } = stubStorage();
    const quotePrefix = "> " + "x".repeat(1100) + "\n\n";
    const text = quotePrefix + "Explain why";
    window.localStorage.setItem = (key, value) => {
      const others = [...local].reduce((n, [k, v]) => n + (k === key ? 0 : v.length), 0);
      if (value.length + others > text.length + 90) throw new Error("Full");
      local.set(key, value);
    };
    savePendingDraft("note:one", text, { persistent: true, selectionIds: ["selection"], quotePrefix });
    session.clear();
    const restored = vi.fn();
    expect(takePendingDraft("note:one", restored)).toBe(text);
    expect(restored).toHaveBeenCalledWith(quotePrefix);
    const hugePrefix = quotePrefix.repeat(3);
    savePendingDraft("note:one", hugePrefix + "Keep this", { persistent: true, quotePrefix: hugePrefix, selectionIds: [] });
    session.clear();
    expect(takePendingDraft("note:one")).toBe("Keep this");
  });

  it("persists and restores selection IDs alongside rejected drafts across session resets and clears them with blank text", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-24T12:00:00Z"));
    const { session, local } = stubStorage();
    savePendingDraft("note:wb1", "What does this connect to?", { persistent: true, selectionIds: ["arrow-1", "shape-2", "arrow-1"] });
    session.clear();
    expect(takePendingDraft("note:wb1")).toBe("What does this connect to?");
    expect(takePendingDraftSelection("note:wb1")).toEqual(["arrow-1", "shape-2"]);
    expect(takePendingDraftSelection("note:wb1")).toEqual([]);

    savePendingDraft("note:wb2", "draft", { persistent: true, selectionIds: ["el-1"] });
    savePendingDraft("note:wb2", "   ", { persistent: true });
    expect(local.size).toBe(0);
    expect(takePendingDraftSelection("note:wb2")).toEqual([]);
  });
});

describe("keepRejectedDraft", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("puts the rejected text ahead of a draft saved earlier (including persistent storage)", () => {
    stubStorage();
    savePendingDraft("note:1", "typed later");
    keepRejectedDraft("note:1", "rejected ");
    expect(takePendingDraft("note:1")).toBe("rejected\n\ntyped later");
    keepRejectedDraft("chat", "only");
    expect(takePendingDraft("chat")).toBe("only");

    savePendingDraft("note:2", "later", { persistent: true });
    keepRejectedDraft("note:2", "first", { persistent: true });
    expect(takePendingDraft("note:2")).toBe("first\n\nlater");
  });
});

describe("hasPendingDraft", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("tells whether a draft waits without taking it, ignoring expired and blank entries", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T12:00:00Z"));
    stubStorage();
    expect(hasPendingDraft("note:1")).toBe(false);
    savePendingDraft("note:1", "fix it");
    expect(hasPendingDraft("note:1")).toBe(true);
    expect(hasPendingDraft("note:1")).toBe(true);
    expect(hasPendingDraft("note:2")).toBe(false);
    expect(takePendingDraft("note:1")).toBe("fix it");
    expect(hasPendingDraft("note:1")).toBe(false);

    const { local } = stubStorage();
    savePendingDraft("note:3", "across sign-in", { persistent: true, selectionIds: ["shape-1"] });
    expect(hasPendingDraft("note:3")).toBe(true);
    expect(local.size).toBe(2);
    vi.advanceTimersByTime(3 * 60 * 60 * 1000);
    expect(hasPendingDraft("note:3")).toBe(false);
    // 期限切れの分は、取り出すときと同じく選区 ID ごと片付ける。
    expect(local.size).toBe(0);

    vi.stubGlobal("window", { get sessionStorage(): Storage { throw new Error("blocked"); }, get localStorage(): Storage { throw new Error("blocked"); } });
    expect(hasPendingDraft("note:1")).toBe(false);
  });
});
