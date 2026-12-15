import { parseHTML } from "linkedom";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TOUCH_DRAG_HOLD_MS } from "@/lib/note-touch-drag";
import { NoteBlockSelectionOverlay, useNoteBlockSelection, type NoteBlockEditorLike } from "./note-block-selection-ui";

vi.mock("@/components/note-columns", () => ({
  moveNoteBlocks: (_editor: unknown, _ids: string[], insert: () => void) => insert(),
}));

const blocks = ["a", "b", "c"].map((id) => ({
  id, type: "paragraph", props: { textColor: "default", backgroundColor: "default" }, content: [], children: [],
}));
const editor = {
  document: blocks,
  schema: { blockSchema: { paragraph: { propSchema: blocks[0].props } } },
  getBlock: (id: string) => blocks.find((block) => block.id === id),
  onChange: () => () => {},
  focus: vi.fn(),
  setTextCursorPosition: vi.fn(),
  insertBlocks: vi.fn(),
  updateBlock: vi.fn(),
  transact: (run: () => void) => run(),
};
function Editor({ nativeBar = false }: { nativeBar?: boolean }) {
  const editorWrapRef = useRef<HTMLDivElement>(null);
  const { overlayProps } = useNoteBlockSelection({ editor: editor as unknown as NoteBlockEditorLike, editable: true, editorWrapRef });
  return <div ref={editorWrapRef} data-selected={overlayProps.selectedIds.join(",")}>
    <div className="bn-editor">
      {blocks.map(({ id }) => <div className="bn-block-outer" key={id} data-node-type="blockContainer" data-id={id}>{id}</div>)}
    </div>
    <NoteBlockSelectionOverlay {...overlayProps} nativeBar={nativeBar} />
  </div>;
}

// useBackToClose listens on a single window. Model one browser tab with a workspace and an open note.
let root: Root;
const stack: unknown[] = [];
function back() {
  stack.pop();
  window.dispatchEvent(Object.assign(new window.Event("popstate"), { isTrusted: true }));
}
const history = {
  get state() { return stack.at(-1); },
  pushState: (state: unknown) => stack.push(state),
  back: vi.fn(back),
};
beforeAll(() => {
  const dom = parseHTML("<html><body></body></html>");
  vi.stubGlobal("window", dom.window);
  vi.stubGlobal("document", dom.document);
  vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
  vi.stubGlobal("Element", dom.window.Element);
  vi.stubGlobal("HTMLButtonElement", dom.window.HTMLButtonElement);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("history", history);
  vi.stubGlobal("innerHeight", 700);
  vi.stubGlobal("innerWidth", 360);
  vi.stubGlobal("getSelection", () => null);
  Object.defineProperties(document.documentElement, { clientWidth: { value: 360 }, clientHeight: { value: 700 } });
  Object.defineProperty(document, "activeElement", { configurable: true, writable: true });
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (this: HTMLElement) { Object.assign(document, { activeElement: this }); });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = 180 + 50 * blocks.findIndex(({ id }) => id === this.dataset.id);
    return { left: 12, right: 340, top, bottom: top + 40, width: 328, height: 40 } as DOMRect;
  });
});
beforeEach(() => {
  vi.useFakeTimers();
  stack.splice(0, stack.length, "workspace", "note");
  Object.assign(document, { activeElement: document.body });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.runAllTimers();
  vi.useRealTimers();
  vi.clearAllMocks();
  document.body.replaceChildren();
});
afterAll(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const bar = () => document.querySelector('[role="toolbar"]');
const menu = () => document.querySelector('[role="menu"]');
const selected = () => document.querySelector("[data-selected]")?.getAttribute("data-selected");
const triggers = () => bar()!.querySelectorAll<HTMLButtonElement>('[aria-haspopup="menu"]');
function touch(type: string, clientY: number) {
  const point = { identifier: 1, clientX: 48, clientY };
  const target = type === "touchstart" ? document.querySelector('[data-id="a"]')! : window;
  act(() => {
    target.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), {
      touches: type === "touchend" ? [] : [point], changedTouches: [point],
    }));
  });
}
function hold() {
  touch("touchstart", 200);
  act(() => { vi.advanceTimersByTime(TOUCH_DRAG_HOLD_MS); });
}
function tap(button: HTMLButtonElement) {
  act(() => {
    button.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    button.dispatchEvent(Object.assign(new window.Event("click", { bubbles: true }), { detail: 1 }));
  });
}
function escape(keyCode = 27) {
  act(() => {
    window.dispatchEvent(Object.assign(new window.Event("keydown", { cancelable: true }), { key: "Escape", keyCode }));
  });
}

describe("block selection overlay", () => {
  it.each(["Turn into", "Color"])("closes %s before the selection, reusing one entry and restoring focus", (name) => {
    act(() => root.render(<Editor />));
    hold();
    touch("touchend", 200);
    const trigger = triggers()[name === "Turn into" ? 0 : 1];
    tap(trigger); // First independent tap immediately after releasing a long press.
    expect(menu()?.getAttribute("aria-label")).toBe(name);
    expect(menu()?.contains(document.activeElement)).toBe(true);
    expect(stack).toEqual(["workspace", "note", { notefableSheet: true }]);
    act(back);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(selected()).toBe("a");
    expect(stack).toHaveLength(3);
    act(back);
    vi.runAllTimers();
    expect(selected()).toBe("");
    expect(bar()).toBeNull();
    expect(stack).toEqual(["workspace", "note"]);
    expect(history.back).not.toHaveBeenCalled();
  });

  it("switches menus, preserves IME cancellation and returns to the editor only on the second Escape", () => {
    act(() => root.render(<Editor />));
    hold();
    touch("touchend", 200);
    const [turn, color] = triggers();
    tap(turn);
    tap(color);
    escape(229);
    expect(menu()?.getAttribute("aria-label")).toBe("Color");
    escape();
    expect(document.activeElement).toBe(color);
    expect(selected()).toBe("a");
    expect(editor.focus).not.toHaveBeenCalled();
    escape();
    vi.runAllTimers();
    expect(editor.setTextCursorPosition).toHaveBeenCalledWith("a", "end");
    expect(editor.focus).toHaveBeenCalledOnce();
    expect(history.back).toHaveBeenCalledOnce();
    expect(stack).toEqual(["workspace", "note"]);
  });

  it("moves through the color grid and applies a color without losing the selection or adding a menu entry", () => {
    act(() => root.render(<Editor />));
    hold();
    touch("touchend", 200);
    const color = triggers()[1];
    tap(color);
    for (const key of ["ArrowDown", "ArrowRight"]) {
      act(() => { document.activeElement!.dispatchEvent(Object.assign(new window.Event("keydown", { bubbles: true }), { key })); });
    }
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Blue");
    tap(document.activeElement as HTMLButtonElement);
    expect(editor.updateBlock).toHaveBeenCalledWith("a", { props: { textColor: "blue" } });
    expect(document.activeElement).toBe(color);
    expect(selected()).toBe("a");
    act(back);
    expect(stack).toEqual(["workspace", "note"]);
  });

  it("keeps the moved block selected without covering its neighbor until the next explicit selection", () => {
    act(() => root.render(<Editor />));
    hold();
    expect(document.querySelector(".notes-touch-drag-card .bn-editor .bn-block-group")).toBeTruthy();
    touch("touchmove", 310);
    touch("touchend", 310);
    expect(editor.insertBlocks).toHaveBeenCalledWith([blocks[0]], "c", "after");
    expect(selected()).toBe("a");
    expect(bar()).toBeNull();
    hold();
    touch("touchend", 200);
    expect(bar()).toBeTruthy();
    expect(stack).toHaveLength(3);
  });

  it("cancels a new drag on Back without moving the selection or reopening a hidden menu", () => {
    act(() => root.render(<Editor />));
    hold();
    touch("touchend", 200);
    tap(triggers()[0]);
    hold();
    touch("touchmove", 310);
    expect(bar()).toBeNull();
    act(back);
    touch("touchend", 310);
    expect(editor.insertBlocks).not.toHaveBeenCalled();
    expect(selected()).toBe("a");
    expect(bar()).toBeTruthy();
    expect(menu()).toBeNull();
    act(back);
    expect(stack).toEqual(["workspace", "note"]);
  });

  it("does not add web history when native controls own selection", () => {
    act(() => root.render(<Editor nativeBar />));
    hold();
    touch("touchend", 200);
    expect(selected()).toBe("a");
    expect(bar()).toBeNull();
    expect(stack).toEqual(["workspace", "note"]);
  });
});
