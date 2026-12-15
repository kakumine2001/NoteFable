import type { ToolDefinition } from "@/lib/chat-tools";

export class PageEditError extends Error {}

// ノート AI 編集（propose_note_edit / propose_note_create）の操作・属性・厳格 JSON Schema の定義。
// OpenAI / DeepSeek の strict: true、Anthropic Messages API、Gemini Interactions のすべてに通る形に保つ：
// - すべての object に additionalProperties: false と全項目の required を付ける
// - nullable object（type: ["object", "null"]）は使わない
// - enum は string 型だけに付け、items は array 型だけに付ける

export const NOTE_EDIT_OPS = [
  "replace",
  "insert_after",
  "insert_before",
  "insert_inside",
  "delete",
  "update_block",
  "convert",
  "edit_inline",
  "move",
  "duplicate",
  "indent",
  "outdent",
  "columns",
  "edit_table",
] as const;
export type NoteEditOp = (typeof NOTE_EDIT_OPS)[number];

export const NOTE_COLOR_NAMES = [
  "default",
  "gray",
  "brown",
  "orange",
  "yellow",
  "green",
  "blue",
  "purple",
  "pink",
  "red",
] as const;
export type NoteColorName = (typeof NOTE_COLOR_NAMES)[number];

export const NOTE_ALIGNMENTS = ["left", "center", "right", "justify"] as const;
export type NoteAlignment = (typeof NOTE_ALIGNMENTS)[number];

export const NOTE_INLINE_STYLES = ["bold", "italic", "underline", "strike", "code"] as const;
export type NoteInlineStyle = (typeof NOTE_INLINE_STYLES)[number];

export const NOTE_CONVERTIBLE_TYPES = [
  "paragraph",
  "heading",
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
  "quote",
  "callout",
  "codeBlock",
  "mathBlock",
] as const;
export type NoteConvertibleType = (typeof NOTE_CONVERTIBLE_TYPES)[number];

export const NOTE_POSITIONS = [
  "before",
  "after",
  "inside",
  "inside_start",
  "beside_left",
  "beside_right",
] as const;
export type NotePosition = (typeof NOTE_POSITIONS)[number];

export const NOTE_COLUMN_ACTIONS = ["create", "resize", "unwrap"] as const;
export type NoteColumnAction = (typeof NOTE_COLUMN_ACTIONS)[number];

export const NOTE_TABLE_ACTIONS = [
  "set_cell",
  "add_row",
  "delete_row",
  "move_row",
  "add_column",
  "delete_column",
  "move_column",
  "merge_cells",
  "split_cell",
  "set_table",
] as const;
export type NoteTableAction = (typeof NOTE_TABLE_ACTIONS)[number];

export const NOTE_SUB_ACTIONS = [...NOTE_COLUMN_ACTIONS, ...NOTE_TABLE_ACTIONS] as const;
export type NoteSubAction = (typeof NOTE_SUB_ACTIONS)[number];

export const NOTE_PROP_KEYS = [
  "level",
  "isToggleable",
  "checked",
  "start",
  "emoji",
  "language",
  "latex",
  "caption",
  "name",
  "showPreview",
  "previewWidth",
  "pageId",
  "frameId",
  "headerRows",
  "headerCols",
] as const;
export type NotePropKey = (typeof NOTE_PROP_KEYS)[number];

// エディター（BlockNote の各 spec）と validateNoteContent の両方が受け付けるブロックごとの props 一覧。
export const BLOCK_ALLOWED_PROPS: Record<string, ReadonlySet<string>> = {
  paragraph: new Set(["textColor", "backgroundColor", "textAlignment"]),
  heading: new Set(["textColor", "backgroundColor", "textAlignment", "level", "isToggleable"]),
  bulletListItem: new Set(["textColor", "backgroundColor", "textAlignment"]),
  numberedListItem: new Set(["textColor", "backgroundColor", "textAlignment", "start"]),
  checkListItem: new Set(["textColor", "backgroundColor", "textAlignment", "checked"]),
  toggleListItem: new Set(["textColor", "backgroundColor", "textAlignment"]),
  quote: new Set(["textColor", "backgroundColor"]),
  callout: new Set(["textColor", "backgroundColor", "emoji"]),
  codeBlock: new Set(["language"]),
  divider: new Set(),
  tableOfContents: new Set(["textColor", "backgroundColor"]),
  table: new Set(["textColor"]),
  image: new Set(["backgroundColor", "textAlignment", "name", "caption", "showPreview", "previewWidth"]),
  file: new Set(["backgroundColor", "name", "caption"]),
  mathBlock: new Set(["textColor", "backgroundColor", "latex"]),
  whiteboard: new Set(["pageId", "frameId"]),
};

// インラインの書式・リンク・範囲編集を受け付けるブロック種類（表のセルは edit_inline に row/col を添えて扱う）。
export const INLINE_EDITABLE_BLOCK_TYPES = new Set([
  "paragraph",
  "heading",
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
  "quote",
  "callout",
]);

const nullableString = { type: ["string", "null"] };
const nullableInteger = { type: ["integer", "null"] };
const optionalChoice = (choices: readonly string[]) => ({ type: ["string", "null"], enum: [...choices, null] });

export const NOTE_EDIT_ITEM_SCHEMA = {
  type: "object",
  properties: {
    op: {
      type: "string",
      enum: [...NOTE_EDIT_OPS],
    },
    block: {
      type: "integer",
      description: "Original [n]. Use 0 for start or blocks[].",
    },
    markdown: {
      ...nullableString,
      description: "Block Markdown for replace/insert. Inline Markdown for edit_inline or cells. Empty string clears the range.",
    },
    blocks: {
      type: ["array", "null"],
      items: { type: "integer" },
      description: "Multiple [n] for styling, conversion, deletion, movement, nesting or duplication.",
    },
    target: {
      ...nullableInteger,
      description: "Destination block (0 + after = start) or destination table row/column.",
    },
    position: {
      ...optionalChoice(NOTE_POSITIONS),
      description: "For move/duplicate, or inside/inside_start for insert_inside.",
    },
    action: {
      ...optionalChoice(NOTE_SUB_ACTIONS),
      description: "Sub-action for columns or edit_table.",
    },
    blockType: {
      ...optionalChoice(NOTE_CONVERTIBLE_TYPES),
      description: "For convert.",
    },
    textColor: {
      ...optionalChoice(NOTE_COLOR_NAMES),
      description: "Use default to reset.",
    },
    backgroundColor: {
      ...optionalChoice(NOTE_COLOR_NAMES),
      description: "Highlight or block fill. default resets.",
    },
    textAlignment: {
      ...optionalChoice(NOTE_ALIGNMENTS),
      description: "Block or cell alignment.",
    },
    match: {
      ...nullableString,
      description: "Exact substring ($latex$ or @label for atoms), null for whole block or cell.",
    },
    occurrence: {
      ...nullableInteger,
      description: "1-based, 0 = all, null requires a unique match.",
    },
    addStyles: {
      type: ["array", "null"],
      items: { type: "string", enum: [...NOTE_INLINE_STYLES] },
    },
    removeStyles: {
      type: ["array", "null"],
      items: { type: "string", enum: [...NOTE_INLINE_STYLES] },
    },
    link: {
      ...nullableString,
      description: "http, https, mailto or tel. Empty string unlinks.",
    },
    props: {
      type: ["array", "null"],
      items: {
        type: "object",
        properties: {
          key: { type: "string", enum: [...NOTE_PROP_KEYS], description: "Property name." },
          value: { type: "string", description: 'Property value as string (booleans: "true"/"false", numbers: "2", empty string "" clears previewWidth/caption/name/frameId).' },
        },
        required: ["key", "value"],
        additionalProperties: false,
      },
      description: "For update_block, convert or set_table.",
    },
    row: {
      ...nullableInteger,
      description: "1-based. Null appends for add_row.",
    },
    col: {
      ...nullableInteger,
      description: "1-based. Null appends for add_column.",
    },
    endRow: {
      ...nullableInteger,
      description: "Last row inclusive.",
    },
    endCol: {
      ...nullableInteger,
      description: "Last column inclusive.",
    },
    items: {
      type: ["array", "null"],
      items: { type: "string" },
      description: "2–5 Markdown columns or inline cells in a new row or column.",
    },
    widths: {
      type: ["array", "null"],
      items: { type: "number" },
      description: "Columns: ratios 0.05–20. Table: pixels 1–4000, 0 = auto.",
    },
  },
  required: [
    "op",
    "block",
    "markdown",
    "blocks",
    "target",
    "position",
    "action",
    "blockType",
    "textColor",
    "backgroundColor",
    "textAlignment",
    "match",
    "occurrence",
    "addStyles",
    "removeStyles",
    "link",
    "props",
    "row",
    "col",
    "endRow",
    "endCol",
    "items",
    "widths",
  ],
  additionalProperties: false,
} as const;

export const MARKDOWN_FORMAT = "each non-empty line becomes one block; # to ### headings, - bullets, 1. numbered items, - [ ] tasks, > quotes, code fences, --- dividers, [TOC] table of contents, '▸ text' toggles ('# ▸ text' is a toggle heading; indent the hidden content by 2 spaces below it), '> [!💡] text' callouts (any single emoji), GFM tables (a '| a | b |' header row, a '| --- | --- |' line, then rows; the whole table is one block), block math ('$$' on its own lines around LaTeX), and whiteboard embeds ('[Whiteboard](whiteboard:PAGE_ID)' or '[Whiteboard](whiteboard:PAGE_ID#FRAME_ID)' on its own line using a whiteboard ID from search_notes or list_pages); indent nested items by 2 spaces; **bold**, *italic*, ~~strike~~, `code`, `$inline math$`, [text](https://url), [@Title](page:PAGE_ID), [@YYYY-MM-DD](date:YYYY-MM-DD)";

export function buildNoteEditTool(maxEdits: number): ToolDefinition {
  return {
    name: "propose_note_edit",
    description: [
      `Edit a note after read_note. Pass its noteId, version and original block numbers for all ${maxEdits} edits at most. Null keeps existing properties. Only report success when applied.`,
      "Prefer focused edits. replace/delete include descendants. insert_after or insert_before adds sibling blocks, insert_inside adds children. move/duplicate use target+position (duplicate with no target copies after the selected roots). indent/outdent match the editor.",
      "update_block sets properties; convert changes blockType and keeps children. edit_inline changes text, marks, colors or links at match in a block or table cell (row/col).",
      "columns uses create with items, resize with widths, or unwrap. edit_table uses action: set_cell for content/formatting including ranges; add, delete or move rows/columns; merge_cells through endRow/endCol; split_cell at its top left; set_table for headerRows/headerCols in props and widths.",
      `Use ![caption](attachment:ID) from list_chat_attachments on a separate line for images. Markdown: ${MARKDOWN_FORMAT}.`,
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        noteId: { type: "string", description: "The note ID from search_notes or read_note." },
        version: { type: "integer", description: "The version shown by read_note." },
        title: { type: ["string", "null"], description: "New note title, or null to keep it." },
        edits: {
          type: "array",
          items: NOTE_EDIT_ITEM_SCHEMA,
        },
      },
      required: ["noteId", "version", "title", "edits"],
      additionalProperties: false,
    },
  };
}

export function buildNoteCreateTool(maxEdits: number): ToolDefinition {
  return {
    name: "propose_note_create",
    description: [
      "Propose a new note only on request. Use propose_note_edit Markdown, including ![caption](attachment:ID). Do not repeat the title in the body.",
      `Up to ${maxEdits} optional edits use the same operations as propose_note_edit against the new Markdown's 1-based depth-first blocks. Pass null for unused fields.`,
      `icon is one emoji or null. parentId puts the new note inside another page as a sub-page (an ID from search_notes, list_pages or read_note); null makes a top-level note.`,
    ].join(" "),
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "The note title (at most 200 characters)." },
        markdown: { type: ["string", "null"], description: "The note body, or null for an empty note." },
        icon: { type: ["string", "null"], description: "A single emoji for the note icon, or null." },
        parentId: { type: ["string", "null"], description: "The page to put the new note inside, or null for a top-level note." },
        edits: {
          type: ["array", "null"],
          items: NOTE_EDIT_ITEM_SCHEMA,
          description: "As in propose_note_edit.",
        },
      },
      required: ["title", "markdown", "icon", "parentId", "edits"],
      additionalProperties: false,
    },
  };
}
