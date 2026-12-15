import type { BlockNoteEditor } from "@blocknote/core";
import { closeHistory } from "@tiptap/pm/history";
import { useLayoutEffect, useRef } from "react";
import type { answerToInsertableBlocks } from "@/lib/answer-export";
import { isSavedMessageId } from "@/lib/chat-message-sync";
import { normalizeBlockSelection, type SelectableBlock } from "@/lib/note-block-selection";
import { validateNoteUpdate } from "@/lib/note-document";
import type { NoteQueueHandle, NoteQueueSnapshot } from "@/lib/note-save-queue";
import { sameJson } from "@/lib/same-json";
import { revealNoteBlock } from "@/lib/search-reveal";

// BlockNote's API is shared by the regular schema and the editor with math, callouts and columns.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Editor = BlockNoteEditor<any, any, any>;
type AnswerBlocks = ReturnType<typeof answerToInsertableBlocks>;
export type AnswerAnchor = SelectableBlock;
export type NoteAnswerEditor = {
  pageId: string;
  capture: (selectionIds: readonly string[]) => AnswerAnchor | undefined;
  insert: (blocks: AnswerBlocks, anchor: AnswerAnchor | undefined, focus: boolean) => boolean;
};

export function captureAnswerAnchor(editor: Editor, selectionIds: readonly string[], hadCursor: boolean): AnswerAnchor | undefined {
  // An untouched editor has a synthetic cursor in the first block. Older answers and
  // questions asked without ever visiting the body belong at the end of the note.
  if (!selectionIds.length && !hadCursor) return;
  try {
    const ids = selectionIds.length ? selectionIds : editor.getSelection()?.blocks.map((block) => block.id)
      ?? [editor.getTextCursorPosition().block.id];
    return normalizeBlockSelection(editor.document as SelectableBlock[], ids).at(-1);
  } catch {
    // A transient editor selection (for example during a block move) must not stop a question.
    return undefined;
  }
}

function blank(block: SelectableBlock | undefined) {
  return block?.type === "paragraph" && !block.children.length && Array.isArray(block.content) && !block.content.length;
}

export function insertAnswerBlocks(
  editor: Editor, snapshot: Pick<NoteQueueSnapshot, "content" | "version">, blocks: AnswerBlocks, anchor?: AnswerAnchor,
) {
  const original = anchor && editor.getBlock(anchor.id);
  const at = original && sameJson(original, anchor) ? original : editor.document.at(-1);
  if (!at || !blocks.length) return false;
  const before = blank(at);
  // Keep an existing empty paragraph (and its ID) for subsequent typing. Never
  // replace a selection or insert into the text of a non-empty paragraph.
  const next = before ? at : editor.getNextBlock(at.id);
  const reuse = next && blank(next);
  editor.transact((tr) => {
    closeHistory(tr);
    const added = editor.insertBlocks(
      (reuse ? blocks : [...blocks, { type: "paragraph" }]) as Parameters<Editor["insertBlocks"]>[0],
      at.id, before ? "before" : "after",
    );
    editor.setTextCursorPosition(reuse ? next.id : added.at(-1)!.id, "start");
    // Inside transact, editor.document reads the staged document including default
    // props. Validate the exact JSON sent by autosave. A throw aborts dispatch.
    validateNoteUpdate(JSON.parse(JSON.stringify({ ...snapshot.content, version: snapshot.version, blocks: editor.document })));
  });
  // Even an immediate keystroke must undo separately from the insertion.
  editor.transact(closeHistory);
  return true;
}

export function useNoteAnswerEditor(
  editor: Editor, queue: NoteQueueHandle | undefined, register: ((target: NoteAnswerEditor | null) => void) | undefined,
  normalize: (blocks: AnswerBlocks) => AnswerBlocks, clearBlockSelection: () => void, clearMediaSelection: () => void,
) {
  const hadCursor = useRef(false);
  useLayoutEffect(() => {
    if (!register || !queue) return;
    const { generation } = queue.readCurrent();
    const lifetime = new AbortController();
    register({
      pageId: queue.pageId,
      capture: (ids) => captureAnswerAnchor(editor, ids, hadCursor.current),
      insert: (blocks, anchor, focus) => {
        if (lifetime.signal.aborted || !editor.isEditable || !queue.canFinishUpload(generation)) return false;
        const snapshot = queue.readCurrent();
        if (snapshot.status === "conflict" || snapshot.hasRejectedBlocks) return false;
        if (!insertAnswerBlocks(editor, snapshot, normalize(blocks), anchor)) return false;
        // A marquee selection can still own Delete, Cut or Paste after focus returns.
        clearBlockSelection();
        clearMediaSelection();
        if (focus) editor.focus();
        // Center the source just above the desktop caret. Touch users start at the first line.
        void revealNoteBlock(focus ? blocks.at(-1)!.id : blocks[0].id, { signal: lifetime.signal });
        return true;
      },
    });
    return () => { lifetime.abort(); register(null); };
  }, [editor, queue, register, normalize, clearBlockSelection, clearMediaSelection]);
  return hadCursor;
}

export function noteAnswerSource(href: string, origin: string) {
  try {
    const url = new URL(href, origin);
    const chat = /^\/c\/([a-z0-9_-]{1,120})$/i.exec(url.pathname);
    const messageId = url.searchParams.get("message");
    if (url.origin === origin && chat && messageId && isSavedMessageId(messageId)) return { id: chat[1], messageId };
  } catch { /* Let the editor handle ordinary links. */ }
}
