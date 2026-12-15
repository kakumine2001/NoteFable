"use client";

import { useEffect, useRef, type RefObject } from "react";
import { useT } from "@/components/i18n-provider";
import type { NoteBlockEditorLike } from "@/components/note-block-selection-ui";
import { isAiPanelOpen } from "@/lib/note-edit-bridge";
import { TOUCH_DRAG_CANCEL_MOVE_PX } from "@/lib/note-touch-drag";

// Only a top-level, childless paragraph is safe to reuse. A list or a closed
// toggle can end in an empty paragraph that isn't even visible.
export function focusNoteEnd(editor: NoteBlockEditorLike) {
  const last = editor.document.at(-1);
  if (!editor.isEditable || !last) return;
  editor.transact((tr) => {
    const reuse = last.type === "paragraph" && Array.isArray(last.content) && !last.content.length && !last.children.length;
    const target = reuse ? last : editor.insertBlocks([{ type: "paragraph" }], last, "after")[0];
    editor.setTextCursorPosition(target, "end");
    tr.scrollIntoView();
  });
  editor.focus();
}

function blocksTailTap(editor: NoteBlockEditorLike) {
  if (!editor.isEditable || isAiPanelOpen() || document.getSelection()?.isCollapsed === false ||
    (editor.isFocused() && !editor.prosemirrorState.selection.empty)) return true;
  // Include portalled menus. A tap dismissing one must not also edit the note.
  return Array.from(document.querySelectorAll(
    'dialog[open], [role="dialog"], [role="menu"], [role="listbox"], .notes-slash-menu, .bn-popover-content, .notes-popover',
  )).some((el) => el.getClientRects().length && !el.closest('[inert], [aria-hidden="true"]'));
}

type Press = Pick<PointerEvent, "pointerId" | "clientX" | "clientY" | "timeStamp">;

function moved(down: Press, current: Press) {
  return down.pointerId !== current.pointerId ||
    Math.hypot(current.clientX - down.clientX, current.clientY - down.clientY) > TOUCH_DRAG_CANCEL_MOVE_PX;
}

export function NoteEditorTail({ editor, editable, selection, dragged }: {
  editor: NoteBlockEditorLike;
  editable: boolean;
  selection: boolean;
  dragged: RefObject<boolean>;
}) {
  const t = useT();
  const button = useRef<HTMLButtonElement>(null);
  const press = useRef<Press | null>(null);
  useEffect(() => {
    if (!editable) return;
    // Capture before workspace pointerdown clears a block/media selection or
    // dismisses a menu. Another finger anywhere cancels the pending tap.
    const start = (event: PointerEvent) => {
      press.current = null;
      if (event.target !== button.current || !event.isPrimary || event.button !== 0 ||
        event.defaultPrevented || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey ||
        selection || blocksTailTap(editor)) return;
      press.current = event;
    };
    window.addEventListener("pointerdown", start, true);
    return () => {
      press.current = null;
      window.removeEventListener("pointerdown", start, true);
    };
  }, [editable, editor, selection]);

  return <button type="button" className="notes-editor-tail" ref={button} tabIndex={-1}
    aria-label={t("Continue writing at end of note")} disabled={!editable}
    onPointerCancel={() => { press.current = null; }}
    onPointerMove={(event) => {
      const down = press.current;
      if (down && moved(down, event)) press.current = null;
    }}
    onPointerUp={(event) => {
      const down = press.current;
      if (down && (moved(down, event) || event.timeStamp - down.timeStamp > 500 ||
        document.elementFromPoint(event.clientX, event.clientY) !== button.current)) press.current = null;
    }}
    onMouseDown={(event) => { if (press.current) event.preventDefault(); }}
    onClick={(event) => {
      const tap = press.current;
      press.current = null;
      // Assistive activation has no pointer sequence.
      if ((!tap && event.detail !== 0) || event.defaultPrevented || dragged.current || selection || blocksTailTap(editor)) return;
      focusNoteEnd(editor);
    }} />;
}
