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
      description: "Edit operation.",
    },
    block: {
      type: "integer",
      description: "1-based block number from read_note; 0 for start of note (insert_after, columns create) or when targeting via blocks.",
    },
    markdown: {
      ...nullableString,
      description: "Block Markdown for replace/insert_*; inline Markdown replacement for edit_inline or edit_table set_cell/merge_cells (empty string clears a cell or deletes a matched inline span); null otherwise.",
    },
    blocks: {
      type: ["array", "null"],
      items: { type: "integer" },
      description: "Optional multiple 1-based block numbers for delete, update_block, convert, edit_inline, move, duplicate, indent, or outdent; null for a single block.",
    },
    target: {
      ...nullableInteger,
      description: "Destination 1-based block number for move/duplicate (0 with position 'after' = start of note), or destination 1-based row/col index for edit_table move_row/move_column; null otherwise.",
    },
    position: {
      ...optionalChoice(NOTE_POSITIONS),
      description: "Placement for move/duplicate (before, after, inside, inside_start, beside_left, beside_right) or insert_inside (inside, inside_start); null for default.",
    },
    action: {
      ...optionalChoice(NOTE_SUB_ACTIONS),
      description: "Sub-action for columns (create, resize, unwrap) or edit_table (set_cell, add_row, delete_row, move_row, add_column, delete_column, move_column, merge_cells, split_cell, set_table); null otherwise.",
    },
    blockType: {
      ...optionalChoice(NOTE_CONVERTIBLE_TYPES),
      description: "Target block type for convert; null otherwise.",
    },
    textColor: {
      ...optionalChoice(NOTE_COLOR_NAMES),
      description: "Text color (default clears) for update_block, convert, edit_inline, or edit_table set_cell/set_table; null to leave unchanged.",
    },
    backgroundColor: {
      ...optionalChoice(NOTE_COLOR_NAMES),
      description: "Background/highlight color (default clears) for update_block, convert, edit_inline, or edit_table set_cell; null to leave unchanged.",
    },
    textAlignment: {
      ...optionalChoice(NOTE_ALIGNMENTS),
      description: "Alignment (left, center, right, justify) for update_block, convert, or edit_table set_cell; null to leave unchanged.",
    },
    match: {
      ...nullableString,
      description: "For edit_inline: exact substring to target (equations match as $latex$, mentions as @label), or null for the whole block/cell.",
    },
    occurrence: {
      ...nullableInteger,
      description: "For edit_inline when match is set: 1..N for the Nth match, 0 for all matches, or null to require a unique match.",
    },
    addStyles: {
      type: ["array", "null"],
      items: { type: "string", enum: [...NOTE_INLINE_STYLES] },
      description: "For edit_inline: inline styles to turn on (bold, italic, underline, strike, code); null if none.",
    },
    removeStyles: {
      type: ["array", "null"],
      items: { type: "string", enum: [...NOTE_INLINE_STYLES] },
      description: "For edit_inline: inline styles to turn off (bold, italic, underline, strike, code); null if none.",
    },
    link: {
      ...nullableString,
      description: "For edit_inline: http/https/mailto/tel URL to set a link, empty string \"\" to unlink, or null to leave links unchanged.",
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
      description: "Optional block/table properties for update_block, convert, or edit_table set_table (level, isToggleable, checked, start, emoji, language, latex, caption, name, showPreview, previewWidth, pageId, frameId, headerRows, headerCols); null if none.",
    },
    row: {
      ...nullableInteger,
      description: "1-based table row for edit_table or edit_inline inside a table cell (null appends for add_row); null otherwise.",
    },
    col: {
      ...nullableInteger,
      description: "1-based table column for edit_table or edit_inline inside a table cell (null appends for add_column); null otherwise.",
    },
    endRow: {
      ...nullableInteger,
      description: "1-based inclusive end row for edit_table merge_cells or range styling in set_cell; null otherwise.",
    },
    endCol: {
      ...nullableInteger,
      description: "1-based inclusive end column for edit_table merge_cells or range styling in set_cell; null otherwise.",
    },
    items: {
      type: ["array", "null"],
      items: { type: "string" },
      description: "Markdown items: 2–5 column bodies for columns create, or cell inline Markdown strings for edit_table add_row/add_column; null otherwise.",
    },
    widths: {
      type: ["array", "null"],
      items: { type: "number" },
      description: "Widths: flex ratios (0.05–20) for columns create/resize, or pixel widths (1–4000; 0 = auto) for edit_table set_table/add_column; null otherwise.",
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
      `Propose changes to one of the user's notes in their NoteFable Workspace (kind note only: whiteboards and slide decks cannot be changed with it).`,
      `This does NOT change the note unless the user turned on auto-apply: the user sees the proposal and must approve it, so never say the note was changed unless the tool result says it was applied.`,
      `Call read_note first and pass its noteId and version; if the note changed since then the proposal is rejected and you must read again.`,
      `All block numbers refer to the [n] numbering from that read_note call (pass null for unused fields).`,
      `Prefer non-destructive ops over replace whenever you only need to change styles, props, types, structure, or table cells (so existing inline colors, underlines, links, media, and children stay intact):`,
      `- "replace": swap block n and its children for markdown.`,
      `- "insert_after" / "insert_before": insert markdown as siblings after/before block n (insert_after block 0 = start of note).`,
      `- "insert_inside": insert markdown as children of block n (position "inside" appends, "inside_start" prepends).`,
      `- "delete": remove block n (or blocks[]) and nested children (warns if uploads are removed).`,
      `- "update_block": non-destructively change textColor, backgroundColor, textAlignment, or props[] (level, isToggleable, checked, start, emoji, language, latex, caption, name, showPreview, previewWidth, pageId, frameId) on block n or blocks[].`,
      `- "convert": turn block n or blocks[] into blockType (paragraph, heading, bulletListItem, numberedListItem, checkListItem, toggleListItem, quote, callout, codeBlock, mathBlock) with optional props[]/colors/alignment while keeping children and inline formatting.`,
      `- "edit_inline": non-destructively addStyles/removeStyles (bold, italic, underline, strike, code), set textColor/backgroundColor, set/clear link (http/https/mailto/tel, or "" to unlink), or replace inline markdown on block n (or blocks[], or table cell row/col) for match (with optional occurrence: 1..N, 0=all, null=unique) or null for the whole block/cell.`,
      `- "move": move block n (or blocks[]) with children/formatting intact to target + position (before, after, inside, inside_start, beside_left, beside_right; target 0 with after = start).`,
      `- "duplicate": copy block n (or blocks[]) with fresh IDs; target null inserts right after source, or pass target + position.`,
      `- "indent" / "outdent": nest block n (or blocks[]) under its previous sibling or lift out of its parent.`,
      `- "columns": action "create" inserts 2–5 columns from items[] (+ optional widths[]) after block n (0=start); "resize" updates widths[] of the column layout containing block n; "unwrap" flattens the column layout containing block n.`,
      `- "edit_table": non-destructive edits on table block n — action "set_cell" (row, col, optional endRow/endCol, markdown, textColor, backgroundColor, textAlignment), "add_row" (optional row, items[]), "delete_row" (row), "move_row" (row, target), "add_column" (optional col, items[], optional 1-element widths[]), "delete_column" (col), "move_column" (col, target), "merge_cells" (row, col, endRow, endCol, optional markdown), "split_cell" (row, col), "set_table" (props[] headerRows/headerCols, widths[], textColor).`,
      `To include an image the user sent in this chat, put \`![caption](attachment:ID)\` on its own line in block markdown (replace, insert_*, or columns create items) with an ID from list_chat_attachments.`,
      `Markdown: ${MARKDOWN_FORMAT}. Up to ${maxEdits} edits per call. Use title to rename the note (null keeps it).`,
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
      `Propose a brand-new note in the user's NoteFable Workspace.`,
      `This does NOT create anything unless the user turned on auto-apply: the user sees the proposal and must approve it, so never say the note was created unless the tool result says it was applied.`,
      `Use it only when the user asks for a new note (to change an existing note use propose_note_edit).`,
      `markdown is the note body (${MARKDOWN_FORMAT}). Do not repeat the title as a heading in the body.`,
      `Optional edits (up to ${maxEdits}, same format as propose_note_edit) run right after markdown is parsed (targeting its 1-based depth-first blocks, or block 0 for columns create), so a brand-new note can include colors, underline, alignment, columns, and styled/merged tables in one proposal; pass null when markdown alone is enough.`,
      `To include an image the user sent in this chat, put \`![caption](attachment:ID)\` on its own line, with an ID from list_chat_attachments.`,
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
          description: `Optional follow-up edits (up to ${maxEdits}) applied to the parsed markdown blocks for rich formatting, columns, or table styling/merges; null if unused.`,
        },
      },
      required: ["title", "markdown", "icon", "parentId", "edits"],
      additionalProperties: false,
    },
  };
}
