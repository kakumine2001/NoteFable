import { isEmojiIcon } from "@/lib/emoji-icon";
import { assertCanvasFilesOwner, validateCanvasPage } from "@/lib/canvas-document";
import { createAttachmentResolver } from "@/lib/note-attachments";
import { NoteValidationError } from "@/lib/note-document";
import { msg } from "@/lib/i18n/translate";
import { PageEditError } from "@/lib/page-edit";
import { AdapterError, MAX_READ_CHARS, type AdapterContext, type PageAdapter } from "@/lib/page-ai/adapter";
import { opIndexOf } from "@/lib/page-ai/observability";
import { readSlides } from "@/lib/page-ai/canvas-adapter";
import { canvasStorage } from "@/lib/page-ai/storage";
import { inspectSlides } from "./inspect";
import { reconcileSlides } from "./draft-changes";
import { pendingSlideImageTasks } from "@/lib/slides/ai-build";
import { cleanText, MAX_SLIDE_IMAGE_PROMPT_CHARS } from "@/lib/slides/ai-wizard";
import { discardStoredFiles } from "@/lib/stored-files";
import { LAYOUT_IDS, SLIDE_TRANSITIONS } from "@/lib/slides/model";
import { SLIDE_THEMES } from "@/lib/slides/themes";
import {
  applySlidesEdits,
  buildAiSlidesDeck,
  MAX_AI_CREATE_SLIDES,
  MAX_AI_SLIDES_OPS,
  MAX_SLIDE_BODY_CHARS,
  SLIDE_THEME_IDS,
  SLIDE_THEME_MODES,
  slideBodyImageLines,
  SlidesEditError,
  type CreateSlideInput,
} from "@/lib/slides/ai-edit";

// スライド（幻灯片）の AI アダプター（SA2）。
// ツール名（propose_slides_create / propose_slides_edit）は履歴に残るため、公開後に変更しない。
// OpenAI / DeepSeek の strict: true と Anthropic Messages API の両方で通る JSON Schema を使い、座標は一切要求しない。

// 主題の ID と、画面に出る名前（利用者は「Bold」「Warm」のように名前で言う）。
const THEME_NAMES = SLIDE_THEMES.map((theme) => `${theme.id} ("${theme.name}")`).join(", ");

// 版式ごとに、title と body が入る置き場所（role）。
const LAYOUT_ROLES = "title and section: title → title, body → subtitle (one short line); bullets: title → title, body → body; twoColumn: body is split into body and body2; imageText: title → title, body → body beside the image slot; quote: body → quote, title → attribution; fullImage: body → caption over the image slot; blank: no placeholders (body becomes a plain text box)";

// 題名と本文の書き方（read_note と同じ Markdown）。
const TEXT_FORMAT = "Titles and bodies use the same Markdown that read_note shows: **bold**, *italic*, ~~strike~~, `code`, [text](https://link) and LaTeX $...$; write a literal $, *, `, [ or \\ with a backslash (\\$5). Underline, text color and size cannot be written; they stay on text you leave unchanged.";

// 画像の置き方（チャットの画像と、あとで作る画像）。
const IMAGES = "Images: a body line `![caption](attachment:ID)` puts an image the user sent in this chat on the slide (IDs from list_chat_attachments). imagePrompt queues an image to generate into the image slot of layout imageText or fullImage (null layout uses imageText); it is generated only after the user applies the proposal and starts it from the editor banner (it uses their image allowance), so never say the image exists. A layout with an image slot but no image or imagePrompt shows an empty area, so do not pick imageText or fullImage for a slide without an image.";

// 収まり・重なりの確かめ（文字が切れる・重なる変更は断る）。
const FIT_RULES = "Text is measured: an edit that would leave text cut off or on top of other text is rejected with the reason (set_layout also lists the layouts that fit); shorten the text, use split_slide, or pick a layout that fits. Body text that does not fit its slide moves to automatic continuation slides.";

const IMAGE_PROMPT_FIELD = `For update_slide, add_slide, set_layout and new slides: a one-line description (at most ${MAX_SLIDE_IMAGE_PROMPT_CHARS} characters) of an image to generate into the slide's image slot (layout imageText, fullImage, or null: a slide without an image slot moves to imageText). Generated only after the user applies and starts it in the editor. null otherwise.`;

const SLIDES_CREATE_TOOL = {
  name: "propose_slides_create",
  description:
    `Propose a brand-new slide deck in the user's NoteFable Workspace. This does NOT create anything unless the user turned on auto-apply: the user sees a visual preview and must approve it, so never say the slide deck was created unless the tool result says it was applied. Never output pixel coordinates; layout and pagination are computed automatically on the server. Pass up to ${MAX_AI_CREATE_SLIDES} entries in \`slides\`; each entry becomes one slide (plus automatic continuation slides if body content overflows; put a cover slide first with layout="title" if desired). \`body\` supports Markdown (bullets, numbered lists, code blocks, LaTeX math $...$ / $$...$$, and GFM tables). ${TEXT_FORMAT} ${IMAGES} ${FIT_RULES} Where title and body go on each layout: ${LAYOUT_ROLES}. \`theme\` picks one of the 8 built-in themes (${THEME_NAMES}) and mode ("light" or "dark"). \`icon\` is a single emoji or null; \`parentId\` puts the deck inside another page or null for top-level.`,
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
          },
          required: ["title", "body", "notes", "layout", "section", "imagePrompt"],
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
    `Propose structured edits to an existing slide deck (kind slides only). This does NOT change the slide deck unless auto-apply is on: the user reviews a before/after visual preview before applying, so never say the slide deck was updated unless the tool result says it was applied. Call read_note first and pass its noteId and version. ALWAYS target slides by their stable slide.id from read_note (never by slide number!). Never output pixel coordinates. Up to ${MAX_AI_SLIDES_OPS} operations per call; put all changes for one slide deck in a single call (separate proposals for the same deck are based on the same version, so only one of them could be applied). Supported ops: "update_slide" (slideId + any of title, body Markdown, notes, layout, hidden, transition, section, imagePrompt; section "" removes the section break that starts at this slide; keeps existing images/whiteboard frames/shapes/lines, other free text boxes, role text the body does not replace (such as a subtitle) and existing tables unless body includes a replacement table, placing the new body around them; on a slide whose body text sits in one large free text box (common in imported PowerPoint slides) body rewrites that box in place, and if several boxes could be the body it is rejected with their IDs: then use update_element on the right one), "update_element" (slideId, elementId, body Markdown; rewrites ONLY that text or shape element without touching other elements on the slide, and also applies non-empty notes, hidden, transition or section to its slide), "delete_element" (slideId, elementId; removes one specific element such as an obsolete table, image or free text box), "set_layout" (slideId, layout, optional imagePrompt for imageText/fullImage; never drops content), "split_slide" (slideId -> first slide uses title/body/notes/layout like update_slide (null title keeps the title; its images, free text boxes, subtitle and tables stay on the first slide unless secondBody has a table), second slide uses secondTitle/secondBody/secondNotes/secondLayout, optional ref), "merge_slides" (slideIds [2+], optional title/body/notes/layout/hidden/transition/section), "add_slide" (afterSlideId or atStart=true for beginning or both null for end, title, body, notes, layout, hidden, transition, section, imagePrompt, optional ref), "duplicate_slide" (slideId; copies the slide with new element IDs right after it, or after afterSlideId / at the start with atStart=true; optional ref), "delete_slides" (slideIds), "reorder_slides" (slideIds as full permutation or subset + afterSlideId/atStart), "restyle_deck" (themeId: ${THEME_NAMES}; themeMode light|dark — slides that read_note lists under fixed colors keep their colors; optional slideLayouts [{slideId, layout}] — omit slides whose layout should not change; a slide whose text would not fit the new layout, or that has no image for imageText/fullImage, keeps its layout and the result warns; strictly preserves 100% of slide text, inline formatting, links, tables, media, shapes and speaker notes). ${TEXT_FORMAT} ${IMAGES} ${FIT_RULES} Where title and body go on each layout: ${LAYOUT_ROLES}. Pass null for fields an operation does not use; content in a field the operation does not use is rejected. Errors start with operations[i] (op slideId) to name the operation to fix.`,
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
              enum: [
                "update_slide",
                "update_element",
                "delete_element",
                "set_layout",
                "split_slide",
                "merge_slides",
                "add_slide",
                "duplicate_slide",
                "delete_slides",
                "reorder_slides",
                "restyle_deck",
              ],
              description: "Operation type.",
            },
            slideId: { type: ["string", "null"], description: "Target stable slide ID (from read_note or earlier local ref) for update_slide, update_element, delete_element, set_layout, split_slide, duplicate_slide; null otherwise." },
            elementId: { type: ["string", "null"], description: "Target stable element ID (from read_note) for update_element or delete_element; null otherwise." },
            slideIds: { type: ["array", "null"], items: { type: "string" }, description: "Target stable slide IDs for merge_slides (2+), delete_slides (1+), or reorder_slides; null otherwise." },
            afterSlideId: { type: ["string", "null"], description: "For add_slide / reorder_slides / duplicate_slide: insert immediately after this stable slide ID, or null." },
            atStart: { type: ["boolean", "null"], description: "For add_slide / reorder_slides / duplicate_slide when afterSlideId is null: true to insert at start; false/null appends at the end (duplicate_slide: right after the original)." },
            ref: { type: ["string", "null"], description: "Optional temporary local ref ID for a slide created by add_slide, duplicate_slide or the second slide of split_slide, or null." },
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
            imagePrompt: { type: ["string", "null"], description: IMAGE_PROMPT_FIELD },
          },
          required: [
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
  entries: unknown,
  keys: readonly string[],
  work: (resolved: unknown) => { draft: T; filePaths: readonly string[] },
): Promise<T & { copiedFiles?: string[] }> {
  // 参照は、本文を読む parseBodyMarkdown（slides/ai-edit.ts）が画像として置く行からだけ探す。
  const resolver = createAttachmentResolver(ctx.userId, ctx.sessionId, ctx.excludeMessageIds, slideBodyImageLines);
  try {
    let resolved = entries;
    if (Array.isArray(entries)) {
      const copies = entries.map((entry) => (entry && typeof entry === "object" && !Array.isArray(entry) ? { ...entry as Record<string, unknown> } : entry));
      const slots = copies.flatMap((entry) => (entry && typeof entry === "object"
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
  ...canvasStorage("slides"),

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
      return withSlideAttachments(ctx, label, value.operations, ["body", "secondBody"], (operations) => {
        try {
          const result = applySlidesEdits(page.data, operations);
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

      return withSlideAttachments(ctx, label, value.slides ?? [], ["body"], (slides) => {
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
