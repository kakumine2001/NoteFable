import { isEmojiIcon } from "@/lib/emoji-icon";
import { assertCanvasFilesOwner, MAX_SLIDE_ELEMENTS, validateCanvasPage } from "@/lib/canvas-document";
import { createAttachmentResolver } from "@/lib/note-attachments";
import { NoteValidationError } from "@/lib/note-document";
import { msg } from "@/lib/i18n/translate";
import { PageEditError } from "@/lib/page-edit";
import { AdapterError, MAX_READ_CHARS, type AdapterContext, type AdapterPage, type PageAdapter } from "@/lib/page-ai/adapter";
import { opIndexOf } from "@/lib/page-ai/observability";
import { readSlides } from "@/lib/page-ai/canvas-adapter";
import { PAGE_STORAGE } from "@/lib/page-ai/storage";
import { inspectSlides } from "./inspect";
import { reconcileSlides } from "./draft-changes";
import { resolveSlideFrames } from "./slide-frames";
import { pendingSlideImageTasks } from "@/lib/slides/ai-build";
import { cleanText, MAX_SLIDE_IMAGE_PROMPT_CHARS } from "@/lib/slides/ai-wizard";
import { discardStoredFiles } from "@/lib/stored-files";
import { ADD_ELEMENT_TYPES, ELEMENT_ACTIONS } from "@/lib/slides/ai-elements";
import { ELEMENT_STYLES, INLINE_STYLES } from "@/lib/slides/ai-element-style";
import { COLOR_TOKENS, LAYOUT_IDS, SHAPE_KINDS, SLIDE_TRANSITIONS } from "@/lib/slides/model";
import { SLIDE_THEMES } from "@/lib/slides/themes";
import {
  applySlidesEdits,
  buildAiSlidesDeck,
  MAX_AI_CREATE_SLIDES,
  MAX_AI_SLIDES_OPS,
  MAX_SLIDE_BODY_CHARS,
  SLIDES_EDIT_OPS,
  SLIDE_THEME_IDS,
  SLIDE_THEME_MODES,
  slideBodyImageLines,
  SlidesEditError,
  type CreateSlideInput,
} from "@/lib/slides/ai-edit";

// スライド（幻灯片）の AI アダプター（SA2）。
// ツール名（propose_slides_create / propose_slides_edit）は履歴に残るため、公開後に変更しない。
// OpenAI / DeepSeek の strict: true と Anthropic Messages API の両方で通る JSON Schema を使う。

// 主題の ID と、画面に出る名前（利用者は「Bold」「Warm」のように名前で言う）。
const THEME_NAMES = SLIDE_THEMES.map((theme) => `${theme.id} ("${theme.name}")`).join(", ");

// 版式ごとに、title と body が入る置き場所（role）。
const LAYOUT_ROLES = "title and section: title → title, body → subtitle (one short line); bullets: title → title, body → body; twoColumn: body is split into body and body2; imageText: title → title, body → body beside the image slot; quote: body → quote, title → attribution; fullImage: body → caption over the image slot; blank: no placeholders (body becomes a plain text box)";

// 題名と本文の書き方（read_note と同じ Markdown）。
const TEXT_FORMAT = "Titles and bodies use the same Markdown that read_note shows: **bold**, *italic*, ~~strike~~, `code`, [text](https://link) and LaTeX $...$; write a literal $, *, `, [ or \\ with a backslash (\\$5). Existing underline, color and size stay on unchanged text. Use spans on individual elements for inline formatting.";

// 画像の置き方（チャットの画像と、あとで作る画像）。
const IMAGES = "Images: a body line `![caption](attachment:ID)` puts an image the user sent in this chat on the slide (IDs from list_chat_attachments). imagePrompt queues an image to generate into the image slot of layout imageText or fullImage (null layout uses imageText); it is generated only after the user applies the proposal and starts it from the editor banner (it uses their image allowance), so never say the image exists. A layout with an image slot but no image or imagePrompt shows an empty area, so do not pick imageText or fullImage for a slide without an image.";

// 収まり・重なりの確かめ（文字が切れる・重なる変更は断る）。
const FIT_RULES = "Text is measured: an edit that would leave text cut off or on top of other text is rejected with the reason (set_layout also lists the layouts that fit); shorten the text, use split_slide, or pick a layout that fits. Body text that does not fit its slide moves to automatic continuation slides.";

const IMAGE_PROMPT_FIELD = `For update_slide, add_slide, set_layout and new slides: a one-line description (at most ${MAX_SLIDE_IMAGE_PROMPT_CHARS} characters) of an image to generate into the slide's image slot (layout imageText, fullImage, or null: a slide without an image slot moves to imageText). Generated only after the user applies and starts it in the editor. null otherwise.`;

// null を許すのはスカラーと配列のみ。項目を増やしても required を漏らさない。
const optionalString = { type: ["string", "null"] };
const optionalNumber = { type: ["number", "null"] };
const optionalInteger = { type: ["integer", "null"] };
const optionalBoolean = { type: ["boolean", "null"] };
const optionalChoice = (values: readonly string[]) => ({ ...optionalString, enum: [...values, null] });
const optionalArray = (items: object, description: string) => ({ type: ["array", "null"], items, description });
const strictObject = (properties: Record<string, object>) => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });

const COLORS = `Use #rrggbb or theme colors ${COLOR_TOKENS.join(", ")}.`;
const APPEARANCE_FIELDS = {
  background: { ...optionalString, description: `Slide background. ${COLORS} "background" resets it.` },
  sectionBreak: { ...optionalBoolean, description: 'true starts a section here (section="" for unnamed), false joins the previous section.' },
};
const ELEMENT_FIELDS = {
  elementType: optionalChoice(ADD_ELEMENT_TYPES),
  boardId: { ...optionalString, description: "For a whiteboard element, saved whiteboard page ID to snapshot. On update, repeat it to refresh or replace the snapshot." },
  frameId: { ...optionalString, description: "Whiteboard frame ID, or null for the whole board." },
  x: optionalNumber, y: optionalNumber, w: optionalNumber, h: optionalNumber,
  rotation: { ...optionalNumber, description: "Clockwise degrees (-360 to 360). For lines use flipH/flipV." },
  opacity: { ...optionalNumber, description: "0.05 to 1." },
  shape: optionalChoice(SHAPE_KINDS),
  alt: { ...optionalString, description: "Image description (up to 500 characters)." },
  style: optionalArray(strictObject({
    property: { type: "string", enum: ELEMENT_STYLES }, value: { type: "string" },
  }), `Only changed properties, all values as strings. ${COLORS} Booleans "true"/"false". Text/shape: font heading|body|mono, color, size 4–800, align left|center|right|justify, valign top|middle|bottom, lineHeight 0.8–3, bold, italic, fill (none clears). Text: autoHeight. Shape/line: stroke (none clears on shapes), strokeWidth up to 200, dash solid|dash|dot. Line: start/end none|arrow|triangle|oval, flipH/flipV. Image: fit cover|contain, radius 0–540. Table: font, size 6–200, color, border, headerFill, header.`),
  spans: optionalArray(strictObject({
    text: { type: "string" }, occurrence: optionalInteger, property: { type: "string", enum: [...INLINE_STYLES] }, value: { type: "string" },
  }), 'Format literal text in one paragraph after body edits. Give its 1-based occurrence if repeated. Value as a string: "true"/"false" for marks, color, px size, safe link, or paragraph alignment. "none" removes color, size, link or alignment.'),
  rows: optionalArray({ type: "array", items: { type: "string" } }, "Replace the entire table with rectangular plain text, max 50×20, 2000 characters per cell."),
  rowCount: { ...optionalInteger, description: "Resize table from bottom (1–50)." },
  columnCount: { ...optionalInteger, description: "Resize table from right (1–20)." },
  cols: optionalArray({ type: "number" }, "Relative width of each column (0.05–20)."),
  cells: optionalArray(strictObject({ row: { type: "integer" }, column: { type: "integer" }, text: { type: "string" } }), "Individual cell updates, 1-based row and column."),
};
const ELEMENT_GUIDE = 'Place elements on a 1920×1080 canvas in logical px. x,y are top left, w,h are size before rotation. Setting h fixes text height. Lines run along the diagonal (w or h may be 0). Use body Markdown for text/shape, rows or cells for tables, a single ![caption](attachment:ID) body line or imagePrompt for images (queued until the user starts generation). Use style pairs like {"property":"size","value":"48"}.';
const CREATE_ELEMENTS = optionalArray(strictObject({
  ...ELEMENT_FIELDS, body: optionalString, imagePrompt: optionalString, group: optionalString,
}), "Optional precise elements in back-to-front order, placed on the first slide if body paginates. Use the same group label to group elements.");

const SLIDES_CREATE_TOOL = {
  name: "propose_slides_create",
  description:
    `Propose a brand-new slide deck in the user's NoteFable Workspace. This does NOT create anything unless the user turned on auto-apply: the user sees a visual preview and must approve it, so never say the slide deck was created unless the tool result says it was applied. Layout and pagination are automatic. For a custom design use layout blank and elements. ${ELEMENT_GUIDE} Pass up to ${MAX_AI_CREATE_SLIDES} entries in \`slides\`; each entry becomes one slide (plus automatic continuation slides if body content overflows; put a cover slide first with layout="title" if desired). \`body\` supports Markdown (bullets, numbered lists, code blocks, LaTeX math $...$ / $$...$$, and GFM tables). ${TEXT_FORMAT} ${IMAGES} ${FIT_RULES} Where title and body go on each layout: ${LAYOUT_ROLES}. \`theme\` picks one of the 8 built-in themes (${THEME_NAMES}) and mode ("light" or "dark"). \`icon\` is a single emoji or null; \`parentId\` puts the deck inside another page or null for top-level.`,
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "Slide deck title (at most 200 characters)." },
      icon: { type: ["string", "null"], description: "A single emoji icon, or null." },
      parentId: { type: ["string", "null"], description: "Parent page ID to place the slide deck inside, or null." },
      theme: {
        type: "object",
        description: "Deck theme selection. Pass null for themeId or mode to use defaults (simple, light).",
        properties: {
          themeId: {
            type: ["string", "null"],
            enum: [...SLIDE_THEME_IDS, null],
            description: `One of the 8 built-in themes (${THEME_NAMES}), or null for default.`,
          },
          mode: {
            type: ["string", "null"],
            enum: [...SLIDE_THEME_MODES, null],
            description: 'Theme appearance ("light" or "dark"), or null for default.',
          },
        },
        required: ["themeId", "mode"],
        additionalProperties: false,
      },
      slides: {
        type: "array",
        description: `Ordered list of slides to build (at most ${MAX_AI_CREATE_SLIDES} entries; pass [] for a single cover slide).`,
        items: {
          type: "object",
          properties: {
            title: { type: ["string", "null"], description: "Slide heading text (at most 200 characters), or null." },
            body: {
              type: ["string", "null"],
              description: "Slide body Markdown (bullets, numbered lists, code blocks, LaTeX math, GFM tables, and `![caption](attachment:ID)` lines for chat images), or null.",
            },
            notes: { type: ["string", "null"], description: "Optional plain-text speaker notes (at most 20,000 characters), or null." },
            layout: {
              type: ["string", "null"],
              enum: [...LAYOUT_IDS, null],
              description: `Optional slide layout (${LAYOUT_IDS.join(", ")}), or null to choose automatically.`,
            },
            section: { type: ["string", "null"], description: "Optional section row title starting at this slide, or null." },
            imagePrompt: { type: ["string", "null"], description: IMAGE_PROMPT_FIELD },
            ...APPEARANCE_FIELDS,
            hidden: optionalBoolean, transition: optionalChoice(SLIDE_TRANSITIONS), elements: CREATE_ELEMENTS,
          },
          required: ["title", "body", "notes", "layout", "section", "imagePrompt", ...Object.keys(APPEARANCE_FIELDS), "hidden", "transition", "elements"],
          additionalProperties: false,
        },
      },
    },
    required: ["title", "icon", "parentId", "theme", "slides"],
    additionalProperties: false,
  },
};

const SLIDES_EDIT_TOOL = {
  name: "propose_slides_edit",
  description:
    `Propose changes to one slide deck after read_note, using its noteId, version and exact slide/element IDs (never slide numbers). Only say changes were applied when the result confirms it. Put all edits in one call (max ${MAX_AI_SLIDES_OPS} operations). Pass null for unused fields. ` +
    `update_slide changes title, body, notes, layout, hidden, transition, section ("" removes break), background or imagePrompt. It keeps media and free elements, replaces tables only with new tables, rewrites a single large imported body box in place. update_slides sets hidden, background or transition for slideIds or allSlides=true. set_layout preserves content. ` +
    `add_element needs slideId and elementType. update_element changes only the given elementId on slideId, keeping omitted properties and text (body null). It also accepts slide notes, hidden, transition, section. delete_element removes just elementId. ${ELEMENT_GUIDE} ` +
    `arrange_elements uses slideId, elementIds and action, expanding whole groups. Align a single unit to the slide or multiple to each other. Distribute at least three units. Move or duplicate selections with offset [dx,dy] and optional toSlideId, including existing whiteboard frames. ` +
    `add_slide inserts after afterSlideId, atStart=true or at end. duplicate_slide defaults to after its source, with fresh IDs. In this call target copied elements by source ID on the copy. split_slide rewrites slideId and creates a second slide from second* fields. merge_slides combines slideIds (2+), delete_slides removes slideIds, reorder_slides uses a full permutation or subset plus afterSlideId/atStart. ` +
    `restyle_deck changes themeId (${THEME_NAMES}), themeMode or slideLayouts, preserving text, formatting, tables, media and notes. Fixed colors stay. Ill-fitting layouts are skipped with warnings. ${TEXT_FORMAT} ${IMAGES} ${FIT_RULES} Layouts: ${LAYOUT_ROLES}.`,
  parameters: {
    type: "object",
    properties: {
      noteId: { type: "string", description: "The slide deck page ID from search_notes, list_pages, or read_note." },
      version: { type: "integer", description: "The version integer shown by read_note." },
      title: { type: ["string", "null"], description: "New slide deck page title, or null to keep the current title." },
      operations: {
        type: "array",
        description: `Ordered list of structured slide operations (at most ${MAX_AI_SLIDES_OPS} per call; put every change for this deck here).`,
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: SLIDES_EDIT_OPS,
              description: "Operation type.",
            },
            slideId: { ...optionalString, description: "Stable slide ID or earlier local slide ref." },
            ...APPEARANCE_FIELDS, ...ELEMENT_FIELDS,
            allSlides: { ...optionalBoolean, description: "For update_slides, true explicitly selects the entire deck." },
            elementIds: optionalArray({ type: "string" }, "Selection on slideId for arrange_elements (IDs or earlier element refs)."),
            action: optionalChoice(ELEMENT_ACTIONS),
            offset: optionalArray({ type: "number" }, "Move/duplicate by [dx,dy]. For duplicate, choose an offset that avoids text overlaps."),
            toSlideId: { ...optionalString, description: "Move/duplicate to another slide ID or ref." },
            elementId: { type: ["string", "null"], description: "Element ID or earlier element ref for update_element or delete_element." },
            slideIds: { type: ["array", "null"], items: { type: "string" }, description: "Target stable slide IDs for update_slides, merge_slides (2+), delete_slides (1+), or reorder_slides; null otherwise." },
            afterSlideId: { type: ["string", "null"], description: "For add_slide / reorder_slides / duplicate_slide: insert immediately after this stable slide ID, or null." },
            atStart: { type: ["boolean", "null"], description: "For add_slide / reorder_slides / duplicate_slide when afterSlideId is null: true to insert at start; false/null appends at the end (duplicate_slide: right after the original)." },
            ref: { type: ["string", "null"], description: "Temporary name for the new element (add_element or single duplicate) or slide (add_slide, duplicate_slide, second slide of split_slide)." },
            title: { type: ["string", "null"], description: "Slide title (inline Markdown and $math$; for update_slide, add_slide, merge_slides, or first slide of split_slide), or null." },
            body: { type: ["string", "null"], description: "Slide or element body Markdown (bullets, numbered lists, code blocks, math, tables, and `![caption](attachment:ID)` lines for chat images), or null." },
            notes: { type: ["string", "null"], description: "Plain-text speaker notes (pass empty string to clear, null to keep unchanged), or null." },
            layout: { type: ["string", "null"], enum: [...LAYOUT_IDS, null], description: `Slide layout (${LAYOUT_IDS.join(", ")}), or null.` },
            hidden: { type: ["boolean", "null"], description: "For update_slide / add_slide / update_element / merge_slides: hide or show the slide, or null." },
            transition: { type: ["string", "null"], enum: [...SLIDE_TRANSITIONS, null], description: "Slide transition (none, fade, slide), or null." },
            section: { type: ["string", "null"], description: "Section row title starting at this slide (\"\" on update_slide removes the section break at this slide), or null." },
            secondTitle: { type: ["string", "null"], description: "For split_slide: title of the second slide, or null." },
            secondBody: { type: ["string", "null"], description: "For split_slide: body Markdown of the second slide (chat image lines allowed), or null." },
            secondNotes: { type: ["string", "null"], description: "For split_slide: speaker notes of the second slide, or null." },
            secondLayout: { type: ["string", "null"], enum: [...LAYOUT_IDS, null], description: "For split_slide: layout of the second slide, or null." },
            themeId: { type: ["string", "null"], enum: [...SLIDE_THEME_IDS, null], description: `For restyle_deck: built-in theme (${THEME_NAMES}), or null.` },
            themeMode: { type: ["string", "null"], enum: [...SLIDE_THEME_MODES, null], description: 'For restyle_deck: "light" or "dark", or null.' },
            slideLayouts: {
              type: ["array", "null"],
              description: "For restyle_deck: optional per-slide layout changes using stable slide IDs, or null.",
              items: {
                type: "object",
                properties: {
                  slideId: { type: "string", description: "Stable slide ID from read_note." },
                  layout: { type: "string", enum: [...LAYOUT_IDS], description: "Target layout." },
                },
                required: ["slideId", "layout"],
                additionalProperties: false,
              },
            },
            imagePrompt: { ...optionalString, description: "Queue on add_element or update_element for an empty image, or on an image layout. One line, up to 500 characters." },
          },
          required: [
            ...Object.keys(APPEARANCE_FIELDS), ...Object.keys(ELEMENT_FIELDS), "allSlides", "elementIds", "action", "offset", "toSlideId",
            "op", "slideId", "elementId", "slideIds", "afterSlideId", "atStart", "ref",
            "title", "body", "notes", "layout", "hidden", "transition", "section",
            "secondTitle", "secondBody", "secondNotes", "secondLayout",
            "themeId", "themeMode", "slideLayouts", "imagePrompt",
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

// 本文の「![説明](attachment:ID)」（チャットの画像）をノート用のファイルに写して、その URL の行に置き換えた入力を作る。
// 写したファイルのうち最終のデッキに残ったものだけを提案と一緒に返し（保存できなければ枠組みが消す）、
// 使われずに終わったファイルや提案を作れなかったときのファイルはここで消す（容量を占めたままにしない）。
async function withSlideAttachments<T extends object>(
  ctx: AdapterContext,
  label: string,
  page: AdapterPage | null,
  entries: unknown,
  keys: readonly string[],
  work: (resolved: unknown) => { draft: T; filePaths: readonly string[] },
): Promise<T & { copiedFiles?: string[] }> {
  // 参照は、本文を読む parseBodyMarkdown（slides/ai-edit.ts）が画像として置く行からだけ探す。
  const resolver = createAttachmentResolver(ctx.userId, ctx.sessionId, ctx.excludeMessageIds, slideBodyImageLines);
  try {
    let resolved = entries;
    if (Array.isArray(entries)) {
      const copy = (entry: unknown) => entry && typeof entry === "object" && !Array.isArray(entry) ? { ...(entry as Record<string, unknown>) } : entry;
      const copies = entries.map(copy);
      const targets = copies.flatMap((entry) => {
        if (!entry || typeof entry !== "object" || !("elements" in entry) || !Array.isArray(entry.elements)) return [entry];
        if (entry.elements.length > MAX_SLIDE_ELEMENTS) throw new AdapterError("Too many slide elements.", label);
        const elements = entry.elements.map(copy);
        entry.elements = elements;
        return [entry, ...elements];
      });
      const slots = targets.flatMap((entry) => (entry && typeof entry === "object"
        ? keys.flatMap((key) => {
          const raw = (entry as Record<string, unknown>)[key];
          if (typeof raw !== "string") return [];
          // 後段の検証（validateBodyText）と本文の読み込み（前後の空白を除く）と同じ文字にそろえてから参照を探す
          // （先頭の行が全角空白などで始まっていても、参照探しと本文変換が同じ行を読む）。
          // 長すぎる本文は参照を探さず、そのまま検証に断らせる（画像を写す前に。前後の空白を除いた後の長さで上限をすり抜けさせない）。
          const full = cleanText(raw);
          if (full.length > MAX_SLIDE_BODY_CHARS) return [];
          const cleaned = full.trim();
          return cleaned.includes("attachment:") ? [{ entry: entry as Record<string, unknown>, key, cleaned }] : [];
        })
        : []));
      if (slots.length) {
        const markdowns = await resolver(slots.map((slot) => slot.cleaned));
        // 実際に参照を置き換えた欄だけを書き戻す（参照が無かった欄の元の前後空白や改行を変えない）。
        slots.forEach((slot, index) => {
          if (markdowns[index] !== slot.cleaned) slot.entry[slot.key] = markdowns[index];
        });
      }
      await resolveSlideFrames(ctx, targets, resolver.copied, page, label);
      resolved = copies;
    }
    const { draft, filePaths } = work(resolved);
    if (!resolver.copied.length) return draft;
    const used = new Set(filePaths);
    const kept: string[] = [];
    const unused: string[] = [];
    for (const path of resolver.copied) (used.has(path) ? kept : unused).push(path);
    if (unused.length) await discardStoredFiles(unused);
    return kept.length ? { ...draft, copiedFiles: kept } : draft;
  } catch (error) {
    await discardStoredFiles(resolver.copied);
    if (error instanceof PageEditError) throw new AdapterError(error.message, label, { code: "attachment" });
    throw error;
  }
}

export const slidesAdapter: PageAdapter = {
  kind: "slides",
  needsData: true,
  inspect: inspectSlides,
  reconcile: reconcileSlides,
  async preview(page, { slideId }, context) {
    const { renderSlidePreview } = await import("./visual-preview");
    return renderSlidePreview(page, slideId, context);
  },
  ...PAGE_STORAGE.slides,

  read(page) {
    const header = `# ${page.title}\n\n`;
    const budget = Math.max(0, MAX_READ_CHARS - header.length);
    const body = readSlides(page, budget);
    return `${header}${body || "(This page has no text.)"}`;
  },

  readNote() {
    return [
      "This page is a slide deck, not a note. You can read its theme, sections, slides (with stable slide IDs and layouts), elements (with IDs, roles, rich text, tables and image descriptions) and speaker notes.",
      "To change it, use propose_slides_edit with this noteId and version, targeting slides by their stable slide IDs (never propose_note_edit).",
      "Keep the IDs, version header, and raw theme/layout/role/shape IDs above internal per your system instructions (only quote the deck's own text).",
    ].join(" ");
  },

  edit: {
    tool: SLIDES_EDIT_TOOL,
    async propose(ctx, page, rawArgs) {
      const value = asObject(rawArgs);
      const label = msg("Edit proposal rejected");
      if (value.title !== null && value.title !== undefined && typeof value.title !== "string") {
        throw new AdapterError("title must be a string or null.", label);
      }
      return withSlideAttachments(ctx, label, page, value.operations, ["body", "secondBody"], (operations) => {
        try {
          const result = applySlidesEdits(page.data, operations, ctx.t);
          const requestedTitle = typeof value.title === "string" ? value.title.trim() : "";
          const nextTitle = requestedTitle || page.title;
          const checked = validateCanvasPage("slides", { title: nextTitle, icon: null, data: result.data });
          assertCanvasFilesOwner(checked, ctx.userId);
          const renamed = checked.title !== page.title;
          return {
            draft: {
              ...(renamed ? { title: { before: page.title, after: checked.title } } : {}),
              changes: result.changes,
              focusIds: result.focusIds,
              proposed: { title: checked.title, data: checked.data },
              unchanged: result.unchanged && !renamed,
              summary: result.summary,
            },
            filePaths: checked.filePaths,
          };
        } catch (error) {
          if (error instanceof SlidesEditError || error instanceof NoteValidationError) {
            const slides = (page.data as { slides?: unknown } | null | undefined)?.slides;
            throw new AdapterError(error.message, label, {
              code: error instanceof SlidesEditError ? "slides_edit" : "validation", opIndex: opIndexOf(error),
              ...(Array.isArray(slides) ? { counts: { slides: slides.length } } : {}),
            });
          }
          throw error;
        }
      });
    },
  },

  create: {
    tool: SLIDES_CREATE_TOOL,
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
      if (value.slides !== null && value.slides !== undefined && !Array.isArray(value.slides)) {
        throw new AdapterError("slides must be an array.", label);
      }
      if (value.theme !== null && value.theme !== undefined && (typeof value.theme !== "object" || Array.isArray(value.theme))) {
        throw new AdapterError("theme must be an object or null.", label);
      }

      return withSlideAttachments(ctx, label, null, value.slides ?? [], ["body"], (slides) => {
        try {
          const built = buildAiSlidesDeck({
            title,
            theme: (value.theme ?? null) as { themeId?: string | null; mode?: string | null } | null,
            slides: slides as CreateSlideInput[],
          });
          const checked = validateCanvasPage("slides", { title, icon, data: built.data });
          assertCanvasFilesOwner(checked, ctx.userId);
          const pendingImages = pendingSlideImageTasks(built.deck).length;
          return {
            draft: {
              title: checked.title,
              icon: checked.icon,
              content: built.content,
              parentId,
              changes: built.changes,
              focusIds: built.focusIds,
              proposed: { title: checked.title, icon: checked.icon, data: checked.data },
              summary: {
                slides: built.deck.slides.length,
                ...(pendingImages ? { warnings: [`${pendingImages} image${pendingImages === 1 ? " is" : "s are"} queued to generate. They are created only after the user applies the proposal and taps Resume in the editor's banner (it uses their image allowance), so say so instead of saying the images exist.`] } : {}),
              },
            },
            filePaths: checked.filePaths,
          };
        } catch (error) {
          if (error instanceof SlidesEditError || error instanceof NoteValidationError) {
            throw new AdapterError(error.message, label, { code: error instanceof SlidesEditError ? "slides_edit" : "validation", opIndex: opIndexOf(error) });
          }
          throw error;
        }
      });
    },
  },
};
