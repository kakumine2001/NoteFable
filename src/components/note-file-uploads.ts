import { createExtension } from "@blocknote/core";
import { Plugin } from "@tiptap/pm/state";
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

// ページを開き直した場合は新しいエディターへ渡す。ページ ID が同じでも別キューには渡さない。
const editors = new WeakMap<NoteQueueHandle, ApplyFile>();
export function attachUploadEditor(queue: NoteQueueHandle, apply: ApplyFile) {
  editors.set(queue, apply);
  return () => { if (editors.get(queue) === apply) editors.delete(queue); };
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

type FileJob = { file: File; target: UploadTarget; insertion?: { original?: Block } };

// 画像の貼り付け・ドロップ、空ブロックからの追加、既存ファイルの差し替えをすべて同じ順序で処理する。
export function uploadNoteFiles(queue: NoteQueueHandle, jobs: FileJob[], report?: UploadNotice) {
  const { generation } = queue.readCurrent();
  const pending = queue.uploads.beginBatch(jobs.map(({ target }) => target), generation);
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

    try {
      task.finish(!!uploaded, () => {
        // パネルでの追加・差し替えが失敗した場合は、空のブロックも元のファイルもそのまま残す。
        if (!uploaded && !insertion) return;
        const apply = editors.get(queue);
        const previous = queue.readCurrent().content.blocks;
        apply?.(target, uploaded, insertion?.original);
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
