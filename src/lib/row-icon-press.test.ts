import { describe, expect, it } from "vitest";
import { createRowIconPressTracker, rowIconPress } from "./row-icon-press";

// click の nativeEvent の代わり（PointerEvent の click を出すブラウザーと、MouseEvent だけのブラウザー）。
const pointerClick = (pointerType: string, detail = 1) => ({ detail, nativeEvent: { pointerType } as unknown as Event });
const mouseClick = (detail = 1) => ({ detail, nativeEvent: {} as Event });

describe("rowIconPress", () => {
  it("opens the row for a finger tap", () => {
    // Chromium / Firefox：click も pointerType "touch"。
    expect(rowIconPress(pointerClick("touch"), "touch")).toBe("open");
    // click が MouseEvent のブラウザー：pointerdown で分かる。
    expect(rowIconPress(mouseClick(), "touch")).toBe("open");
    // WebKit：指のタップでも click の pointerType は "mouse"（maxTouchPoints が 0 の幅の広い画面でも同じ）。
    expect(rowIconPress(pointerClick("mouse"), "touch")).toBe("open");
    // pointerdown が取れなかったときは click の値。
    expect(rowIconPress(pointerClick("touch"), null)).toBe("open");
  });

  it("keeps the picker for mouse and pen, including on touch-screen computers", () => {
    expect(rowIconPress(pointerClick("mouse"), "mouse")).toBe("picker");
    expect(rowIconPress(pointerClick("pen"), "pen")).toBe("picker");
    expect(rowIconPress(mouseClick(), "mouse")).toBe("picker");
    expect(rowIconPress(pointerClick("mouse"), null)).toBe("picker");
  });

  it("keeps the picker for keyboard and screen-reader activation", () => {
    expect(rowIconPress(pointerClick("", 0), null)).toBe("picker");
    expect(rowIconPress(mouseClick(0), "touch")).toBe("picker");
    expect(rowIconPress(mouseClick(), null)).toBe("picker");
  });
});

describe("createRowIconPressTracker", () => {
  it("decides each press by its own pointerdown on a computer with touch and a mouse", () => {
    const tracker = createRowIconPressTracker();
    // 指でタップ（WebKit の click は "mouse"）→ 行を開く。
    tracker.pointerDown("touch");
    expect(tracker.resolve(pointerClick("mouse"))).toBe("open");
    // 続けてマウスでクリック → 選択画面。
    tracker.pointerDown("mouse");
    expect(tracker.resolve(pointerClick("mouse"))).toBe("picker");
    // もう一度指 → 開く。
    tracker.pointerDown("touch");
    expect(tracker.resolve(pointerClick("touch"))).toBe("open");
  });

  it("forgets a finger press that turned into a scroll or was used up", () => {
    const tracker = createRowIconPressTracker();
    tracker.pointerDown("touch");
    tracker.pointerCancel();
    // スクロールで終わった指のあとに pointerdown のない click（支援技術など）が来てもタッチ扱いにしない。
    expect(tracker.resolve(mouseClick())).toBe("picker");
    // click で判定したら忘れる。
    tracker.pointerDown("touch");
    expect(tracker.resolve(pointerClick("mouse"))).toBe("open");
    expect(tracker.resolve(mouseClick())).toBe("picker");
  });

  it("keeps the picker for keyboard activation right after a finger press", () => {
    const tracker = createRowIconPressTracker();
    tracker.pointerDown("touch");
    expect(tracker.resolve(mouseClick(0))).toBe("picker");
  });
});
