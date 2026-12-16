import { validateCanvasData } from "@/lib/canvas-document";
import { isEmojiIcon } from "@/lib/emoji-icon";
import { isClientRequestId } from "@/lib/page-ai/ids";
import type { NoteDraft } from "@/lib/note-save-queue";
import { MAX_NOTE_TITLE, MAX_PAGE_VERSION, uploadedCoverPath } from "@/lib/note-document";
import type { CanvasKind } from "@/lib/page-kinds";
import type { NotePage } from "@/types/notes";

// ブラウザに残したホワイトボード・スライドの下書きを読む。壊れている・本体が保存できない形のときは捨てる（送っても断られ続けるので）。
// canvas-document.ts を初回読み込みへ引き込まないよう canvas-save.ts から分離し、下書きが実在するときだけ動的に読み込む。
export function parseCanvasDraft(kind: CanvasKind, cached: string, page: Pick<NotePage, "icon">): NoteDraft | undefined {
  let parsed: unknown;
  try { parsed = JSON.parse(cached); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const draft = parsed as { title?: unknown; icon?: unknown; data?: unknown; version?: unknown; recoveryId?: unknown; copyRequestId?: unknown; editId?: unknown };
  if (!Number.isSafeInteger(draft.version) || (draft.version as number) < 0 || (draft.version as number) > MAX_PAGE_VERSION || typeof draft.title !== "string" || draft.title.length > MAX_NOTE_TITLE) return undefined;
  const icon = draft.icon === null || (typeof draft.icon === "string" && (isEmojiIcon(draft.icon) || uploadedCoverPath(draft.icon))) ? draft.icon as string | null : page.icon ?? null;
  try {
    const { data } = validateCanvasData(kind, draft.data);
    const recoveryId = typeof draft.recoveryId === "string" && draft.recoveryId.length <= 64 ? draft.recoveryId : undefined;
    const copyRequestId = isClientRequestId(draft.copyRequestId) ? draft.copyRequestId : undefined;
    const editId = isClientRequestId(draft.editId) ? draft.editId : undefined;
    return { title: draft.title, icon, cover: null, coverPosition: null, blocks: [], data, version: draft.version as number,
      ...(recoveryId && { recoveryId }), ...(copyRequestId && { copyRequestId }), ...(editId && { editId }) };
  } catch {
    return undefined;
  }
}
