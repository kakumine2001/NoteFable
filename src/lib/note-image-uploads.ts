import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { beginPageUpload } from "@/lib/page-upload-tracker";
import type { NoteContent } from "@/types/notes";

type Blocks = NoteContent["blocks"];
export type UploadedNoteFile = { url: string; name: string };
export type UploadTarget = { id: string; type: "image" | "file"; url: string };

function matches(block: Blocks[number], target: UploadTarget) {
  return block.type === target.type && (block.props.url ?? "") === target.url;
}

function collectMedia(blocks: Blocks, result = new Map<string, Blocks[number]>()) {
  for (const block of blocks) {
    if (block.type === "image" || block.type === "file") result.set(block.id, block);
    if (block.children?.length) collectMedia(block.children, result);
  }
  return result;
}

type PendingFile = {
  target: UploadTarget;
  generation: number;
  controller: AbortController;
  settle: (ok: boolean) => void;
  onReplaced?: () => void;
};

// キューごとに、ファイル本体を持たずに対象ブロックと通信の寿命だけを管理する。
// 貼り付けの後続ファイルも先に登録し、待機中の Undo や別の選択で取り消せるようにする。
export class NoteUploads {
  private pending = new Map<string, PendingFile>();
  private ids: ReadonlySet<string> = new Set();
  get blockIds() { return this.ids; }
  targetFor(id: string) { return this.pending.get(id)?.target; }

  constructor(private queue: Pick<NoteQueueHandle, "pageId" | "canFinishUpload" | "readCurrent"> & { notify(): void }) {}

  begin(target: UploadTarget, generation: number) {
    return this.beginBatch([target], generation)[0];
  }

  beginBatch(targets: UploadTarget[], generation: number) {
    if (!this.queue.canFinishUpload(generation)) return targets.map(() => null);
    const media = collectMedia(this.queue.readCurrent().content.blocks);
    const tasks = targets.map((target) => {
      const block = media.get(target.id);
      return block && matches(block, target) ? this.register(target, generation) : null;
    });
    this.ids = new Set(this.pending.keys());
    this.queue.notify();
    return tasks;
  }

  private register(target: UploadTarget, generation: number) {
    const { id } = target;
    const prior = this.pending.get(id);
    const entry: PendingFile = { target, generation, controller: new AbortController(), settle: beginPageUpload(this.queue.pageId) };
    this.pending.set(id, entry);
    prior?.onReplaced?.();
    prior?.controller.abort();
    prior?.settle(true);
    return {
      signal: entry.controller.signal,
      onReplaced: (release: () => void) => { entry.onReplaced = release; },
      current: () => this.pending.get(id) === entry && this.queue.canFinishUpload(generation),
      // ブロックを書き換える間は自身の変更を撤回と見なさない。結果をキューに渡し切ってから待機を解く。
      finish: (ok: boolean, apply?: () => void) => {
        if (this.pending.get(id) !== entry) return;
        this.pending.delete(id);
        this.ids = new Set(this.pending.keys());
        let applied = false;
        try {
          if (!this.queue.canFinishUpload(generation)) return;
          apply?.();
          applied = ok;
        } finally {
          entry.settle(applied);
          this.queue.notify();
        }
      },
    };
  }

  // キューから購読者へ知らせる前に実行。世代・所有者・ロック・削除と対象 URL の変更を確認する。
  prune() {
    if (!this.pending.size) return;
    const { content, generation } = this.queue.readCurrent();
    const media = this.queue.canFinishUpload(generation) ? collectMedia(content.blocks) : null;
    for (const [id, entry] of this.pending) {
      const valid = media !== null && generation === entry.generation;
      const block = media?.get(id);
      if (valid && block && matches(block, entry.target)) continue;
      this.pending.delete(id);
      entry.controller.abort();
      entry.settle(valid);
    }
    if (this.pending.size !== this.ids.size) this.ids = new Set(this.pending.keys());
  }
}

// 切り替え先ではなく、元のキューの最新の下書きに結果だけを反映する。
// 失敗時に取り除くのは貼り付けで作った空ブロックだけ。選択パネルの既存ブロックは残す。
export function finishDetachedNoteFile(
  queue: NoteQueueHandle, generation: number, target: UploadTarget, file: UploadedNoteFile | null, original?: Blocks[number],
) {
  if (!queue.canFinishUpload(generation) || (!file && target.url)) return;
  const { content } = queue.readCurrent();
  const apply = (blocks: Blocks, parentType?: string): Blocks => {
    for (const [index, block] of blocks.entries()) {
      if (block.id === target.id) {
        if (!matches(block, target)) return blocks;
        const next = blocks.slice();
        if (file) next[index] = { ...block, props: { ...block.props, ...file } } as Blocks[number];
        else if (original || block.children?.length || (parentType === "column" && blocks.length === 1)) {
          const paragraph = original ?? { type: "paragraph", id: target.id, props: {}, content: [] };
          next[index] = { ...paragraph, children: block.children ?? [] } as Blocks[number];
        } else next.splice(index, 1);
        return next;
      }
      if (!block.children?.length) continue;
      const children = apply(block.children, block.type);
      if (children === block.children) continue;
      const next = blocks.slice();
      next[index] = { ...block, children };
      return next;
    }
    return blocks;
  };
  const blocks = apply(content.blocks);
  if (blocks !== content.blocks) queue.edit({ ...content, blocks });
}
