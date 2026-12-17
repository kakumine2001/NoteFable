import { ReplaceStep } from "@tiptap/pm/transform";
import { Slice } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";
import {
  computeMediaPopoverPosition,
  computeMediaToolbarPosition,
  findTouchMediaBlockId,
  isBlockedNodeSelectionInputType,
  isInsideMediaInteractionUi,
  isNodeSelectionEnterInputType,
  isNodeSelectionLike,
  resizedImageWidth,
  sanitizeMediaUrl,
  shouldRejectNodeSelectionTransaction,
} from "./note-media-interaction";

function fakeNodeSelection(from = 4, to = 6, typeName = "image") {
  return { from, to, node: { type: { name: typeName } } };
}

function fakeTr({
  docChanged = true,
  meta = {} as Record<string, unknown>,
  steps = [] as unknown[],
}) {
  return {
    docChanged,
    getMeta: (key: string) => meta[key],
    steps,
  } as Parameters<typeof shouldRejectNodeSelectionTransaction>[0];
}

describe("note-media-interaction: NodeSelection input & IME guards", () => {
  it("blocks text/IME insertion inputTypes while allowing Enter, deletion, history, paste, and drop", () => {
    for (const blocked of [
      "insertText",
      "insertCompositionText",
      "insertReplacementText",
      "insertFromComposition",
    ]) {
      expect(isBlockedNodeSelectionInputType(blocked)).toBe(true);
    }

    for (const enterType of ["insertParagraph", "insertLineBreak"]) {
      expect(isNodeSelectionEnterInputType(enterType)).toBe(true);
      expect(isBlockedNodeSelectionInputType(enterType)).toBe(false);
    }

    for (const allowed of [
      "deleteContentBackward",
      "deleteContentForward",
      "deleteByCut",
      "historyUndo",
      "historyRedo",
      "insertFromPaste",
      "insertFromDrop",
      "",
      null,
      undefined,
    ]) {
      expect(isBlockedNodeSelectionInputType(allowed)).toBe(false);
      expect(isNodeSelectionEnterInputType(allowed)).toBe(false);
    }
  });

  it("identifies NodeSelection-like selections accurately", () => {
    expect(isNodeSelectionLike(fakeNodeSelection())).toBe(true);
    expect(isNodeSelectionLike({ from: 1, to: 1 })).toBe(false);
    expect(isNodeSelectionLike(null)).toBe(false);
  });

  it("rejects IME composition and text input transactions that would overwrite a selected node", () => {
    const state = { selection: fakeNodeSelection(4, 6) } as unknown as Parameters<typeof shouldRejectNodeSelectionTransaction>[1];

    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { composition: 1 } }), state)).toBe(true);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { inputType: "insertCompositionText" } }), state)).toBe(true);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { inputType: "insertText" } }), state)).toBe(true);

    // Raw DOM input step replacing the selected image range with non-empty slice
    const nonEmptySlice = { size: 3 } as Slice;
    const overwriteStep = Object.create(ReplaceStep.prototype) as ReplaceStep;
    Object.assign(overwriteStep, { from: 4, to: 6, slice: nonEmptySlice });
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { uiEvent: "input" }, steps: [overwriteStep] }), state)).toBe(true);
    // ProseMirror readDOMChange during IME composition (no uiEvent/composition meta when guard is armed)
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: {}, steps: [overwriteStep] }), state, true)).toBe(true);
  });

  it("allows deletion, Enter-after-node, history, paste, drop, prop updates, and normal TextSelection typing", () => {
    const nodeState = { selection: fakeNodeSelection(4, 6) } as unknown as Parameters<typeof shouldRejectNodeSelectionTransaction>[1];
    const textState = { selection: { from: 4, to: 4 } } as unknown as Parameters<typeof shouldRejectNodeSelectionTransaction>[1];

    // Pure deletion (Backspace / Delete)
    const deleteStep = Object.create(ReplaceStep.prototype) as ReplaceStep;
    Object.assign(deleteStep, { from: 4, to: 6, slice: Slice.empty });
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { uiEvent: "input" }, steps: [deleteStep] }), nodeState)).toBe(false);

    // Inserting a paragraph after the selected node (Enter) — must pass even while IME guard is armed
    const afterStep = Object.create(ReplaceStep.prototype) as ReplaceStep;
    Object.assign(afterStep, { from: 6, to: 6, slice: { size: 2 } as Slice });
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { uiEvent: "input" }, steps: [afterStep] }), nodeState)).toBe(false);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: {}, steps: [afterStep] }), nodeState, true)).toBe(false);

    // Programmatic edit elsewhere in the document must not be dropped while guard is armed
    const elsewhereStep = Object.create(ReplaceStep.prototype) as ReplaceStep;
    Object.assign(elsewhereStep, { from: 12, to: 14, slice: { size: 5 } as Slice });
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: {}, steps: [elsewhereStep] }), nodeState, true)).toBe(false);

    // Undo / Redo, Paste, Drop, programmatic updateBlock
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { history$: { redo: false } } }), nodeState)).toBe(false);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { paste: true } }), nodeState)).toBe(false);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { uiEvent: "paste" } }), nodeState)).toBe(false);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { uiEvent: "drop" } }), nodeState)).toBe(false);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: {} }), nodeState)).toBe(false);

    // Normal TextSelection typing & IME composition must always pass
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { composition: 1 } }), textState)).toBe(false);
    expect(shouldRejectNodeSelectionTransaction(fakeTr({ meta: { inputType: "insertText" } }), textState)).toBe(false);
  });
});

describe("note-media-interaction: floating toolbar & popover positioning", () => {
  const viewport = { top: 0, left: 0, width: 390, height: 844 };

  it("anchors at the top right of the actual preview, keeping handles and captions clear", () => {
    const anchor = { top: 120, bottom: 320, left: 20, right: 370, width: 350, height: 200 };
    const bar = { width: 240, height: 44 };
    expect(computeMediaToolbarPosition(anchor, bar, viewport, true)).toEqual({ top: 128, left: 122, placement: "inside" });
    expect(computeMediaToolbarPosition({ ...anchor, height: 100, bottom: 220 }, bar, viewport, true))
      .toEqual({ top: 68, left: 75, placement: "above" });
    expect(computeMediaToolbarPosition({ ...anchor, top: 60, height: 100, bottom: 160 }, bar, viewport, true))
      .toEqual({ top: 12, left: 75, placement: "above" });
    expect(computeMediaToolbarPosition({ ...anchor, top: 5, bottom: 205, width: 80, right: 100 }, bar, viewport, true, 231))
      .toEqual({ top: 239, left: 12, placement: "below" });
  });

  it("clamps the toolbar to a scrolled split pane on a tall image", () => {
    const pane = { top: 56, left: 400, width: 360, height: 620 };
    expect(computeMediaToolbarPosition(
      { top: -60, bottom: 900, left: 420, right: 760, width: 340, height: 960 },
      { width: 240, height: 44 }, pane, true,
    )).toEqual({ top: 68, left: 508, placement: "inside" });
  });

  it("resizes from either side, respecting centered images, column width and saved limits", () => {
    const start = { width: 300, limit: 400 };
    expect(resizedImageWidth(start, 20, "left", false)).toBe(280);
    expect(resizedImageWidth(start, 20, "right", true)).toBe(340);
    expect(resizedImageWidth(start, -100, "left", true)).toBe(400);
    expect(resizedImageWidth(start, 500, "left", true)).toBe(64);
    expect(resizedImageWidth({ ...start, limit: 50 }, 30, "right", false)).toBe(50);
    expect(resizedImageWidth({ ...start, limit: 5000 }, 4500, "right", false)).toBe(4000);
  });

  it("places toolbar below the file row when space permits, centered and clamped to viewport", () => {
    const pos = computeMediaToolbarPosition(
      { top: 120, bottom: 320, left: 20, right: 370, width: 350, height: 200 },
      { width: 240, height: 44 },
      viewport,
    );
    expect(pos).toEqual({ top: 328, left: 75, placement: "below" });
  });

  it("flips toolbar above the file row when it is near the bottom of the viewport", () => {
    const pos = computeMediaToolbarPosition(
      { top: 620, bottom: 820, left: 20, right: 370, width: 350, height: 200 },
      { width: 240, height: 44 },
      viewport,
    );
    expect(pos).toEqual({ top: 568, left: 75, placement: "above" });
  });

  it("clamps toolbar inside viewport when a file is taller than the screen", () => {
    const pos = computeMediaToolbarPosition(
      { top: -100, bottom: 1100, left: 0, right: 390, width: 390, height: 1200 },
      { width: 240, height: 44 },
      viewport,
    );
    expect(pos.top).toBe(844 - 44 - 12);
    expect(pos.left).toBe(75);
  });

  it("clamps caption/rename popover above a raised mobile keyboard via visualViewport", () => {
    const shrunkViewport = { top: 0, left: 0, width: 390, height: 420 };
    const pos = computeMediaPopoverPosition(
      { top: 360, bottom: 404, left: 75, right: 315, width: 240, height: 44 },
      { width: 264, height: 52 },
      shrunkViewport,
    );
    expect(pos.top).toBe(300);
    expect(pos.left).toBe(63);
    expect(pos.maxHeight).toBe(396);
  });
});

describe("note-media-interaction: touch target detection & URL sanitization", () => {
  // Minimal Element/DOM stub for node test environment
  class FakeElement {
    tagName: string;
    classes: Set<string>;
    attrs: Record<string, string>;
    parent: FakeElement | null = null;
    children: FakeElement[] = [];

    constructor(tagName: string, attrs: Record<string, string> = {}, classes: string[] = []) {
      this.tagName = tagName.toLowerCase();
      this.attrs = attrs;
      this.classes = new Set(classes);
    }

    append(child: FakeElement) {
      child.parent = this;
      this.children.push(child);
      return child;
    }

    contains(other: unknown): boolean {
      let cur = other as FakeElement | null;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parent;
      }
      return false;
    }

    getAttribute(name: string): string | null {
      return this.attrs[name] ?? null;
    }

    matches(selector: string): boolean {
      return selector.split(",").some((part) => {
        const s = part.trim();
        if (s.startsWith(".bn-block-content[data-content-type=")) {
          const type = s.match(/data-content-type="([^"]+)"/)?.[1];
          return this.classes.has("bn-block-content") && this.attrs["data-content-type"] === type;
        }
        if (s === '[data-node-type="blockContainer"][data-id]') {
          return this.attrs["data-node-type"] === "blockContainer" && "data-id" in this.attrs;
        }
        if (s === '[role="dialog"]') return this.attrs.role === "dialog";
        if (s.startsWith(".")) return this.classes.has(s.slice(1));
        return this.tagName === s.toLowerCase();
      });
    }

    closest(selector: string): FakeElement | null {
      if (this.matches(selector)) return this;
      return this.parent ? this.parent.closest(selector) : null;
    }

    querySelector(selector: string): FakeElement | null {
      for (const child of this.children) {
        if (child.matches(selector)) return child;
        const nested = child.querySelector(selector);
        if (nested) return nested;
      }
      return null;
    }
  }

  it("identifies loaded image/file blocks and ignores placeholders, resize handles, and interactive controls", () => {
    const prevElement = globalThis.Element;
    globalThis.Element = FakeElement as unknown as typeof Element;
    try {
      const wrap = new FakeElement("div", {}, ["notes-block-editor"]);
      const container = wrap.append(new FakeElement("div", { "data-node-type": "blockContainer", "data-id": "img-1" }));
      const content = container.append(new FakeElement("div", { "data-content-type": "image" }, ["bn-block-content"]));
      const img = content.append(new FakeElement("img", {}, ["bn-visual-media"]));
      const handle = content.append(new FakeElement("div", {}, ["bn-resize-handle"]));

      expect(findTouchMediaBlockId(img as unknown as EventTarget, wrap as unknown as HTMLElement)).toBe("img-1");
      expect(findTouchMediaBlockId(handle as unknown as EventTarget, wrap as unknown as HTMLElement)).toBeNull();
      expect(isInsideMediaInteractionUi(img as unknown as EventTarget, "img-1")).toBe(true);
      expect(isInsideMediaInteractionUi(img as unknown as EventTarget, "img-2")).toBe(false);

      // Placeholder ("Add image") block must be ignored so tapping opens the upload panel
      const emptyContainer = wrap.append(new FakeElement("div", { "data-node-type": "blockContainer", "data-id": "img-empty" }));
      const emptyContent = emptyContainer.append(new FakeElement("div", { "data-content-type": "image" }, ["bn-block-content"]));
      const addBtn = emptyContent.append(new FakeElement("div", {}, ["bn-add-file-button"]));
      expect(findTouchMediaBlockId(addBtn as unknown as EventTarget, wrap as unknown as HTMLElement)).toBeNull();
      expect(findTouchMediaBlockId(emptyContent as unknown as EventTarget, wrap as unknown as HTMLElement)).toBeNull();

      // Toolbar / popover / native <dialog> taps stay inside media UI
      const toolbar = new FakeElement("div", {}, ["notes-media-toolbar"]);
      const toolbarBtn = toolbar.append(new FakeElement("button"));
      expect(isInsideMediaInteractionUi(toolbarBtn as unknown as EventTarget, "img-1")).toBe(true);

      const nativeDialog = new FakeElement("dialog", {}, ["ws-image-dialog"]);
      const dialogInput = nativeDialog.append(new FakeElement("input"));
      expect(isInsideMediaInteractionUi(dialogInput as unknown as EventTarget, "img-1")).toBe(true);
    } finally {
      globalThis.Element = prevElement;
    }
  });

  it("sanitizes download URLs to safe schemes", () => {
    expect(sanitizeMediaUrl("/api/pages/files?key=a&name=pic.png", "https://app.notefable.com/note-embed")).toBe(
      "https://app.notefable.com/api/pages/files?key=a&name=pic.png",
    );
    expect(sanitizeMediaUrl("javascript:alert(1)", "https://app.notefable.com/")).toBe("#");
    expect(sanitizeMediaUrl("data:text/html,<script>", "https://app.notefable.com/")).toBe("#");
  });
});
