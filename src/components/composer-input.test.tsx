import { beforeAll, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";

// 入力欄の本文を入れ物に置いたとき、打った文字で描き直されるのが入力欄（と状態の変わった部品）だけであることを、DOM へ描いて確かめる。
let React: typeof import("react");
let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;
let composer: typeof import("./composer-input");
let createComposerTextStore: typeof import("@/lib/composer-text-store").createComposerTextStore;

beforeAll(async () => {
  const dom = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  React = await import("react");
  act = React.act;
  ({ createRoot } = await import("react-dom/client"));
  composer = await import("./composer-input");
  ({ createComposerTextStore } = await import("@/lib/composer-text-store"));
});

function mount(node: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  return {
    container,
    render: () => act(() => root.render(node)),
    unmount: () => act(() => root.unmount()),
  };
}

describe("composer input store", () => {
  it("re-renders only the textarea per keystroke, and draft consumers only when the draft state flips", async () => {
    const { ComposerTextarea, ComposerDraft } = composer;
    const store = createComposerTextStore();
    const onLayout = vi.fn();
    let parentRenders = 0;
    let draftRenders = 0;
    function Parent() {
      parentRenders += 1;
      return (
        <form>
          <ComposerTextarea store={store} onLayout={onLayout} onChange={() => {}} rows={1} className="composer" />
          <ComposerDraft store={store}>
            {({ hasDraft, focused }) => {
              draftRenders += 1;
              return <button type="submit" disabled={!hasDraft} data-focused={focused ? "yes" : "no"}>Send</button>;
            }}
          </ComposerDraft>
        </form>
      );
    }
    const view = mount(<Parent />);
    await view.render();
    const textarea = () => view.container.querySelector("textarea")!;
    const button = () => view.container.querySelector("button")!;
    expect(textarea().value).toBe("");
    expect(button().hasAttribute("disabled")).toBe(true);
    expect(onLayout).toHaveBeenCalledTimes(1);

    for (const text of ["H", "He", "Hel", "Hell", "Hello"]) {
      await act(async () => store.set(text));
    }
    expect(textarea().value).toBe("Hello");
    expect(button().hasAttribute("disabled")).toBe(false);
    // 親（会話の画面にあたる）は描き直さない。送信ボタンは「本文なし → あり」の 1 回だけ。
    expect(parentRenders).toBe(1);
    expect(draftRenders).toBe(2);
    // 入力欄の高さ合わせは本文が変わるたびに呼ばれる。
    expect(onLayout).toHaveBeenCalledTimes(6);

    await act(async () => store.setFocused(true));
    expect(button().getAttribute("data-focused")).toBe("yes");
    await act(async () => store.set(""));
    expect(button().hasAttribute("disabled")).toBe(true);
    expect(parentRenders).toBe(1);
    expect(draftRenders).toBe(4);
    await view.unmount();
  });

  it("keeps the text while no composer is mounted (another screen) and shows it when one mounts again", async () => {
    const { useComposerText } = composer;
    const store = createComposerTextStore();
    function Echo() {
      return <output>{useComposerText(store)}</output>;
    }
    store.set("kept draft");
    const first = mount(<Echo />);
    await first.render();
    expect(first.container.textContent).toBe("kept draft");
    await first.unmount();
    store.set((current) => `${current} + shared`);
    const second = mount(<Echo />);
    await second.render();
    expect(second.container.textContent).toBe("kept draft + shared");
    await second.unmount();
  });
});
