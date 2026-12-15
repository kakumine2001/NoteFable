// ノートの画像・ファイルのブロックは、自分のサービスにアップロードしたファイル（/api/pages/files?key=…）しか持てない
// （validateNoteContent）。ほかのページから画像をドラッグ・ドロップすると、外部の URL を持つ画像ブロックができて
// ノートが保存できなくなるので、貼り付け・ドロップされる内容からそういうブロックを取り除く。
// 自分のファイルの画像（ブロックのドラッグでの移動、ノート間のコピー）と、アップロード待ちの空のブロックはそのまま通す。
// 画像ファイルのない HTML だけの貼り付けは、エディターの pasteHandler が先に文字だけにする。
import { createExtension } from "@blocknote/core";
import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { NOTEFABLE_BLOCKS_MIME } from "@/lib/note-block-selection";
import { NOTE_IMAGE_EXTENSIONS, parseNoteFileUrl } from "@/lib/note-file-keys";
import { validNoteColor, validNoteHref } from "@/lib/note-document";
import { normalizeNoteProps } from "@/lib/note-paste-format";

// スクリーンショットが File と <img> の両方で来ると BlockNote は HTML を優先する。
// 画像だけの入力ならファイルだけを渡し直し、いつものアップロード・所有者確認・ドロップ位置の処理を通す。
// 文章を含むコピー、アプリ内のブロック移動、ファイルだけの入力には介入しない。
export function isImageFileTransfer(data: DataTransfer) {
  if (!data.files.length || data.types.includes("blocknote/html") || data.types.includes("text/markdown")
    || data.types.includes(NOTEFABLE_BLOCKS_MIME) || !Array.from(data.files).every((file) => Object.hasOwn(NOTE_IMAGE_EXTENSIONS, file.type))) return false;
  const html = data.getData("text/html");
  if (html) {
    // template の中では画像の URL を読み込まない。
    const template = document.createElement("template");
    template.innerHTML = html;
    template.content.querySelectorAll("style,script,title").forEach((node) => node.remove());
    return !!template.content.querySelector("img") && !Array.from(template.content.childNodes)
      .some((node) => node.nodeType !== 8 && node.textContent?.trim());
  }
  const text = data.getData("text/plain").trim();
  return data.types.includes("text/plain") && (!text || text === data.files[0].name || text === data.getData("text/uri-list").trim());
}

export function preferNoteImageFiles(event: ClipboardEvent | DragEvent) {
  const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
  if (!event.target || !data || !isImageFileTransfer(data) || typeof DataTransfer === "undefined") return;
  const transfer = new DataTransfer();
  for (const file of data.files) transfer.items.add(file);
  const options = { bubbles: true, cancelable: true };
  const imageEvent = "clipboardData" in event
    ? new ClipboardEvent("paste", { ...options, clipboardData: transfer })
    : new DragEvent("drop", { ...options, dataTransfer: transfer, clientX: event.clientX, clientY: event.clientY });
  if (!event.target.dispatchEvent(imageEvent)) {
    event.preventDefault();
    event.stopPropagation();
  }
}

const FILE_BLOCKS = new Set(["image", "file"]);

function isExternalFile(node: PMNode) {
  const url: unknown = node.attrs.url;
  return FILE_BLOCKS.has(node.type.name) && typeof url === "string" && url !== "" && parseNoteFileUrl(url) === null;
}

// ブロックの入れ物（blockContainer）は、中身が外部のファイルなら子ブロックごと外す。
function dropped(node: PMNode) {
  return isExternalFile(node) || (node.type.name === "blockContainer" && !!node.firstChild && isExternalFile(node.firstChild));
}

// Web ページの RGB 色、相対リンク、H4 以降などでノート全体が保存できなくなるのを防ぐ。
// リンク先を受け入れられない場合も表示文字と太字などはそのまま残す。
function normalizeFormatting(node: PMNode) {
  const marks = node.marks.filter((mark) => {
    if (mark.type.name === "link") return validNoteHref(mark.attrs.href);
    if (mark.type.name === "textColor" || mark.type.name === "backgroundColor") return validNoteColor(mark.attrs.stringValue);
    return true;
  });
  const attrs = normalizeNoteProps(node.type.name, node.attrs);
  if (attrs !== node.attrs) return node.type.create(attrs, node.content, marks);
  return marks.length === node.marks.length ? node : node.mark(marks);
}

function clean(fragment: Fragment): Fragment | null {
  let changed = false;
  const kept: PMNode[] = [];
  fragment.forEach((original) => {
    if (dropped(original)) { changed = true; return; }
    const node = normalizeFormatting(original);
    if (node !== original) changed = true;
    const inner = node.isLeaf ? null : clean(node.content);
    if (!inner) { kept.push(node); return; }
    changed = true;
    const type = node.type.name;
    // 子がなくなった入れ子（blockGroup）と段（column）は残さない（空のままでは文書として不正）。
    if ((type === "blockGroup" || type === "column") && !inner.childCount) return;
    // 段組みは 2 段以上が必要。1 段だけ残ったら、段組みをやめて中のブロックをそのまま並べる。
    if (type === "columnList" && inner.childCount < 2) {
      inner.firstChild?.content.forEach((child) => { kept.push(child); });
      return;
    }
    kept.push(node.copy(inner));
  });
  return changed ? Fragment.fromArray(kept) : null;
}

// 端から開いたままにできる深さ（葉や isolating のノードの手前まで）。
function edgeDepth(fragment: Fragment, start: boolean) {
  let depth = 0;
  for (let node = start ? fragment.firstChild : fragment.lastChild; node && !node.isLeaf && !node.type.spec.isolating; node = start ? node.firstChild : node.lastChild) depth += 1;
  return depth;
}

// 変えるものがなければ元の slice をそのまま返す。開いた深さは元のまま（取り除いた後の端の深さまで）にする。
// 0 にすると、ProseMirror は 1 つの blockGroup を閉じたノードとして挿入し、貼ったブロックが今のブロックの子になる。
export function withoutExternalFiles(slice: Slice): Slice {
  const content = clean(slice.content);
  if (!content) return slice;
  if (!content.size) return Slice.empty;
  return new Slice(content, Math.min(slice.openStart, edgeDepth(content, true)), Math.min(slice.openEnd, edgeDepth(content, false)));
}

export const externalFilesGuard = createExtension({
  key: "notes-external-files",
  prosemirrorPlugins: [
    // transformPasted は貼り付けとドロップの両方（エディターの中でのブロックの移動も）に効く。
    new Plugin({ key: new PluginKey("notes-external-files"), props: { transformPasted: (slice) => withoutExternalFiles(slice) } }),
  ],
});
