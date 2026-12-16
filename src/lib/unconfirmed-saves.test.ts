import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAllUnconfirmedSaves,
  clearPageUnconfirmedSaves,
  clearUnconfirmedSave,
  matchesUnconfirmedSave,
  recordUnconfirmedSave,
  savedContentDigest,
  sha256Hex,
  UNCONFIRMED_SAVE_PREFIX,
} from "./unconfirmed-saves";
import type { NotePage } from "@/types/notes";

const basePage: NotePage = {
  id: "page-1",
  title: "First",
  icon: "📝",
  cover: null,
  coverPosition: null,
  blocks: [{ id: "b1", type: "paragraph", props: { textColor: "default", backgroundColor: "default", textAlignment: "left" }, content: [{ type: "text", text: "Hello", styles: {} }], children: [] }],
  version: 1,
  groupId: null,
  createdAt: "2026-09-30",
  updatedAt: "2026-09-30",
};

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    get length() { return store.size; },
    key: (index: number) => [...store.keys()][index] ?? null,
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("unconfirmed-saves", () => {
  it("matches Node crypto SHA-256 across empty, ASCII, UTF-8, and multi-block inputs", () => {
    for (const sample of ["", "abc", "日本語のメモ📝", "a".repeat(200), JSON.stringify(basePage)]) {
      expect(sha256Hex(sample)).toBe(createHash("sha256").update(sample).digest("hex"));
    }
  });

  it("produces identical digests for sameSavedContent-equivalent payloads regardless of key order or title whitespace", () => {
    const left = {
      title: "  My Note  ",
      icon: null,
      cover: null,
      coverPosition: null,
      blocks: [{ id: "b1", a: 1, b: undefined, arr: [undefined, 2] }] as unknown as NotePage["blocks"],
    };
    const right = {
      title: "My Note",
      icon: null,
      cover: null,
      coverPosition: null,
      blocks: [{ b: undefined, arr: [null, 2], a: 1, id: "b1" }] as unknown as NotePage["blocks"],
    };
    expect(savedContentDigest(left)).toBe(savedContentDigest(right));
    expect(savedContentDigest({ ...left, title: "   " })).toBe(savedContentDigest({ ...right, title: "Untitled" }));
  });

  it("matches only when scope, pageId, baseVersion + 1, and full content all match", () => {
    recordUnconfirmedSave("scope-a", "page-1", 1, basePage, "queue-a");

    expect(matchesUnconfirmedSave("scope-a", { ...basePage, version: 2 }, 1, "queue-a")).toBe(true);
    // Different identity scope
    expect(matchesUnconfirmedSave("scope-b", { ...basePage, version: 2 }, 1, "queue-a")).toBe(false);
    expect(matchesUnconfirmedSave(null, { ...basePage, version: 2 }, 1, "queue-a")).toBe(false);
    // Different page id
    expect(matchesUnconfirmedSave("scope-a", { ...basePage, id: "page-2", version: 2 }, 1, "queue-a")).toBe(false);
    // Wrong version delta
    expect(matchesUnconfirmedSave("scope-a", { ...basePage, version: 3 }, 1, "queue-a")).toBe(false);
    expect(matchesUnconfirmedSave("scope-a", { ...basePage, version: 2 }, 0, "queue-a")).toBe(false);
    // Different content (real conflict)
    expect(matchesUnconfirmedSave("scope-a", { ...basePage, title: "Other tab edit", version: 2 }, 1, "queue-a")).toBe(false);
  });

  it("keeps independent tabs' submissions separate, even when they write the same page at the same version", () => {
    const first = { ...basePage, title: "A", version: 2 };
    const second = { ...basePage, title: "B", version: 2 };
    recordUnconfirmedSave("scope", basePage.id, 1, first, "queue-a");
    expect(matchesUnconfirmedSave("scope", first, 1, "queue-b")).toBe(false);
    recordUnconfirmedSave("scope", basePage.id, 1, second, "queue-b");
    expect(matchesUnconfirmedSave("scope", first, 1, "queue-a")).toBe(true);
    clearUnconfirmedSave(basePage.id, "queue-a");
    expect(matchesUnconfirmedSave("scope", first, 1, "queue-a")).toBe(false);
    expect(matchesUnconfirmedSave("scope", first, 1, "queue-b")).toBe(false);
    expect(matchesUnconfirmedSave("scope", second, 1, "queue-b")).toBe(true);
  });

  it("keeps the earliest digest and clears per-page or all records", () => {
    for (let i = 0; i < 5; i++) {
      recordUnconfirmedSave("scope-a", "page-1", 1, { ...basePage, title: `Edit ${i}` }, "queue-a");
    }
    // Earliest (Edit 0) is kept; Edit 1 was evicted; latest 3 (2, 3, 4) are kept
    expect(matchesUnconfirmedSave("scope-a", { ...basePage, title: "Edit 0", version: 2 }, 1, "queue-a")).toBe(true);
    expect(matchesUnconfirmedSave("scope-a", { ...basePage, title: "Edit 1", version: 2 }, 1, "queue-a")).toBe(false);
    expect(matchesUnconfirmedSave("scope-a", { ...basePage, title: "Edit 4", version: 2 }, 1, "queue-a")).toBe(true);

    recordUnconfirmedSave("scope-a", "page-2", 1, basePage, "queue-a");
    clearPageUnconfirmedSaves("page-1");
    expect(localStorage.getItem(UNCONFIRMED_SAVE_PREFIX + "page-1:queue-a")).toBeNull();
    expect(localStorage.getItem(UNCONFIRMED_SAVE_PREFIX + "page-2:queue-a")).not.toBeNull();

    clearAllUnconfirmedSaves();
    expect(localStorage.getItem(UNCONFIRMED_SAVE_PREFIX + "page-2:queue-a")).toBeNull();
  });
});
