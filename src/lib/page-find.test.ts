import { describe, expect, it, vi } from "vitest";
import { findTextRanges, pageFindMatches, PageFindSession, registerPageFind, type PageFindProvider } from "./page-find";
import { parseFindRequest, FIND_QUERY_MAX } from "./native-bridge";

describe("findTextRanges", () => {
  it("finds every occurrence, ignoring case and width", () => {
    expect(findTextRanges("Tokyo, tokyo and ＴＯＫＹＯ", "tokyo")).toEqual([{ start: 0, end: 5 }, { start: 7, end: 12 }, { start: 17, end: 22 }]);
  });
  it("treats hiragana and katakana as the same", () => {
    expect(findTextRanges("きょうと と キョウト", "キョウト")).toEqual([{ start: 0, end: 4 }, { start: 7, end: 11 }]);
  });
  it("maps a match inside an expanded character back to the whole character", () => {
    // ㌔ は「キロ」に畳み込まれる。元の文字列では 1 文字。
    expect(findTextRanges("5㌔", "キロ")).toEqual([{ start: 1, end: 2 }]);
  });
  it("does not return overlapping matches", () => {
    expect(findTextRanges("aaaa", "aa")).toEqual([{ start: 0, end: 2 }, { start: 2, end: 4 }]);
  });
  it("returns nothing for an empty query", () => {
    expect(findTextRanges("abc", "  ")).toEqual([]);
    expect(pageFindMatches("abc", "")).toBe(false);
  });
  it("matches element text", () => {
    expect(pageFindMatches("Quarterly Plan", "PLAN")).toBe(true);
    expect(pageFindMatches("Quarterly Plan", "budget")).toBe(false);
  });
});

function fakeProvider(count: () => number) {
  const provider: PageFindProvider & { visited: number[]; cleared: number } = {
    visited: [], cleared: 0,
    search: () => count(),
    go(index) { provider.visited.push(index); },
    clear() { provider.cleared += 1; },
  };
  return provider;
}

describe("PageFindSession", () => {
  it("goes to the first match and wraps around both ends", () => {
    const provider = fakeProvider(() => 3);
    const off = registerPageFind("p1", provider);
    const onChange = vi.fn();
    const session = new PageFindSession("p1", onChange);
    session.setQuery("x");
    expect(session.current).toEqual({ query: "x", count: 3, index: 0 });
    session.step(-1);
    expect(session.current.index).toBe(2);
    session.step(1);
    expect(session.current.index).toBe(0);
    expect(provider.visited).toEqual([0, 2, 0]);
    session.close();
    off();
  });

  it("reports no matches and clears on an empty query", () => {
    const provider = fakeProvider(() => 0);
    const off = registerPageFind("p2", provider);
    const session = new PageFindSession("p2", () => {});
    session.setQuery("x");
    expect(session.current).toEqual({ query: "x", count: 0, index: -1 });
    session.step(1);
    expect(provider.visited).toEqual([]);
    session.setQuery(" ");
    expect(provider.cleared).toBe(1);
    session.close();
    off();
  });

  it("keeps the position in range when matches disappear between steps", () => {
    let count = 5;
    const provider = fakeProvider(() => count);
    const off = registerPageFind("p3", provider);
    const session = new PageFindSession("p3", () => {});
    session.setQuery("x");
    session.step(-1);
    expect(session.current.index).toBe(4);
    count = 2;
    session.step(1);
    expect(session.current).toEqual({ query: "x", count: 2, index: 0 });
    session.close();
    off();
  });

  it("searches again when the editor registers after the query was typed", () => {
    const session = new PageFindSession("p4", () => {});
    session.setQuery("x");
    expect(session.current.count).toBe(0);
    const provider = fakeProvider(() => 2);
    const off = registerPageFind("p4", provider);
    expect(session.current).toEqual({ query: "x", count: 2, index: 0 });
    session.close();
    expect(provider.cleared).toBe(1);
    off();
  });
});

describe("PageFindSession.refresh", () => {
  function markingProvider(count: () => number) {
    const provider = fakeProvider(count) as ReturnType<typeof fakeProvider> & { marked: number[] };
    provider.marked = [];
    provider.mark = (index) => { provider.marked.push(index); };
    return provider;
  }

  it("recounts in place without moving to the match", () => {
    let count = 3;
    const provider = markingProvider(() => count);
    const off = registerPageFind("r1", provider);
    const session = new PageFindSession("r1", () => {});
    session.setQuery("x");
    session.step(1);
    expect(provider.visited).toEqual([0, 1]);
    count = 5;
    session.refresh();
    expect(session.current).toEqual({ query: "x", count: 5, index: 1 });
    // 数え直しでは画面を動かさない（go は呼ばず、強調だけ塗り直す）。
    expect(provider.visited).toEqual([0, 1]);
    expect(provider.marked).toEqual([1]);
    session.close();
    off();
  });

  it("clamps the position when matches shrink and reports none when they vanish", () => {
    let count = 4;
    const provider = markingProvider(() => count);
    const off = registerPageFind("r2", provider);
    const session = new PageFindSession("r2", () => {});
    session.setQuery("x");
    session.step(-1);
    expect(session.current.index).toBe(3);
    count = 2;
    session.refresh();
    expect(session.current).toEqual({ query: "x", count: 2, index: 1 });
    count = 0;
    session.refresh();
    expect(session.current).toEqual({ query: "x", count: 0, index: -1 });
    expect(provider.marked).toEqual([1]);
    session.close();
    off();
  });

  it("does nothing for an empty query or a closed provider", () => {
    const provider = markingProvider(() => 2);
    const off = registerPageFind("r3", provider);
    const session = new PageFindSession("r3", () => {});
    session.refresh();
    expect(session.current).toEqual({ query: "", count: 0, index: -1 });
    off();
    session.setQuery("x");
    session.refresh();
    expect(session.current.count).toBe(0);
    expect(provider.marked).toEqual([]);
    session.close();
  });
});

describe("parseFindRequest", () => {
  it("accepts the four actions, as an object or a JSON string", () => {
    expect(parseFindRequest({ action: "search", query: "abc" })).toEqual({ action: "search", query: "abc" });
    expect(parseFindRequest(JSON.stringify({ action: "next" }))).toEqual({ action: "next" });
    expect(parseFindRequest({ action: "previous" })).toEqual({ action: "previous" });
    expect(parseFindRequest({ action: "close" })).toEqual({ action: "close" });
  });
  it("rejects other shapes and caps the query length", () => {
    expect(parseFindRequest({ action: "search" })).toBeNull();
    expect(parseFindRequest({ action: "open" })).toBeNull();
    expect(parseFindRequest("not json")).toBeNull();
    expect(parseFindRequest({ action: "search", query: "a".repeat(FIND_QUERY_MAX + 50) })).toEqual({ action: "search", query: "a".repeat(FIND_QUERY_MAX) });
  });
});
