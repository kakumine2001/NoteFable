import type { Translate } from "@/lib/i18n/translate";
import { MAX_READ_IDS } from "@/lib/page-ai/adapter";
import { english, propertyText } from "@/lib/page-ai/change-text";
import { isEmojiIcon } from "@/lib/emoji-icon";
import { canConvertBlock, codeBlockText, copyNoteBlocks, mathTextContent, selectedRootBlocks } from "@/lib/note-block-actions";
import {
  COLUMN,
  COLUMN_LIST,
  isColumnContainer,
  MAX_COLUMNS,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  normalizeColumns,
  validColumnWidth,
} from "@/lib/note-columns";
import {
  MAX_MATH_LATEX,
  MAX_NOTE_BYTES,
  MAX_NOTE_BLOCK_DEPTH,
  NOTE_MEDIA_TEXT_LIMITS,
} from "@/lib/note-document";
import {
  blocksToMarkdown,
  DEFAULT_CALLOUT_EMOJI,
  flattenBlocks,
  markdownToBlocks,
  type NoteBlock,
} from "@/lib/note-markdown";
import { sameJson } from "@/lib/same-json";
import { validWhiteboardEmbedFrameId, validWhiteboardEmbedPageId } from "@/lib/whiteboard/embed-id";
import { withOpIndex } from "@/lib/page-ai/observability";
import {
  applyInlineEdit,
  describeInlineEdit,
  normalizeInlineNodes,
  validateInlineEditSpec,
  type InlineEditSpec,
} from "@/lib/page-ai/note-inline";
import {
  BLOCK_ALLOWED_PROPS,
  INLINE_EDITABLE_BLOCK_TYPES,
  NOTE_ALIGNMENTS,
  NOTE_COLOR_NAMES,
  NOTE_COLUMN_ACTIONS,
  NOTE_CONVERTIBLE_TYPES,
  NOTE_EDIT_OPS,
  NOTE_INLINE_STYLES,
  NOTE_POSITIONS,
  NOTE_PROP_KEYS,
  NOTE_TABLE_ACTIONS,
  PageEditError,
  type NoteAlignment,
  type NoteColorName,
  type NoteColumnAction,
  type NoteConvertibleType,
  type NoteEditOp,
  type NoteInlineStyle,
  type NotePosition,
  type NotePropKey,
  type NoteTableAction,
} from "@/lib/page-ai/note-schema";
import { applyTableCellInlineEdit, applyTableEdit } from "@/lib/page-ai/note-table";
import { compactNoteChange, fitNoteChanges } from "@/lib/page-ai/note-excerpt";
import type { ProposalChange } from "@/lib/page-ai/types";

// モデルが出す編集案を、ページのブロック列へ適用する。ページ自体は変更せず、結果を返すだけ。
// すべてのブロック番号は read_note 時点の [1..N] 番号で解決し、元のブロック ID を通じて非破壊に適用する。

export const MAX_EDITS = 50;
const MAX_MARKDOWN_CHARS = 20_000;
// 1 回の提案全体の上限。インライン解析が行の長さに対して二乗で伸びるため、合計も抑える。
const MAX_TOTAL_MARKDOWN_CHARS = 60_000;
const MAX_NOTE_BLOCKS = 2000;

export { PageEditError };

// 同じ種類のブロック 1 つへ置き換える時は、ブロック全体の色と配置を引き継ぐ。
const CARRIED_PROPS = ["textColor", "backgroundColor", "textAlignment"] as const;
const TOMBSTONE_TYPE = "__tombstone__";

const COLOR_SET = new Set<string>(NOTE_COLOR_NAMES);
const ALIGN_SET = new Set<string>(NOTE_ALIGNMENTS);
const STYLE_SET = new Set<string>(NOTE_INLINE_STYLES);
const POSITION_SET = new Set<string>(NOTE_POSITIONS);
const CONVERTIBLE_SET = new Set<string>(NOTE_CONVERTIBLE_TYPES);
const COLUMN_ACTION_SET = new Set<string>(NOTE_COLUMN_ACTIONS);
const TABLE_ACTION_SET = new Set<string>(NOTE_TABLE_ACTIONS);
const PROP_KEY_SET = new Set<string>(NOTE_PROP_KEYS);

type TreeNode = NoteBlock & {
  id: string;
  type: string;
  props: Record<string, unknown>;
  children: TreeNode[];
  __tombstoneFor?: string;
};

function richBlockProps(block: NoteBlock) {
  const props = block.props ?? {};
  // コールアウトの灰色の背景は既定値なので、書式には数えない。
  return CARRIED_PROPS.some((key) => props[key] !== undefined && props[key] !== "default" && props[key] !== "left"
    && !(block.type === "callout" && key === "backgroundColor" && props[key] === "gray"));
}

function richInline(content: unknown): boolean {
  // 表はセルごとに調べる（セルの色・配置・結合も Markdown では表せない）。
  const rows = (content as { rows?: unknown } | null)?.rows;
  if (Array.isArray(rows)) {
    return rows.some((row) => ((row as { cells?: unknown[] } | null)?.cells ?? []).some((cell) => Array.isArray(cell) ? richInline(cell) : (() => {
      const { props = {}, content: inner } = (cell ?? {}) as { props?: Record<string, unknown>; content?: unknown };
      return richInline(inner) || ["textColor", "backgroundColor"].some((key) => props[key] !== undefined && props[key] !== "default")
        || (props.textAlignment !== undefined && props.textAlignment !== "left") || Number(props.colspan ?? 1) > 1 || Number(props.rowspan ?? 1) > 1;
    })()));
  }
  return Array.isArray(content) && content.some((node: { styles?: Record<string, unknown>; content?: unknown }) =>
    Object.keys(node?.styles ?? {}).some((key) => !["bold", "italic", "strike", "code"].includes(key)) || richInline(node?.content));
}

// 表を表 1 つへ置き換える時は、Markdown で表せない見出しの行・列の指定と列幅を引き継ぐ（Markdown は 1 行目を必ず見出しとして書く）。
// 列幅は列数が同じ時だけ。見出しの数は新しい表の行数・列数を超えないようにする。
function carryTableLayout(from: unknown, to: unknown) {
  type Table = { type?: unknown; columnWidths?: unknown[]; headerRows?: unknown; headerCols?: unknown; rows?: { cells?: unknown[] }[] };
  const [source, target] = [from as Table | null, to as Table | null];
  if (source?.type !== "tableContent" || target?.type !== "tableContent" || !Array.isArray(target.rows)) return;
  const columns = target.rows[0]?.cells?.length ?? 0;
  const carry = (key: "headerRows" | "headerCols", limit: number) => {
    const value = Number.isSafeInteger(source[key]) ? Math.min(Math.max(Number(source[key]), 0), limit) : 0;
    if (value > 0) target[key] = value;
    else delete target[key];
  };
  carry("headerRows", target.rows.length);
  carry("headerCols", columns);
  if (Array.isArray(source.columnWidths) && source.columnWidths.length === columns) target.columnWidths = [...source.columnWidths];
}

// 置き換えで捨てられる範囲（ブロック本人と子孫）に、Markdown で表せない書式があるか。
function losesFormatting(target: NoteBlock, carried: boolean): boolean {
  const walk = (block: NoteBlock, isTarget: boolean): boolean =>
    richInline(block.content) || (richBlockProps(block) && !(isTarget && carried))
    || (Array.isArray(block.children) && (block.children as NoteBlock[]).some((child) => walk(child, false)));
  return walk(target, true);
}

// codeBlock / mathBlock への変換で、リンク・書式・色・配置・数式・メンションのいずれかが失われるか。
function conversionDropsFormatting(source: TreeNode, targetType: "codeBlock" | "mathBlock"): boolean {
  if (targetType === "codeBlock" && richBlockProps(source)) return true;
  if (targetType === "mathBlock" && source.props.textAlignment !== undefined && source.props.textAlignment !== "left") return true;
  if (!Array.isArray(source.content)) return false;
  return source.content.some((raw) => {
    if (!raw || typeof raw !== "object") return false;
    const node = raw as { type?: unknown; styles?: Record<string, unknown> };
    if (node.type === "link" || node.type === "mention" || node.type === "mathInline") return true;
    return Object.keys(node.styles ?? {}).length > 0;
  });
}

// 置き換え・削除される範囲（ブロック本人と子孫）に、アップロード済みの画像・ファイルがあるか。
function containsMedia(block: NoteBlock): boolean {
  return block.type === "image" || block.type === "file" || (Array.isArray(block.children) && (block.children as NoteBlock[]).some(containsMedia));
}

export type PageEditChange = ProposalChange;

// 新規ページの本文（Markdown）をブロックにする。空なら空のページ。
export function parseNewPageMarkdown(value: unknown): NoteBlock[] {
  if (value === null || value === undefined || value === "") return [];
  if (typeof value !== "string") throw new PageEditError("markdown must be a string or null.");
  if (value.length > MAX_TOTAL_MARKDOWN_CHARS) throw new PageEditError(`markdown is longer than ${MAX_TOTAL_MARKDOWN_CHARS} characters; create the note with the first part and add the rest with propose_note_edit.`);
  return markdownToBlocks(value) as NoteBlock[];
}

// ---- パースと検証 ----

type ParsedProps = {
  level?: 1 | 2 | 3;
  isToggleable?: boolean;
  checked?: boolean;
  start?: number;
  emoji?: string;
  language?: string;
  latex?: string;
  caption?: string;
  name?: string;
  showPreview?: boolean;
  previewWidth?: number | null; // null = clear prop
  pageId?: string;
  frameId?: string;
  headerRows?: number;
  headerCols?: number;
};

type ParsedEdit = {
  index: number;
  where: string;
  op: NoteEditOp;
  block: number;
  blocks: number[] | null;
  markdown: string | null;
  target: number | null;
  position: NotePosition | null;
  action: string | null;
  blockType: NoteConvertibleType | null;
  textColor: NoteColorName | null;
  backgroundColor: NoteColorName | null;
  textAlignment: NoteAlignment | null;
  match: string | null;
  occurrence: number | null;
  addStyles: NoteInlineStyle[];
  removeStyles: NoteInlineStyle[];
  link: string | null;
  props: ParsedProps;
  hasProps: boolean;
  row: number | null;
  col: number | null;
  endRow: number | null;
  endCol: number | null;
  items: string[] | null;
  widths: number[] | null;
};

function isUnset(value: unknown): boolean {
  return value === null || value === undefined;
}

function optionalInt(value: unknown, name: string, where: string): number | null {
  if (isUnset(value)) return null;
  if (typeof value !== "number" || !Number.isInteger(value)) throw new PageEditError(`${where}.${name} must be an integer or null.`);
  return value;
}

function optionalString(value: unknown, name: string, where: string): string | null {
  if (isUnset(value)) return null;
  if (typeof value !== "string") throw new PageEditError(`${where}.${name} must be a string or null.`);
  return value;
}

function optionalChoice<T extends string>(value: unknown, set: ReadonlySet<string>, choices: readonly T[], name: string, where: string): T | null {
  if (isUnset(value)) return null;
  if (typeof value !== "string" || !set.has(value)) throw new PageEditError(`${where}.${name} must be one of ${choices.join(", ")}.`);
  return value as T;
}

function parseBoolString(raw: unknown, key: string, where: string): boolean {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
  }
  throw new PageEditError(`${where}.props[${key}] must be "true" or "false".`);
}

function parseIntString(raw: unknown, key: string, where: string): number {
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return raw;
  if (typeof raw === "string" && /^-?\d+$/.test(raw.trim())) {
    const n = Number(raw.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  throw new PageEditError(`${where}.props[${key}] must be an integer.`);
}

function parsePropsList(raw: unknown, where: string): { props: ParsedProps; hasProps: boolean } {
  if (isUnset(raw)) return { props: {}, hasProps: false };
  if (!Array.isArray(raw)) throw new PageEditError(`${where}.props must be an array of { key, value } entries or null.`);
  const props: ParsedProps = {};
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new PageEditError(`${where}.props[${i}] must be an object with key and value.`);
    }
    const { key, value } = entry as { key?: unknown; value?: unknown };
    if (typeof key !== "string" || !PROP_KEY_SET.has(key)) {
      throw new PageEditError(`${where}.props[${i}].key must be one of ${NOTE_PROP_KEYS.join(", ")}.`);
    }
    if (seen.has(key)) throw new PageEditError(`${where}.props specifies duplicate key "${key}".`);
    seen.add(key);

    const propKey = key as NotePropKey;
    switch (propKey) {
      case "level": {
        const level = parseIntString(value, key, where);
        if (level !== 1 && level !== 2 && level !== 3) throw new PageEditError(`${where}.props[level] must be 1, 2, or 3.`);
        props.level = level;
        break;
      }
      case "isToggleable":
        props.isToggleable = parseBoolString(value, key, where);
        break;
      case "checked":
        props.checked = parseBoolString(value, key, where);
        break;
      case "showPreview":
        props.showPreview = parseBoolString(value, key, where);
        break;
      case "start": {
        const start = parseIntString(value, key, where);
        if (start < 1) throw new PageEditError(`${where}.props[start] must be a positive integer (>= 1).`);
        props.start = start;
        break;
      }
      case "emoji": {
        if (typeof value !== "string" || !isEmojiIcon(value.trim())) {
          throw new PageEditError(`${where}.props[emoji] must be a single emoji.`);
        }
        props.emoji = value.trim();
        break;
      }
      case "language": {
        if (typeof value !== "string" || value.length > 80 || value.includes("\u0000")) {
          throw new PageEditError(`${where}.props[language] must be a string of at most 80 characters.`);
        }
        props.language = value.trim();
        break;
      }
      case "latex": {
        if (typeof value !== "string" || value.length > MAX_MATH_LATEX || value.includes("\u0000")) {
          throw new PageEditError(`${where}.props[latex] must be a string of at most ${MAX_MATH_LATEX} characters without NUL bytes.`);
        }
        props.latex = value;
        break;
      }
      case "caption":
      case "name": {
        const limit = NOTE_MEDIA_TEXT_LIMITS[propKey];
        if (typeof value !== "string" || value.length > limit || /[\u0000-\u001f\u007f]/.test(value)) {
          throw new PageEditError(`${where}.props[${propKey}] must be a string of at most ${limit} characters without control characters.`);
        }
        props[propKey] = value;
        break;
      }
      case "previewWidth": {
        if (value === "" || value === 0 || (typeof value === "string" && (value.trim() === "" || value.trim() === "0" || value.trim().toLowerCase() === "auto"))) {
          props.previewWidth = null;
          break;
        }
        const width = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value.trim()) : Number.NaN;
        if (!Number.isFinite(width) || width < 16 || width > 4000) {
          throw new PageEditError(`${where}.props[previewWidth] must be a number between 16 and 4000 (or "" / "0" for auto).`);
        }
        props.previewWidth = width;
        break;
      }
      case "pageId": {
        if (typeof value !== "string" || !validWhiteboardEmbedPageId(value.trim())) {
          throw new PageEditError(`${where}.props[pageId] must be a valid whiteboard page ID or "".`);
        }
        props.pageId = value.trim();
        break;
      }
      case "frameId": {
        if (typeof value !== "string" || !validWhiteboardEmbedFrameId(value.trim())) {
          throw new PageEditError(`${where}.props[frameId] must be a valid frame ID or "".`);
        }
        props.frameId = value.trim();
        break;
      }
      case "headerRows":
      case "headerCols": {
        const n = parseIntString(value, key, where);
        if (n < 0) throw new PageEditError(`${where}.props[${propKey}] must be a non-negative integer.`);
        props[propKey] = n;
        break;
      }
    }
  }
  return { props, hasProps: seen.size > 0 };
}

function parseStyleArray(raw: unknown, name: string, where: string): NoteInlineStyle[] {
  if (isUnset(raw)) return [];
  if (!Array.isArray(raw)) throw new PageEditError(`${where}.${name} must be an array of inline styles or null.`);
  const out: NoteInlineStyle[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !STYLE_SET.has(item)) {
      throw new PageEditError(`${where}.${name} must contain only ${NOTE_INLINE_STYLES.join(", ")}.`);
    }
    if (!out.includes(item as NoteInlineStyle)) out.push(item as NoteInlineStyle);
  }
  return out;
}

function parseBlockList(raw: unknown, primary: number, count: number, where: string): number[] | null {
  if (isUnset(raw)) return null;
  if (!Array.isArray(raw) || !raw.length) throw new PageEditError(`${where}.blocks must be a non-empty array of block numbers or null.`);
  const seen = new Set<number>();
  const list: number[] = [];
  for (const entry of raw) {
    if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1 || entry > count) {
      throw new PageEditError(`${where}.blocks must contain block numbers from read_note (1-${count}).`);
    }
    if (seen.has(entry)) throw new PageEditError(`${where}.blocks contains duplicate block number ${entry}.`);
    seen.add(entry);
    list.push(entry);
  }
  if (primary !== 0 && !seen.has(primary)) {
    throw new PageEditError(`${where}.block (${primary}) must be 0 or included in ${where}.blocks.`);
  }
  return list;
}

const MULTI_BLOCK_OPS = new Set<NoteEditOp>([
  "delete",
  "update_block",
  "convert",
  "edit_inline",
  "move",
  "duplicate",
  "indent",
  "outdent",
]);

function checkBlockNumber(block: unknown, count: number, allowZero: boolean, where: string): number {
  if (count === 0 && !allowZero) {
    throw new PageEditError(`${where}.block: this note has no blocks yet; use insert_after or columns (action: create) with block 0.`);
  }
  const min = allowZero ? 0 : 1;
  if (typeof block !== "number" || !Number.isInteger(block) || block < min || block > count) {
    throw new PageEditError(
      `${where}.block must be a block number from read_note (1-${count}${allowZero ? ", or 0 for the start" : ""}).`,
    );
  }
  return block;
}

function parseEdits(value: unknown, count: number): ParsedEdit[] {
  if (!Array.isArray(value)) throw new PageEditError("edits must be an array.");
  if (value.length > MAX_EDITS) throw new PageEditError(`At most ${MAX_EDITS} edits per call; split the work.`);
  let totalMarkdown = 0;

  return withOpIndex((at) => value.map((entry, index) => {
    at.opIndex = index;
    const edit = entry && typeof entry === "object" && !Array.isArray(entry) ? entry as Record<string, unknown> : {};
    const where = `edits[${index}]`;
    const op = NOTE_EDIT_OPS.find((name) => name === edit.op);
    if (!op) throw new PageEditError(`${where}.op must be one of ${NOTE_EDIT_OPS.join(", ")}.`);

    const rawBlocks = edit.blocks;
    if (!isUnset(rawBlocks) && !MULTI_BLOCK_OPS.has(op)) {
      throw new PageEditError(`${where}.blocks is not supported for ${op}.`);
    }

    const action = optionalString(edit.action, "action", where);
    const allowsZeroBlock =
      op === "insert_after"
      || (op === "columns" && action === "create")
      || (MULTI_BLOCK_OPS.has(op) && !isUnset(rawBlocks));

    const block = checkBlockNumber(edit.block, count, allowsZeroBlock, where);
    const blocks = parseBlockList(rawBlocks, block, count, where);

    const markdown = optionalString(edit.markdown, "markdown", where);
    const target = optionalInt(edit.target, "target", where);
    const position = optionalChoice(edit.position, POSITION_SET, NOTE_POSITIONS, "position", where);
    const blockType = optionalChoice(edit.blockType, CONVERTIBLE_SET, NOTE_CONVERTIBLE_TYPES, "blockType", where);
    const textColor = optionalChoice(edit.textColor, COLOR_SET, NOTE_COLOR_NAMES, "textColor", where);
    const backgroundColor = optionalChoice(edit.backgroundColor, COLOR_SET, NOTE_COLOR_NAMES, "backgroundColor", where);
    const textAlignment = optionalChoice(edit.textAlignment, ALIGN_SET, NOTE_ALIGNMENTS, "textAlignment", where);
    const match = optionalString(edit.match, "match", where);
    const occurrence = optionalInt(edit.occurrence, "occurrence", where);
    const addStyles = parseStyleArray(edit.addStyles, "addStyles", where);
    const removeStyles = parseStyleArray(edit.removeStyles, "removeStyles", where);
    const link = optionalString(edit.link, "link", where);
    const { props, hasProps } = parsePropsList(edit.props, where);
    const row = optionalInt(edit.row, "row", where);
    const col = optionalInt(edit.col, "col", where);
    const endRow = optionalInt(edit.endRow, "endRow", where);
    const endCol = optionalInt(edit.endCol, "endCol", where);

    let items: string[] | null = null;
    if (!isUnset(edit.items)) {
      if (!Array.isArray(edit.items) || !edit.items.every((item) => typeof item === "string")) {
        throw new PageEditError(`${where}.items must be an array of strings or null.`);
      }
      items = edit.items as string[];
    }

    let widths: number[] | null = null;
    if (!isUnset(edit.widths)) {
      if (!Array.isArray(edit.widths) || !edit.widths.every((w) => typeof w === "number" && Number.isFinite(w))) {
        throw new PageEditError(`${where}.widths must be an array of finite numbers or null.`);
      }
      widths = edit.widths as number[];
    }

    // Markdown 長さチェック。
    let editMarkdownLen = 0;
    if (op === "replace" || op === "insert_after" || op === "insert_before" || op === "insert_inside") {
      if (!markdown?.trim()) throw new PageEditError(`${where}.markdown is required for ${op}.`);
      editMarkdownLen += markdown.length;
    } else if (markdown !== null && op !== "delete") {
      editMarkdownLen += markdown.length;
    }
    if (items) {
      for (const item of items) editMarkdownLen += item.length;
    }
    if (editMarkdownLen > MAX_MARKDOWN_CHARS) {
      throw new PageEditError(`${where}.markdown is longer than ${MAX_MARKDOWN_CHARS} characters.`);
    }
    totalMarkdown += editMarkdownLen;
    if (totalMarkdown > MAX_TOTAL_MARKDOWN_CHARS) {
      throw new PageEditError(`The edits contain more than ${MAX_TOTAL_MARKDOWN_CHARS} characters of markdown in total; split the work into several proposals.`);
    }

    // 操作ごとの必須パラメータ検証。
    if (markdown !== null && (op === "update_block" || op === "convert" || op === "move" || op === "duplicate" || op === "indent" || op === "outdent" || op === "columns")) {
      throw new PageEditError(`${where}.markdown is not used by ${op}; pass null (use replace or edit_inline to change text).`);
    }
    if (op === "edit_table" && markdown !== null && action !== "set_cell" && action !== "merge_cells") {
      throw new PageEditError(`${where}.markdown is not used by edit_table action "${action ?? ""}"; pass null.`);
    }
    if (op === "insert_inside" && position !== null && position !== "inside" && position !== "inside_start") {
      throw new PageEditError(`${where}.position for insert_inside must be "inside", "inside_start", or null.`);
    }
    if (op === "update_block") {
      if (props.headerRows !== undefined || props.headerCols !== undefined) {
        throw new PageEditError(`${where}: headerRows/headerCols belong on edit_table (action: "set_table"), not update_block.`);
      }
      if (textColor === null && backgroundColor === null && textAlignment === null && !hasProps) {
        throw new PageEditError(`${where} (update_block) requires at least one of textColor, backgroundColor, textAlignment, or props.`);
      }
    }
    if (op === "convert") {
      if (!blockType) throw new PageEditError(`${where}.blockType is required for convert.`);
      if (props.headerRows !== undefined || props.headerCols !== undefined) {
        throw new PageEditError(`${where}: headerRows/headerCols are not valid for convert.`);
      }
    }
    if (op === "edit_inline") {
      if ((row !== null) !== (col !== null)) {
        throw new PageEditError(`${where} (edit_inline) requires both row and col when targeting a table cell.`);
      }
      if (row !== null && blocks !== null && blocks.length > 1) {
        throw new PageEditError(`${where} (edit_inline) with row/col can only target one table block.`);
      }
      validateInlineEditSpec({ match, occurrence, addStyles, removeStyles, textColor, backgroundColor, link, markdown }, where);
    }
    if (op === "move") {
      if (target === null) throw new PageEditError(`${where}.target is required for move.`);
      if (!position) throw new PageEditError(`${where}.position is required for move (${NOTE_POSITIONS.join(", ")}).`);
      if (target < 0 || target > count || (target === 0 && position !== "after")) {
        throw new PageEditError(`${where}.target must be a block number from read_note (1-${count}${position === "after" ? ", or 0 for the start" : ""}).`);
      }
    }
    if (op === "duplicate") {
      if (target !== null) {
        const effectivePos = position ?? "after";
        if (target < 0 || target > count || (target === 0 && effectivePos !== "after")) {
          throw new PageEditError(`${where}.target must be a block number from read_note (1-${count}${effectivePos === "after" ? ", or 0 for the start" : ""}).`);
        }
      } else if (position !== null) {
        throw new PageEditError(`${where}.position requires target for duplicate.`);
      }
    }
    if (op === "columns") {
      if (!action || !COLUMN_ACTION_SET.has(action)) {
        throw new PageEditError(`${where}.action for columns must be one of ${NOTE_COLUMN_ACTIONS.join(", ")}.`);
      }
      if (action === "create") {
        if (!items || items.length < 2 || items.length > MAX_COLUMNS) {
          throw new PageEditError(`${where}.items for columns create must contain 2 to ${MAX_COLUMNS} column Markdown strings.`);
        }
        if (widths !== null && widths.length !== items.length) {
          throw new PageEditError(`${where}.widths must have ${items.length} entries to match items.`);
        }
        if (widths !== null && widths.some((w) => !validColumnWidth(w))) {
          throw new PageEditError(`${where}.widths entries must be between ${MIN_COLUMN_WIDTH} and ${MAX_COLUMN_WIDTH}.`);
        }
        if (position !== null && position !== "after" && position !== "before" && position !== "inside" && position !== "inside_start") {
          throw new PageEditError(`${where}.position for columns create must be before, after, inside, inside_start, or null.`);
        }
        if (block === 0 && position !== null && position !== "after") {
          throw new PageEditError(`${where}.block 0 only supports position "after" (or null) for columns create.`);
        }
      } else if (action === "resize") {
        if (!widths || widths.length < 2) {
          throw new PageEditError(`${where}.widths for columns resize must contain one width per column (${MIN_COLUMN_WIDTH}–${MAX_COLUMN_WIDTH}).`);
        }
        if (widths.some((w) => !validColumnWidth(w))) {
          throw new PageEditError(`${where}.widths entries must be between ${MIN_COLUMN_WIDTH} and ${MAX_COLUMN_WIDTH}.`);
        }
      }
    }
    if (op === "edit_table") {
      if (!action || !TABLE_ACTION_SET.has(action)) {
        throw new PageEditError(`${where}.action for edit_table must be one of ${NOTE_TABLE_ACTIONS.join(", ")}.`);
      }
      const badTableProps = Object.keys(props).filter((key) => key !== "headerRows" && key !== "headerCols");
      if (badTableProps.length) {
        throw new PageEditError(`${where}.props[${badTableProps[0]}] is not valid for edit_table (use headerRows/headerCols with action "set_table").`);
      }
      if (action !== "set_table" && (props.headerRows !== undefined || props.headerCols !== undefined)) {
        throw new PageEditError(`${where}: headerRows/headerCols require edit_table action "set_table".`);
      }
    }

    return {
      index,
      where,
      op,
      block,
      blocks,
      markdown: op === "delete" ? null : markdown,
      target,
      position,
      action,
      blockType,
      textColor,
      backgroundColor,
      textAlignment,
      match,
      occurrence,
      addStyles,
      removeStyles,
      link,
      props,
      hasProps,
      row,
      col,
      endRow,
      endCol,
      items,
      widths,
    };
  }));
}

// ---- ツリー操作ヘルパー ----

function cloneTree(blocks: NoteBlock[]): TreeNode[] {
  return structuredClone(blocks).map((raw) => normalizeNode(raw));
}

function normalizeNode(raw: NoteBlock): TreeNode {
  const node = raw as TreeNode;
  node.id = typeof node.id === "string" && node.id ? node.id : crypto.randomUUID();
  node.type = typeof node.type === "string" ? node.type : "paragraph";
  node.props = node.props && typeof node.props === "object" && !Array.isArray(node.props) ? node.props : {};
  node.children = Array.isArray(node.children) ? (node.children as NoteBlock[]).map(normalizeNode) : [];
  return node;
}

function makeTombstone(originalId: string): TreeNode {
  return {
    id: `${TOMBSTONE_TYPE}:${originalId}`,
    type: TOMBSTONE_TYPE,
    props: {},
    children: [],
    __tombstoneFor: originalId,
  };
}

type NodeLocation = {
  list: TreeNode[];
  index: number;
  node: TreeNode;
  parent: TreeNode | null;
  depth: number;
  columnListLoc: { list: TreeNode[]; index: number; node: TreeNode; parent: TreeNode | null; depth: number } | null;
  columnLoc: { list: TreeNode[]; index: number; node: TreeNode } | null;
};

function findLocation(
  roots: TreeNode[],
  id: string,
  allowTombstone = false,
): NodeLocation | null {
  const search = (
    list: TreeNode[],
    parent: TreeNode | null,
    depth: number,
    columnListLoc: NodeLocation["columnListLoc"],
    columnLoc: NodeLocation["columnLoc"],
  ): NodeLocation | null => {
    for (let index = 0; index < list.length; index += 1) {
      const node = list[index];
      const matchesLive = node.type !== TOMBSTONE_TYPE && node.id === id;
      const matchesTombstone = allowTombstone && node.type === TOMBSTONE_TYPE && node.__tombstoneFor === id;
      if (matchesLive || matchesTombstone) {
        return { list, index, node, parent, depth, columnListLoc, columnLoc };
      }
      if (!node.children.length) continue;
      const nextDepth = isColumnContainer(node) ? depth : depth + 1;
      const nextColList = node.type === COLUMN_LIST
        ? { list, index, node, parent, depth }
        : columnListLoc;
      const nextCol = node.type === COLUMN
        ? { list, index, node }
        : columnLoc;
      const found = search(node.children, node, nextDepth, nextColList, nextCol);
      if (found) return found;
    }
    return null;
  };
  return search(roots, null, 0, null, null);
}

function maxDepthFrom(node: TreeNode, depth: number): number {
  let max = depth;
  const childDepth = isColumnContainer(node) ? depth : depth + 1;
  for (const child of node.children) {
    if (child.type === TOMBSTONE_TYPE) continue;
    const d = maxDepthFrom(child, childDepth);
    if (d > max) max = d;
  }
  return max;
}

function checkPlacementDepth(nodes: TreeNode[], destDepth: number, where: string): void {
  for (const node of nodes) {
    if (maxDepthFrom(node, destDepth) > MAX_NOTE_BLOCK_DEPTH) {
      throw new PageEditError(`${where}: block nesting cannot exceed ${MAX_NOTE_BLOCK_DEPTH} levels.`);
    }
  }
}

function isDescendantOrSelf(node: TreeNode, id: string): boolean {
  if (node.id === id || node.__tombstoneFor === id) return true;
  return node.children.some((child) => isDescendantOrSelf(child, id));
}

function countAllBlocks(list: TreeNode[]): number {
  let total = 0;
  for (const node of list) {
    if (node.type === TOMBSTONE_TYPE) continue;
    total += 1 + countAllBlocks(node.children);
  }
  return total;
}

// 実行中の空カラム整理（tombstone が残っている段はまだ消さない）。
function normalizeLiveColumns(list: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  for (const node of list) {
    if (node.children.length) node.children = normalizeLiveColumns(node.children);
    if (node.type === COLUMN_LIST) {
      const cols = node.children.filter((child) => child.type === COLUMN && child.children.length > 0);
      if (cols.length === 1) out.push(...cols[0].children);
      else if (cols.length > 1) {
        node.children = cols;
        out.push(node);
      }
      continue;
    }
    out.push(node);
  }
  return out;
}

function stripTombstones(list: TreeNode[]): TreeNode[] {
  const out: TreeNode[] = [];
  for (const node of list) {
    if (node.type === TOMBSTONE_TYPE) continue;
    if (node.children.length) node.children = stripTombstones(node.children);
    out.push(node);
  }
  return out;
}

function selectRootIds(roots: TreeNode[], ids: string[], documentOrder = false): string[] {
  const nodes = ids.map((id) => findLocation(roots, id)?.node).filter((n): n is TreeNode => Boolean(n));
  if (nodes.length !== ids.length) throw new PageEditError("A selected block is no longer available.");
  const filtered = selectedRootBlocks(nodes).map(node => node.id);
  if (!documentOrder) return filtered;
  const wanted = new Set(filtered);
  const ordered: string[] = [];
  const visit = (list: TreeNode[]) => {
    for (const node of list) {
      if (node.type === TOMBSTONE_TYPE) continue;
      if (wanted.has(node.id)) ordered.push(node.id);
      visit(node.children);
    }
  };
  visit(roots);
  return ordered;
}

// ---- 属性・変換ヘルパー ----

function formatChangedProps(props: Record<string, unknown>, keys: readonly string[], t: Translate): string {
  const parts = keys.map(key => propertyText(key, props[key], t)).filter(Boolean);
  return parts.length ? `(${parts.join(", ")})` : "";
}

const NON_MARKDOWN_BLOCK_PROPS = new Set(["textColor", "backgroundColor", "textAlignment", "showPreview", "previewWidth"]);

function effectiveBlockProp(type: string, props: Record<string, unknown>, key: string): unknown {
  const val = props[key];
  if (val !== undefined) return val;
  if (key === "textColor") return "default";
  if (key === "backgroundColor") return type === "callout" ? "gray" : "default";
  if (key === "textAlignment") return "left";
  if (key === "isToggleable" || key === "checked") return false;
  if (key === "showPreview") return true;
  if (key === "start") return 1;
  if (key === "emoji") return DEFAULT_CALLOUT_EMOJI;
  if (key === "language") return "text";
  if (key === "caption" || key === "name" || key === "pageId" || key === "frameId" || key === "latex") return "";
  return undefined;
}

function blockPreviewLine(node: TreeNode): string {
  const md = blocksToMarkdown([{ ...node, children: [] }]);
  if (md) return md;
  if (node.type === "whiteboard") return "[Whiteboard]";
  if (node.type === "mathBlock") return "$$";
  return `(${node.type})`;
}

function applyBlockPropUpdates(
  block: TreeNode,
  edit: ParsedEdit,
  blockNumber: number,
  targetType = block.type,
): { changedNonMarkdownKeys: string[]; changedAny: boolean } {
  const allowed = BLOCK_ALLOWED_PROPS[targetType];
  if (!allowed) throw new PageEditError(`${edit.where}: block ${blockNumber} (${targetType}) does not support property updates.`);

  const checkAllowed = (key: string) => {
    if (!allowed.has(key)) {
      throw new PageEditError(`${edit.where}: property "${key}" is not supported on ${targetType} block ${blockNumber}.`);
    }
  };

  const changedNonMarkdownKeys: string[] = [];
  const nextProps: Record<string, unknown> = { ...block.props };
  let changedAny = false;

  const setProp = (key: string, nextVal: unknown) => {
    checkAllowed(key);
    const prevEffective = effectiveBlockProp(targetType, nextProps, key);
    const nextEffective = nextVal === undefined ? effectiveBlockProp(targetType, {}, key) : nextVal;
    if (prevEffective === nextEffective) return;
    changedAny = true;
    if (nextVal === undefined) delete nextProps[key];
    else nextProps[key] = nextVal;
    if (NON_MARKDOWN_BLOCK_PROPS.has(key)) changedNonMarkdownKeys.push(key);
  };

  if (edit.textColor !== null) setProp("textColor", edit.textColor);
  if (edit.backgroundColor !== null) setProp("backgroundColor", edit.backgroundColor);
  if (edit.textAlignment !== null) setProp("textAlignment", edit.textAlignment);

  for (const [key, value] of Object.entries(edit.props)) {
    if (value === undefined) continue;
    setProp(key, key === "previewWidth" && value === null ? undefined : value);
  }

  if (targetType === "whiteboard") {
    const pageId = typeof nextProps.pageId === "string" ? nextProps.pageId : "";
    const frameId = typeof nextProps.frameId === "string" ? nextProps.frameId : "";
    if (frameId && !pageId) {
      throw new PageEditError(`${edit.where}: whiteboard block ${blockNumber} cannot have frameId without a non-empty pageId.`);
    }
  }

  block.props = nextProps;
  return { changedNonMarkdownKeys: [...new Set(changedNonMarkdownKeys)], changedAny };
}

function convertBlockNode(block: TreeNode, edit: ParsedEdit, blockNumber: number): { changedNonMarkdownKeys: string[]; dropsFormatting: boolean } {
  const targetType = edit.blockType!;
  if (!canConvertBlock(block)) {
    throw new PageEditError(`${edit.where}: block ${blockNumber} (${block.type}) cannot be converted to ${targetType}.`);
  }

  const prevType = block.type;
  const prevProps = { ...block.props };
  const allowed = BLOCK_ALLOWED_PROPS[targetType];
  const carried: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(prevProps)) {
    if (allowed.has(key)) carried[key] = value;
  }

  // エディターの convertBlocks と同じく、コールアウトの既定の灰色と通常の無色を対応させる。
  const prevBg = typeof prevProps.backgroundColor === "string" ? prevProps.backgroundColor : undefined;
  const autoRecolored: string[] = [];
  if (prevType !== targetType && edit.backgroundColor === null) {
    if (targetType === "callout" && (prevBg === undefined || prevBg === "default")) {
      carried.backgroundColor = "gray";
      autoRecolored.push("backgroundColor");
    } else if (prevType === "callout" && prevBg === "gray" && allowed.has("backgroundColor")) {
      carried.backgroundColor = "default";
      autoRecolored.push("backgroundColor");
    }
  }

  // 変換先の種類に固有の既定値を補う。
  if (targetType === "heading") {
    if (carried.level !== 1 && carried.level !== 2 && carried.level !== 3) carried.level = 1;
    if (typeof carried.isToggleable !== "boolean") carried.isToggleable = false;
  } else if (targetType === "callout") {
    if (typeof carried.emoji !== "string" || !isEmojiIcon(carried.emoji)) carried.emoji = DEFAULT_CALLOUT_EMOJI;
  } else if (targetType === "checkListItem") {
    if (typeof carried.checked !== "boolean") carried.checked = false;
  } else if (targetType === "codeBlock") {
    if (typeof carried.language !== "string") carried.language = "text";
  }

  let dropsFormatting = false;
  if (targetType === "codeBlock") {
    if (prevType !== "codeBlock") {
      dropsFormatting = conversionDropsFormatting(block, "codeBlock");
      const plain = prevType === "mathBlock" ? String(prevProps.latex ?? "") : codeBlockText(block);
      block.content = plain ? [{ type: "text", text: plain, styles: {} }] : [];
    }
  } else if (targetType === "mathBlock") {
    if (prevType !== "mathBlock") {
      dropsFormatting = conversionDropsFormatting(block, "mathBlock");
      const latex = edit.props.latex ?? codeBlockText(block);
      if (latex.length > MAX_MATH_LATEX || latex.includes("\u0000")) {
        throw new PageEditError(`${edit.where}: converted LaTeX for block ${blockNumber} exceeds ${MAX_MATH_LATEX} characters or contains NUL bytes.`);
      }
      carried.latex = latex;
      delete block.content;
    }
  } else if (prevType === "mathBlock") {
    block.content = mathTextContent(String(prevProps.latex ?? ""));
  } else if (prevType === "codeBlock") {
    const plain = codeBlockText(block);
    block.content = plain ? [{ type: "text", text: plain, styles: {} }] : [];
  } else {
    block.content = normalizeInlineNodes(block.content);
  }

  block.type = targetType;
  block.props = carried;
  const { changedNonMarkdownKeys } = applyBlockPropUpdates(block, edit, blockNumber, targetType);
  return {
    changedNonMarkdownKeys: [...new Set([...autoRecolored, ...changedNonMarkdownKeys])],
    dropsFormatting,
  };
}

// ブロックを配置先へ挿入する共通処理（move / duplicate / columns create で共用）。
function insertAtTarget(
  roots: TreeNode[],
  nodesToInsert: TreeNode[],
  targetId: string | null,
  position: NotePosition,
  where: string,
  targetBlockNumber: number,
): TreeNode[] {
  if (targetId === null) {
    // block 0 + after = ノートの先頭。
    checkPlacementDepth(nodesToInsert, 0, where);
    return [...nodesToInsert, ...roots];
  }

  const loc = findLocation(roots, targetId, position === "before" || position === "after");
  if (!loc) throw new PageEditError(`${where}: target block ${targetBlockNumber} could not be found.`);

  if (position === "before" || position === "after") {
    if (loc.parent?.type === COLUMN && nodesToInsert.some((n) => n.type === COLUMN_LIST)) {
      throw new PageEditError(`${where}: cannot place a column layout inside an existing column.`);
    }
    checkPlacementDepth(nodesToInsert, loc.depth, where);
    const insertIdx = position === "before" ? loc.index : loc.index + 1;
    loc.list.splice(insertIdx, 0, ...nodesToInsert);
    return roots;
  }

  if (position === "inside" || position === "inside_start") {
    if (loc.node.type === TOMBSTONE_TYPE) {
      throw new PageEditError(`${where}: cannot place blocks inside block ${targetBlockNumber} because it was replaced or deleted.`);
    }
    if (loc.node.type === "table") {
      throw new PageEditError(`${where}: cannot place child blocks inside table block ${targetBlockNumber}.`);
    }
    checkPlacementDepth(nodesToInsert, loc.depth + 1, where);
    if (position === "inside_start") loc.node.children.unshift(...nodesToInsert);
    else loc.node.children.push(...nodesToInsert);
    return roots;
  }

  // beside_left / beside_right（段組み作成・段の追加）。
  if (loc.node.type === TOMBSTONE_TYPE) {
    throw new PageEditError(`${where}: cannot place blocks beside block ${targetBlockNumber} because it was replaced or deleted.`);
  }
  if (nodesToInsert.some((n) => n.type === COLUMN_LIST)) {
    throw new PageEditError(`${where}: cannot place a column layout inside a column.`);
  }

  if (loc.columnListLoc && loc.columnLoc) {
    // すでに段組みの中にあるブロック：その段の左右に新しい段を足す（最大 5 段）。
    if (loc.parent !== loc.columnLoc.node) {
      throw new PageEditError(`${where}: block ${targetBlockNumber} is nested inside a column; target the top-level block in that column to add a column beside it.`);
    }
    const columnList = loc.columnListLoc.node;
    if (columnList.children.length >= MAX_COLUMNS) {
      throw new PageEditError(`${where}: a column layout can have at most ${MAX_COLUMNS} columns.`);
    }
    checkPlacementDepth(nodesToInsert, loc.columnListLoc.depth, where);
    const newCol: TreeNode = { id: crypto.randomUUID(), type: COLUMN, props: { width: 1 }, children: nodesToInsert };
    const colIdx = position === "beside_left" ? loc.columnLoc.index : loc.columnLoc.index + 1;
    columnList.children.splice(colIdx, 0, newCol);
    return roots;
  }

  // 通常ブロックの左右へ置く：2 段の columnList で包む。
  checkPlacementDepth(nodesToInsert, loc.depth, where);
  const existingCol: TreeNode = { id: crypto.randomUUID(), type: COLUMN, props: { width: 1 }, children: [loc.node] };
  const addedCol: TreeNode = { id: crypto.randomUUID(), type: COLUMN, props: { width: 1 }, children: nodesToInsert };
  const columnList: TreeNode = {
    id: crypto.randomUUID(),
    type: COLUMN_LIST,
    props: {},
    children: position === "beside_left" ? [addedCol, existingCol] : [existingCol, addedCol],
  };
  loc.list.splice(loc.index, 1, columnList);
  return roots;
}

// ブロック一覧を、read_note 時点のブロック番号と衝突検査つきで編集する。
export function applyPageEdits(blocks: NoteBlock[], rawEdits: unknown, t: Translate = english): {
  blocks: NoteBlock[]; changes: PageEditChange[]; focusIds: string[]; formattingLossIds?: string[];
} {
  const flat = flattenBlocks(blocks);
  const edits = parseEdits(rawEdits, flat.length);
  const idOf = (number: number) => String(flat[number - 1].id);

  // 元の親子関係（段組みの入れ物は素通りして、本文ブロック同士の親子関係を調べる）。
  const parentOf = new Map<string, string>();
  const walkParents = (list: unknown, parent?: string) => {
    if (!Array.isArray(list)) return;
    for (const block of list as NoteBlock[]) {
      const id = String(block.id);
      if (isColumnContainer(block)) {
        walkParents(block.children, parent);
        continue;
      }
      if (parent) parentOf.set(id, parent);
      walkParents(block.children, id);
    }
  };
  walkParents(blocks);

  // 破壊的操作（replace / delete）同士・子孫への衝突を事前に検出し、既存のエラー規約を保つ。
  const removed = new Set<string>();
  const replaced = new Set<string>();
  withOpIndex((at) => {
    for (const edit of edits) {
      at.opIndex = edit.index;
      if (edit.op !== "replace" && edit.op !== "delete") continue;
      const targets = edit.blocks ?? [edit.block];
      for (const blockNum of targets) {
        const id = idOf(blockNum);
        if (removed.has(id)) throw new PageEditError(`Block ${blockNum} is edited more than once.`);
        removed.add(id);
        if (edit.op === "replace") replaced.add(id);
      }
    }

    const checkNoRemovedAncestor = (blockNum: number) => {
      if (blockNum === 0) return;
      for (let ancestor = parentOf.get(idOf(blockNum)); ancestor; ancestor = parentOf.get(ancestor)) {
        if (removed.has(ancestor)) {
          throw new PageEditError(`Block ${blockNum} is inside a block that is replaced or deleted. Edit the outer block instead.`);
        }
      }
    };

    const checkNotRemoved = (blockNum: number, context: string) => {
      if (blockNum === 0) return;
      if (removed.has(idOf(blockNum))) {
        throw new PageEditError(`${context}: Block ${blockNum} is replaced or deleted in the same call.`);
      }
    };

    for (const edit of edits) {
      at.opIndex = edit.index;
      const targets = edit.blocks ?? (edit.block > 0 ? [edit.block] : []);
      for (const blockNum of targets) checkNoRemovedAncestor(blockNum);

      // replace されたブロックに対する insert_before は置換ブロックの前後が曖昧なため断る（replace の先頭に書ける）。
      if (edit.op === "insert_before" && replaced.has(idOf(edit.block))) {
        throw new PageEditError(`${edit.where}: cannot insert_before block ${edit.block} when it is also replaced; include the new content at the start of the replace markdown.`);
      }
      // A removed block can anchor a sibling insertion, never a new child.
      const createColumns = edit.op === "columns" && edit.action === "create";
      if (edit.op !== "replace" && edit.op !== "delete" && edit.op !== "insert_after" && edit.op !== "insert_before" && !createColumns) {
        for (const blockNum of targets) checkNotRemoved(blockNum, edit.where);
      }
      const target = createColumns ? edit.block : edit.op === "move" || edit.op === "duplicate" ? edit.target : null;
      if (target !== null && target > 0) {
        checkNoRemovedAncestor(target);
        const position = edit.position ?? "after";
        if (position === "before" && replaced.has(idOf(target))) {
          throw new PageEditError(`${edit.where}: cannot place blocks before block ${target} when it is also replaced in the same call.`);
        }
        if (position !== "before" && position !== "after") {
          checkNotRemoved(target, edit.where);
        }
      }
    }
  });

  // 作業ツリー（入力は変更しない）。
  let tree = cloneTree(blocks);
  const changes: PageEditChange[] = [];
  const formattingLossIds = new Set<string>();
  const recordChange = (change: PageEditChange) => changes.push(compactNoteChange(change));
  const afterCursor = new Map<string, string>();
  let headCursor: string | null = null;
  const insideStartCursor = new Map<string, string>();

  withOpIndex((at) => {
    for (const edit of edits) {
      at.opIndex = edit.index;

      // A sequence of duplicates or bulk replacements can grow far beyond
      // the final document limit before validateNoteContent sees the result.
      if (edit.index && (countAllBlocks(tree) > MAX_NOTE_BLOCKS || JSON.stringify(tree).length > MAX_NOTE_BYTES * 2)) {
        throw new PageEditError("The intermediate note is too large. Reduce the edits or remove unneeded content first.");
      }
      if (edit.op === "replace") {
        const origId = idOf(edit.block);
        const loc = findLocation(tree, origId);
        if (!loc) throw new PageEditError(`${edit.where}: block ${edit.block} is no longer available.`);
        const parsed = markdownToBlocks(edit.markdown!).map(normalizeNode);
        if (!parsed.length) throw new PageEditError(`The markdown for block ${edit.block} produced no blocks.`);
        checkPlacementDepth(parsed, loc.depth, edit.where);

        const target = loc.node;
        let carried = false;
        if (parsed.length === 1 && parsed[0].type === target.type) {
          for (const key of CARRIED_PROPS) {
            if (target.props?.[key] !== undefined) {
              parsed[0].props[key] = target.props[key];
              carried = true;
            }
          }
          carryTableLayout(target.content, parsed[0].content);
        }

        const before = blocksToMarkdown([target]);
        const after = blocksToMarkdown(parsed);
        loc.list.splice(loc.index, 1, ...parsed, makeTombstone(origId));

        const dropsFormatting = losesFormatting(target, carried);
        if (dropsFormatting) formattingLossIds.add(target.id);
        recordChange({
          op: "replace",
          block: edit.block,
          before,
          after,
          ...(dropsFormatting ? { dropsFormatting: true } : {}),
          ...(containsMedia(target) ? { dropsMedia: true as const } : {}),
        });
        continue;
      }

      if (edit.op === "insert_after") {
        const parsed = markdownToBlocks(edit.markdown!).map(normalizeNode);
        if (!parsed.length) throw new PageEditError(`The markdown for block ${edit.block} produced no blocks.`);
        const after = blocksToMarkdown(parsed);

        if (edit.block === 0) {
          checkPlacementDepth(parsed, 0, edit.where);
          if (!headCursor) {
            tree.unshift(...parsed);
          } else {
            const loc = findLocation(tree, headCursor, true);
            if (loc) loc.list.splice(loc.index + 1, 0, ...parsed);
            else tree.unshift(...parsed);
          }
          headCursor = parsed[parsed.length - 1].id;
        } else {
          const origId = idOf(edit.block);
          const loc = findLocation(tree, origId, true);
          if (!loc) throw new PageEditError(`${edit.where}: block ${edit.block} is no longer available.`);
          checkPlacementDepth(parsed, loc.depth, edit.where);
          // Indent, outdent and column wrapping can leave the previous insertion in another list.
          const prev = afterCursor.get(origId);
          const prevIdx = prev ? loc.list.findIndex((node) => node.id === prev) : -1;
          loc.list.splice(Math.max(loc.index, prevIdx) + 1, 0, ...parsed);
          afterCursor.set(origId, parsed[parsed.length - 1].id);
        }

        recordChange({ op: "insert_after", block: edit.block, after });
        continue;
      }

      if (edit.op === "insert_before") {
        const origId = idOf(edit.block);
        const loc = findLocation(tree, origId, true);
        if (!loc) throw new PageEditError(`${edit.where}: block ${edit.block} is no longer available.`);
        const parsed = markdownToBlocks(edit.markdown!).map(normalizeNode);
        if (!parsed.length) throw new PageEditError(`The markdown for block ${edit.block} produced no blocks.`);
        checkPlacementDepth(parsed, loc.depth, edit.where);
        loc.list.splice(loc.index, 0, ...parsed);
        recordChange({ op: "add", block: edit.block, after: blocksToMarkdown(parsed) });
        continue;
      }

      if (edit.op === "insert_inside") {
        const origId = idOf(edit.block);
        const loc = findLocation(tree, origId);
        if (!loc) throw new PageEditError(`${edit.where}: block ${edit.block} is no longer available.`);
        if (loc.node.type === "table") {
          throw new PageEditError(`${edit.where}: table block ${edit.block} cannot have child blocks.`);
        }
        const parsed = markdownToBlocks(edit.markdown!).map(normalizeNode);
        if (!parsed.length) throw new PageEditError(`The markdown for block ${edit.block} produced no blocks.`);
        checkPlacementDepth(parsed, loc.depth + 1, edit.where);

        if (edit.position === "inside_start") {
          const prev = insideStartCursor.get(origId);
          const prevIdx = prev ? loc.node.children.findIndex((child) => child.id === prev) : -1;
          loc.node.children.splice(prevIdx >= 0 ? prevIdx + 1 : 0, 0, ...parsed);
          insideStartCursor.set(origId, parsed[parsed.length - 1].id);
        } else {
          loc.node.children.push(...parsed);
        }
        recordChange({ op: "add", block: edit.block, after: blocksToMarkdown(parsed) });
        continue;
      }

      if (edit.op === "delete") {
        const targetNums = edit.blocks ?? [edit.block];
        const rootIds = selectRootIds(tree, targetNums.map(idOf));
        const deletedNodes: TreeNode[] = [];
        for (const id of rootIds) {
          const loc = findLocation(tree, id);
          if (!loc) continue;
          deletedNodes.push(loc.node);
          loc.list.splice(loc.index, 1, makeTombstone(id));
        }
        if (deletedNodes.length) {
          recordChange({
            op: "delete",
            block: targetNums[0],
            before: blocksToMarkdown(deletedNodes),
            ...(deletedNodes.some(containsMedia) ? { dropsMedia: true as const } : {}),
          });
        }
        continue;
      }

      if (edit.op === "update_block") {
        const targetNums = edit.blocks ?? [edit.block];
        const beforeParts: string[] = [];
        const afterParts: string[] = [];
        let mutated = false;

        for (const num of targetNums) {
          const loc = findLocation(tree, idOf(num));
          if (!loc) throw new PageEditError(`${edit.where}: block ${num} is no longer available.`);
          const beforeClone = structuredClone(loc.node);
          const { changedNonMarkdownKeys, changedAny } = applyBlockPropUpdates(loc.node, edit, num);
          if (changedAny && !sameJson(beforeClone, loc.node)) {
            mutated = true;
            const beforeMd = blockPreviewLine(beforeClone);
            const afterMd = blockPreviewLine(loc.node);
            const beforeTag = formatChangedProps(beforeClone.props, changedNonMarkdownKeys, t);
            const afterTag = formatChangedProps(loc.node.props, changedNonMarkdownKeys, t);
            beforeParts.push(beforeTag ? `${beforeMd} ${beforeTag}`.trim() : beforeMd);
            afterParts.push(afterTag ? `${afterMd} ${afterTag}`.trim() : afterMd);
          }
        }
        if (mutated) {
          recordChange({
            op: "update",
            block: targetNums[0],
            before: beforeParts.join("\n"),
            after: afterParts.join("\n"),
          });
        }
        continue;
      }

      if (edit.op === "convert") {
        const targetNums = edit.blocks ?? [edit.block];
        const beforeParts: string[] = [];
        const afterParts: string[] = [];
        let mutated = false;
        let dropsFormatting = false;

        for (const num of targetNums) {
          const loc = findLocation(tree, idOf(num));
          if (!loc) throw new PageEditError(`${edit.where}: block ${num} is no longer available.`);
          const beforeClone = structuredClone(loc.node);
          const res = convertBlockNode(loc.node, edit, num);
          if (!sameJson(beforeClone, loc.node)) {
            mutated = true;
            if (res.dropsFormatting) {
              dropsFormatting = true;
              formattingLossIds.add(beforeClone.id);
            }
            const beforeMd = blockPreviewLine(beforeClone);
            const afterMd = blockPreviewLine(loc.node);
            const beforeTag = formatChangedProps(beforeClone.props, res.changedNonMarkdownKeys, t);
            const afterTag = formatChangedProps(loc.node.props, res.changedNonMarkdownKeys, t);
            beforeParts.push(beforeTag ? `${beforeMd} ${beforeTag}`.trim() : beforeMd);
            afterParts.push(afterTag ? `${afterMd} ${afterTag}`.trim() : afterMd);
          }
        }
        if (mutated) {
          recordChange({
            op: "update",
            block: targetNums[0],
            before: beforeParts.join("\n"),
            after: afterParts.join("\n"),
            ...(dropsFormatting ? { dropsFormatting: true as const } : {}),
          });
        }
        continue;
      }

      if (edit.op === "edit_inline") {
        const inlineSpec: InlineEditSpec = {
          match: edit.match,
          occurrence: edit.occurrence,
          addStyles: edit.addStyles,
          removeStyles: edit.removeStyles,
          textColor: edit.textColor,
          backgroundColor: edit.backgroundColor,
          link: edit.link,
          markdown: edit.markdown,
        };
        let outputLength = 0;
        const checkContent = (content: unknown) => {
          outputLength += JSON.stringify(content).length;
          if (outputLength > MAX_NOTE_BYTES) throw new PageEditError(`${edit.where}: the edited blocks exceed the note size limit.`);
        };
        const targetNums = edit.blocks ?? [edit.block];
        const beforeParts: string[] = [];
        const afterParts: string[] = [];
        let mutated = false;

        for (const num of targetNums) {
          const loc = findLocation(tree, idOf(num));
          if (!loc) throw new PageEditError(`${edit.where}: block ${num} is no longer available.`);
          const beforeClone = structuredClone(loc.node);

          if (loc.node.type === "table") {
            if (edit.row === null || edit.col === null) {
              throw new PageEditError(`${edit.where}: edit_inline on table block ${num} requires row and col.`);
            }
            const res = applyTableCellInlineEdit(loc.node.content, edit.row, edit.col, inlineSpec, num, edit.where, t);
            checkContent(res.content);
            loc.node.content = res.content;
            if (!sameJson(beforeClone, loc.node)) {
              mutated = true;
              beforeParts.push(blocksToMarkdown([beforeClone]));
              afterParts.push(`${blocksToMarkdown([loc.node])}\n${res.note}`);
            }
            continue;
          }

          if (edit.row !== null || edit.col !== null) {
            throw new PageEditError(`${edit.where}: row and col can only be used when targeting a table block (block ${num} is ${loc.node.type}).`);
          }
          if (!INLINE_EDITABLE_BLOCK_TYPES.has(loc.node.type)) {
            throw new PageEditError(`${edit.where}: block ${num} (${loc.node.type}) does not support inline formatting.`);
          }

          loc.node.content = applyInlineEdit(loc.node.content, inlineSpec, `block ${num}`);
          checkContent(loc.node.content);
          if (!sameJson(beforeClone, loc.node)) {
            mutated = true;
            const beforeMd = blocksToMarkdown([{ ...beforeClone, children: [] }]);
            const afterMd = blocksToMarkdown([{ ...loc.node, children: [] }]);
            const note = describeInlineEdit(inlineSpec, t);
            beforeParts.push(beforeMd);
            afterParts.push(note && beforeMd === afterMd ? `${afterMd} ${note}` : note ? `${afterMd}\n${note}` : afterMd);
          }
        }
        if (mutated) {
          recordChange({
            op: "update",
            block: targetNums[0],
            before: beforeParts.join("\n"),
            after: afterParts.join("\n"),
          });
        }
        continue;
      }

      if (edit.op === "move") {
        const targetNums = edit.blocks ?? [edit.block];
        const rootIds = selectRootIds(tree, targetNums.map(idOf));
        const targetId = edit.target === 0 ? null : idOf(edit.target!);

        const beforeSnapshot = structuredClone(tree);
        const movingNodes: TreeNode[] = [];
        for (const id of rootIds) {
          const loc = findLocation(tree, id);
          if (!loc) throw new PageEditError(`${edit.where}: block ${targetNums[0]} is no longer available.`);
          if (targetId && isDescendantOrSelf(loc.node, targetId)) {
            throw new PageEditError(`${edit.where}: cannot move a block into or relative to itself or its own nested child.`);
          }
          movingNodes.push(loc.node);
        }

        // 先に切り離してから空段を畳み、目的地へ挿入する。
        for (const node of movingNodes) {
          const loc = findLocation(tree, node.id);
          if (loc) loc.list.splice(loc.index, 1);
        }
        tree = normalizeLiveColumns(tree);
        tree = insertAtTarget(tree, movingNodes, targetId, edit.position!, edit.where, edit.target!);

        if (!sameJson(beforeSnapshot, tree)) {
          // A move can also place the anchor earlier in the same sibling list.
          for (const id of rootIds) afterCursor.delete(id);
          const placement = { before: "↑", after: "↓", inside: "↳", inside_start: "↱", beside_left: "←", beside_right: "→" };
          const destText = edit.target === 0 ? "⇈" : `${placement[edit.position!]} #${edit.target}`;
          const preview = blocksToMarkdown(movingNodes);
          recordChange({
            op: "move",
            block: targetNums[0],
            before: preview,
            after: `${destText}\n${preview}`,
          });
        }
        continue;
      }

      if (edit.op === "duplicate") {
        const targetNums = edit.blocks ?? [edit.block];
        const rootIds = selectRootIds(tree, targetNums.map(idOf));
        const sources = rootIds.map((id) => {
          const loc = findLocation(tree, id);
          if (!loc) throw new PageEditError(`${edit.where}: source block is no longer available.`);
          return loc.node;
        });
        // A copy gets fresh IDs and must never claim a removed child's original position.
        const clones = stripTombstones(copyNoteBlocks(sources));
        // The editor inserts after the last selected root, even if the
        // selection also contains some of that root's children.
        const targetBlock = edit.target ?? flat.findIndex(block => block.id === rootIds.at(-1)) + 1;
        const targetId = targetBlock === 0 ? null : idOf(targetBlock);
        const position: NotePosition = edit.target === null ? "after" : (edit.position ?? "after");

        tree = insertAtTarget(tree, clones, targetId, position, edit.where, targetBlock);
        recordChange({
          op: "add",
          block: targetBlock,
          after: blocksToMarkdown(clones),
        });
        continue;
      }

      if (edit.op === "indent") {
        const targetNums = edit.blocks ?? [edit.block];
        const rootIds = selectRootIds(tree, targetNums.map(idOf), true);
        const beforeSnapshot = structuredClone(tree);
        const movedPreviews: TreeNode[] = [];

        for (const id of rootIds) {
          const loc = findLocation(tree, id);
          if (!loc) throw new PageEditError(`${edit.where}: block is no longer available.`);
          // 直前の生きた兄弟を探す（tombstone は飛ばす）。
          let prevIdx = loc.index - 1;
          while (prevIdx >= 0 && loc.list[prevIdx].type === TOMBSTONE_TYPE) prevIdx -= 1;
          if (prevIdx < 0) {
            throw new PageEditError(`${edit.where}: cannot indent block because there is no preceding sibling block.`);
          }
          const prev = loc.list[prevIdx];
          // The indent destination is implicit and may have changed since
          // the initial conflict check. Do not move content into a deletion.
          if (removed.has(prev.id)) {
            throw new PageEditError(`${edit.where}: cannot indent under a block that is replaced or deleted in the same call.`);
          }
          if (prev.type === "table" || isColumnContainer(prev)) {
            throw new PageEditError(`${edit.where}: cannot indent block into preceding ${prev.type} block.`);
          }
          checkPlacementDepth([loc.node], loc.depth + 1, edit.where);
          loc.list.splice(loc.index, 1);
          prev.children.push(loc.node);
          movedPreviews.push(loc.node);
        }

        if (!sameJson(beforeSnapshot, tree)) {
          recordChange({
            op: "move",
            block: targetNums[0],
            before: blocksToMarkdown(movedPreviews),
            after: blocksToMarkdown(movedPreviews, 1),
          });
        }
        continue;
      }

      if (edit.op === "outdent") {
        const targetNums = edit.blocks ?? [edit.block];
        const rootIds = selectRootIds(tree, targetNums.map(idOf), true);
        const beforeSnapshot = structuredClone(tree);
        const movedPreviews: TreeNode[] = [];
        // Match BlockNote's liftItem: preserve reading order by moving
        // following siblings under the last lifted item. Work backwards so
        // selected siblings are lifted together, not nested into each other.
        for (const id of rootIds.reverse()) {
          const loc = findLocation(tree, id);
          if (!loc) throw new PageEditError(`${edit.where}: block is no longer available.`);
          if (!loc.parent || isColumnContainer(loc.parent)) {
            throw new PageEditError(`${edit.where}: block is already at the top level and cannot be outdented.`);
          }
          const parentLoc = findLocation(tree, loc.parent.id);
          if (!parentLoc) throw new PageEditError(`${edit.where}: parent block is no longer available.`);
          const following = loc.list.splice(loc.index + 1);
          if (loc.node.type === "table" && following.some(node => node.type !== TOMBSTONE_TYPE)) {
            throw new PageEditError(`${edit.where}: a table cannot contain the following blocks. Outdent them together.`);
          }
          loc.list.pop();
          if (loc.node.type === "table") {
            // Deleted siblings remain insertion anchors. Keep those anchors
            // beside the lifted table, which can never have child blocks.
            parentLoc.list.splice(parentLoc.index + 1, 0, loc.node, ...following);
          } else {
            loc.node.children.push(...following);
            parentLoc.list.splice(parentLoc.index + 1, 0, loc.node);
          }
          movedPreviews.unshift(loc.node);
        }

        if (!sameJson(beforeSnapshot, tree)) {
          recordChange({
            op: "move",
            block: targetNums[0],
            before: blocksToMarkdown(movedPreviews, 1),
            after: blocksToMarkdown(movedPreviews),
          });
        }
        continue;
      }

      if (edit.op === "columns") {
        const action = edit.action as NoteColumnAction;
        if (action === "create") {
          const parsedCols = edit.items!.map((item, colIdx) => {
            if (!item.trim()) throw new PageEditError(`${edit.where}.items[${colIdx}] must be non-empty Markdown.`);
            const colBlocks = markdownToBlocks(item).map(normalizeNode);
            if (!colBlocks.length) throw new PageEditError(`${edit.where}.items[${colIdx}] produced no blocks.`);
            return colBlocks;
          });
          const columnList: TreeNode = {
            id: crypto.randomUUID(),
            type: COLUMN_LIST,
            props: {},
            children: parsedCols.map((colBlocks, idx) => ({
              id: crypto.randomUUID(),
              type: COLUMN,
              props: { width: edit.widths ? edit.widths[idx] : 1 },
              children: colBlocks,
            })),
          };
          const targetId = edit.block === 0 ? null : idOf(edit.block);
          const position = edit.position ?? "after";
          if (edit.block === 0 && headCursor) {
            const loc = findLocation(tree, headCursor, true);
            if (loc) {
              checkPlacementDepth([columnList], 0, edit.where);
              loc.list.splice(loc.index + 1, 0, columnList);
            } else {
              tree = insertAtTarget(tree, [columnList], null, "after", edit.where, 0);
            }
          } else {
            tree = insertAtTarget(tree, [columnList], targetId, position, edit.where, edit.block);
          }
          if (edit.block === 0) headCursor = columnList.id;

          const ratio = columnList.children.map((col) => String(col.props.width)).join(":");
          const summary = parsedCols.map((colBlocks, idx) => `${idx + 1}. ${blocksToMarkdown(colBlocks)}`).join("\n");
          recordChange({
            op: "add",
            block: edit.block,
            after: `[${t("{count} columns", { count: parsedCols.length })} · ${ratio}]\n${summary}`,
          });
          continue;
        }

        const loc = findLocation(tree, idOf(edit.block));
        if (!loc || !loc.columnListLoc) {
          throw new PageEditError(`${edit.where}: block ${edit.block} is not inside a column layout.`);
        }
        const colList = loc.columnListLoc.node;

        if (action === "resize") {
          if (edit.widths!.length !== colList.children.length) {
            throw new PageEditError(`${edit.where}.widths must have ${colList.children.length} entries to match the column layout.`);
          }
          const beforeWidths = colList.children.map((col) => (typeof col.props.width === "number" ? col.props.width : 1));
          const changed = beforeWidths.some((w, idx) => w !== edit.widths![idx]);
          if (changed) {
            colList.children.forEach((col, idx) => { col.props = { width: edit.widths![idx] }; });
            recordChange({
              op: "update",
              block: edit.block,
              before: `${t("Width")} · ${beforeWidths.join(" : ")}`,
              after: `${t("Width")} · ${edit.widths!.join(" : ")}`,
            });
          }
          continue;
        }

        // action === "unwrap"
        const flattened = colList.children.flatMap((col) => col.children);
        const beforeText = `[${t("{count} columns", { count: colList.children.length })}]\n${blocksToMarkdown(flattened)}`;
        loc.columnListLoc.list.splice(loc.columnListLoc.index, 1, ...flattened);
        recordChange({
          op: "reorder",
          block: edit.block,
          before: beforeText,
          after: blocksToMarkdown(flattened),
        });
        continue;
      }

      if (edit.op === "edit_table") {
        const loc = findLocation(tree, idOf(edit.block));
        if (!loc) throw new PageEditError(`${edit.where}: block ${edit.block} is no longer available.`);
        if (loc.node.type !== "table") {
          throw new PageEditError(`${edit.where}: block ${edit.block} is a ${loc.node.type}, not a table.`);
        }
        const beforeClone = structuredClone(loc.node);
        const result = applyTableEdit(
          loc.node.content,
          {
            action: edit.action as NoteTableAction,
            row: edit.row,
            col: edit.col,
            endRow: edit.endRow,
            endCol: edit.endCol,
            target: edit.target,
            markdown: edit.markdown,
            textColor: edit.textColor,
            backgroundColor: edit.backgroundColor,
            textAlignment: edit.textAlignment,
            items: edit.items,
            widths: edit.widths,
            headerRows: edit.props.headerRows ?? null,
            headerCols: edit.props.headerCols ?? null,
          },
          edit.block,
          edit.where,
          t,
        );
        loc.node.content = result.content;
        if (result.tableTextColor !== undefined) {
          loc.node.props = { ...loc.node.props, textColor: result.tableTextColor };
        }
        if (!sameJson(beforeClone, loc.node)) {
          const beforeMd = blocksToMarkdown([beforeClone]);
          const afterMd = blocksToMarkdown([loc.node]);
          if (result.dropsFormatting) formattingLossIds.add(beforeClone.id);
          recordChange({
            op: "update",
            block: edit.block,
            before: beforeMd,
            after: `${afterMd}\n${result.note}`,
            ...(result.dropsFormatting ? { dropsFormatting: true as const } : {}),
          });
        }
        continue;
      }
    }
  });

  // tombstone を除いて段組みを正規化し、全体のブロック数上限も確かめる。
  const cleaned = normalizeColumns(stripTombstones(tree));
  if (countAllBlocks(cleaned) > MAX_NOTE_BLOCKS) {
    throw new PageEditError(`The note would exceed the maximum of ${MAX_NOTE_BLOCKS} blocks.`);
  }
  // Card numbers refer to the original read. Draft inspection needs IDs in
  // the resulting document. Follow moved/updated nodes by identity. New
  // descendants, replacements and copies have fresh IDs, unlike anchors.
  const originalIds = new Set(flat.map(node => node.id));
  const currentIds = flattenBlocks(cleaned).map(node => String(node.id));
  const surviving = new Set(currentIds);
  const focused = new Set<string>();
  for (const edit of edits) {
    if (edit.op === "duplicate" || edit.op.startsWith("insert_") || (edit.op === "columns" && edit.action === "create")) continue;
    for (const n of edit.blocks ?? [edit.block]) {
      if (n > 0 && surviving.has(idOf(n))) focused.add(idOf(n));
    }
  }
  for (const id of currentIds) if (!originalIds.has(id)) focused.add(id);
  return {
    blocks: cleaned, changes: fitNoteChanges(changes), focusIds: [...focused].slice(0, MAX_READ_IDS),
    ...(formattingLossIds.size ? { formattingLossIds: [...formattingLossIds] } : {}),
  };
}
