import { isEmojiIcon } from "@/lib/emoji-icon";
import { validateCanvasPage } from "@/lib/canvas-document";
import { NoteValidationError } from "@/lib/note-document";
import { msg } from "@/lib/i18n/translate";
import { AdapterError, MAX_READ_CHARS, type AdapterContext, type PageAdapter } from "@/lib/page-ai/adapter";
import { opIndexOf } from "@/lib/page-ai/observability";
import { inlineLine, readWhiteboard } from "@/lib/page-ai/canvas-adapter";
import { readWhiteboardImages } from "@/lib/page-ai/whiteboard-images";
import { canvasStorage } from "@/lib/page-ai/storage";
import { buildWhiteboardScene } from "@/lib/whiteboard/ai-scene";
import { DRAW_TYPES } from "@/lib/whiteboard/ai-drawing";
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
const drawingProperties = {
  x: nullableNumber, y: nullableNumber, width: nullableNumber, height: nullableNumber,
  angle: { ...nullableNumber, description: "Clockwise degrees." },
  points: { type: ["array", "null"], items: point, description: "2–2000 [x,y] pairs. Absolute unless both x and y are specified." },
  fromPoint: { ...point, type: ["array", "null"] },
  toPoint: { ...point, type: ["array", "null"] },
  pressures: { type: ["array", "null"], items: { type: "number" }, description: "Pen pressure 0–1 per point." },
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
  link: { ...nullableString, description: "Only explicitly requested http, https or mailto links." },
  locked: nullableBoolean,
  direction: optionalChoice("right", "both"),
};
const createFontSize = { type: ["number", "null"], description: "Font size 10–120 px (small=16, medium=20, large=28, xl=36)." };
const editFontSize = { type: ["string", "null"], description: `Text size preset (${AI_FONT_SIZES.join(", ")}); for draw, you may also pass a pixel string "10"–"120".` };
const elementProperties = {
  type: { type: "string", enum: [...DRAW_TYPES, "frame", "mindmap", "mermaid"] },
  ref: nullableString, frameRef: nullableString, name: nullableString, text: nullableString, color: nullableString,
  source: { ...nullableString, description: "Indented mindmap or Mermaid source." },
  fromRef: nullableString, toRef: nullableString,
  fontSize: createFontSize,
  ...drawingProperties,
};

const WHITEBOARD_CREATE_TOOL = {
  name: "propose_whiteboard_create",
  description:
    WHITEBOARD_TOOL_GUIDANCE + " Propose a brand-new whiteboard in the user's NoteFable Workspace. This does NOT create anything unless the user turned on auto-apply: the user sees a visual preview and must approve it, so never say the whiteboard was created unless the tool result says it was applied. Combine freeform elements, a `mermaid` diagram string (flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, timeline, gantt, quadrantChart, or mindmap) and structured `frames` / `items` / `connections` (or all null for an empty whiteboard). Structured boards are laid out for you: frames in a row (or `frameLayout` column/grid), items inside their frame, and connected items outside frames in left-to-right layers. Use plain Unicode for math (no LaTeX). `icon` is a single emoji or null; `parentId` puts it inside another page or null for top-level. When the board is created right away, the result includes its noteId, version and result.created (ref -> element ID) so you can edit it in the same answer.",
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
  description:
    `Propose structured edits to an existing whiteboard (kind whiteboard only). This does NOT change the whiteboard unless auto-apply is on: the user reviews a before/after preview before applying, so never say the whiteboard was updated unless the tool result says it was applied. Call read_note first and pass its noteId and version. ${WHITEBOARD_TOOL_GUIDANCE} For freeform additions use "draw" (elementType, geometry and style, optional frameId and ref; bind arrow ends with fromId/toId or a point on the free end). Use "add_mindmap" or "add_diagram" (text=indented tree or Mermaid source, optional x,y or nearId/placement, frameId, ref). "set_canvas" takes color and/or grid. Other operations use automatic layout. Put ALL operations for one request in a single call (up to ${MAX_AI_WHITEBOARD_OPS}): a second propose_whiteboard_edit on the same whiteboard in the same answer is based on the same version, so it becomes a separate proposal that cannot be applied after the first one. Supported ops: "add_element" (elementType, text, color, fontSize, frameId, nearId, placement, ref), "add_frame" (text=frame name, elementIds=optional existing items to wrap, nearId, placement, ref), "connect" (fromId, toId, text=optional label, color, strokeStyle, ref), "update_element" (elementId, text, color, stroke and fill settings, roughness, roundness, opacity, angle, fontFamily, fontSize or arrowheads; use none to remove a head), "delete_elements" (elementIds; cascades bound text & mind-map subtrees), "set_frame" (elementIds, frameId or null to remove from frame), "arrange" (elementIds, layout=row|column|grid|cluster, optional frameId or text=new frame name, ref), "group_elements" (elementIds, ungroup=true|false), "add_mindmap_child" (elementId=parent topic, text, ref), "add_mindmap_sibling" (elementId=topic, text, ref; on the central topic it adds a child), "move_mindmap_node" (elementId=topic, parentId=new parent topic, in the same or another mind map). read_note shows mind maps as indented outlines; to grow one use the add_mindmap_* ops (add_element + connect next to a topic only draws a separate shape). Give new elements, frames and topics a temporary \`ref\` so later operations in the same call can use it; a ref works only in operations after the one that defines it and is not kept between calls. When the edit is applied, the result includes the new version and result.created (ref -> element ID) for follow-up edits; result.notes lists hints about the operations. Pass null for fields unused by an operation.`,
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
            elementType: { type: ["string", "null"], enum: [...DRAW_TYPES, null], description: "For draw: drawing tool. For add_element: rectangle, square, ellipse, circle, diamond, stickynote or text." },
            elementId: { type: ["string", "null"], description: "For update_element and the mind-map ops: existing element/topic ID or local ref; null otherwise." },
            elementIds: { type: ["array", "null"], items: { type: "string" }, description: "For delete_elements, set_frame, arrange, group_elements, or add_frame; null otherwise." },
            text: { type: ["string", "null"], description: "Label text, frame name, or arrow label (plain Unicode, no LaTeX), or null." },
            color: { type: ["string", "null"], description: "Color name (default, yellow, blue, green, orange, red, purple, teal, pink, gray) or hex color, or null." },
            fontSize: editFontSize,
            ...drawingProperties,
            grid: nullableBoolean,
            fromId: { type: ["string", "null"], description: "For connect or draw: source element ID or local ref; null otherwise." },
            toId: { type: ["string", "null"], description: "For connect or draw: target element ID or local ref; null otherwise." },
            frameId: { type: ["string", "null"], description: "Target frame ID or local ref (for set_frame, null removes from frame)." },
            nearId: { type: ["string", "null"], description: "Optional anchor element/frame ID or local ref to place near, or null." },
            placement: { type: ["string", "null"], enum: [...AI_PLACEMENTS, null], description: "Side relative to nearId (right, below, left, above), or null." },
            layout: { type: ["string", "null"], enum: [...AI_LAYOUTS, null], description: "For arrange: row, column, grid, or cluster; null otherwise." },
            ungroup: { type: ["boolean", "null"], description: "For group_elements: true to ungroup, false/null to group." },
            parentId: { type: ["string", "null"], description: "For move_mindmap_node: the new parent topic ID or local ref; null otherwise." },
          },
          required: [
            "op", "ref", "elementType", "elementId", "elementIds", "text", "color", "fontSize",
            ...Object.keys(drawingProperties), "grid", "fromId", "toId", "frameId", "nearId",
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
  readImages: readWhiteboardImages,
  ...canvasStorage("whiteboard"),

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
    async propose(ctx: AdapterContext & { userRequest?: string }, page, rawArgs) {
      const value = asObject(rawArgs);
      const label = msg("Edit proposal rejected");
      if (value.title !== null && value.title !== undefined && typeof value.title !== "string") {
        throw new AdapterError("title must be a string or null.", label);
      }
      try {
        const result = await applyWhiteboardEditsAsync(page.data, value.operations, ctx.userRequest);
        const requestedTitle = typeof value.title === "string" ? value.title.trim() : "";
        const nextTitle = requestedTitle || page.title;
        const checked = validateCanvasPage("whiteboard", { title: nextTitle, icon: null, data: result.data });
        const renamed = checked.title !== page.title;
        return {
          ...(renamed ? { title: { before: page.title, after: checked.title } } : {}),
          changes: result.changes,
          focusIds: result.focusIds,
          proposed: { title: checked.title, data: checked.data },
          unchanged: result.unchanged && !renamed,
          ...(resultSummary(result.created, result.notes) ?? {}),
        };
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
    async propose(ctx: AdapterContext & { userRequest?: string }, rawArgs) {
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
        const { data, summaryLines, focusIds, created } = await buildWhiteboardScene(value, { allowEmpty: true, userRequest: ctx.userRequest });
        const content = summaryLines.slice(0, 12).join("\n");
        const summary = resultSummary(created, []);
        const checked = validateCanvasPage("whiteboard", { title, icon, data });
        return {
          title: checked.title,
          icon: checked.icon,
          content,
          parentId,
          focusIds,
          proposed: { title: checked.title, icon: checked.icon, data: checked.data },
          ...(summary ?? {}),
        };
      } catch (error) {
        if (error instanceof DiagramSourceError || error instanceof WhiteboardEditError || error instanceof NoteValidationError) {
          throw new AdapterError(error.message, label, { code: rejectionCode(error), opIndex: opIndexOf(error) });
        }
        throw error;
      }
    },
  },
};
