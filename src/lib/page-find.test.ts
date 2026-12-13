import { describe, expect, it, vi } from "vitest";
import { findTextRanges, PAGE_FIND_REVEAL_AFTER_QUERY_MS, pageFindMatches, PageFindSession, registerPageFind, type PageFindProvider } from "./page-find";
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

  it("keeps another page's position when a different page registers, unregisters or is replaced", () => {
    // 分割表示：左の聊天で 3/4 まで進めてから、右のページを開く・閉じる・別のページに替える。
    const chat = fakeProvider(() => 4);
    const offChat = registerPageFind("chat:s1", chat);
    const changes = vi.fn();
    const left = new PageFindSession("chat:s1", changes);
    left.setQuery("pepper");
    left.step(1);
    left.step(1);
    expect(left.current).toEqual({ query: "pepper", count: 4, index: 2 });
    const right = new PageFindSession("note:a", () => {});
    right.setQuery("pepper");
    changes.mockClear();

    const noteA = fakeProvider(() => 2);
    const offA = registerPageFind("note:a", noteA);
    expect(right.current).toEqual({ query: "pepper", count: 2, index: 0 });
    const noteB = fakeProvider(() => 1);
    const offB = registerPageFind("note:b", noteB);
    offA();
    expect(right.current).toEqual({ query: "pepper", count: 0, index: -1 });
    offB();
    right.close();

    expect(left.current).toEqual({ query: "pepper", count: 4, index: 2 });
    expect(changes).not.toHaveBeenCalled();
    expect(chat.visited).toEqual([0, 1, 2]);
    expect(chat.cleared).toBe(0);
    expect(noteB.visited).toEqual([]);
    left.close();
    offChat();
  });

  it("still searches again when the same page loads late or its editor is replaced", () => {
    const left = new PageFindSession("chat:s2", () => {});
    left.setQuery("x");
    const late = new PageFindSession("note:late", () => {});
    late.setQuery("x");
    // 別のページのセッションを閉じても、同じ ID の遅れた登録は届く。
    const other = new PageFindSession("note:other", () => {});
    other.close();
    const first = fakeProvider(() => 3);
    const offFirst = registerPageFind("note:late", first);
    expect(late.current).toEqual({ query: "x", count: 3, index: 0 });
    late.step(1);
    // 同じページのエディターが作り直された：新しい探し方で探し直す。古い方の取り外しは新しい方を消さない。
    const second = fakeProvider(() => 5);
    const offSecond = registerPageFind("note:late", second);
    offFirst();
    expect(late.current).toEqual({ query: "x", count: 5, index: 0 });
    expect(second.visited).toEqual([0]);
    expect(second.cleared).toBe(0);
    expect(left.current).toEqual({ query: "x", count: 0, index: -1 });
    late.close();
    left.close();
    offSecond();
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

  it("moves to the first match when refresh discovers results after starting at zero", () => {
    let count = 0;
    const provider = markingProvider(() => count);
    const off = registerPageFind("r4", provider);
    const session = new PageFindSession("r4", () => {});
    session.setQuery("x");
    expect(session.current).toEqual({ query: "x", count: 0, index: -1 });
    expect(provider.visited).toEqual([]);
    // 古い発言や遅延 Markdown が後から揃って初めて一致が出たら、最初の一致へ動かす。
    count = 2;
    session.refresh();
    expect(session.current).toEqual({ query: "x", count: 2, index: 0 });
    expect(provider.visited).toEqual([0]);
    expect(provider.marked).toEqual([]);
    // すでに一致がある状態の再計算では動かさず強調だけ塗り直す。
    count = 3;
    session.refresh();
    expect(session.current).toEqual({ query: "x", count: 3, index: 0 });
    expect(provider.visited).toEqual([0]);
    expect(provider.marked).toEqual([0]);
    session.close();
    off();
  });

  it("only counts and marks (no jump) when the first match shows up long after typing", () => {
    vi.useFakeTimers();
    try {
      let count = 0;
      const provider = markingProvider(() => count);
      const off = registerPageFind("r5", provider);
      const session = new PageFindSession("r5", () => {});
      session.setQuery("x");
      // 語を打ってから時間が経って（回答の生成・作り直しで）一致が現れた：読んでいる場所を奪わない。
      vi.advanceTimersByTime(PAGE_FIND_REVEAL_AFTER_QUERY_MS + 1);
      count = 1;
      session.refresh();
      expect(session.current).toEqual({ query: "x", count: 1, index: 0 });
      expect(provider.visited).toEqual([]);
      expect(provider.marked).toEqual([0]);
      session.close();
      off();
    } finally {
      vi.useRealTimers();
    }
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
