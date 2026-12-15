import type { NoteQueueHandle } from "@/lib/note-save-queue";
import type { NoteContent } from "@/types/notes";

type Blocks = NoteContent["blocks"];
export type UploadedNoteImage = { url: string; name: string };

function stillPending(blocks: Blocks, id: string): boolean {
  return blocks.some((block) => block.id === id
    ? block.type === "image" && !block.props.url
    : !!block.children?.length && stillPending(block.children, id));
}

// 未送信のファイルも毎回キュー上で確認する。Undo・削除で不要になった通信はすぐに中止し、
// もう保存する画像がないページで移動や削除がアップロード待ちにならないようにする。
export function watchNoteImage(queue: NoteQueueHandle, generation: number, id: string) {
  const pending = () => queue.canFinishUpload(generation) && stillPending(queue.readCurrent().content.blocks, id);
  if (!pending()) return null;
  const controller = new AbortController();
  const stop = queue.subscribe(() => { if (!pending()) controller.abort(); });
  return { signal: controller.signal, stop };
}

// アップロード中に別のページへ切り替えた場合、元のキューの最新の下書きに結果だけを反映する。
// 画像を削除・差し替え済みだったり、ページを復元・ロック・削除・別の所有者へ切り替えていたら何もしない。
export function finishDetachedNoteImage(
  queue: NoteQueueHandle, generation: number, id: string, image: UploadedNoteImage | null, original?: Blocks[number],
) {
  if (!queue.canFinishUpload(generation)) return;
  const { content } = queue.readCurrent();
  const apply = (blocks: Blocks, parentType?: string): Blocks => {
    for (const [index, block] of blocks.entries()) {
      if (block.id === id) {
        if (block.type !== "image" || block.props.url) return blocks;
        const next = blocks.slice();
        if (image) next[index] = { ...block, props: { ...block.props, ...image } };
        else if (original || block.children?.length || (parentType === "column" && blocks.length === 1)) {
          const paragraph = original ?? { type: "paragraph", id, props: {}, content: [] };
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
