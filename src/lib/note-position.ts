import type { NoteCaret } from "@/lib/note-caret";
import { isTouchPrimaryDevice } from "@/lib/idle-preload";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { isUntitledPageTitle } from "@/lib/page-title";
import { isTextEntry } from "@/lib/use-dialog-focus-return";

// 分割表示と通常表示が同じキューを使う。別のワークスペース・ごみ箱からの復元は同じ ID でも別のキュー。
// キューが破棄されたら位置も手放す。題名や本文は記録しない。
type Position = {
  generation: number;
  top: number;
  anchor?: { id: string; delta: number };
  caret: NoteCaret | { title: number } | null;
};
const positions = new WeakMap<NoteQueueHandle, Position>();
const newNotes = new WeakMap<NoteQueueHandle, Element | null>();

export function requestNoteTitleFocus(queue: NoteQueueHandle, opener: Element | null) {
  newNotes.set(queue, opener);
}

function blocked(root: HTMLElement) {
  return root.closest("[inert], .hidden") || document.querySelector('dialog[open], [role="dialog"]:not([aria-hidden="true"]), .page-find-bar');
}

export function focusNewNoteTitle(queue: NoteQueueHandle, title: HTMLTextAreaElement, embedded: boolean) {
  if (!newNotes.has(queue) || title.disabled) return;
  const opener = newNotes.get(queue);
  newNotes.delete(queue);
  const active = document.activeElement;
  if (embedded || isTouchPrimaryDevice() || blocked(title)) return;
  if (active && active !== document.body && (active !== opener || isTextEntry(active))) return;
  const { content } = queue.readCurrent();
  if (queue.isCurrentGeneration(0) && isUntitledPageTitle(content.title) && !content.blocks.length) {
    title.focus({ preventScroll: true });
  }
}

function readAnchor(root: HTMLElement) {
  if (!root.scrollTop) return;
  const rect = root.getBoundingClientRect();
  // 1 点目が段落の隙間に当たることがある。
  for (const y of [24, 36]) {
    const element = document.elementFromPoint?.(rect.left + rect.width / 2, rect.top + y);
    const block = element?.closest<HTMLElement>(".bn-block-outer[data-id]");
    if (block?.dataset.id && root.contains(block)) return { id: block.dataset.id, delta: block.getBoundingClientRect().top - rect.top };
  }
}

function restore(root: HTMLElement, title: HTMLTextAreaElement, editor: NoteEditorHandle, saved: Position, embedded: boolean) {
  if (root.scrollTop || blocked(root) || editor.locating()) return;
  const rect = root.getBoundingClientRect();
  const anchor = saved.anchor && root.querySelector<HTMLElement>(`.bn-block-outer[data-id="${CSS.escape(saved.anchor.id)}"]`);
  root.scrollTop = anchor?.offsetHeight && saved.anchor ? anchor.getBoundingClientRect().top - rect.top - saved.anchor.delta : saved.top;

  if (!saved.caret || embedded || title.disabled || isTouchPrimaryDevice()) return;
  const active = document.activeElement;
  if (active && active !== document.body && !active.matches(".notion-session-row[data-page-kind].is-active :is(.row-drag,[data-inline-rename-trigger])")) return;
  if ("title" in saved.caret) {
    const box = title.getBoundingClientRect();
    if (box.bottom <= rect.top || box.top >= rect.bottom || saved.caret.title > title.value.length) return;
    title.focus({ preventScroll: true });
    title.setSelectionRange(saved.caret.title, saved.caret.title);
  } else {
    editor.restoreCaret(saved.caret, root);
  }
}

// 題名欄はエディター本体と辞書より先に表示できる。どちらも届いた時点で、まだ待っている操作だけを実行する。
export type NoteEditorHandle = {
  focusStart: () => void;
  readCaret: (viewport: DOMRect) => NoteCaret | null;
  restoreCaret: (caret: NoteCaret, root: HTMLElement) => void;
  locating: () => boolean;
};

export type NoteEditorConnection = {
  current: NoteEditorHandle | null;
  ready?: (editor: NoteEditorHandle) => void;
};

export function trackNotePosition(queue: NoteQueueHandle, generation: number, title: HTMLTextAreaElement, connection: NoteEditorConnection, embedded: boolean) {
  const root = title.closest<HTMLElement>(".notes-workspace");
  if (!root) return;
  const saved = positions.get(queue);
  let writing: "title" | "body" | null = title === document.activeElement ? "title" : null;
  const cancel = () => { connection.ready = undefined; };
  const onFocus = (event: FocusEvent) => {
    const target = event.target;
    writing = target === title ? "title" : target instanceof HTMLElement && target.matches(".bn-editor") ? "body" : null;
    cancel();
  };
  if (saved && generation === saved.generation) {
    const ready = (editor: NoteEditorHandle) => {
      if (queue.isCurrentGeneration(generation)) restore(root, title, editor, saved, embedded);
    };
    connection.ready = ready;
    // When returning from chat the editor can still be mounted, so its mount effect won't run again.
    if (connection.current) queueMicrotask(() => {
      if (connection.ready !== ready || !connection.current) return;
      connection.ready = undefined;
      ready(connection.current);
    });
  }
  root.addEventListener("focusin", onFocus);
  root.addEventListener("pointerdown", cancel, true);
  title.addEventListener("blur", cancel);
  title.addEventListener("keydown", cancel);
  title.addEventListener("input", cancel);
  return () => {
    const waiting = connection.ready && !writing;
    cancel();
    root.removeEventListener("focusin", onFocus);
    root.removeEventListener("pointerdown", cancel, true);
    title.removeEventListener("blur", cancel);
    title.removeEventListener("keydown", cancel);
    title.removeEventListener("input", cancel);
    // 題名欄の後始末は、本文が外れてスクロール量が縮む前に走る。
    if (waiting || !queue.isCurrentGeneration(generation) || !root.clientHeight || (!connection.current && !writing)) return;
    let caret: Position["caret"] = null;
    if (writing === "title" && title.selectionStart === title.selectionEnd) caret = { title: title.selectionStart };
    if (writing === "body" && !root.querySelector("[data-block-selected]")) {
      caret = connection.current?.readCaret(root.getBoundingClientRect()) ?? null;
    }
    positions.set(queue, { generation, top: root.scrollTop, anchor: readAnchor(root), caret });
  };
}
