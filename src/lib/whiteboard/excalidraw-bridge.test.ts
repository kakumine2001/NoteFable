import { afterEach, describe, expect, it, vi } from "vitest";
import { canGroupSelection, connectWhiteboardActions } from "@/lib/whiteboard/excalidraw-bridge";

describe("canGroupSelection", () => {
  it("can group separate groups and loose shapes, including inside an edited group", () => {
    const a = { id: "a", type: "rectangle", groupIds: ["inner", "outer"] };
    const b = { ...a, id: "b" };
    const c = { ...a, id: "c", groupIds: ["outer"] };
    expect(canGroupSelection([a, b, c], null)).toBe(false);
    expect(canGroupSelection([a, b, c], "outer")).toBe(true);
    expect(canGroupSelection([a, b], "outer")).toBe(false);
    expect(canGroupSelection([a, b, { ...c, groupIds: [] }], null)).toBe(true);
    expect(canGroupSelection([a, b, { ...c, groupIds: ["other"] }], null)).toBe(true);
  });

  it("does not offer to group a shape with its own label or a frame with its child", () => {
    const shape = { id: "shape", type: "rectangle", groupIds: [] };
    expect(canGroupSelection([shape, { id: "text", type: "text", containerId: "shape", groupIds: [] }], null)).toBe(false);
    expect(canGroupSelection([{ ...shape, frameId: "f" }, { id: "f", type: "frame", groupIds: [] }], null)).toBe(false);
  });
});

class FakeHistory {
  undoResult: unknown = ["elements", "state"];
  redoResult: unknown = ["elements", "state"];
  undo() { return this.undoResult; }
  redo() { return this.redoResult; }
}

describe("connectWhiteboardActions history replay hook", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("notifies only when undo or redo restores a snapshot, and restores methods on unsubscribe", () => {
    vi.stubGlobal("KeyboardEvent", class {
      key: string;
      constructor(_type: string, init?: { key?: string }) { this.key = init?.key ?? ""; }
    });
    const history = new FakeHistory();
    const editor = { actionManager: { actions: {}, executeAction: vi.fn() }, history, getElementAtPosition: vi.fn((x: number) => x < 50 ? { id: "foreground" } : null) };
    let registeredKeyTest: ((event: KeyboardEvent, appState: unknown, elements: unknown, editor: unknown) => boolean) | null = null;
    const container = {
      dispatchEvent: (event: KeyboardEvent) => {
        registeredKeyTest?.(event, {}, [], editor);
        return true;
      },
    } as unknown as HTMLElement;
    const actions = connectWhiteboardActions({
      registerAction: (action: { keyTest: NonNullable<typeof registeredKeyTest> }) => { registeredKeyTest = action.keyTest; },
    }, container);

    const listener = vi.fn();
    expect(actions.hitId(40, 10)).toBe("foreground");
    expect(actions.hitId(60, 10)).toBeNull();
    const off = actions.onHistoryReplay(listener);

    history.undo();
    history.redo();
    expect(listener).toHaveBeenCalledTimes(2);

    // 空の履歴（undefined を返す）では通知しない。
    history.undoResult = undefined;
    history.redoResult = undefined;
    history.undo();
    history.redo();
    expect(listener).toHaveBeenCalledTimes(2);

    // 購読解除で元のプロトタイプ実装に戻す。
    off();
    expect(Object.prototype.hasOwnProperty.call(history, "undo")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(history, "redo")).toBe(false);
    history.undoResult = ["elements", "state"];
    history.undo();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
