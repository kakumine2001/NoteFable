import { isEmojiIcon } from "@/lib/emoji-icon";
import { validateCanvasPage } from "@/lib/canvas-document";
import { NoteValidationError } from "@/lib/note-document";
import { msg } from "@/lib/i18n/translate";
import { AdapterError, MAX_READ_CHARS, type PageAdapter } from "@/lib/page-ai/adapter";
import { opIndexOf } from "@/lib/page-ai/observability";
import { inlineLine, readWhiteboard } from "@/lib/page-ai/canvas-adapter";
import { readWhiteboardImages } from "@/lib/page-ai/whiteboard-images";
import { PAGE_STORAGE } from "@/lib/page-ai/storage";
import { describeDrawingChange, describeDrawingSummary } from "./change-text";
import { inspectWhiteboard } from "./inspect";
import { reconcileWhiteboard } from "./draft-changes";
import { withWhiteboardAssets } from "./whiteboard-adapter-assets";
import { ASSET_TYPES } from "@/lib/whiteboard/ai-assets";
import { buildWhiteboardScene } from "@/lib/whiteboard/ai-scene";
import { DRAW_TYPES } from "@/lib/whiteboard/ai-drawing";
import { ALIGNMENTS, FLIPS, LAYERS } from "@/lib/whiteboard/ai-transform";
import { WHITEBOARD_TOOL_GUIDANCE } from "@/lib/whiteboard/ai-generate";
import { DiagramSourceError } from "@/lib/whiteboard/diagram";
import {
  AI_EDIT_OPS,
  AI_FONT_SIZES,
  AI_FRAME_LAYOUTS,
  AI_LAYOUTS,
  AI_PLACEMENTS,
  AI_SHAPE_TYPES,
  AI_STROKE_STYLES,
  applyWhiteboardEditsAsync,
  MAX_AI_WHITEBOARD_OPS,
  WhiteboardEditError,
} from "@/lib/whiteboard/ai-edit";

// ホワイトボードの AI アダプター（WA2）。
// ツール名（propose_whiteboard_create / propose_whiteboard_edit）は履歴に残るため、公開後に変更しない。
// OpenAI / DeepSeek の strict: true と Anthropic Messages API の両方で通る JSON Schema を使う。

const nullableString = { type: ["string", "null"] };
const nullableNumber = { type: ["number", "null"] };
const nullableBoolean = { type: ["boolean", "null"] };
const optionalChoice = (...choices: string[]) => ({ type: ["string", "null"], enum: [...choices, null] });
const point = { type: "array", items: { type: "number" } };
const arrowhead = optionalChoice("none", "arrow", "triangle", "dot", "bar");
const assetGuidance = "Use pageId to link a drawn or existing element to a Workspace page or insert a pageCard. Use image with attachmentId from list_chat_attachments, or formula with latex (plain TeX, no delimiters). Five distinct images and formulas total. Never pass file paths or URLs for assets.";
const drawingProperties = {
  pageId: nullableString, attachmentId: nullableString, latex: nullableString,
  x: nullableNumber, y: nullableNumber, width: nullableNumber, height: nullableNumber,
  angle: { ...nullableNumber, description: "Clockwise degrees." },
  points: { type: ["array", "null"], items: point, description: "2–2000 [x,y] pairs. Absolute unless both x and y are specified." },
  fromPoint: { ...point, type: ["array", "null"] },
  toPoint: { ...point, type: ["array", "null"] },
  pressures: { type: ["array", "null"], items: { type: "number" }, description: "Pen pressure 0–1 per point." },
  variability: { ...optionalChoice("variable", "constant"), description: "Pen width: pressure-sensitive or constant. Can be changed without redrawing the stroke." },
  streamline: { ...nullableNumber, description: "Stroke smoothing 0–1." },
  closed: nullableBoolean,
  strokeColor: nullableString, backgroundColor: nullableString, textColor: nullableString,
  strokeWidth: { type: ["number", "null"], description: "Stroke width in px: shapes/lines 1–16 (thin=1, medium=2, bold=4); pen/highlighter 0.5–16 (thin=0.5, medium=1, bold=2, extraBold=4)." },
  strokeStyle: optionalChoice(...AI_STROKE_STYLES),
  fillStyle: optionalChoice("solid", "hachure", "cross-hatch"),
  roughness: { type: ["integer", "null"], description: "Roughness: 0 (clean), 1 (hand), or 2 (sketch), or null." },
  roundness: optionalChoice("sharp", "round"),
  opacity: { ...nullableNumber, description: "0–100." },
  fontFamily: optionalChoice("normal", "hand", "code"),
  textAlign: optionalChoice("left", "center", "right"),
  verticalAlign: optionalChoice("top", "middle", "bottom"),
  startArrowhead: arrowhead, endArrowhead: { ...arrowhead, description: "Use arrow (or null) for a normal arrow tip, none for no head." },
  arrowType: optionalChoice("sharp", "round", "elbowed"),
  group: { type: ["array", "null"], items: { type: "string" }, description: 'Shared group name(s), e.g. ["person"] or inner-to-outer ["head", "person"].' },
  link: { ...nullableString, description: "Only requested http, https or mailto URLs. Empty string removes an existing link." },
  locked: nullableBoolean,
  direction: optionalChoice("right", "both"),
};
const createFontSize = { type: ["number", "null"], description: "Font size 10–120 px (small=16, medium=20, large=28, xl=36)." };
const editFontSize = { ...nullableString, description: `Text size (${AI_FONT_SIZES.join(", ")}) or pixel string "10"–"120".` };
const transformProperties = {
  dx: nullableNumber, dy: nullableNumber, flip: optionalChoice(...FLIPS), layer: optionalChoice(...LAYERS),
  align: optionalChoice(...ALIGNMENTS), collapsed: nullableBoolean,
};
const elementProperties = {
  type: { type: "string", enum: [...DRAW_TYPES, ...ASSET_TYPES, "frame", "mindmap", "mermaid", "template"] },
  ref: nullableString, frameRef: nullableString, name: nullableString, text: nullableString, color: nullableString,
  source: { ...nullableString, description: "Indented mindmap or Mermaid source." },
  fromRef: nullableString, toRef: nullableString,
  fontSize: createFontSize,
  ...drawingProperties,
};

const WHITEBOARD_CREATE_TOOL = {
  name: "propose_whiteboard_create",
  description:
    WHITEBOARD_TOOL_GUIDANCE + " " + assetGuidance + " Propose a brand-new whiteboard in the user's NoteFable Workspace. This does NOT create anything unless the user turned on auto-apply: the user sees a visual preview and must approve it, so never say the whiteboard was created unless the tool result says it was applied. Combine freeform elements, a `mermaid` diagram string (flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, timeline, gantt, quadrantChart, or mindmap) and structured `frames` / `items` / `connections` (or all null for an empty whiteboard). Structured boards are laid out for you: frames in a row (or `frameLayout` column/grid), items inside their frame, and connected items outside frames in left-to-right layers. Use plain Unicode in labels. `icon` is a single emoji or null; `parentId` puts it inside another page or null for top-level. When the board is created right away, the result includes its noteId, version and result.created (ref -> element ID) so you can edit it in the same answer.",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "Whiteboard title (at most 200 characters)." },
      icon: { type: ["string", "null"], description: "A single emoji icon, or null." },
      parentId: { type: ["string", "null"], description: "Parent page ID to place the whiteboard inside, or null." },
      canvas: {
        type: "object",
        description: "Canvas background and grid. Pass null for backgroundColor or grid to use defaults.",
        properties: { backgroundColor: nullableString, grid: nullableBoolean },
        required: ["backgroundColor", "grid"], additionalProperties: false,
      },
      elements: {
        type: ["array", "null"],
        description: "Back to front. Use text for labels, color or hex stroke/fill overrides. Bind arrows with fromRef/toRef, or use one ref and the opposite point. Frames use ref,name and auto-fit frameRef children unless sized. Mindmaps and Mermaid use source and optional x,y. Pass null for unused fields.",
        items: { type: "object", properties: elementProperties, required: Object.keys(elementProperties), additionalProperties: false },
      },
      mermaid: {
        type: ["string", "null"],
        description:
          "Optional Mermaid source (flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, timeline, gantt, quadrantChart, or mindmap) converted into editable elements. Pass null if unused.",
      },
      frames: {
        type: ["array", "null"],
        description: "Optional named frames to group structured items. Pass null if not used.",
        items: {
          type: "object",
          properties: {
            ref: { type: "string", description: "Short local reference ID for this frame (used by items' frameRef)." },
            name: { type: "string", description: "Frame title." },
            layout: { type: ["string", "null"], enum: ["row", "column", "grid", null], description: "Arrangement inside the frame (row, column, or grid; null defaults to grid)." },
          },
          required: ["ref", "name", "layout"],
          additionalProperties: false,
        },
      },
      items: {
        type: ["array", "null"],
        description: "Optional structured shapes, sticky notes, or text elements laid out deterministically. Pass null if unused.",
        items: {
          type: "object",
          properties: {
            ref: { type: "string", description: "Short local reference ID (used by connections' fromRef/toRef)." },
            type: { type: "string", enum: [...AI_SHAPE_TYPES], description: "Element kind." },
            text: nullableString,
            width: nullableNumber, height: nullableNumber,
            color: { type: ["string", "null"], description: "Color name (default, yellow, blue, green, orange, red, purple, teal, pink, gray) or hex color, or null." },
            frameRef: { type: ["string", "null"], description: "Optional ref from frames[] to place this item inside, or null." },
          },
          required: ["ref", "type", "text", "width", "height", "color", "frameRef"],
          additionalProperties: false,
        },
      },
      frameLayout: {
        type: ["string", "null"],
        enum: [...AI_FRAME_LAYOUTS, null],
        description: "How the frames are arranged: row (side by side with equal heights, e.g. Kanban columns), column (stacked with equal widths), or grid (equal cells, e.g. a 2x2 SWOT). null picks a row for up to 5 frames and a grid for more.",
      },
      connections: {
        type: ["array", "null"],
        description: "Optional bound arrows linking items by their local ref IDs. Pass null if none.",
        items: {
          type: "object",
          properties: {
            fromRef: { type: "string", description: "Source item ref." },
            toRef: { type: "string", description: "Target item ref." },
            label: { type: ["string", "null"], description: "Optional arrow label, or null." },
            color: { type: ["string", "null"], description: "Optional color name or hex color, or null." },
          },
          required: ["fromRef", "toRef", "label", "color"],
          additionalProperties: false,
        },
      },
    },
    required: ["title", "icon", "parentId", "canvas", "elements", "mermaid", "frames", "frameLayout", "items", "connections"],
    additionalProperties: false,
  },
};

const WHITEBOARD_EDIT_TOOL = {
  name: "propose_whiteboard_edit",
  description: [
    "Propose whiteboard edits. First read_note for noteId, version and IDs. The user reviews a preview unless auto-apply is on. Only claim success if applied.",
    WHITEBOARD_TOOL_GUIDANCE, assetGuidance,
    "Use update_formula with elementId and latex to edit an existing formula.",
    `Batch related operations (up to ${MAX_AI_WHITEBOARD_OPS} per call). Correct drafts by their temporary IDs and submit once. A second proposal on the same version cannot be applied after the first one.`,
    "draw adds any elementType with geometry and style. add_element auto-sizes labeled nodes. Use x,y for exact placement or nearId/placement for free space. add_frame uses text=name and optional elementIds to wrap. connect uses fromId/toId, optional text and arrow styles.",
    "update_element uses elementId. Change text, shape type, geometry, styles, text alignment, link, or lock. For paths use points. For arrow ends supply fromId/toId or fromPoint/toPoint to detach. Never change locked content.",
    "Use elementIds for transform_elements (x,y or dx,dy, width,height, angle, flip), duplicate_elements (optional position or offset, ref names first copy), layer_elements (layer), align_elements (align: left/center/right/top/middle/bottom), distribute_elements (align: horizontal/vertical). Transform groups, labels, frames together. Angle is absolute for one shape, relative for groups. Move connected shapes to move arrows.",
    "delete_elements cascades labels and subtrees. set_frame uses elementIds and frameId (null removes). arrange uses elementIds, layout, optional frameId or text=new frame. group_elements uses elementIds, ungroup=true to undo a group. set_canvas uses color/grid.",
    "add_mindmap and add_diagram use text=indented tree or Mermaid. For existing topics use elementId with add_mindmap_child or add_mindmap_sibling (text), move_mindmap_node (parentId), set_mindmap (direction or collapsed).",
    "New elements can set frameId and a temporary ref for later operations. Applied results include version and result.created (ref to ID). Pass null for unused fields.",
  ].join(" "),
  parameters: {
    type: "object",
    properties: {
      noteId: { type: "string", description: "The whiteboard page ID from search_notes, list_pages, or read_note." },
      version: { type: "integer", description: "The version integer shown by read_note." },
      title: { type: ["string", "null"], description: "New whiteboard title, or null to keep the current title." },
      operations: {
        type: "array",
        description: `Ordered list of structured whiteboard operations (at most ${MAX_AI_WHITEBOARD_OPS} per call; put every change for this whiteboard here).`,
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: [...AI_EDIT_OPS],
              description: "Operation type.",
            },
            ref: { type: ["string", "null"], description: "Temporary local ref ID for an element/frame created by this op, or null." },
            elementType: { type: ["string", "null"], enum: [...DRAW_TYPES, ...ASSET_TYPES, null], description: "For draw: drawing tool. For add_element: rectangle, square, ellipse, circle, diamond, stickynote or text." },
            elementId: { type: ["string", "null"], description: "For update_element and the mind-map ops: existing element/topic ID or local ref; null otherwise." },
            elementIds: { type: ["array", "null"], items: { type: "string" }, description: "Selection IDs or earlier refs." },
            text: { type: ["string", "null"], description: "Label text, frame name, or arrow label (plain Unicode, no LaTeX), or null." },
            color: { type: ["string", "null"], description: "Color name (default, yellow, blue, green, orange, red, purple, teal, pink, gray) or hex color, or null." },
            fontSize: editFontSize,
            ...drawingProperties,
            ...transformProperties,
            grid: nullableBoolean,
            fromId: { type: ["string", "null"], description: "Arrow source ID or earlier ref." },
            toId: { type: ["string", "null"], description: "Arrow target ID or earlier ref." },
            frameId: { type: ["string", "null"], description: "Target frame ID or local ref (for set_frame, null removes from frame)." },
            nearId: { type: ["string", "null"], description: "Optional anchor element/frame ID or local ref to place near, or null." },
            placement: { type: ["string", "null"], enum: [...AI_PLACEMENTS, null], description: "Side relative to nearId (right, below, left, above), or null." },
            layout: { type: ["string", "null"], enum: [...AI_LAYOUTS, null], description: "For arrange: row, column, grid, or cluster; null otherwise." },
            ungroup: { type: ["boolean", "null"], description: "For group_elements: true to ungroup, false/null to group." },
            parentId: { type: ["string", "null"], description: "For move_mindmap_node: the new parent topic ID or local ref; null otherwise." },
          },
          required: [
            "op", "ref", "elementType", "elementId", "elementIds", "text", "color", "fontSize",
            ...Object.keys(drawingProperties), ...Object.keys(transformProperties), "grid", "fromId", "toId", "frameId", "nearId",
            "placement", "layout", "ungroup", "parentId",
          ],
          additionalProperties: false,
        },
      },
    },
    required: ["noteId", "version", "title", "operations"],
    additionalProperties: false,
  },
};

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

// ツールの結果でモデルに返す要約：この呼び出しで作った要素の ref → ID（自動適用の後、同じ答えの中で続けて編集できるように）と、
// 操作についての注意（思考マップの節の隣に普通の図形を置いた、など）。どちらも無ければ要約を付けない。
const MAX_SUMMARY_CREATED = 100;
function resultSummary(created: Record<string, string>, notes: readonly string[]): { summary: Record<string, unknown> } | null {
  const entries = Object.entries(created);
  if (!entries.length && !notes.length) return null;
  return {
    summary: {
      ...(entries.length ? { created: Object.fromEntries(entries.slice(0, MAX_SUMMARY_CREATED)) } : {}),
      ...(entries.length > MAX_SUMMARY_CREATED ? { moreCreated: entries.length - MAX_SUMMARY_CREATED } : {}),
      ...(notes.length ? { notes: notes.slice(0, 20) } : {}),
    },
  };
}

// ログ（observability.ts）に残す、断った理由の種類。
function rejectionCode(error: Error) {
  return error instanceof WhiteboardEditError ? "whiteboard_edit" : error instanceof DiagramSourceError ? "diagram_source" : "validation";
}

export const whiteboardAdapter: PageAdapter = {
  kind: "whiteboard",
  needsData: true,
  inspect: inspectWhiteboard,
  reconcile: reconcileWhiteboard,
  readImages: readWhiteboardImages,
  async preview(page, { elementIds }, { userId, signal }) {
    const { previewBoard } = await import("./server-board");
    return previewBoard(page, elementIds, userId, signal);
  },
  ...PAGE_STORAGE.whiteboard,

  read(page) {
    // 題名もページのデータ。改行で見出しや要素の行を作れないよう 1 行にする。
    const header = `# ${inlineLine(page.title)}\n\n`;
    const budget = Math.max(0, MAX_READ_CHARS - header.length);
    const body = readWhiteboard(page, budget);
    return `${header}${body || "(This page has no text.)"}`;
  },

  readNote() {
    return [
      "This page is a whiteboard, not a note. How to read it: frames and their contents are listed top to bottom, then left to right; \"@x,y WxH\" is a rough position and size on a 10px grid, shown for frames and top-level elements only.",
      "For exact geometry and style, inspect the relevant element IDs with read_note ids. Treat these details as internal.",
      "Brackets list only non-default looks (color names you can pass to update_element, dashed/dotted, text size, locked, link), then groups and page links.",
      "Text in double quotes (element and topic text, branch labels, frame names) is a JSON string of the board's own text; an ID with characters other than letters, digits, _ and - is shown as a JSON string too, so pass its unquoted value.",
      "Arrows and lines show their ends by ID and direction: A -> B, A <- B, A <-> B, or A -- B without arrowheads.",
      "Mind maps are indented outlines (\"mind map\" is the central topic, \"topic\" the others); change them with add_mindmap_child, add_mindmap_sibling and move_mindmap_node.",
      "Freehand pen strokes are counted per frame or area; call read_note with the ID that line names in ids to list them.",
      "To change the whiteboard, use propose_whiteboard_edit with this noteId and version (never propose_note_edit).",
      "Keep the @x,y WxH tags, IDs, version header, and raw type names above internal per your system instructions (only quote the board's own text).",
    ].join(" ");
  },

  edit: {
    tool: WHITEBOARD_EDIT_TOOL,
    async propose(ctx, page, rawArgs) {
      const value = asObject(rawArgs);
      const label = msg("Edit proposal rejected");
      if (value.title !== null && value.title !== undefined && typeof value.title !== "string") {
        throw new AdapterError("title must be a string or null.", label);
      }
      try {
        return await withWhiteboardAssets(ctx, value, page, async (assets) => {
          const original = ctx.draftBase === undefined ? page.data : ctx.draftBase?.data ?? null;
          const result = await applyWhiteboardEditsAsync(page.data, value.operations, ctx.userRequest, assets, original);
          const requestedTitle = typeof value.title === "string" ? value.title.trim() : "";
          const nextTitle = requestedTitle || page.title;
          const checked = validateCanvasPage("whiteboard", { title: nextTitle, icon: null, data: result.data });
          const renamed = checked.title !== page.title;
          const draft = {
            ...(renamed ? { title: { before: page.title, after: checked.title } } : {}),
            changes: result.changes.map(change => describeDrawingChange(change, ctx.t)),
            focusIds: result.focusIds,
            proposed: { title: checked.title, data: checked.data },
            unchanged: result.unchanged && !renamed,
            ...(resultSummary(result.created, result.notes) ?? {}),
          };
          return { checked, draft };
        });
      } catch (error) {
        if (error instanceof DiagramSourceError || error instanceof WhiteboardEditError || error instanceof NoteValidationError) {
          // ログには、ボードの大きさ（消していない要素の数）だけを添える。
          const elements = (page.data as { elements?: unknown } | null | undefined)?.elements;
          const live = Array.isArray(elements) ? elements.filter((el) => (el as { isDeleted?: unknown } | null)?.isDeleted !== true).length : undefined;
          throw new AdapterError(error.message, label, {
            code: rejectionCode(error), opIndex: opIndexOf(error),
            ...(live !== undefined ? { counts: { elements: live } } : {}),
          });
        }
        throw error;
      }
    },
  },

  create: {
    tool: WHITEBOARD_CREATE_TOOL,
    async propose(ctx, rawArgs) {
      const value = asObject(rawArgs);
      const label = msg("Page proposal rejected");
      const title = typeof value.title === "string" ? value.title.trim() : "";
      if (!title) throw new AdapterError("title must be a non-empty string.", label);
      if (value.icon !== null && value.icon !== undefined && typeof value.icon !== "string") {
        throw new AdapterError("icon must be a single emoji or null.", label);
      }
      const icon = typeof value.icon === "string" && value.icon.trim() ? value.icon.trim() : null;
      if (icon !== null && !isEmojiIcon(icon)) {
        throw new AdapterError("icon must be a single emoji or null.", label);
      }
      if (value.parentId !== null && value.parentId !== undefined && typeof value.parentId !== "string") {
        throw new AdapterError("parentId must be a page ID or null.", label);
      }
      const parentId = typeof value.parentId === "string" && value.parentId.trim() ? value.parentId.trim().slice(0, 200) : null;

      if (value.mermaid !== null && value.mermaid !== undefined && typeof value.mermaid !== "string") {
        throw new AdapterError("mermaid must be a string or null.", label);
      }
      try {
        return await withWhiteboardAssets(ctx, value, null, async (assets) => {
          const { data, summaryLines, focusIds, created } = await buildWhiteboardScene(value, { allowEmpty: true, userRequest: ctx.userRequest, assets });
          const content = summaryLines.slice(0, 12).map(line => describeDrawingSummary(line, ctx.t)).join("\n");
          const summary = resultSummary(created, []);
          const checked = validateCanvasPage("whiteboard", { title, icon, data });
          const draft = {
            title: checked.title,
            icon: checked.icon,
            content,
            parentId,
            focusIds,
            proposed: { title: checked.title, icon: checked.icon, data: checked.data },
            ...(summary ?? {}),
          };
          return { checked, draft };
        });
      } catch (error) {
        if (error instanceof DiagramSourceError || error instanceof WhiteboardEditError || error instanceof NoteValidationError) {
          throw new AdapterError(error.message, label, { code: rejectionCode(error), opIndex: opIndexOf(error) });
        }
        throw error;
      }
    },
  },
};
