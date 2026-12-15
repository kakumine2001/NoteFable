import { blockToNode, createExtension, getNodeById, removeAndInsertBlocks, type BlockNoteEditor } from "@blocknote/core";
import { closeHistory, isHistoryTransaction, redoNoScroll, undoDepth, undoNoScroll } from "@tiptap/pm/history";
import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { fmt, msg } from "@/lib/i18n/translate";
import { isNoteImageUrl, MAX_NOTE_FILE_BYTES, parseNoteFileUrl, safeFileName } from "@/lib/note-file-keys";
import { finishDetachedNoteFile, type UploadedNoteFile, type UploadTarget } from "@/lib/note-image-uploads";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { storageLimitFromUpload } from "@/lib/storage-limit-client";
import { StorageLimitError } from "@/lib/usage-plans";
import type { NoteContent } from "@/types/notes";

type Block = NoteContent["blocks"][number];
type ApplyFile = (target: UploadTarget, file: UploadedNoteFile | null, original?: Block) => void;
export type UploadNotice = (message: string, queue: NoteQueueHandle) => void;
type FileEditor = Pick<BlockNoteEditor, "transact" | "_tiptapEditor" | "prosemirrorView">;
type Insertion = { original?: Block; placeholder?: PMNode };
type FileJob = { file: File; target: UploadTarget; insertion?: Insertion };
type PastedFile = FileJob & { insertion: Insertion };

// Only the exact placeholder retained by Undo can restart an interrupted
// paste. Serialized drafts, copies and blocks with a reused id cannot.
type CompletedPaste = { target: UploadTarget; insertion: Insertion; result: UploadedNoteFile | null };
type PasteRecord = { queue: NoteQueueHandle; generation: number; job?: PastedFile | CompletedPaste };
const pastes = new WeakMap<PMNode, PasteRecord>();
const transfers = new WeakMap<UploadTarget, PasteRecord>();

export function pasteNoteFiles(editor: FileEditor, queue: NoteQueueHandle, jobs: PastedFile[], insert: (tr: Transaction) => void, report?: UploadNotice) {
  const { generation } = queue.readCurrent();
  if (!queue.canFinishUpload(generation)) return;
  const byId = new Map(jobs.map(job => [job.target.id, job]));
  editor.transact(tr => {
    closeHistory(tr);
    insert(tr);
    tr.doc.descendants(block => {
      const job = byId.get(block.attrs.id);
      const placeholder = block.firstChild;
      if (!job || !placeholder || placeholder.type.name !== job.target.type) return;
      job.insertion.placeholder = placeholder;
      const record = { queue, generation, job };
      pastes.set(placeholder, record);
      transfers.set(job.target, record);
      return false;
    });
  });
  editor.transact(closeHistory);
  return uploadNoteFiles(queue, jobs, report);
}

// Roll back in one step. Removing then inserting maps the original empty
// paragraph outside its own undo range and Undo duplicates the block ID.
export function rollbackNotePaste(tr: Transaction, id: string, original?: Block) {
  const found = getNodeById(id, tr.doc);
  if (!found) return;
  const { posBeforeNode: start, node } = found;
  const end = start + node.nodeSize;
  if (original) tr.replaceWith(start, end, blockToNode(original, tr.doc.type.schema));
  else removeAndInsertBlocks(tr, [id], [], { fixColumns: false });
}

// ページを開き直した場合は新しいエディターへ渡す。ページ ID が同じでも別キューには渡さない。
const editors = new WeakMap<NoteQueueHandle, (target: UploadTarget, file: UploadedNoteFile | null, insertion?: Insertion) => void>();
export function attachUploadEditor(queue: NoteQueueHandle, apply: ApplyFile, editor?: FileEditor, report?: UploadNotice) {
  // Remounting recreates document nodes. Only an active transfer owned by
  // this queue may connect them to the original paste and its final URL.
  const initial = queue.readCurrent();
  if (editor && initial.uploadIds.size) editor.prosemirrorView.state.doc.descendants(block => {
    const target = initial.uploadIds.has(block.attrs.id) && queue.uploads.targetFor(block.attrs.id);
    const record = target && transfers.get(target);
    const node = block.firstChild;
    if (record && record.queue === queue && record.generation === initial.generation
      && node && node.type.name === target.type && !node.attrs.url) pastes.set(node, record);
  });
  let depth = editor ? undoDepth(editor.prosemirrorView.state) : 0;
  let hasRollback = false;
  const complete = (target: UploadTarget, file: UploadedNoteFile | null, insertion?: Insertion) => {
    // A late URL or rollback belongs to the original paste, never to the
    // user's subsequent typing. A chooser replacement is its own edit.
    if (!editor) return apply(target, file, insertion?.original);
    editor.transact(tr => {
      if (insertion) tr.setMeta("addToHistory", false);
      else closeHistory(tr);
      apply(target, file, insertion?.original);
    });
    if (!insertion) editor.transact(closeHistory);
    else if (!file) hasRollback = true;
  };
  const restore = ({ transaction }: { transaction: Transaction }) => {
    if (!editor) return;
    const view = editor.prosemirrorView;
    const before = depth;
    depth = undoDepth(view.state);
    const history = isHistoryTransaction(transaction);
    // Depth can shift when history is trimmed. Skip a no-op only when
    // the document is identical before and after undoing or redoing.
    if (hasRollback && history && before !== depth && transaction.doc.eq(transaction.before)) {
      const next = before > depth ? undoNoScroll : redoNoScroll;
      next(view.state, tr => view.dispatch(tr));
      return;
    }
    if (!transaction.docChanged) return;
    const { generation, uploadIds } = queue.readCurrent();
    if (!history && !uploadIds.size) return;
    // A move recreates a pending media node. Index just the relevant
    // nodes once per document, regardless of how many files are pending.
    const old = new Map<string, PMNode>();
    transaction.before.descendants(block => {
      if (block.firstChild && (uploadIds.has(block.attrs.id) || (history && pastes.has(block.firstChild)))) {
        old.set(block.attrs.id, block.firstChild);
      }
    });
    const restored: (PastedFile | CompletedPaste)[] = [];
    transaction.doc.descendants(block => {
      const id = block.attrs.id;
      const media = block.firstChild;
      if (!media || !id || media.attrs.url) return;
      const prior = old.get(id);
      if (media === prior) return;
      const pending = uploadIds.has(id);
      const entry = pending ? prior && pastes.get(prior) : history && pastes.get(media);
      if (!entry || entry.queue !== queue || entry.generation !== generation || !entry.job
        || entry.job.target.id !== id || media.type.name !== entry.job.target.type) return;
      if (pending) pastes.set(media, entry);
      else restored.push(entry.job);
    });
    // BlockNote notifies its change subscribers after the transaction.
    if (restored.length) queueMicrotask(() => {
      if (editors.get(queue) !== complete || !queue.canFinishUpload(generation)) return;
      const jobs: PastedFile[] = [];
      for (const job of restored) {
        const current = getNodeById(job.target.id, view.state.doc)?.node.firstChild;
        if (!current || pastes.get(current)?.job !== job || queue.readCurrent().uploadIds.has(job.target.id)) continue;
        if ("result" in job) complete(job.target, job.result, job.insertion);
        else jobs.push(job);
      }
      if (jobs.length) void uploadNoteFiles(queue, jobs, report);
    });
  };
  editors.set(queue, complete);
  editor?._tiptapEditor.on("transaction", restore);
  return () => {
    editor?._tiptapEditor.off("transaction", restore);
    if (editors.get(queue) === complete) editors.delete(queue);
  };
}

// 本文・下書きには進捗を含めない。後続ファイルや開き直したページでも同じラベルを出す。
export function noteUploadLabels(queue: NoteQueueHandle | undefined, label: string) {
  return createExtension({
    key: "note-upload-labels",
    prosemirrorPlugins: [new Plugin({
      appendTransaction(transactions, previous, state) {
        const ids = queue?.readCurrent().uploadIds;
        if (!ids?.size || previous.doc.eq(state.doc)
          || !transactions.some(tr => tr.docChanged && tr.getMeta("addToHistory") !== false && !isHistoryTransaction(tr))) return null;

        // If only uploads remain in a nested group, a failure can remove
        // that entire group. Include the group boundary in the user's
        // deletion so Undo can put its text back even after that removal.
        const old = new Map<string, PMNode>();
        previous.doc.descendants((node, _pos, parent) => {
          if (node.type.name === "blockGroup" && parent?.attrs.id) old.set(parent.attrs.id, node);
        });
        const tr = state.tr;
        state.doc.descendants((node, pos, parent) => {
          if (node.type.name !== "blockGroup" || !parent?.attrs.id) return;
          const group = old.get(parent.attrs.id);
          if (!group || group.childCount <= node.childCount || node.childCount > ids.size) return;
          if (node.content.content.every(child => ids.has(child.attrs.id) && child.firstChild
            && !child.firstChild.attrs.url && pastes.get(child.firstChild)?.job)) {
            tr.replaceWith(pos, pos + node.nodeSize, node);
          }
        });
        if (!tr.docChanged) return null;
        tr.setSelection(state.selection.getBookmark().resolve(tr.doc));
        return tr.setStoredMarks(state.storedMarks);
      },
      props: {
        decorations({ doc }) {
          const ids = queue?.readCurrent().uploadIds;
          if (!ids?.size) return null;
          const decorations: Decoration[] = [];
          doc.descendants((node, pos) => {
            if (!ids.has(node.attrs.id)) return;
            const media = node.firstChild;
            if (media && (media.type.name === "image" || media.type.name === "file") && !media.attrs.url) {
              decorations.push(Decoration.node(pos + 1, pos + 1 + media.nodeSize, { "data-note-upload": label, role: "status", "aria-label": label }));
            }
          });
          return DecorationSet.create(doc, decorations);
        },
      },
      view(view) {
        if (!queue) return {};
        let ids = queue.readCurrent().uploadIds;
        const destroy = queue.subscribe(() => {
          const next = queue.readCurrent().uploadIds;
          if (next === ids) return;
          ids = next;
          queueMicrotask(() => {
            if (!view.isDestroyed && next === ids) view.dispatch(view.state.tr.setMeta("note-upload-labels", true));
          });
        });
        return { destroy };
      },
    })],
  });
}

async function sendFile(file: File, type: UploadTarget["type"], signal: AbortSignal): Promise<UploadedNoteFile> {
  if (file.size > MAX_NOTE_FILE_BYTES) throw new Error(fmt("File is too large: {name}", { name: safeFileName(file.name) }));
  const body = new FormData();
  body.append("file", file);
  const response = await fetch("/api/pages/files", { method: "POST", body, signal });
  const data = await response.json().catch(() => null) as { url?: string; name?: string; error?: string } | null;
  signal.throwIfAborted();
  const storage = storageLimitFromUpload(response.status, data);
  if (storage) throw storage;
  if (!response.ok || !data?.url || !parseNoteFileUrl(data.url) || (type === "image" && !isNoteImageUrl(data.url))) {
    throw new Error(data?.error || msg("Upload failed. Try again."));
  }
  return { url: data.url, name: safeFileName(data.name ?? file.name) };
}

// 画像の貼り付け・ドロップ、空ブロックからの追加、既存ファイルの差し替えをすべて同じ順序で処理する。
export function uploadNoteFiles(queue: NoteQueueHandle, jobs: FileJob[], report?: UploadNotice) {
  const { generation } = queue.readCurrent();
  const pending = queue.uploads.beginBatch(jobs.map(({ target }) => target), generation);
  // Choosing another file deliberately discards the previous selection.
  // Revoke it in all history positions, including files still awaiting their turn.
  jobs.forEach(({ insertion }, index) => {
    const entry = insertion?.placeholder && pastes.get(insertion.placeholder);
    if (entry) pending[index]?.onReplaced(() => { entry.job = undefined; });
  });
  report?.("", queue);
  // 処理済みのファイルを後続の通信が終わるまで保持しない。
  return runUploads(queue, generation, jobs.map((job, index) => ({ ...job, task: pending[index] })).reverse(), report);
}

type PendingJob = FileJob & { task: ReturnType<NoteQueueHandle["uploads"]["begin"]> };

async function runUploads(queue: NoteQueueHandle, generation: number, pending: PendingJob[], report?: UploadNotice) {
  let result: "uploaded" | "cancelled" | { error: string } = "cancelled";
  while (pending.length) {
    const { file, target, insertion, task } = pending.pop()!;
    if (!task?.current()) {
      task?.finish(false);
      continue;
    }
    let uploaded: UploadedNoteFile | null = null;
    let failure: unknown;
    try {
      uploaded = await sendFile(file, target.type, task.signal);
    } catch (error) {
      failure = error;
    }
    if (!task.current()) {
      task.finish(false);
      continue;
    }

    if (insertion?.placeholder) {
      const entry = pastes.get(insertion.placeholder);
      // History only needs the URL after completion, never the file bytes.
      if (entry) entry.job = { target, insertion, result: uploaded };
    }
    try {
      task.finish(!!uploaded, () => {
        // パネルでの追加・差し替えが失敗した場合は、空のブロックも元のファイルもそのまま残す。
        if (!uploaded && !insertion) return;
        const apply = editors.get(queue);
        const previous = queue.readCurrent().content.blocks;
        apply?.(target, uploaded, insertion);
        // 再マウント直後で変更の購読がまだなら、エディターが無い間と同じように元の下書きへ直接渡す。
        if (queue.readCurrent().content.blocks === previous) {
          finishDetachedNoteFile(queue, generation, target, uploaded, insertion?.original);
        }
      });
    } catch {
      uploaded = null;
    }
    if (uploaded) result = "uploaded";
    else {
      const error = failure instanceof Error && !(failure instanceof TypeError) && failure.message
        ? failure.message : msg("Upload failed. Try again.");
      if (!(failure instanceof StorageLimitError)) report?.(error, queue);
      result = { error };
    }
  }
  return result;
}
