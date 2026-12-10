import { describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import {
  SIDE_MENU_MAIN_AXIS_GAP,
  canStartTouchBlockDragTarget,
  cloneBlockForTouchPreview,
  computeSideMenuOffset,
  computeTouchDropTarget,
  computeTouchScrollStep,
  createSideMenuOffsetMiddleware,
  shouldHideSideMenu,
  type TouchDropCandidate,
} from "@/lib/note-touch-drag";
import type { SelectableBlock } from "@/lib/note-block-selection";

function block(id: string, type = "paragraph", children: SelectableBlock[] = []): SelectableBlock {
  return { id, type, children };
}

describe("shouldHideSideMenu", () => {
  it("hides side menu on coarse-pointer touch devices or narrow mobile viewports", () => {
    expect(shouldHideSideMenu({ coarsePointer: true, narrowViewport: false })).toBe(true);
    expect(shouldHideSideMenu({ coarsePointer: false, narrowViewport: true })).toBe(true);
    expect(shouldHideSideMenu({ coarsePointer: true, narrowViewport: true })).toBe(true);
    expect(shouldHideSideMenu({ coarsePointer: false, narrowViewport: false })).toBe(false);
  });
});

describe("computeSideMenuOffset and middleware", () => {
  it("aligns the 24px handle vertically with the first line of headings and paragraphs", () => {
    const prevWindow = globalThis.window;
    const prevElement = globalThis.Element;
    const prevHTMLElement = globalThis.HTMLElement;
    const dom = parseHTML(`
      <div class="bn-block" id="h1-block">
        <div class="bn-block-content" data-content-type="heading" data-level="1">
          <h1 class="bn-inline-content">Heading</h1>
        </div>
      </div>
      <div class="bn-block" id="divider-block">
        <div class="bn-block-content" data-content-type="divider"><hr /></div>
      </div>
      <div class="bn-block" id="code-block">
        <div class="bn-block-content" data-content-type="codeBlock"><pre><code>const x = 1;</code></pre></div>
      </div>
    `);
    try {
      globalThis.window = dom.window as unknown as Window & typeof globalThis;
      globalThis.Element = dom.window.Element as unknown as typeof Element;
      globalThis.HTMLElement = dom.window.HTMLElement as unknown as typeof HTMLElement;

      const h1Block = dom.document.getElementById("h1-block")!;
      const h1Inline = h1Block.querySelector(".bn-inline-content")!;
      h1Block.getBoundingClientRect = () => ({ top: 100, bottom: 145, left: 0, right: 500, width: 500, height: 45, x: 0, y: 100, toJSON: () => ({}) });
      h1Block.querySelector(".bn-block-content")!.getBoundingClientRect = () => ({ top: 100, bottom: 145, left: 0, right: 500, width: 500, height: 45, x: 0, y: 100, toJSON: () => ({}) });
      h1Inline.getBoundingClientRect = () => ({ top: 103, bottom: 142, left: 2, right: 500, width: 498, height: 39, x: 2, y: 103, toJSON: () => ({}) });
      dom.window.getComputedStyle = vi.fn(() => ({ lineHeight: "39px", fontSize: "30px" })) as unknown as typeof window.getComputedStyle;

      const h1Offset = computeSideMenuOffset(h1Block, 24);
      // topOffset(3) + (39 - 24)/2 = 10.5 -> rounded to 11 (instead of BlockNote's broken 39px)
      expect(h1Offset).toEqual({ mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis: 11 });

      const mw = createSideMenuOffsetMiddleware();
      expect(mw.fn({ x: 80, y: 100, placement: "left-start", rects: { floating: { height: 24 } }, elements: { reference: h1Block } }))
        .toEqual({ x: 80 - SIDE_MENU_MAIN_AXIS_GAP, y: 111 });
      expect(mw.fn({ x: 580, y: 100, placement: "right-start", rects: { floating: { height: 24 } }, elements: { reference: h1Block } }))
        .toEqual({ x: 580 + SIDE_MENU_MAIN_AXIS_GAP, y: 111 });

      const dividerBlock = dom.document.getElementById("divider-block")!;
      dividerBlock.getBoundingClientRect = () => ({ top: 200, bottom: 220, left: 0, right: 500, width: 500, height: 20, x: 0, y: 200, toJSON: () => ({}) });
      dividerBlock.querySelector(".bn-block-content")!.getBoundingClientRect = () => ({ top: 200, bottom: 220, left: 0, right: 500, width: 500, height: 20, x: 0, y: 200, toJSON: () => ({}) });
      expect(computeSideMenuOffset(dividerBlock, 24)).toEqual({ mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis: -2 });

      const codeBlock = dom.document.getElementById("code-block")!;
      codeBlock.getBoundingClientRect = () => ({ top: 300, bottom: 440, left: 0, right: 500, width: 500, height: 140, x: 0, y: 300, toJSON: () => ({}) });
      codeBlock.querySelector(".bn-block-content")!.getBoundingClientRect = () => ({ top: 304, bottom: 436, left: 0, right: 500, width: 500, height: 132, x: 0, y: 304, toJSON: () => ({}) });
      expect(computeSideMenuOffset(codeBlock, 24)).toEqual({ mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis: 10 });
    } finally {
      globalThis.window = prevWindow;
      globalThis.Element = prevElement;
      globalThis.HTMLElement = prevHTMLElement;
    }
  });
});

describe("canStartTouchBlockDragTarget", () => {
  it("allows text/checklist block content while excluding interactive controls", () => {
    const dom = parseHTML(`
      <div class="notes-block-editor" id="wrap">
        <div class="bn-editor">
          <div class="bn-block-outer" data-id="b1">
            <div class="bn-block" data-node-type="blockContainer" data-id="b1">
              <div class="bn-block-content" data-content-type="checkListItem">
                <div><input type="checkbox" id="cb" /></div>
                <p class="bn-inline-content" id="text">Buy milk <a href="https://example.com" id="link">link</a></p>
              </div>
            </div>
          </div>
          <div class="bn-block-outer" data-id="b2">
            <div class="bn-block" data-node-type="blockContainer" data-id="b2">
              <div class="bn-block-content">
                <button class="bn-toggle-button" id="toggle">▸</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `);
    const wrap = dom.document.getElementById("wrap")!;
    const prevElement = globalThis.Element;
    const prevNode = globalThis.Node;
    try {
      globalThis.Element = dom.window.Element as unknown as typeof Element;
      globalThis.Node = dom.window.Node as unknown as typeof Node;
      const textEl = dom.document.getElementById("text")!;
      const hit = canStartTouchBlockDragTarget(textEl, wrap);
      expect(hit?.getAttribute("data-id")).toBe("b1");
      // iOS WebKit often reports a Text node as TouchEvent.target.
      const textNodeHit = canStartTouchBlockDragTarget(textEl.firstChild, wrap);
      expect(textNodeHit?.getAttribute("data-id")).toBe("b1");
      expect(canStartTouchBlockDragTarget(dom.document.getElementById("cb"), wrap)).toBeNull();
      expect(canStartTouchBlockDragTarget(dom.document.getElementById("link"), wrap)).toBeNull();
      expect(canStartTouchBlockDragTarget(dom.document.getElementById("toggle"), wrap)).toBeNull();
    } finally {
      globalThis.Element = prevElement;
      globalThis.Node = prevNode;
    }
  });
});

describe("computeTouchDropTarget", () => {
  const doc = [block("a"), block("b"), block("c"), block("d")];
  const candidates: TouchDropCandidate[] = [
    { id: "a", left: 24, top: 100, bottom: 130, width: 340 },
    { id: "b", left: 24, top: 136, bottom: 166, width: 340 },
    { id: "c", left: 24, top: 172, bottom: 202, width: 340 },
    { id: "d", left: 24, top: 208, bottom: 238, width: 340 },
  ];

  it("returns null when dropping back into a no-op slot", () => {
    expect(computeTouchDropTarget(candidates, 120, 125, new Set(["b"]), doc, ["b"])).toBeNull();
    expect(computeTouchDropTarget(candidates, 120, 178, new Set(["b"]), doc, ["b"])).toBeNull();
  });

  it("picks before/after slot and centers the horizontal line in bounded gaps", () => {
    const aboveA = computeTouchDropTarget(candidates, 120, 105, new Set(["b"]), doc, ["b"]);
    expect(aboveA).toEqual({
      targetId: "a",
      placement: "before",
      line: { left: 24, top: 98, width: 340 },
    });

    const belowC = computeTouchDropTarget(candidates, 120, 195, new Set(["b"]), doc, ["b"]);
    expect(belowC).toEqual({
      targetId: "c",
      placement: "after",
      line: { left: 24, top: 204, width: 340 },
    });

    const belowD = computeTouchDropTarget(candidates, 120, 260, new Set(["b"]), doc, ["b"]);
    expect(belowD).toEqual({
      targetId: "d",
      placement: "after",
      line: { left: 24, top: 239, width: 340 },
    });
  });

  it("targets side-by-side multi-column blocks by X coordinate and does not float across large gaps", () => {
    const multiColDoc = [block("c1a"), block("c1b"), block("c2a"), block("c2b")];
    const multiColCandidates: TouchDropCandidate[] = [
      { id: "c1a", left: 48, top: 100, bottom: 130, width: 260 },
      { id: "c1b", left: 48, top: 190, bottom: 220, width: 260 }, // large 60px gap (e.g. H1 margin)
      { id: "c2a", left: 340, top: 100, bottom: 130, width: 260 },
      { id: "c2b", left: 340, top: 136, bottom: 166, width: 260 },
    ];

    // Touching in column 2 hits c2b even though c1a/c1b occupy the same vertical band
    const col2Hit = computeTouchDropTarget(multiColCandidates, 420, 155, new Set(["c1a"]), multiColDoc, ["c1a"]);
    expect(col2Hit).toEqual({
      targetId: "c2b",
      placement: "after",
      line: { left: 340, top: 167, width: 260 },
    });

    // Large 60px vertical gap above c1b should anchor cleanly to c1b.top - 2 instead of floating mid-gap
    const largeGapHit = computeTouchDropTarget(multiColCandidates, 120, 195, new Set(["c2b"]), multiColDoc, ["c2b"]);
    expect(largeGapHit).toEqual({
      targetId: "c1b",
      placement: "before",
      line: { left: 48, top: 188, width: 260 },
    });
  });
});

describe("computeTouchScrollStep", () => {
  const bounds = { left: 0, top: 60, right: 390, bottom: 840 };

  it("scrolls up near top edge, down near bottom edge, and 0 in middle", () => {
    expect(computeTouchScrollStep(400, bounds)).toBe(0);
    expect(computeTouchScrollStep(80, bounds)).toBeLessThan(0);
    expect(computeTouchScrollStep(820, bounds)).toBeGreaterThan(0);
  });
});

describe("cloneBlockForTouchPreview", () => {
  it("strips duplicate ids, editable attributes, drag flags and disables checkboxes", () => {
    const dom = parseHTML(`
      <div class="bn-block-outer" id="outer-1" data-id="b1" data-block-dragging="true" data-block-selected="true">
        <div class="bn-block" contenteditable="true" tabindex="0">
          <input type="checkbox" checked />
          <p id="p1" contenteditable="true">Hello</p>
        </div>
      </div>
    `);
    const outer = dom.document.getElementById("outer-1") as unknown as HTMLElement;
    const clone = cloneBlockForTouchPreview(outer);
    expect(clone.getAttribute("id")).toBeNull();
    expect(clone.getAttribute("data-id")).toBeNull();
    expect(clone.getAttribute("data-block-dragging")).toBeNull();
    expect(clone.getAttribute("data-block-selected")).toBeNull();
    expect(clone.querySelector("[contenteditable]")).toBeNull();
    expect(clone.querySelector("[id]")).toBeNull();
    expect((clone.querySelector("input[type='checkbox']") as HTMLInputElement).disabled).toBe(true);
    expect(clone.textContent?.trim()).toBe("Hello");
  });
});
