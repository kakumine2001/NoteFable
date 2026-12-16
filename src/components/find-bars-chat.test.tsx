import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (text: string) => text,
}));
vi.mock("@/lib/use-back-to-close", () => ({
  useBackToClose: () => {},
}));

let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let ChatFindBarBody: typeof import("./find-bars").ChatFindBarBody;

type ObserverRecord = { callback: MutationCallback; target: Node | null };
const activeObservers = new Set<ObserverRecord>();
const highlightRegistry = new Map<string, Set<Range>>();

class FakeMutationObserver {
  private readonly record: ObserverRecord;
  constructor(callback: MutationCallback) {
    this.record = { callback, target: null };
  }
  observe(target: Node) {
    this.record.target = target;
    activeObservers.add(this.record);
  }
  disconnect() {
    activeObservers.delete(this.record);
  }
  takeRecords() {
    return [];
  }
}

class FakeHighlight extends Set<Range> {}

// 本物の MutationObserver と同じく、変化の記録（どこで・何が足された / 外された）を渡す。
function emitMutation(observed: Node, changed: Node = observed, added: Node[] = [], removed: Node[] = []) {
  const mutation = changed.nodeType === 3
    ? { type: "characterData", target: changed, addedNodes: [], removedNodes: [] }
    : { type: "childList", target: changed, addedNodes: added, removedNodes: removed };
  for (const record of [...activeObservers]) {
    if (record.target === observed) record.callback([mutation as unknown as MutationRecord], {} as MutationObserver);
  }
}

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter ?? { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    MutationObserver: FakeMutationObserver,
    Highlight: FakeHighlight,
    CSS: { highlights: highlightRegistry, supports: () => true },
    IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: () => ({ overflowY: "visible", overflowX: "visible" }),
  });
  // linkedom の Range は最小実装のため、テストに必要な setStart / setEnd / getBoundingClientRect を補う。
  dom.document.createRange = (() => {
    const range = {
      startContainer: null as Node | null,
      startOffset: 0,
      endContainer: null as Node | null,
      endOffset: 0,
      setStart(node: Node, offset: number) { this.startContainer = node; this.startOffset = offset; },
      setEnd(node: Node, offset: number) { this.endContainer = node; this.endOffset = offset; },
      getBoundingClientRect: () => ({ top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 }),
    };
    return range as unknown as Range;
  }) as typeof dom.document.createRange;
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  ({ ChatFindBarBody } = await import("./find-bars"));
});

function setInputValue(input: HTMLInputElement, value: string) {
  const propsKey = Object.keys(input).find((key) => key.startsWith("__reactProps$"));
  const props = propsKey ? (input as unknown as Record<string, { onChange?: (event: { target: HTMLInputElement }) => void }>)[propsKey] : undefined;
  input.value = value;
  if (props?.onChange) {
    props.onChange({ target: input });
    return;
  }
  input.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const render = (next: ReactNode) => act(() => root.render(next));
  render(node);
  return {
    container,
    render,
    unmount: () => act(() => root.unmount()),
  };
}

describe("ChatFindBarBody (Find in chat)", () => {
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    vi.useFakeTimers();
    activeObservers.clear();
    highlightRegistry.clear();
    document.body.innerHTML = "";
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => setTimeout(() => cb(16), 16) as unknown as number) as typeof requestAnimationFrame;
    globalThis.cancelAnimationFrame = ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  });

  it("joins styled text but stops at paragraph breaks, images and empty non-editable elements", async () => {
    const list = document.createElement("div");
    list.className = "markdown-body";
    list.innerHTML = '<p>漢</p><p>字</p><p>漢<br>字</p><p>漢<img>字</p><p>漢<span contenteditable="false"></span>字</p><p>👩🏾‍💻漢<b>字</b></p>';
    document.body.appendChild(list);
    const view = mount(
      <ChatFindBarBody canTakeFocus={() => true} sessionId="mixed" root={() => list} contentKey={1} onReveal={() => {}} onClose={() => {}} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("input.chat-find-input")!;
    await act(async () => { setInputValue(input, "漢字"); });
    const ranges = [...(highlightRegistry.get("chat-find") ?? [])];
    expect(ranges).toHaveLength(1);
    expect(ranges[0].startOffset).toBe("👩🏾‍💻".length);
    expect(ranges[0].endContainer).toBe(list.querySelector("b")?.firstChild);
    expect(ranges[0].endOffset).toBe(1);
    await act(async () => { setInputValue(input, "👩"); });
    const [emoji] = highlightRegistry.get("chat-find-current")!;
    expect([emoji.startOffset, emoji.endOffset]).toEqual([0, "👩🏾‍💻".length]);
    await view.unmount();
  });

  it("finds, highlights and reveals a match once deferred history turns appear in the DOM", async () => {
    const list = document.createElement("div");
    list.className = "chat-message-list";
    const recent = document.createElement("div");
    recent.className = "notion-user-block";
    recent.innerHTML = '<div class="whitespace-pre-wrap">Recent turn only</div>';
    list.appendChild(recent);
    document.body.appendChild(list);

    const onReveal = vi.fn();
    const view = mount(
      <ChatFindBarBody canTakeFocus={() => true} sessionId="s1" root={() => list} contentKey={1} onReveal={onReveal} onClose={() => {}} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("input.chat-find-input")!;
    await act(async () => {
      setInputValue(input, "axolotl");
    });
    expect(view.container.querySelector(".chat-find-count")?.textContent).toContain("0/0");
    expect(onReveal).not.toHaveBeenCalled();

    // 古い発言が後から一覧の先頭に差し込まれる（段階マウントの完了）。
    const older = document.createElement("div");
    older.className = "notion-user-block";
    older.innerHTML = '<div class="whitespace-pre-wrap">Turn 1 mentions axolotl here</div>';
    const scrollIntoView = vi.fn();
    Object.defineProperty(older.firstElementChild!, "scrollIntoView", { value: scrollIntoView });
    list.prepend(older);

    await act(async () => {
      emitMutation(list, list, [older]);
      vi.advanceTimersByTime(300);
    });

    expect(view.container.querySelector(".chat-find-count")?.textContent?.trim()).toBe("1/1");
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(highlightRegistry.get("chat-find")?.size).toBe(1);
    expect(highlightRegistry.get("chat-find-current")?.size).toBe(1);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    await view.unmount();
  });

  it("refreshes highlights without re-scrolling when deferred markdown replaces text nodes", async () => {
    const list = document.createElement("div");
    list.className = "chat-message-list";
    const answer = document.createElement("div");
    answer.className = "markdown-body";
    answer.innerHTML = "<p>Plain fallback with quokka</p>";
    const scrollIntoView = vi.fn();
    Object.defineProperty(answer.firstElementChild!, "scrollIntoView", { value: scrollIntoView });
    list.appendChild(answer);
    document.body.appendChild(list);

    const onReveal = vi.fn();
    const view = mount(
      <ChatFindBarBody canTakeFocus={() => true} sessionId="s2" root={() => list} contentKey={1} onReveal={onReveal} onClose={() => {}} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("input.chat-find-input")!;
    await act(async () => {
      setInputValue(input, "quokka");
      vi.advanceTimersByTime(40);
    });
    expect(view.container.querySelector(".chat-find-count")?.textContent?.trim()).toBe("1/1");
    expect(onReveal).toHaveBeenCalledTimes(1);

    // 遅延 Markdown の本描画へ差し替わり、テキストノードが新しい要素に置き換わる。
    answer.innerHTML = "<p>Rich markdown with <strong>quokka</strong></p>";
    const newTextNode = answer.querySelector("strong")!.firstChild;
    await act(async () => {
      emitMutation(list, answer);
      vi.advanceTimersByTime(300);
    });

    expect(view.container.querySelector(".chat-find-count")?.textContent?.trim()).toBe("1/1");
    // すでに一致が見えていたので再スクロール（onReveal）は呼ばず、新しいノードへ強調を張り直す。
    expect(onReveal).toHaveBeenCalledTimes(1);
    const currentRanges = [...(highlightRegistry.get("chat-find-current") ?? [])];
    expect(currentRanges).toHaveLength(1);
    expect(currentRanges[0].startContainer).toBe(newTextNode);
    await view.unmount();
  });

  it("still scrolls the refreshed range if DOM swaps before go()'s animation frame runs", async () => {
    const list = document.createElement("div");
    list.className = "chat-message-list";
    const answer = document.createElement("div");
    answer.className = "markdown-body";
    answer.innerHTML = "<p>Plain fallback with capybara</p>";
    list.appendChild(answer);
    document.body.appendChild(list);

    const view = mount(
      <ChatFindBarBody canTakeFocus={() => true} sessionId="s3" root={() => list} contentKey={1} onReveal={() => {}} onClose={() => {}} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("input.chat-find-input")!;
    await act(async () => {
      setInputValue(input, "capybara");
      // go(0) の requestAnimationFrame が走る前に DOM が差し替わる（#406 遅延 Markdown 等）。
      answer.innerHTML = "<p>Rich markdown with <em>capybara</em></p>";
      const newScrollIntoView = vi.fn();
      Object.defineProperty(answer.querySelector("em")!, "scrollIntoView", { value: newScrollIntoView });
      // contentKey 更新または MutationObserver で refresh() が先に走る前に RAF が来た場合も含め確認。
      emitMutation(list, answer);
      vi.advanceTimersByTime(300);
      expect(newScrollIntoView).toHaveBeenCalledTimes(1);
    });
    await view.unmount();
  });

  it("does not recount while the list keeps changing (streaming), even with no match, and recounts once it settles without jumping", async () => {
    const list = document.createElement("div");
    list.className = "chat-message-list";
    const answer = document.createElement("div");
    answer.className = "markdown-body";
    answer.innerHTML = "<p>Streaming answer</p>";
    list.appendChild(answer);
    document.body.appendChild(list);

    // root は数えるたびに 1 回読まれる（MutationObserver を付けるときにも 1 回）。
    const root = vi.fn(() => list);
    const view = mount(
      <ChatFindBarBody canTakeFocus={() => true} sessionId="s4" root={root} contentKey={1} onReveal={() => {}} onClose={() => {}} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("input.chat-find-input")!;
    await act(async () => {
      setInputValue(input, "nothing-matches");
    });
    expect(view.container.querySelector(".chat-find-count")?.textContent).toContain("0/0");
    root.mockClear();

    // 回答の生成中：16ms ごとに約 2.5 秒間、一覧の文字が変わり続ける（回答の内容 contentKey も変わる）。
    await act(async () => {
      for (let tick = 0; tick < 160; tick += 1) {
        emitMutation(list, answer.querySelector("p")!.firstChild!);
        if (tick % 4 === 0) view.render(<ChatFindBarBody canTakeFocus={() => true} sessionId="s4" root={root} contentKey={tick + 2} onReveal={() => {}} onClose={() => {}} />);
        vi.advanceTimersByTime(16);
      }
    });
    // 変わり続けている間（160 回の変化）は 1 回も数え直さない（生成中に会話全体を何度も読まない）。
    expect(root.mock.calls.length).toBe(0);

    // 落ち着いたら 1 回数え直して、生成の最後に現れた一致を見つける。
    answer.innerHTML = "<p>Streaming answer ends with nothing-matches</p>";
    const scrollIntoView = vi.fn();
    Object.defineProperty(answer.firstElementChild!, "scrollIntoView", { value: scrollIntoView });
    await act(async () => {
      emitMutation(list, answer);
      vi.advanceTimersByTime(300);
    });
    expect(root.mock.calls.length).toBe(1);
    expect(view.container.querySelector(".chat-find-count")?.textContent?.trim()).toBe("1/1");
    // 語を打ってから 2 秒以上たって現れた一致：数と強調だけで、読んでいる場所は動かさない（iOS・Android と同じ）。
    expect(highlightRegistry.get("chat-find-current")?.size).toBe(1);
    expect(scrollIntoView).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("ignores changes outside the searched text (thinking seconds, buttons)", async () => {
    const list = document.createElement("div");
    list.className = "chat-message-list";
    list.innerHTML = '<div class="notion-turn"><div class="chat-activity"><span class="secs">1s</span></div><div class="markdown-body"><p>Answer about otters</p></div></div>';
    document.body.appendChild(list);
    Object.defineProperty(list.querySelector("p")!, "scrollIntoView", { value: vi.fn() });
    const root = vi.fn(() => list);
    const view = mount(
      <ChatFindBarBody canTakeFocus={() => true} sessionId="s5" root={root} contentKey={1} onReveal={() => {}} onClose={() => {}} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("input.chat-find-input")!;
    await act(async () => {
      setInputValue(input, "otters");
    });
    root.mockClear();
    const secs = list.querySelector(".secs")!;
    // 考え中の秒数が 1 秒ごとに変わる（250ms の待ちより間が長い）：本文ではないので数え直さない。
    await act(async () => {
      for (let second = 2; second <= 5; second += 1) {
        secs.textContent = `${second}s`;
        emitMutation(list, secs.firstChild!);
        vi.advanceTimersByTime(1000);
      }
    });
    expect(root).not.toHaveBeenCalled();
    await view.unmount();
  });

  it("drops a reveal that could not finish if the recount comes much later", async () => {
    const list = document.createElement("div");
    list.className = "chat-message-list";
    const answer = document.createElement("div");
    answer.className = "markdown-body";
    answer.innerHTML = "<p>Plain fallback with tapir</p>";
    list.appendChild(answer);
    document.body.appendChild(list);
    const view = mount(
      <ChatFindBarBody canTakeFocus={() => true} sessionId="s6" root={() => list} contentKey={1} onReveal={() => {}} onClose={() => {}} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("input.chat-find-input")!;
    const lateScroll = vi.fn();
    await act(async () => {
      setInputValue(input, "tapir");
      // go(0) のフレームより前に差し替わり、移動は数え直し待ちになる。
      answer.innerHTML = "<p>Rich markdown with <em>tapir</em></p>";
      Object.defineProperty(answer.querySelector("em")!, "scrollIntoView", { value: lateScroll });
      vi.advanceTimersByTime(20);
    });
    // 差し替えの知らせが 2 秒後にやっと来た（その間に利用者は別の場所を読んでいるかもしれない）：後から動かさない。
    await act(async () => {
      vi.advanceTimersByTime(2000);
      emitMutation(list, answer);
      vi.advanceTimersByTime(300);
    });
    expect(view.container.querySelector(".chat-find-count")?.textContent?.trim()).toBe("1/1");
    expect(lateScroll).not.toHaveBeenCalled();
    await view.unmount();
  });
});
