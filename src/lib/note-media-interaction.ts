import type { EditorState, Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

// BlockNote / ProseMirror の NodeSelection（画像・ファイル・区切り線など非テキストブロック）に対して、
// IME 変換・モバイルの仮想キーボード入力がブロックを文字で上書きしてしまうのを防ぐための判定群と、
// モバイルのタッチ操作で画像・ファイルを押したときにソフトキーボードを出さずに選択・操作するための純粋ロジック。

const BLOCKED_NODE_SELECTION_INPUT_TYPES = new Set([
  "insertText",
  "insertCompositionText",
  "insertReplacementText",
  "insertFromComposition",
  "insertFromYank",
  "insertTranspose",
  "insertOrderedList",
  "insertUnorderedList",
  "insertHorizontalRule",
]);

/** NodeSelection 中に改行（Enter）を意図する beforeinput inputType かどうか。 */
export function isNodeSelectionEnterInputType(inputType: string | null | undefined): boolean {
  return inputType === "insertParagraph" || inputType === "insertLineBreak";
}

/** NodeSelection 中にブロックを文字で上書きする beforeinput inputType かどうか。削除・Undo/Redo・貼り付け・ドロップは許可する。 */
export function isBlockedNodeSelectionInputType(inputType: string | null | undefined): boolean {
  return typeof inputType === "string" && BLOCKED_NODE_SELECTION_INPUT_TYPES.has(inputType);
}

/** 現在の選択が ProseMirror の NodeSelection かどうか（クラス同一性に依存せず duck-type で判定する）。 */
export function isNodeSelectionLike(selection: unknown): selection is { from: number; to: number; node: { type?: { name?: string } } } {
  return Boolean(selection && typeof selection === "object" && "node" in selection && (selection as { node?: unknown }).node);
}

/**
 * NodeSelection 中に IME 変換や仮想キーボードの入力で選択ノードが文字に置き換わるトランザクションを弾く。
 * 削除（Backspace/Delete）、Enter での後続段落挿入、Undo/Redo、貼り付け、ドロップ、props 更新は通す。
 */
export function shouldRejectNodeSelectionTransaction(
  tr: Pick<Transaction, "docChanged" | "getMeta" | "steps">,
  state: Pick<EditorState, "selection">,
  guardActive = false,
): boolean {
  if (!tr.docChanged || !isNodeSelectionLike(state.selection)) return false;
  if (tr.getMeta("history$") || tr.getMeta("paste")) return false;
  const uiEvent = tr.getMeta("uiEvent");
  if (uiEvent === "paste" || uiEvent === "drop") return false;
  if (tr.getMeta("composition")) return true;
  if (isBlockedNodeSelectionInputType(tr.getMeta("inputType") as string | undefined)) return true;

  if (guardActive || uiEvent === "input") {
    const selFrom = state.selection.from;
    const selTo = state.selection.to;
    for (const step of tr.steps) {
      // 選択中のノード範囲と実際に重なる上書き ReplaceStep のみ弾く（後続段落への Enter 挿入や他ブロックへの編集は通す）。
      if (step instanceof ReplaceStep && step.from < selTo && step.to > selFrom && step.slice.size > 0) {
        return true;
      }
    }
  }
  return false;
}

const INTERACTIVE_OR_IGNORED_SELECTOR =
  ".bn-add-file-button, .bn-resize-handle, .notes-media-toolbar, .notes-media-popover, a, button, input, textarea, select";

/**
 * タッチ対象が「読み込み済みの画像・ファイルブロック」の中にあれば、そのブロックの data-id を返す。
 * 空の追加ボタン（.bn-add-file-button）、リサイズハンドル、リンク・ボタン類は除外する。
 */
export function findTouchMediaBlockId(target: EventTarget | null, editorWrap: HTMLElement | null): string | null {
  if (!editorWrap || !(target instanceof Element) || !editorWrap.contains(target)) return null;
  if (target.closest(INTERACTIVE_OR_IGNORED_SELECTOR)) return null;
  const content = target.closest<HTMLElement>('.bn-block-content[data-content-type="image"], .bn-block-content[data-content-type="file"]');
  if (!content || !editorWrap.contains(content)) return null;
  if (content.querySelector(".bn-add-file-button, .bn-file-loading-preview")) return null;
  const container = content.closest<HTMLElement>('[data-node-type="blockContainer"][data-id]');
  return container?.getAttribute("data-id") ?? null;
}

/** 選択中のメディアブロック自身、またはそのツールバー・ポップオーバー・ダイアログ内の操作かどうか。 */
export function isInsideMediaInteractionUi(target: EventTarget | null, selectedBlockId: string | null): boolean {
  if (!(target instanceof Element)) return false;
  if (target.closest('.notes-media-toolbar, .notes-media-popover, .bn-popover-content, dialog, [role="dialog"]')) return true;
  if (!selectedBlockId) return false;
  const container = target.closest<HTMLElement>('[data-node-type="blockContainer"][data-id]');
  return container?.getAttribute("data-id") === selectedBlockId;
}

export type ViewportBox = { top: number; left: number; width: number; height: number };
export type SizeBox = { width: number; height: number };
export type RectLike = { top: number; bottom: number; left: number; right: number; width: number; height: number };

const VIEWPORT_MARGIN = 12;
const FLOATING_GAP = 8;

export function resizedImageWidth(
  start: { width: number; limit: number },
  deltaX: number,
  side: "left" | "right",
  centered: boolean,
) {
  const delta = deltaX * (side === "left" ? -1 : 1) * (centered ? 2 : 1);
  return Math.round(Math.max(16, Math.min(start.limit, 4000, Math.max(64, start.width + delta))));
}

// Keep both side handles clear. For thumbnails and file rows, place controls outside.
export function computeMediaToolbarPosition(
  anchor: RectLike,
  barSize: SizeBox,
  viewport: ViewportBox,
  image = false,
  contentBottom = anchor.bottom,
): { top: number; left: number; placement: "above" | "below" | "inside" } {
  const minLeft = viewport.left + VIEWPORT_MARGIN;
  const maxLeft = Math.max(minLeft, viewport.left + viewport.width - barSize.width - VIEWPORT_MARGIN);
  const preferredLeft = anchor.left + anchor.width / 2 - barSize.width / 2;
  const left = Math.round(Math.max(minLeft, Math.min(preferredLeft, maxLeft)));

  const minTop = viewport.top + VIEWPORT_MARGIN;
  const maxTop = Math.max(minTop, viewport.top + viewport.height - barSize.height - VIEWPORT_MARGIN);
  const belowTop = contentBottom + FLOATING_GAP;
  const aboveTop = anchor.top - barSize.height - FLOATING_GAP;

  if (image) {
    const right = Math.min(maxLeft, anchor.right - barSize.width - FLOATING_GAP);
    const top = Math.max(minTop, anchor.top + FLOATING_GAP);
    if (right >= Math.max(minLeft, anchor.left + FLOATING_GAP) &&
        top <= maxTop && top + barSize.height + 24 <= anchor.top + anchor.height / 2) {
      return { top: Math.round(top), left: Math.round(right), placement: "inside" };
    }
    if (anchor.top - barSize.height >= minTop) {
      return { top: Math.round(Math.max(minTop, Math.min(maxTop, aboveTop))), left, placement: "above" };
    }
  }

  if (belowTop <= maxTop) {
    return { top: Math.round(Math.max(minTop, belowTop)), left, placement: "below" };
  }
  if (aboveTop >= minTop) {
    return { top: Math.round(Math.min(maxTop, aboveTop)), left, placement: "above" };
  }
  return image
    ? { top: Math.round(minTop), left, placement: "inside" }
    : { top: Math.round(maxTop), left, placement: "below" };
}

/**
 * ツールバーから開くサブポップオーバー（Caption / Rename / Replace）を
 * visualViewport（キーボード展開時も含む）内に収めて配置する座標を計算する。
 */
export function computeMediaPopoverPosition(
  toolbarRect: RectLike,
  popoverSize: SizeBox,
  viewport: ViewportBox,
): { top: number; left: number; maxHeight: number } {
  const maxHeight = Math.max(120, Math.round(viewport.height - VIEWPORT_MARGIN * 2));
  const width = Math.min(popoverSize.width, Math.max(200, viewport.width - VIEWPORT_MARGIN * 2));
  const height = Math.min(popoverSize.height, maxHeight);

  const minLeft = viewport.left + VIEWPORT_MARGIN;
  const maxLeft = Math.max(minLeft, viewport.left + viewport.width - width - VIEWPORT_MARGIN);
  const preferredLeft = toolbarRect.left + toolbarRect.width / 2 - width / 2;
  const left = Math.round(Math.max(minLeft, Math.min(preferredLeft, maxLeft)));

  const minTop = viewport.top + VIEWPORT_MARGIN;
  const maxTop = Math.max(minTop, viewport.top + viewport.height - height - VIEWPORT_MARGIN);
  const belowTop = toolbarRect.bottom + FLOATING_GAP;
  const aboveTop = toolbarRect.top - height - FLOATING_GAP;

  const top = belowTop <= maxTop
    ? Math.max(minTop, belowTop)
    : aboveTop >= minTop
      ? Math.min(maxTop, aboveTop)
      : maxTop;

  return { top: Math.round(top), left, maxHeight };
}

/** ダウンロード遷移前に危険なスキーム（javascript: 等）を弾く。 */
export function sanitizeMediaUrl(url: string, baseHref: string): string {
  try {
    const parsed = new URL(url, baseHref);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "blob:") {
      return parsed.href;
    }
  } catch { /* 無効な URL */ }
  return "#";
}
