import type { Block } from "@blocknote/core";
import { isEmojiIcon } from "@/lib/emoji-icon";
import { parseNoteFileUrl } from "@/lib/note-file-keys";
import { validMention } from "@/lib/note-mention";
import { COLUMN, COLUMN_LIST, MAX_STORED_COLUMNS, validColumnWidth } from "@/lib/note-columns";
import { validWhiteboardEmbedFrameId, validWhiteboardEmbedPageId } from "@/lib/whiteboard/embed-id";
import type { NoteContent } from "@/types/notes";
import { MAX_STORED_FILE_BYTES } from "@/lib/usage-plans";
import { msg, fmt } from "@/lib/i18n/translate";

export const NOTE_BLOCK_TYPES = ["paragraph", "heading", "bulletListItem", "numberedListItem", "checkListItem", "toggleListItem", "quote", "callout", "codeBlock", "divider", "tableOfContents", "table", "image", "file", "mathBlock", "whiteboard", "columnList", "column"] as const;
export const MAX_NOTE_BYTES = 1024 * 1024;
export const MAX_NOTE_BLOCK_DEPTH = 8;
export const NOTE_MEDIA_TEXT_LIMITS = { name: 200, caption: 500 } as const;
export const INVALID_NOTE_BLOCK = msg("This note contains an unsupported or invalid block.");
// 数式（TeX）1 つのソースの長さの上限。ブロックの数式も行内の数式も同じ。
export const MAX_MATH_LATEX = 10_000;
export const MAX_NOTE_TITLE = 200;
// PostgreSQL INT4 の上限。これを超える版番号を DB 問い合わせへ渡すと型溢れで 503 になるため、検証段階で 400 にする。
export const MAX_PAGE_VERSION = 2_147_483_647;

// Notion のカバーギャラリーに近いプリセット。任意 URL は受け付けず、キーだけを保存する。
export const NOTE_COVERS = {
  "gradient-sunset": "linear-gradient(135deg, #f6d365 0%, #fda085 100%)",
  "gradient-peach": "linear-gradient(135deg, #ffecd2 0%, #fcb69f 100%)",
  "gradient-mint": "linear-gradient(135deg, #d4fc79 0%, #96e6a1 100%)",
  "gradient-ocean": "linear-gradient(135deg, #89f7fe 0%, #66a6ff 100%)",
  "gradient-lavender": "linear-gradient(135deg, #e0c3fc 0%, #8ec5fc 100%)",
  "gradient-night": "linear-gradient(135deg, #30cfd0 0%, #330867 100%)",
  "solid-red": "#e16259",
  "solid-yellow": "#dfab01",
  "solid-green": "#4dab9a",
  "solid-blue": "#529cca",
  "solid-purple": "#9a6dd7",
  "solid-beige": "#e9e5e3",
} as const;
export type NoteCover = keyof typeof NOTE_COVERS;

// アップロード画像のカバーは「upload:page-covers/<所有者 ID>/<UUID>.<拡張子>」の形で保存する。
// 所有者 ID をパスに含め、他人の画像キーを自分のページに付け替えられないようにする。
const UPLOAD_COVER = /^upload:(page-covers\/([a-z0-9]{1,64})\/[0-9a-f-]{36}\.(?:jpg|png|webp|gif))$/;
// 1 ファイルの上限（ノートのファイルと同じ。数値は usage-plans.ts にまとめてある）。
export const MAX_COVER_BYTES = MAX_STORED_FILE_BYTES;

export function uploadedCoverPath(cover: unknown) {
  const match = typeof cover === "string" ? cover.match(UPLOAD_COVER) : null;
  return match ? { path: match[1], ownerId: match[2] } : null;
}

export function coverImageUrl(cover: string | null | undefined) {
  const upload = uploadedCoverPath(cover);
  return upload ? `/api/pages/covers?key=${encodeURIComponent(upload.path)}` : null;
}

export function isPresetCover(cover: unknown): cover is NoteCover {
  return typeof cover === "string" && Object.hasOwn(NOTE_COVERS, cover);
}

export class NoteValidationError extends Error {
  constructor(message: string, public status = 400) { super(message); }
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validNoteColor(value: unknown) {
  return typeof value === "string" && value.length <= 32 && /^[a-zA-Z]+$/.test(value);
}

export function validNoteAlignment(value: unknown) {
  return typeof value === "string" && ["left", "center", "right", "justify"].includes(value);
}

export function validNoteHref(value: unknown) {
  if (typeof value !== "string") return false;
  try {
    return ["http:", "https:", "mailto:", "tel:"].includes(new URL(value).protocol);
  } catch { return false; }
}

function validStyles(value: unknown) {
  if (!object(value)) return false;
  return Object.entries(value).every(([key, entry]) =>
    ["bold", "italic", "underline", "strike", "code"].includes(key) ? typeof entry === "boolean" :
      ["textColor", "backgroundColor"].includes(key) && validNoteColor(entry),
  );
}

function validLatex(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_MATH_LATEX && !value.includes("\u0000");
}

// rich が偽のとき（リンクの中・コードブロック・表のセル以外の「文字だけ」の場所）は、リンクも行内の数式も置けない。
function validInline(value: unknown, rich = true): boolean {
  if (!Array.isArray(value)) return false;
  return value.every((entry) => {
    if (!object(entry)) return false;
    if (entry.type === "text") return typeof entry.text === "string" && validStyles(entry.styles);
    if (rich && entry.type === "link") return validNoteHref(entry.href) && validInline(entry.content, false);
    // 行内の数式。本文は持たず、TeX は props.latex だけに入れる。
    if (rich && entry.type === "mathInline") {
      return entry.content === undefined && Object.keys(entry).every((key) => ["type", "props", "content"].includes(key))
        && object(entry.props) && Object.entries(entry.props).every(([key, latex]) => key === "latex" && validLatex(latex));
    }
    // 「@」メンション（ページ・日付）。リンクの中には置けない。
    if (rich && entry.type === "mention") return validMention(entry);
    return false;
  });
}

// 表ブロックの content（BlockNote の tableContent）。セルは本文の配列か、色・配置・結合を持つ tableCell。
// 行数・列数には上限を置かない（エディターで作れる・貼り付けられる表を保存で弾かない）。大きさはノート全体の 1 MiB で抑える。
function validTable(content: unknown) {
  if (!object(content) || content.type !== "tableContent") return false;
  if (!Object.keys(content).every((key) => ["type", "columnWidths", "headerRows", "headerCols", "rows"].includes(key))) return false;
  const { columnWidths, headerRows, headerCols, rows } = content;
  // 未設定の列幅は JSON では null になる。
  if (columnWidths !== undefined && !(Array.isArray(columnWidths)
    && columnWidths.every((width) => width === null || width === undefined || (typeof width === "number" && Number.isFinite(width) && width > 0 && width <= 4000)))) return false;
  // BlockNote は「すべてのセルが見出し」の行・列を数えるので、1 より大きくなることがある（見出し行が 2 つある表の貼り付けなど）。
  const count = (entry: unknown) => entry === undefined || (Number.isSafeInteger(entry) && Number(entry) >= 0);
  if (!count(headerRows) || !count(headerCols)) return false;
  if (!Array.isArray(rows) || !rows.length) return false;
  const span = (entry: unknown) => entry === undefined || (Number.isSafeInteger(entry) && Number(entry) >= 1);
  return rows.every((row) => object(row) && Object.keys(row).every((key) => key === "cells") && Array.isArray(row.cells) && row.cells.length > 0
    && row.cells.every((cell) => {
      if (Array.isArray(cell)) return validInline(cell);
      if (!object(cell) || cell.type !== "tableCell" || !validInline(cell.content) || !Object.keys(cell).every((key) => ["type", "props", "content"].includes(key))) return false;
      if (cell.props === undefined) return true;
      return object(cell.props) && Object.entries(cell.props).every(([key, entry]) =>
        key === "backgroundColor" || key === "textColor" ? validNoteColor(entry) :
          key === "textAlignment" ? validNoteAlignment(entry) :
            (key === "colspan" || key === "rowspan") && span(entry));
    }));
}

export function validateNoteContent(value: unknown): NoteContent {
  if (!object(value) || typeof value.title !== "string" || value.title.length > MAX_NOTE_TITLE) {
    throw new NoteValidationError(fmt("Page title must be at most {max} characters.", { max: MAX_NOTE_TITLE }));
  }
  const ids = new Set<string>();
  let count = 0;
  // parent は親ブロックの種類（最上位は null）。段組み（columnList）の子は段（column）だけ、段の子は本文のブロックだけ。
  function validBlocks(blocks: unknown, depth: number, parent: unknown = null): boolean {
    if (!Array.isArray(blocks) || (depth > MAX_NOTE_BLOCK_DEPTH && blocks.length > 0)) return false;
    return blocks.every((block) => {
      if (++count > 2000 || !object(block) || typeof block.id !== "string" || !block.id || block.id.length > 120 || ids.has(block.id)) return false;
      ids.add(block.id);
      if (!NOTE_BLOCK_TYPES.some((type) => type === block.type) || !object(block.props)) return false;
      if ((parent === COLUMN_LIST) !== (block.type === COLUMN) || (parent === COLUMN && block.type === COLUMN_LIST)) return false;
      if (block.type === COLUMN_LIST || block.type === COLUMN) {
        // 段組みと段は本文を持たない。段組みは 2 段以上、段は 1 つ以上のブロックを持つ。段の props は幅（比）だけ。
        const children = block.children;
        if (block.content !== undefined || !Array.isArray(children)) return false;
        if (block.type === COLUMN_LIST ? children.length < 2 || children.length > MAX_STORED_COLUMNS || Object.keys(block.props).length : !children.length
          || !Object.entries(block.props).every(([key, width]) => key === "width" && validColumnWidth(width))) return false;
        // 段組みと段は本文を持たない入れ物なので、入れ子の深さ（8 まで）には数えない。
        return validBlocks(children, depth, block.type);
      }
      const props = block.props;
      const validProps = Object.entries(props).every(([key, entry]) => {
        if (["backgroundColor", "textColor"].includes(key)) return validNoteColor(entry);
        if (key === "textAlignment") return validNoteAlignment(entry);
        if (key === "level") return block.type === "heading" && [1, 2, 3].includes(Number(entry)) && typeof entry === "number";
        if (key === "isToggleable") return block.type === "heading" && typeof entry === "boolean";
        if (key === "emoji") return block.type === "callout" && isEmojiIcon(entry);
        if (key === "checked") return block.type === "checkListItem" && typeof entry === "boolean";
        if (key === "start") return block.type === "numberedListItem" && Number.isInteger(entry) && Number(entry) > 0;
        if (key === "language") return block.type === "codeBlock" && typeof entry === "string" && entry.length <= 80;
        // 画像・ファイルブロック。url は自分のサービスのファイルだけ（空はアップロード前の空ブロック）。
        const media = block.type === "image" || block.type === "file";
        if (key === "url") return media && parseNoteFileUrl(entry) !== null;
        if (key === "name" || key === "caption") return media && typeof entry === "string" && entry.length <= NOTE_MEDIA_TEXT_LIMITS[key] && !/[\u0000-\u001f\u007f]/.test(entry);
        if (key === "showPreview") return block.type === "image" && typeof entry === "boolean";
        if (key === "latex") return block.type === "mathBlock" && validLatex(entry);
        if (key === "pageId") return block.type === "whiteboard" && validWhiteboardEmbedPageId(entry);
        if (key === "frameId") return block.type === "whiteboard" && validWhiteboardEmbedFrameId(entry);
        if (key === "previewWidth") return block.type === "image" && typeof entry === "number" && Number.isFinite(entry) && entry >= 16 && entry <= 4000;
        return false;
      });
      if (!validProps) return false;
      if (block.type === "divider") {
        if (block.content !== undefined || Object.keys(props).length) return false;
      } else if (block.type === "tableOfContents") {
        if (block.content !== undefined || Object.keys(props).some((key) => key !== "backgroundColor" && key !== "textColor")) return false;
      } else if (block.type === "whiteboard") {
        // ホワイトボード埋め込みブロック。props は pageId と任意の frameId のみ（frameId だけの指定は不可）。本文は持たない。
        if (block.content !== undefined || Object.keys(props).some((key) => key !== "pageId" && key !== "frameId")) return false;
        const pageId = typeof props.pageId === "string" ? props.pageId : "";
        const frameId = typeof props.frameId === "string" ? props.frameId : "";
        if (frameId && !pageId) return false;
      } else if (block.type === "table") {
        // 表は子ブロックを持たない。
        if (!validTable(block.content) || (block.children !== undefined && !(Array.isArray(block.children) && !block.children.length))) return false;
      } else if (block.type === "image" || block.type === "file" || block.type === "mathBlock") {
        if (block.content !== undefined) return false;
      } else if (block.type === "codeBlock") {
        if (!validInline(block.content, false) || !Array.isArray(block.content) || block.content.some((entry) => Object.keys(entry.styles).length)) return false;
      } else if (!validInline(block.content)) return false;
      return validBlocks(block.children ?? [], depth + 1, block.type);
    });
  }
  if (!validBlocks(value.blocks, 0)) throw new NoteValidationError(INVALID_NOTE_BLOCK);
  // 旧クライアントや旧下書きには icon/cover がないため、未指定は null として扱う。
  const icon = value.icon ?? null;
  const cover = value.cover ?? null;
  // アイコンは絵文字 1 つか、カバーと同じ形でアップロードした画像（upload:page-covers/<所有者>/<UUID>.<拡張子>）。
  if (icon !== null && !isEmojiIcon(icon) && !uploadedCoverPath(icon)) throw new NoteValidationError(msg("Page icon must be a single emoji or an uploaded image."));
  if (cover !== null && !isPresetCover(cover) && !uploadedCoverPath(cover)) throw new NoteValidationError(msg("Unsupported note cover."));
  const coverPosition = value.coverPosition ?? null;
  if (coverPosition !== null && !(Number.isInteger(coverPosition) && Number(coverPosition) >= 0 && Number(coverPosition) <= 100)) {
    throw new NoteValidationError(msg("Cover position must be between 0 and 100."));
  }
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_NOTE_BYTES) throw new NoteValidationError(msg("Note content exceeds 1 MiB."), 413);
  return { title: value.title.trim() || "Untitled", icon: icon as string | null, cover: cover as string | null, coverPosition: coverPosition as number | null, blocks: value.blocks as Block[] };
}

export const NOTE_META_FIELDS = ["icon", "cover", "coverPosition"] as const;

// 保存済みページから編集対象の本文だけを取り出す。
export function noteContentOf(page: NoteContent): NoteContent {
  return {
    title: page.title, icon: page.icon ?? null, cover: page.cover ?? null, coverPosition: page.coverPosition ?? null, blocks: page.blocks,
    // ホワイトボード・スライドの本体（ノートには無い）。
    ...(page.data !== undefined ? { data: page.data } : {}),
  };
}

// tooLargeMessage は上限を超えたときの文。関数なら、上限までに読めた先頭（途中で切れた JSON の文字列）から文を選ぶ
// （ページの種類が本文の中にしか書かれていない作成など）。
export async function readNoteRequest(
  request: Request, maxBytes = MAX_NOTE_BYTES, tooLargeMessage: string | ((head: string) => string) = msg("Note content exceeds 1 MiB."),
) {
  // 実際の受信量も制限し、Content-Length がない場合も巨大な本文を読まない。
  const reader = request.body?.getReader();
  if (!reader) throw new NoteValidationError(msg("Request body is required."));
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        // 先頭として渡すのは上限までの分（上限を超えた塊も、上限までは含める。本文が 1 つの塊で届いても先頭が読める）。
        // 文を選ぶ関数が失敗しても 413 のまま（既定の文で断る）。
        let message: string = msg("Note content exceeds 1 MiB.");
        try {
          message = typeof tooLargeMessage === "string"
            ? tooLargeMessage
            : tooLargeMessage(decodeChunks([...chunks, value.subarray(0, maxBytes - (size - value.byteLength))]));
        } catch { /* 既定の文 */ }
        throw new NoteValidationError(message, 413);
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(decodeChunks(chunks));
    return body;
  } catch (error) {
    if (error instanceof NoteValidationError) throw error;
    throw new NoteValidationError(msg("Invalid JSON request."));
  } finally { reader.releaseLock(); }
}

function decodeChunks(chunks: Uint8Array[]) {
  const bytes = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

// 途中で切れているかもしれない JSON の、最上位のオブジェクトのキーと、文字列の値（入れ子の中の同じ名前のキーは見ない）。
// 同じキーが 2 度あれば JSON.parse と同じく後のもの。読み終わる前に切れた値は入れない。最上位がオブジェクトでなければ空。
// 上限を超えて最後まで読まなかった本文の種類（kind）を見分けるためのもの。再帰せず、先頭から 1 回なめるだけ。
export function topLevelJsonFields(text: string): { keys: Set<string>; strings: Map<string, string> } {
  const keys = new Set<string>();
  const strings = new Map<string, string>();
  let index = text.search(/\S/);
  if (index < 0 || text[index] !== "{") return { keys, strings };
  index += 1;
  let depth = 1;
  let expectKey = true;
  let currentKey: string | null = null;
  while (index < text.length) {
    const char = text[index];
    if (char === "\"") {
      let end = index + 1;
      while (end < text.length && text[end] !== "\"") end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) break;
      if (depth === 1) {
        let value: unknown;
        try { value = JSON.parse(text.slice(index, end + 1)); } catch { break; }
        if (expectKey) { currentKey = value as string; keys.add(currentKey); strings.delete(currentKey); expectKey = false; }
        else if (currentKey !== null) strings.set(currentKey, value as string);
      }
      index = end + 1;
      continue;
    }
    if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") { depth -= 1; if (depth === 0) break; }
    else if (char === "," && depth === 1) { expectKey = true; currentKey = null; }
    index += 1;
  }
  return { keys, strings };
}

export function validateNoteUpdate(value: unknown) {
  const content = validateNoteContent(value);
  if (!object(value) || !Number.isSafeInteger(value.version) || Number(value.version) < 0 || Number(value.version) > MAX_PAGE_VERSION) {
    throw new NoteValidationError(msg("A valid page version is required."));
  }
  // 旧クライアントや旧下書きは icon/cover/coverPosition を送らない。送られた項目だけを更新し、
  // 省略された項目は保存済みの値を残す（null で上書きしない）。
  const present = NOTE_META_FIELDS.filter((key) => key in value);
  return { ...content, version: value.version as number, present };
}
