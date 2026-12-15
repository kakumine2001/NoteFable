import { afterEach, describe, expect, it, vi } from "vitest";
import { dragScrollStep, trackNotePointer, wheelScrollPixels } from "./note-drag-scroll";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("scrolling while dragging note blocks", () => {
  it("ramps up at either edge of the note pane and stops in the middle", () => {
    expect(dragScrollStep(62, 62, 662, null)).toBe(-16);
    expect(dragScrollStep(98, 62, 662, null)).toBe(-8);
    expect(dragScrollStep(200, 62, 662, null)).toBe(0);
    expect(dragScrollStep(626, 62, 662, null)).toBe(8);
    expect(dragScrollStep(800, 62, 662, null)).toBe(16);
    expect(dragScrollStep(50, 0, 100, null)).toBe(0);
  });

  it("uses the middle-button origin instead of the edge and caps the speed", () => {
    expect(dragScrollStep(624, 62, 662, 620)).toBe(0);
    expect(dragScrollStep(601, 62, 662, 620)).toBeLessThan(0);
    expect(dragScrollStep(452, 62, 662, 400)).toBeGreaterThan(0);
    expect(dragScrollStep(700, 62, 662, 400)).toBe(32);
    expect(dragScrollStep(125, 62, 662, 400)).toBe(-32);
  });

  it("converts wheel pixels, lines and pages without reversing the direction", () => {
    expect(wheelScrollPixels(-40, 0, 600)).toBe(-40);
    expect(wheelScrollPixels(3, 1, 600)).toBe(48);
    expect(wheelScrollPixels(-1, 2, 600)).toBe(-600);
  });

  it("prevents native middle-click scrolling before the drag threshold, then restores it on cancellation", () => {
    const win = new EventTarget();
    vi.stubGlobal("window", win);
    const handlers = { threshold: 5, begin: vi.fn(), update: vi.fn(), finish: vi.fn() };
    const cancel = trackNotePointer(new EventTarget() as HTMLElement, { clientX: 5, clientY: 300, pointerId: 1 }, handlers);
    const down = (button: number) => Object.assign(new Event("mousedown", { cancelable: true }), { button, clientY: 300 });
    expect(win.dispatchEvent(down(0))).toBe(true);
    expect(win.dispatchEvent(down(1))).toBe(false);
    expect(handlers.begin).not.toHaveBeenCalled();
    cancel();
    expect(win.dispatchEvent(down(1))).toBe(true);
  });

  it("guards just the trailing middle click when the primary button is released first", () => {
    vi.useFakeTimers();
    const win = new EventTarget();
    vi.stubGlobal("window", win);
    const release = () => {
      trackNotePointer(new EventTarget() as HTMLElement, { clientX: 5, clientY: 300, pointerId: 1 },
        { threshold: 5, begin: vi.fn(), update: vi.fn(), finish: vi.fn() });
      win.dispatchEvent(Object.assign(new Event("pointermove"), { pointerId: 1, pointerType: "mouse", button: 0, buttons: 4 }));
      win.dispatchEvent(Object.assign(new Event("pointerup"), { pointerId: 1, pointerType: "mouse", button: 1, buttons: 0 }));
    };
    const click = (button: number) => Object.assign(new Event("auxclick", { cancelable: true }), { button });
    release();
    expect(win.dispatchEvent(click(2))).toBe(true);
    expect(win.dispatchEvent(click(1))).toBe(false);
    expect(win.dispatchEvent(click(1))).toBe(true);
    release();
    win.dispatchEvent(new Event("pointerdown"));
    expect(win.dispatchEvent(click(1))).toBe(true);
    release();
    vi.runAllTimers();
    expect(win.dispatchEvent(click(1))).toBe(true);
  });

  it("refreshes a stationary pointer, ignores other pointers and releases only on primary up", () => {
    const win = Object.assign(new EventTarget(), { requestAnimationFrame: vi.fn(() => 1), cancelAnimationFrame: vi.fn() });
    vi.stubGlobal("window", win);
    const workspace = Object.assign(new EventTarget(), { scrollTop: 0, clientHeight: 600 }) as unknown as HTMLElement;
    const handlers = { threshold: 5, begin: vi.fn(), update: vi.fn(), finish: vi.fn() };
    const pointer = (type: string, button: number, buttons: number, pointerId = 1) =>
      Object.assign(new Event(type), { pointerId, button, buttons, pointerType: "mouse", clientX: 5, clientY: 330 });
    const wheel = (ctrlKey = false) => Object.assign(new Event("wheel", { cancelable: true }), { deltaMode: 0, deltaY: 100, ctrlKey });
    trackNotePointer(workspace, { clientX: 5, clientY: 300, pointerId: 1 }, handlers);
    win.dispatchEvent(wheel());
    expect(workspace.scrollTop).toBe(0);
    win.dispatchEvent(pointer("pointermove", -1, 1));
    win.dispatchEvent(pointer("pointerup", 0, 0, 2));
    win.dispatchEvent(pointer("pointermove", 1, 5));
    win.dispatchEvent(pointer("pointermove", 1, 1));
    expect(handlers.begin).toHaveBeenCalledOnce();
    expect(handlers.finish).not.toHaveBeenCalled();
    expect(win.dispatchEvent(wheel(true))).toBe(true);
    expect(win.dispatchEvent(wheel())).toBe(false);
    expect(workspace.scrollTop).toBe(100);
    handlers.update.mockClear();
    workspace.dispatchEvent(new Event("scroll"));
    expect(handlers.update).toHaveBeenCalledWith(5, 330);
    // 左ボタンを先に離すと、まだ中ボタンが下がっているため pointermove として届く。
    const release = pointer("pointermove", 0, 4);
    win.dispatchEvent(release);
    expect(handlers.finish).toHaveBeenCalledWith(release, true);
    expect(win.cancelAnimationFrame).toHaveBeenCalledWith(1);
    win.dispatchEvent(pointer("pointerup", 1, 0));
    workspace.dispatchEvent(new Event("scroll"));
    expect(win.dispatchEvent(wheel())).toBe(true);
    expect(handlers.update).toHaveBeenCalledOnce();
    expect(handlers.finish).toHaveBeenCalledOnce();
  });
});
