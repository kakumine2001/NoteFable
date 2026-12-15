"use client";

import { useEffect, type RefObject } from "react";
import type { EditorView } from "@tiptap/pm/view";
import type { NoteBlockEditorLike } from "@/components/note-block-selection-ui";
import { AI_PANEL_EVENT, isAiPanelOpen } from "@/lib/note-edit-bridge";
import { FAB_MARGIN as gap } from "@/lib/fab-position";
import { isNodeSelectionLike } from "@/lib/note-media-interaction";

type Box = Pick<DOMRect, "left" | "right" | "top" | "bottom">;
type Line = Pick<Box, "top" | "bottom">;
type Button = { left: number; top: number; width: number; height: number };

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi));
const pixels = (value: string) => parseFloat(value) || 0;

function writingArea(root: HTMLElement, bounds: Box, viewport: VisualViewport | null): Box {
  const safe = getComputedStyle(root);
  const toolbar = document.querySelector(".bn-mobile-formatting-toolbar")?.getBoundingClientRect();
  const x = viewport?.offsetLeft ?? 0;
  const y = viewport?.offsetTop ?? 0;
  return {
    left: Math.max(bounds.left, x + pixels(safe.scrollPaddingLeft)),
    right: Math.min(bounds.right, x + (viewport?.width ?? window.innerWidth) - pixels(safe.scrollPaddingRight)),
    top: Math.max(bounds.top, y + pixels(safe.scrollPaddingTop)),
    bottom: Math.min(bounds.bottom - pixels(safe.scrollPaddingBottom), y + (viewport?.height ?? window.innerHeight), toolbar?.height ? toolbar.top : Infinity),
  };
}

// WebKit can report an all-zero collapsed range at the end of a text node.
// A non-empty range measures that same line, including in bidirectional text.
function caretLine(view: EditorView, pos: number): Line {
  const line = view.coordsAtPos(pos);
  if (line.bottom > line.top) return line;
  const { node, offset } = view.domAtPos(pos, -1);
  if (!(node instanceof Text) || !node.length) return view.coordsAtPos(pos, -1);
  const range = document.createRange();
  const end = clamp(offset, 1, node.length);
  range.setStart(node, end - 1);
  range.setEnd(node, end);
  return range.getBoundingClientRect();
}

// Keep the whole line tappable, even when the caret has just wrapped to the
// opposite margin. Only reserve room for a button over the writing column.
export function noteWritingLayout(visible: Box, column: Box, line: Line, fab: Button | null, follow: boolean) {
  const left = fab ? clamp(fab.left, visible.left + gap, visible.right - fab.width - gap) : 0;
  const floor = visible.bottom - (fab?.height ?? 0) - gap;
  let top = fab ? clamp(fab.top, visible.top + gap, floor) : 0;
  const crosses = fab && left < column.right && left + fab.width > column.left;
  const limit = crosses && floor - top < fab.height ? top : visible.bottom;
  // Clearance for the next line prevents subpixel nudges as the IME reflows.
  const room = limit - visible.top - (line.bottom - line.top);
  const bottom = room > 2 * gap ? limit : visible.bottom;
  let scroll = 0;
  if (follow && line.bottom > bottom - gap) {
    const needed = line.bottom - bottom + clamp(room / 4, gap, 32);
    scroll = Math.max(0, Math.ceil(Math.min(line.top - visible.top - gap, needed)));
  }
  // When the user scrolls or parks the button mid-page, move only the
  // button. Its actual position (and the saved drag preference) stays put.
  if (crosses && line.bottom - scroll > top - gap && line.top - scroll < top + fab.height + gap) {
    top = line.bottom - scroll + gap <= floor ? floor : visible.top + gap;
  }
  return { scroll, x: left - (fab?.left ?? 0), y: top - (fab?.top ?? 0) };
}

export function useNoteWritingViewport(editor: NoteBlockEditorLike, workspaceRef: RefObject<HTMLDivElement | null> | undefined, enabled: boolean) {
  useEffect(() => {
    const root = workspaceRef?.current;
    if (!enabled || !root) return;
    const viewport = window.visualViewport;
    let frame = 0;
    let follow = false;
    let manual = false;
    let pressed = false;
    const reset = () => {
      root.style.removeProperty("--notes-fab-offset");
      root.style.removeProperty("--notes-keyboard-inset");
    };
    const measure = () => {
      frame = 0;
      if (pressed) return;
      const reveal = follow && !manual;
      follow = false;
      if (!editor.isFocused() || !editor.isEditable || isAiPanelOpen()) return reset();
      const view = editor.prosemirrorView;
      const selection = view.state.selection;
      if (isNodeSelectionLike(selection) || "$anchorCell" in selection) return reset();
      const bounds = root.getBoundingClientRect();
      const visible = writingArea(root, bounds, viewport);
      if (visible.top >= visible.bottom || visible.left >= visible.right) return;
      const head = caretLine(view, selection.head);
      const anchor = selection.empty ? head : caretLine(view, selection.anchor);
      const range = { top: Math.min(head.top, anchor.top), bottom: Math.max(head.bottom, anchor.bottom) };
      const line = range.bottom - range.top <= visible.bottom - visible.top - 2 * gap ? range : head;
      // Layout offsets ignore our own temporary translation and character animation.
      const button = root.querySelector<HTMLElement>(":scope > .note-ai-fab");
      const fab = button?.offsetWidth ? { left: button.offsetLeft, top: button.offsetTop, width: button.offsetWidth, height: button.offsetHeight } : null;
      const layout = noteWritingLayout(visible, view.dom.getBoundingClientRect(), line, fab, reveal);
      root.style.setProperty("--notes-keyboard-inset", `${Math.ceil(bounds.bottom - visible.bottom)}px`);
      root.style.setProperty("--notes-fab-offset", `${layout.x}px ${layout.y}px`);
      if (layout.scroll) root.scrollTop += layout.scroll;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    const edit = () => { manual = false; follow = true; schedule(); };
    const resize = () => { if (!manual && (!viewport || viewport.scale === 1)) follow = true; schedule(); };
    const pause = () => { manual = true; follow = false; };
    const release = () => { if (pressed) { pressed = false; schedule(); } };
    const off = [editor.onChange(schedule), editor.onSelectionChange(edit), editor.onFocusChange(edit)];
    const controller = new AbortController();
    const options = { passive: true, signal: controller.signal };
    // A scroll event on its own never requests scrolling back to the caret.
    root.addEventListener("scroll", schedule, options);
    root.addEventListener("wheel", pause, options);
    root.addEventListener("touchmove", pause, options);
    root.addEventListener("input", edit, options);
    root.addEventListener("pointerdown", () => { pressed = true; follow = false; }, options);
    window.addEventListener("pointerup", release, { ...options, capture: true });
    window.addEventListener("pointercancel", release, { ...options, capture: true });
    window.addEventListener("blur", release, options);
    viewport?.addEventListener("scroll", schedule, options);
    viewport?.addEventListener("resize", resize, options);
    window.addEventListener("resize", resize, options);
    window.addEventListener(AI_PANEL_EVENT, schedule, options);
    return () => {
      off.forEach((unsubscribe) => unsubscribe());
      controller.abort();
      cancelAnimationFrame(frame);
      reset();
    };
  }, [editor, workspaceRef, enabled]);
}
