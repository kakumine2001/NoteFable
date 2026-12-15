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
type Insertion = { original?: Block; placeholder?: PMNode; depth?: number };
type FileJob = { file: File; target: UploadTarget; insertion?: Insertion };
type PastedFile = FileJob & { insertion: Insertion };

// Only the exact placeholder retained by Undo can restart an interrupted
// paste. Serialized drafts, copies and blocks with a reused id cannot.
type CompletedPaste = { target: UploadTarget; insertion: Insertion; result: UploadedNoteFile | null };
const pastes = new WeakMap<PMNode, { queue: NoteQueueHandle; generation: number; job?: PastedFile | CompletedPaste }>();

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
      pastes.set(placeholder, { queue, generation, job });
      return false;
    });
  });
  editor.transact(closeHistory);
  const depth = undoDepth(editor.prosemirrorView.state);
  for (const job of jobs) job.insertion.depth = depth;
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
  let depth = editor ? undoDepth(editor.prosemirrorView.state) : 0;
  const failed = new Set<number>();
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
    else if (!file && insertion.depth) failed.add(insertion.depth);
  };
  const restore = ({ transaction }: { transaction: Transaction }) => {
    if (!editor) return;
    const view = editor.prosemirrorView;
    const before = depth;
    depth = undoDepth(view.state);
    const history = isHistoryTransaction(transaction);
    // The failed paste can sit beneath later typing. Pass through an empty
    // event in the same direction only when the rolled-back slot is reached.
    if (history && before !== depth && failed.has(Math.max(before, depth)) && transaction.doc.eq(transaction.before)) {
      const next = before > depth ? undoNoScroll : redoNoScroll;
      next(view.state, tr => view.dispatch(tr));
      return;
    }
    if (!transaction.docChanged) return;
    const { generation, uploadIds } = queue.readCurrent();
    // A move recreates the placeholder node. Its old and new positions
    // must both resolve to the same upload when history brings them back.
    for (const id of uploadIds) {
      const prior = getNodeById(id, transaction.before)?.node.firstChild;
      const entry = prior && pastes.get(prior);
      if (entry?.queue !== queue || entry.generation !== generation || !entry.job) continue;
      const next = getNodeById(id, transaction.doc)?.node.firstChild;
      if (next && next !== prior && next.type.name === entry.job.target.type && !next.attrs.url) pastes.set(next, entry);
    }
    if (!history) return;
    const restored: (PastedFile | CompletedPaste)[] = [];
    transaction.doc.descendants(block => {
      const entry = block.firstChild && pastes.get(block.firstChild);
      if (entry?.queue === queue && entry.generation === generation && entry.job && entry.job.target.id === block.attrs.id
        && !uploadIds.has(block.attrs.id) && getNodeById(block.attrs.id, transaction.before)?.node.firstChild !== block.firstChild) {
        restored.push(entry.job);
      }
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
