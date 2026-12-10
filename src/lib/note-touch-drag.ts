import { isNoOpBlockMove, type SelectableBlock, type SelectionRect } from "@/lib/note-block-selection";

export const TOUCH_DRAG_HOLD_MS = 380;
export const TOUCH_DRAG_CANCEL_MOVE_PX = 8;
export const TOUCH_DRAG_MOVED_THRESHOLD_PX = 10;
export const TOUCH_DRAG_AUTOSCROLL_EDGE_PX = 72;
export const TOUCH_DRAG_AUTOSCROLL_MAX_STEP = 16;
export const MOBILE_SIDE_MENU_MAX_WIDTH = 639;

export const SIDE_MENU_MAIN_AXIS_GAP = 4;

export function shouldHideSideMenu({
  coarsePointer,
  narrowViewport,
}: {
  coarsePointer: boolean;
  narrowViewport: boolean;
}): boolean {
  return coarsePointer || narrowViewport;
}

/**
 * Computes Notion-matched offsets for BlockNote's SideMenu (+ / 6-dot handle).
 * BlockNote's built-in SideMenuController hard-codes crossAxis offsets (39/27/18.5px)
 * for its oversized default headings (3em + 18px padding-top), pushing handles far below
 * NoteFable's compact Notion headings. Measuring the actual block content aligns the
 * handle cleanly with the first line of every block type (including Small text mode).
 */
export function computeSideMenuOffset(
  refEl: Element | null,
  floatingHeight: number,
): { mainAxis: number; crossAxis: number } {
  const handleHeight = floatingHeight > 0 ? floatingHeight : 24;
  if (!refEl || typeof window === "undefined") {
    return { mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis: 3 };
  }
  const contentEl = refEl.querySelector<HTMLElement>(":scope > .bn-block-content")
    ?? (refEl instanceof HTMLElement ? refEl : null);
  if (!contentEl) {
    return { mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis: 3 };
  }
  const refRect = refEl.getBoundingClientRect();
  const contentRect = contentEl.getBoundingClientRect();
  const inlineEl = contentEl.querySelector<HTMLElement>(".bn-inline-content");

  if (inlineEl) {
    const inlineRect = inlineEl.getBoundingClientRect();
    const cs = window.getComputedStyle(inlineEl);
    const parsedLineHeight = Number.parseFloat(cs.lineHeight);
    const parsedFontSize = Number.parseFloat(cs.fontSize);
    const lineHeight = Number.isFinite(parsedLineHeight) && parsedLineHeight > 0
      ? parsedLineHeight
      : (Number.isFinite(parsedFontSize) && parsedFontSize > 0 ? parsedFontSize * 1.5 : 24);
    const topOffset = inlineRect.top - refRect.top;
    const crossAxis = Math.round(topOffset + (lineHeight - handleHeight) / 2);
    return { mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis };
  }

  const contentTop = contentRect.top - refRect.top;
  const contentType = contentEl.getAttribute("data-content-type");
  if (contentType === "divider" || contentRect.height <= 44) {
    const crossAxis = Math.round(contentTop + (contentRect.height - handleHeight) / 2);
    return { mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis };
  }
  return { mainAxis: SIDE_MENU_MAIN_AXIS_GAP, crossAxis: Math.round(contentTop + 6) };
}

export type SideMenuOffsetMiddleware = {
  name: string;
  fn: (state: {
    x: number;
    y: number;
    placement: string;
    rects: { floating: { height: number } };
    elements: { reference: unknown };
  }) => { x: number; y: number };
};

export function createSideMenuOffsetMiddleware(): SideMenuOffsetMiddleware {
  return {
    name: "noteSideMenuOffset",
    fn(state) {
      const ref = state.elements.reference;
      const refEl = ref instanceof Element
        ? ref
        : (ref && typeof ref === "object" && "contextElement" in ref && (ref as { contextElement?: unknown }).contextElement instanceof Element
          ? (ref as { contextElement: Element }).contextElement
          : null);
      const { mainAxis, crossAxis } = computeSideMenuOffset(refEl, state.rects.floating.height);
      const dx = state.placement.startsWith("right") ? mainAxis : -mainAxis;
      return {
        x: state.x + dx,
        y: state.y + crossAxis,
      };
    },
  };
}

const TOUCH_DRAG_BLOCKED_SELECTOR = [
  ".notes-block-bar",
  ".notes-media-toolbar",
  ".notes-media-popover",
  ".bn-menu-dropdown",
  ".bn-popover-content",
  ".bn-side-menu",
  ".note-ai-fab",
  ".note-ai-panel",
  ".notes-math-popover",
  ".notes-slash-menu",
  "dialog",
  '[role="menu"]',
  '[role="dialog"]',
  '[role="listbox"]',
  '[role="toolbar"]',
  "a",
  "button",
  "input",
  "textarea",
  "select",
  ".bn-toggle-button",
  ".bn-resize-handle",
  ".bn-column-resize-border",
  ".bn-table-handle",
  ".notes-code-copy",
  ".note-mention-date-input",
].join(", ");

export function resolveTouchTargetElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (typeof Node !== "undefined" && target instanceof Node) return target.parentElement;
  return null;
}

export function canStartTouchBlockDragTarget(
  target: EventTarget | null,
  editorWrapEl: Element | null,
): HTMLElement | null {
  const el = resolveTouchTargetElement(target);
  if (!el || !editorWrapEl || !editorWrapEl.contains(el)) return null;
  if (el.closest(TOUCH_DRAG_BLOCKED_SELECTOR)) return null;
  const blockEl = el.closest<HTMLElement>('.bn-editor [data-node-type="blockContainer"][data-id]');
  if (!blockEl || !editorWrapEl.contains(blockEl)) return null;
  return blockEl.getAttribute("data-id") ? blockEl : null;
}

export type TouchDropCandidate = {
  id: string;
  left: number;
  top: number;
  bottom: number;
  width: number;
};

export type TouchDropResult = {
  targetId: string;
  placement: "before" | "after";
  line: { left: number; top: number; width: number };
};

const MAX_CENTERED_GAP_PX = 24;

function horizontallyOverlaps(a: TouchDropCandidate, b: TouchDropCandidate): boolean {
  const aRight = a.left + a.width;
  const bRight = b.left + b.width;
  return Math.min(aRight, bRight) > Math.max(a.left, b.left);
}

export function computeTouchDropTarget(
  candidates: readonly TouchDropCandidate[],
  pointerX: number,
  pointerY: number,
  excludedIds: ReadonlySet<string>,
  doc: readonly SelectableBlock[],
  rootIds: readonly string[],
): TouchDropResult | null {
  const valid = candidates.filter(
    (c) => !excludedIds.has(c.id) && c.width > 0 && c.bottom > c.top,
  );
  if (!valid.length) return null;

  let bestIndex = -1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 0; i < valid.length; i++) {
    const c = valid[i];
    const right = c.left + c.width;
    const dy = pointerY < c.top ? c.top - pointerY : pointerY > c.bottom ? pointerY - c.bottom : 0;
    const dx = pointerX < c.left ? c.left - pointerX : pointerX > right ? pointerX - right : 0;
    const score = (dx > 0 ? 10000 + dx : 0) + dy;
    if (score < bestScore) {
      bestScore = score;
      bestIndex = i;
      if (score === 0) break;
    }
  }
  if (bestIndex < 0) return null;

  const best = valid[bestIndex];
  const midY = (best.top + best.bottom) / 2;
  const placement: "before" | "after" = pointerY < midY ? "before" : "after";
  if (isNoOpBlockMove(doc, rootIds, best.id, placement)) return null;

  let lineTop: number;
  if (placement === "before") {
    let prev: TouchDropCandidate | null = null;
    for (let i = bestIndex - 1; i >= 0; i--) {
      if (horizontallyOverlaps(valid[i], best) && valid[i].bottom <= best.top + 8) {
        prev = valid[i];
        break;
      }
    }
    const gap = prev ? best.top - prev.bottom : Number.POSITIVE_INFINITY;
    if (prev && gap >= -8 && gap <= MAX_CENTERED_GAP_PX) {
      lineTop = Math.round((prev.bottom + best.top) / 2) - 1;
    } else {
      lineTop = Math.round(best.top) - 2;
    }
  } else {
    let next: TouchDropCandidate | null = null;
    for (let i = bestIndex + 1; i < valid.length; i++) {
      if (horizontallyOverlaps(valid[i], best) && valid[i].top >= best.bottom - 8) {
        next = valid[i];
        break;
      }
    }
    const gap = next ? next.top - best.bottom : Number.POSITIVE_INFINITY;
    if (next && gap >= -8 && gap <= MAX_CENTERED_GAP_PX) {
      lineTop = Math.round((best.bottom + next.top) / 2) - 1;
    } else {
      lineTop = Math.round(best.bottom) + 1;
    }
  }

  return {
    targetId: best.id,
    placement,
    line: {
      left: best.left,
      top: lineTop,
      width: best.width,
    },
  };
}

export function computeTouchScrollStep(clientY: number, bounds: SelectionRect): number {
  const edge = TOUCH_DRAG_AUTOSCROLL_EDGE_PX;
  if (clientY < bounds.top + edge) {
    const ratio = Math.min(1, (bounds.top + edge - clientY) / edge);
    return -Math.ceil(ratio * TOUCH_DRAG_AUTOSCROLL_MAX_STEP);
  }
  if (clientY > bounds.bottom - edge) {
    const ratio = Math.min(1, (clientY - (bounds.bottom - edge)) / edge);
    return Math.ceil(ratio * TOUCH_DRAG_AUTOSCROLL_MAX_STEP);
  }
  return 0;
}

/**
 * Clones a block DOM element for the Notion-style lifted floating card during touch drag.
 * Strips editable attributes, duplicate IDs, and drag state attributes so the clone is purely visual
 * and can be mounted directly without HTML re-parsing.
 */
export function cloneBlockForTouchPreview(blockEl: HTMLElement): HTMLElement {
  const clone = blockEl.cloneNode(true) as HTMLElement;
  const scrub = (node: HTMLElement) => {
    node.removeAttribute("id");
    node.removeAttribute("data-id");
    node.removeAttribute("contenteditable");
    node.removeAttribute("data-block-dragging");
    node.removeAttribute("data-block-selected");
    node.removeAttribute("data-media-selected");
    node.removeAttribute("tabindex");
  };
  scrub(clone);
  clone.querySelectorAll<HTMLElement>("*").forEach(scrub);
  clone.querySelectorAll<HTMLInputElement>("input[type='checkbox']").forEach((cb) => {
    cb.disabled = true;
  });
  return clone;
}
