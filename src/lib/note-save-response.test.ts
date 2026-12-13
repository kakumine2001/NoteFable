import { describe, expect, it } from "vitest";
import type { NotePage } from "@/types/notes";
import { MINIMAL_SAVE_HEADERS, noteSavedPage, prefersMinimalReturn, keepSentTitle } from "./note-save-response";

const request = (prefer?: string) => new Request("http://localhost/api/pages/p1", { method: "PATCH", headers: prefer === undefined ? {} : { Prefer: prefer } });

describe("Prefer: return=minimal", () => {
  it("is what the workspace sends", () => {
    expect(prefersMinimalReturn(new Request("http://localhost/", { method: "PATCH", headers: { ...MINIMAL_SAVE_HEADERS } }))).toBe(true);
  });

  it("accepts it among other preferences, in any case and with spacing or parameters", () => {
    expect(prefersMinimalReturn(request("respond-async, return=minimal"))).toBe(true);
    expect(prefersMinimalReturn(request("Return = Minimal; foo=bar"))).toBe(true);
  });

  it("is off when absent or when another return is asked", () => {
    expect(prefersMinimalReturn(request())).toBe(false);
    expect(prefersMinimalReturn(request(""))).toBe(false);
    expect(prefersMinimalReturn(request("return=representation"))).toBe(false);
    expect(prefersMinimalReturn(request("return=minimalist"))).toBe(false);
  });
});

describe("noteSavedPage", () => {
  const blocks = [{ id: "b1", type: "paragraph", props: {}, content: [{ type: "text", text: "hi", styles: {} }], children: [] }] as unknown as NotePage["blocks"];
  const previous = {
    id: "p1", title: "Old", icon: null, cover: null, coverPosition: null, blocks: [], version: 3, groupId: null, projectId: null,
    shareToken: "keep-me", locked: false,
  } as unknown as NotePage;

  it("rebuilds the page from the summary and the content that was sent", () => {
    const saved = noteSavedPage(previous, {
      version: 4,
      page: { id: "p1", title: "Untitled", icon: "🙂", cover: "preset:sky", coverPosition: 40, version: 4, updatedAt: "2026-12-09T00:00:00.000Z", locked: false },
    }, { blocks });
    expect(saved.version).toBe(4);
    // 題名などはサーバーが整えた値、本文は送ったもの。一覧の 1 件に無い項目は前のまま。
    expect(saved.title).toBe("Untitled");
    expect(saved.icon).toBe("🙂");
    expect(saved.cover).toBe("preset:sky");
    expect(saved.coverPosition).toBe(40);
    expect(saved.blocks).toBe(blocks);
    expect((saved as unknown as { shareToken: string }).shareToken).toBe("keep-me");
  });

  it("falls back to the summary version, then the previous one", () => {
    expect(noteSavedPage(previous, { page: { version: 7 } }, { blocks }).version).toBe(7);
    expect(noteSavedPage(previous, { page: {} }, { blocks }).version).toBe(3);
  });

  it("uses a full page as it is (an older server that ignores the preference)", () => {
    const full = { ...previous, title: "Server", blocks: [], version: 4 } as NotePage;
    expect(noteSavedPage(previous, { page: full }, { blocks })).toBe(full);
  });

  it("keeps the title as typed when the server only trimmed it, so a space typed before the autosave stays", () => {
    const summary = { id: "p1", title: "Hello", version: 4 };
    expect(noteSavedPage(previous, { version: 4, page: summary }, { blocks, title: "Hello " }).title).toBe("Hello ");
    expect(noteSavedPage(previous, { version: 4, page: { ...summary, title: "Untitled" } }, { blocks, title: "  " }).title).toBe("  ");
    const full = { ...previous, title: "Hello", blocks: [], version: 4 } as NotePage;
    expect(noteSavedPage(previous, { page: full }, { blocks, title: " Hello " }).title).toBe(" Hello ");
    // A different title on the server (another change won) is used as it is.
    expect(noteSavedPage(previous, { version: 4, page: { ...summary, title: "Other" } }, { blocks, title: "Hello " }).title).toBe("Other");
  });
});

describe("keepSentTitle", () => {
  it("returns the same page when there is nothing to keep", () => {
    const page = { title: "Hello" };
    expect(keepSentTitle(page, undefined)).toBe(page);
    expect(keepSentTitle(page, "Hello")).toBe(page);
    expect(keepSentTitle(page, "Hello there")).toBe(page);
    expect(keepSentTitle(page, "Hello ")).toEqual({ title: "Hello " });
  });
});
