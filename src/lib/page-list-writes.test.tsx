import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import type { Dispatch, SetStateAction } from "react";
import type { NotePageSummary } from "@/types/notes";
import type { PageListWrites } from "./use-note-pages";

// settledPageList は「React は一覧の書き込みを頼んだ順に計算する」ことに頼っている。
// 入っている React（19 系）で、普通の優先度で積んだ書き込みが、後から flushSync（runTransition）で入れた書き込みに
// 追い越されず、同じ描画で頼んだ順に計算されることを実物の React + linkedom で確かめる。
let React: typeof import("react");
let createRoot: typeof import("react-dom/client").createRoot;
let flushSync: typeof import("react-dom").flushSync;
let writePageList: typeof import("./use-note-pages").writePageList;
let settledPageList: typeof import("./use-note-pages").settledPageList;
let unmount: (() => void) | null = null;

const page = (id: string): NotePageSummary => ({ id, title: id, version: 1 } as NotePageSummary);

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: false,
  });
  React = await import("react");
  ({ createRoot } = await import("react-dom/client"));
  ({ flushSync } = await import("react-dom"));
  ({ writePageList, settledPageList } = await import("./use-note-pages"));
});

afterEach(() => {
  unmount?.();
  unmount = null;
});

function mountProbe() {
  const writes = { current: { sent: 0, ran: 0, result: null, committed: null } as PageListWrites };
  const commits: string[][] = [];
  const setter: { current: Dispatch<SetStateAction<NotePageSummary[]>> | null } = { current: null };
  function Probe() {
    const [list, setList] = React.useState<NotePageSummary[]>([]);
    React.useLayoutEffect(() => { setter.current = setList; }, [setList]);
    React.useLayoutEffect(() => {
      writes.current.committed = list;
      commits.push(list.map((entry) => entry.id));
    }, [list]);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  flushSync(() => root.render(<Probe />));
  unmount = () => root.unmount();
  return { writes, commits, set: setter.current! };
}

describe("page list writes under mixed priorities (the order settledPageList relies on)", () => {
  it("computes a default-priority write and a later flushSync write in request order in one render, so the committed list is settled", () => {
    const { writes, commits, set } = mountProbe();
    // 1. 取得や保存の応答のように、イベントの外（普通の優先度）で積む。まだ描画しない。
    writePageList(set, writes, (current) => [...current, page("a")]);
    // 2. 描画される前に、runTransition と同じく flushSync で次の書き込みを入れる。
    flushSync(() => writePageList(set, writes, (current) => [...current, page("b")]));
    // 1 が飛ばされていれば ["b"] が先にコミットされ、待っている書き込みがあるのに settled と見なしてしまう。
    expect(commits.at(-1)).toEqual(["a", "b"]);
    expect(writes.current.sent).toBe(2);
    expect(writes.current.ran).toBe(2);
    expect(settledPageList(writes.current)).toBe(writes.current.committed);
  });

  it("reports not settled while a default-priority write has not been rendered yet", () => {
    const { writes, set } = mountProbe();
    writePageList(set, writes, (current) => [...current, page("a")]);
    // 積んだ時点で先に計算されていても、コミットされた一覧はまだ古いので settled ではない。
    expect(settledPageList(writes.current)).toBeNull();
    flushSync(() => {});
  });
});
