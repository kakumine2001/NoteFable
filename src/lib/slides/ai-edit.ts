import { prepareNoteMarkdown } from "@/lib/answer-export";
import { english } from "@/lib/page-ai/change-text";
import { SHAPE_LABELS } from "@/lib/slides/shapes";
import {
  MAX_CANVAS_BYTES,
  MAX_SLIDE_ELEMENTS,
  MAX_SLIDE_NOTES,
  MAX_SLIDES,
  validateCanvasData,
  type CanvasData,
} from "@/lib/canvas-document";
import { ATTACHMENT_IMAGE_LINE } from "@/lib/note-attachment-reference";
import { isNoteImageUrl } from "@/lib/note-file-keys";
import { blocksToMarkdown, markdownToBlocks } from "@/lib/note-markdown";
import { safeSlice } from "@/lib/page-ai/clip";
import { withOpIndex, type OpCursor } from "@/lib/page-ai/observability";
import type { ProposalChange } from "@/lib/page-ai/types";
import {
  adaptFixedBackgrounds,
  adoptSlideColors,
  boxesOverlap,
  contentBox,
  describeFitProblems,
  fitsInTextBox,
  fitsStrictlyInTextBox,
  inheritSlideLook,
  isContentElement,
  measureRichDocHeight,
  shrinkPlacedText,
  slideFitProblems,
} from "@/lib/slides/ai-fit";
import { requireFields, SlidesEditError } from "@/lib/slides/ai-edit-error";
import { appendElements, arrangeSlideElements, checkElementLayout, editSlideElement, ELEMENT_PATCH_FIELDS, sameImageFile } from "@/lib/slides/ai-elements";
import { dropsUnwritableFormatting, transferUnwritableMarks } from "@/lib/slides/ai-marks";
import { cleanText, MAX_SLIDE_IMAGE_PROMPT_CHARS, oneLine } from "@/lib/slides/ai-wizard";
import { applyLayout, createSlide, layoutDefinition, placeholderHasContent } from "@/lib/slides/layouts";
import {
  DECK_FORMAT,
  DEFAULT_THEME,
  isColorRef,
  isLayoutId,
  isSlideTransition,
  LAYOUT_IDS,
  newId,
  normalizeDeck,
  safeImageSrc,
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  slideRows,
  slidesFromRows,
  type ColorRef,
  type Deck,
  type DeckTheme,
  type ImageElement,
  type LayoutId,
  type Role,
  type Slide,
  type SlideElement,
  type SlideTransition,
  type TableElement,
  type TextElement,
  type ThemeMode,
  type WhiteboardElement,
} from "@/lib/slides/model";
import { blocksHaveVisibleContent, noteInlineToRich, noteToDeckResult, textBoxContent } from "@/lib/slides/note-to-deck";
import { cloneSlide, deleteSlides, setHidden, setTransition, ungroupElements } from "@/lib/slides/ops";
import {
  isRichDocEmpty,
  normalizeRichDoc,
  richDocFromText,
  richDocText,
  type RichBlock,
  type RichDoc,
  type RichInline,
} from "@/lib/slides/rich-text";
import { resolveColor, resolveTheme, SLIDE_THEMES } from "@/lib/slides/themes";

// スライド（幻灯片）の AI 作成・編集・一括スタイル変更（SA2）の決定論的エンジン。
// 本文と版式からの自動配置と、要素ごとの手動配置・装飾に対応。
// noteToDeckResult・applyLayout・normalizeDeck・validateCanvasData で安全な Deck を組み立てる。
// prisma・DOM には依存しない純粋なモジュール。

// 1 回の呼び出しの操作の数。1 つの操作はスライドを作り直したりデッキを写したりする（restyle_deck）ので、ホワイトボードより少なめ。
// 1 つのデッキへの変更を 1 回に収められるよう、スライド 1 枚に 1 つ以上の操作を使っても足りる数にする（提案を分けると 1 つしか適用できない）。
export const MAX_AI_SLIDES_OPS = 100;
export const MAX_AI_CREATE_SLIDES = 100;
export const MAX_SLIDE_BODY_CHARS = 60_000;
export const MAX_SLIDE_TITLE_CHARS = 200;
export const MAX_SECTION_CHARS = 200;

export const SLIDE_THEME_IDS = SLIDE_THEMES.map((theme) => theme.id) as [string, ...string[]];
export const SLIDE_THEME_MODES = ["light", "dark"] as const;

export { measureRichDocHeight } from "@/lib/slides/ai-fit";

export { SlidesEditError };

// 新しく作ったスライドが指定の版式に収まらない（版式が「できれば」のときは、版式を決めずに組み直す）。
class SlideFitError extends SlidesEditError {}

export type CreateSlideInput = {
  title?: string | null;
  body?: string | null;
  notes?: string | null;
  layout?: string | null;
  section?: string | null;
  // 画像の版式の画像の置き場所に置く、まだ作っていない画像の説明（利用者がエディターで再開したときに作る）。
  imagePrompt?: string | null;
  background?: string | null;
  hidden?: boolean | null;
  transition?: string | null;
  sectionBreak?: boolean | null;
  elements?: readonly Record<string, unknown>[] | null;
};

export type BuildAiSlidesDeckInput = {
  title: string;
  theme?: { themeId?: string | null; mode?: string | null } | null;
  slides?: readonly CreateSlideInput[] | null;
};

export type BuildAiSlidesDeckResult = {
  data: CanvasData;
  deck: Deck;
  content: string;
  changes: ProposalChange[];
  focusIds: string[];
};

export type SlidesEditResult = {
  data: CanvasData;
  deck: Deck;
  changes: ProposalChange[];
  focusIds: string[];
  unchanged: boolean;
  summary: SlidesEditSummary;
};

// ツールの結果でモデルに返す、構造の変化の要約（提案カードの変更一覧とは別）。新しいスライドの ID・最終の枚数・注意だけで、短く保つ。
export type SlidesEditSummary = {
  slides: number;
  created?: { id: string; slide: number; title: string; ref?: string }[];
  moreCreated?: number;
  createdElements?: { slideId: string; id: string; ref?: string }[];
  moreCreatedElements?: number;
  deleted?: number;
  warnings?: string[];
};
const MAX_SUMMARY_CREATED = 20;
const MAX_SUMMARY_WARNINGS = 8;

type Block = ReturnType<typeof markdownToBlocks>[number];

type NoteRawInline =
  | { type: "text"; text: string; styles?: Record<string, unknown> }
  | { type: "link"; href: string; content: NoteRawInline[] }
  | { type: "mathInline"; props: { latex: string } };

type NoteRawBlock = {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children: NoteRawBlock[];
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isValidThemeId(value: unknown): value is string {
  return typeof value === "string" && SLIDE_THEMES.some((theme) => theme.id === value);
}

export function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === "light" || value === "dark";
}

function asOptionalString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new SlidesEditError(`${field} must be a string or null.`);
  return value;
}

function asOptionalBoolean(value: unknown, field: string): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") throw new SlidesEditError(`${field} must be a boolean or null.`);
  return value;
}

function asOptionalLayout(value: unknown, field = "layout"): LayoutId | null {
  if (value === null || value === undefined) return null;
  if (!isLayoutId(value)) throw new SlidesEditError(`${field} must be a valid slide layout or null.`);
  return value;
}

function asOptionalTransition(value: unknown): SlideTransition | null {
  if (value === null || value === undefined) return null;
  if (!isSlideTransition(value)) throw new SlidesEditError("transition must be one of none, fade, slide, or null.");
  return value;
}

function validateNotes(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = cleanText(raw).trim();
  if (cleaned.length > MAX_SLIDE_NOTES) {
    throw new SlidesEditError(`Speaker notes must be at most ${MAX_SLIDE_NOTES} characters.`);
  }
  return cleaned;
}

function validateTitleText(raw: string | null, field = "title"): string | null {
  if (raw === null) return null;
  const cleaned = oneLine(raw);
  if (cleaned.length > MAX_SLIDE_TITLE_CHARS) {
    throw new SlidesEditError(`${field} must be at most ${MAX_SLIDE_TITLE_CHARS} characters.`);
  }
  return cleaned;
}

function validateBodyText(raw: string | null, field = "body"): string | null {
  if (raw === null) return null;
  const cleaned = cleanText(raw);
  if (cleaned.length > MAX_SLIDE_BODY_CHARS) {
    throw new SlidesEditError(`${field} must be at most ${MAX_SLIDE_BODY_CHARS} characters.`);
  }
  return cleaned;
}

function validateSectionText(raw: string | null): string | null {
  if (raw === null) return null;
  const cleaned = oneLine(raw);
  if (cleaned.length > MAX_SECTION_CHARS) {
    throw new SlidesEditError(`section must be at most ${MAX_SECTION_CHARS} characters.`);
  }
  return cleaned;
}

// 本文中の区切り線・目次と、自分のファイル（note-files）でない画像は取り除き（子は残す）、H1 は小見出しに落として 1 枚分の意図しない分割を防ぐ。
// 自分のファイルの画像は、チャットの画像（![説明](attachment:ID)）を写したもの（slides-adapter.ts が URL に置き換える）。
// 入れ子になった画像は note-to-deck.ts では画像要素にならないので、最上位の画像ブロックだけを残す。
function sanitizeBodyBlocks(blocks: Block[], topLevel = true): NoteRawBlock[] {
  return blocks.flatMap((block) => {
    const children = sanitizeBodyBlocks(block.children, false);
    if (topLevel && block.type === "image" && safeImageSrc(block.props.url)) return [{ ...block, children: [] }, ...children];
    if (block.type === "image" || block.type === "divider" || block.type === "tableOfContents") return children;
    const props = block.type === "heading" && block.props.level === 1 ? { ...block.props, level: 3 } : block.props;
    return [{ ...block, props, children }];
  });
}

// 1 行まるごとの自分のファイルの画像（コードの囲みの外）。prepareNoteMarkdown は画像をリンクにするか落とすので、先に印に置き換えて守る。
// URL は直接取り出す（説明に「(」があっても URL を取り違えない。URL の括弧は noteFileUrl が %28/%29 にしている）。
// 前後の空白は ATTACHMENT_IMAGE_LINE・markdownToBlocks の trim() とそろえる（改行以外の空白文字）。
const NOTE_IMAGE_LINE = /^[^\S\r\n]*(!\[[^\]\n]*\]\((\/api\/pages\/files\?[^\s)]*)\))[^\S\r\n]*$/;

// スライドの本文の読み方（作成・更新の本文と、チャットの画像の参照探しで同じ）。箇条書きの行で開く囲み（- ```）も囲みと読む
// （ai-prompt.ts の openFence と同じ）。
const SLIDE_BODY_MARKDOWN = { dropImages: true, listFences: true } as const;

type SlideBodyCandidate = {
  // cleanText(body).trim() の中での行番号。
  line: number;
  kind: "attachment" | "file";
  // 前後の空白を除いた元の行（自分のファイル画像ならブロック化に、未配置なら元の文字の復元に使う）。
  trimmed: string;
  placed: boolean;
};

function slideImageMarkIndex(block: Block, mark: string): number | null {
  if (block.type !== "paragraph" || !Array.isArray(block.content) || block.content.length !== 1) return null;
  const first = block.content[0] as { type?: unknown; text?: unknown; styles?: Record<string, unknown> };
  if (first?.type !== "text" || typeof first.text !== "string") return null;
  if (first.styles && Object.keys(first.styles).length > 0) return null;
  if (!first.text.startsWith(mark)) return null;
  const match = /^(\d+)X$/.exec(first.text.slice(mark.length));
  return match ? Number(match[1]) : null;
}

// 本文を実際の経路（cleanText → trim → prepareNoteMarkdown → markdownToBlocks）で 1 回読み、
// どの画像の行が独立した段落として残るか（＝スライドに画像として置かれるか）を決める。
// 添付参照（attachment:ID）と解決後の自分のファイル画像（/api/pages/files?…）をどちらも候補にし、同じ印へ置き換えてから
// 後ろの変換へ渡す。変換しても字下げと説明は変わらず、どちらも囲み・箇条書き囲み・表の区切りを開かず、| は説明にしか出ず、
// 解決後の URL に |・`・$・\ は入らないため、参照探し（slideBodyImageLines）と本文変換（parseBodyMarkdown）で置かれる行が必ず一致する。
function readSlideBody(body: string): { blocks: Block[]; mark: string; candidates: SlideBodyCandidate[]; leadingNewlines: number } {
  const normalized = cleanText(body).replace(/\r\n?/g, "\n");
  const trimmedStart = normalized.trimStart();
  const leadingNewlines = normalized.slice(0, normalized.length - trimmedStart.length).split("\n").length - 1;
  const text = trimmedStart.trimEnd();
  // 印には毎回ちがう文字を混ぜる（本文に元からある NFSLIDEIMAGE0X のような文字を画像に取り違えない）。
  const mark = `NFSLIDEIMAGE${newId()}N`;
  if (!text) return { blocks: [], mark, candidates: [], leadingNewlines };
  const candidates: SlideBodyCandidate[] = [];
  const blocks = markdownToBlocks(prepareNoteMarkdown(text, {
    ...SLIDE_BODY_MARKDOWN,
    proseLine: (line, index) => {
      const fileMatch = NOTE_IMAGE_LINE.exec(line);
      // 画像の拡張子のファイルだけ（markdownToBlocks が画像のブロックにするのと同じ。PDF などは画像にならないので候補にしない）。
      if (fileMatch && safeImageSrc(fileMatch[2]) && isNoteImageUrl(fileMatch[2])) {
        candidates.push({ line: index, kind: "file", trimmed: fileMatch[1], placed: false });
        return `${mark}${candidates.length - 1}X`;
      }
      if (ATTACHMENT_IMAGE_LINE.test(line)) {
        candidates.push({ line: index, kind: "attachment", trimmed: line.trim(), placed: false });
        return `${mark}${candidates.length - 1}X`;
      }
      return line;
    },
  }));
  if (!candidates.length) return { blocks, mark, candidates, leadingNewlines };
  // 印は字下げ無しで書き出すため、独立した画像として置かれるのは最上位のブロックだけ。
  // displayMath が字下げを戻したなどで子ブロックに潜った印は置かず、下の unmark で元の文字へ戻す。
  for (const block of blocks) {
    const index = slideImageMarkIndex(block, mark);
    if (index !== null && index < candidates.length) candidates[index].placed = true;
  }
  return { blocks, mark, candidates, leadingNewlines };
}

// スライドの本文 Markdown をブロックにする。画像は最上位の独立した段落として残る自分のファイルの画像の行だけを残し、ほかの画像は落とす。
function parseBodyMarkdown(body: string): NoteRawBlock[] {
  const { blocks, mark, candidates } = readSlideBody(body);
  if (!candidates.length) return sanitizeBodyBlocks(blocks);
  const restored = blocks.flatMap((block) => {
    const index = slideImageMarkIndex(block, mark);
    const candidate = index !== null ? candidates[index] : undefined;
    if (candidate) {
      // 印の行の下に字下げした行は印の子になるので、画像の後ろ（未解決の添付参照ならそのまま同じ位置）に残す。
      const image = candidate.kind === "file" ? markdownToBlocks(candidate.trimmed).filter((parsed) => parsed.type === "image") : [];
      return [...image, ...block.children];
    }
    return [block];
  });
  // 最上位の 1 段落として残らなかった印（複数行の $$ の数式の中や、子ブロックに潜った印）は、元の画像の行の文字に戻す（内部の印を見せない）。
  const leftover = new RegExp(`${mark}(\\d+)X`, "g");
  const unmark = (value: unknown): unknown => {
    if (typeof value === "string") return value.includes(mark) ? value.replace(leftover, (whole, n: string) => candidates[Number(n)]?.trimmed ?? whole) : value;
    if (Array.isArray(value)) return value.map(unmark);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, unmark(entry)]));
    return value;
  };
  return sanitizeBodyBlocks(unmark(restored) as Block[]);
}

// チャットの画像（![説明](attachment:ID)）を写す slides-adapter.ts が参照を探す行：
// 実際の本文の読み込み（readSlideBody）で画像として置かれる行の、元の（trim 前の）行番号。
export function slideBodyImageLines(lines: string[]): Set<number> {
  const { candidates, leadingNewlines } = readSlideBody(lines.join("\n"));
  const placed = new Set<number>();
  for (const candidate of candidates) {
    if (candidate.placed) placed.add(candidate.line + leadingNewlines);
  }
  return placed;
}

function headingBlockFor(title: string, titleInline?: readonly NoteRawInline[]): NoteRawBlock[] {
  if (titleInline?.length) {
    return [{ id: "", type: "heading", props: { level: 2 }, content: [...titleInline], children: [] }];
  }
  if (!title) return [];
  const parsed = markdownToBlocks(prepareNoteMarkdown(`## ${title}`, { dropImages: true })).slice(0, 1);
  if (blocksHaveVisibleContent(parsed)) return parsed;
  return [{ id: "", type: "heading", props: { level: 2 }, content: [{ type: "text", text: title, styles: {} }], children: [] }];
}

// AI が書いた題名を 1 段落の RichDoc にする。どの経路（作成・題名だけの更新・その場の更新・題名/章/引用の版式）でも、
// 本文と同じく Markdown の行内書式と数式（$…$）を読む（文字としての $ や * は \$・\* で書く。read_note もそう見せる）。
export function titleDoc(title: string, align: string | null = null): RichDoc {
  const text = oneLine(title);
  if (!/[\\`*_~[\]$<]/.test(text)) return richDocFromText(text, align);
  const heading = markdownToBlocks(prepareNoteMarkdown(`## ${text}`, { dropImages: true }))[0];
  const content = heading?.type === "heading" ? noteInlineToRich(heading.content) : [];
  if (!content.length) return richDocFromText(text, align);
  return { type: "doc", content: [{ type: "paragraph", attrs: { align }, content }] };
}

// createSlide で文字のまま入れた題名系の置き場所（title / attribution / quote など）を、titleDoc で読み直す。
function withTitleDocs(slide: Slide, texts: Partial<Record<Role, string>>): Slide {
  return {
    ...slide,
    elements: slide.elements.map((el) => {
      const text = el.role ? texts[el.role] : undefined;
      return el.type === "text" && text ? { ...el, doc: titleDoc(text, el.style.align) } : el;
    }),
  };
}

// スライドの書式つき文字を、本文の Markdown（markdownToBlocks がそのまま読み戻せる形）にする。read_note が使う。
// 太字・斜体・取り消し線・コード・リンク・数式・コードの言語を書き、文字としての記号（* ` [ ] $ \ など）は \ で退避する。
export function richDocToMarkdown(doc: RichDoc): string {
  return blocksToMarkdown(richBlocksToNoteBlocks(doc.content));
}

function isSimpleBodyBlocks(blocks: readonly NoteRawBlock[], maxChars: number): string | null {
  if (!blocks.length) return "";
  if (blocks.some((b) => b.type !== "paragraph" || b.children.length > 0)) return null;
  const lines: string[] = [];
  for (const b of blocks) {
    const content = Array.isArray(b.content) ? b.content : [];
    const text = content
      .map((node) => {
        if (!isObject(node)) return "";
        if (node.type === "text" && typeof node.text === "string") return node.text;
        return "";
      })
      .join("")
      .trim();
    const hasRich = content.some((node) => {
      if (!isObject(node)) return false;
      if (node.type === "mathInline" || node.type === "link") return true;
      if (node.type === "text" && isObject(node.styles) && Object.keys(node.styles).length > 0) return true;
      return false;
    });
    if (hasRich) return null;
    if (text) lines.push(text);
  }
  const joined = lines.join("\n").trim();
  return joined.length <= maxChars ? joined : null;
}

// 2 段組み版式を指定されたとき、箇条書きや複数段落を左右の body / body2 に均等に分ける。
// 既に空の body2 プレースホルダーがある場合はそこへ流し込む（中身がある body2 はそのまま保つ）。
function splitBodyIntoTwoColumns(slide: Slide): Slide {
  const bodyEl = slide.elements.find((el): el is TextElement => el.type === "text" && el.role === "body");
  const existingBody2 = slide.elements.find((el): el is TextElement => el.type === "text" && el.role === "body2");
  if (!bodyEl || (existingBody2 && !isRichDocEmpty(existingBody2.doc))) {
    return slide.layout === "twoColumn" ? slide : applyLayout(slide, "twoColumn");
  }

  const blocks = bodyEl.doc.content;
  let leftDoc: RichDoc | null = null;
  let rightDoc: RichDoc | null = null;

  if (blocks.length === 1 && (blocks[0].type === "bullet_list" || blocks[0].type === "ordered_list") && blocks[0].content.length >= 2) {
    const list = blocks[0];
    const mid = Math.ceil(list.content.length / 2);
    if (list.type === "bullet_list") {
      leftDoc = { type: "doc", content: [{ type: "bullet_list", content: list.content.slice(0, mid) }] };
      rightDoc = { type: "doc", content: [{ type: "bullet_list", content: list.content.slice(mid) }] };
    } else {
      const start = list.attrs?.order ?? 1;
      leftDoc = { type: "doc", content: [{ type: "ordered_list", attrs: { order: start }, content: list.content.slice(0, mid) }] };
      rightDoc = { type: "doc", content: [{ type: "ordered_list", attrs: { order: start + mid }, content: list.content.slice(mid) }] };
    }
  } else if (blocks.length >= 2) {
    const mid = Math.ceil(blocks.length / 2);
    leftDoc = { type: "doc", content: blocks.slice(0, mid) };
    rightDoc = { type: "doc", content: blocks.slice(mid) };
  }

  if (!leftDoc || !rightDoc) {
    return slide.layout === "twoColumn" ? slide : applyLayout(slide, "twoColumn");
  }

  const updatedLeft: TextElement = { ...bodyEl, doc: normalizeRichDoc(leftDoc) };
  const nextElements = slide.elements.map((el) => {
    if (el.id === bodyEl.id) return updatedLeft;
    if (existingBody2 && el.id === existingBody2.id) return { ...existingBody2, doc: normalizeRichDoc(rightDoc!) };
    return el;
  });
  if (!existingBody2) {
    nextElements.push({
      ...bodyEl,
      id: newId(),
      role: "body2",
      doc: normalizeRichDoc(rightDoc),
    });
  }
  const updatedSlide: Slide = { ...slide, elements: nextElements };
  return updatedSlide.layout === "twoColumn" ? updatedSlide : applyLayout(updatedSlide, "twoColumn");
}

function stripSection(slide: Slide): Slide {
  const { section: _section, ...rest } = slide;
  void _section;
  return rest as Slide;
}

function applyMetadata(
  slide: Slide,
  meta: { notes?: string | null; hidden?: boolean | null; transition?: SlideTransition | null; section?: string | null },
): Slide {
  let out: Slide = { ...slide };
  if (meta.notes !== undefined && meta.notes !== null) {
    if (meta.notes) out.notes = meta.notes;
    else {
      const { notes: _notes, ...rest } = out;
      void _notes;
      out = rest as Slide;
    }
  }
  if (meta.hidden !== undefined && meta.hidden !== null) {
    if (meta.hidden) out.hidden = true;
    else {
      const { hidden: _hidden, ...rest } = out;
      void _hidden;
      out = rest as Slide;
    }
  }
  if (meta.transition !== undefined && meta.transition !== null) {
    if (meta.transition === "fade" || meta.transition === "slide") out.transition = meta.transition;
    else {
      const { transition: _transition, ...rest } = out;
      void _transition;
      out = rest as Slide;
    }
  }
  if (meta.section !== undefined && meta.section !== null) {
    // 空の section は章の区切りを外す（この枚は前の章に続く）。名前の無い区切りを作る指示とは取らない。
    if (meta.section) out.section = meta.section;
    else out = stripSection(out);
  }
  return out;
}

function backgroundColor(value: unknown): ColorRef | null {
  if (value == null || (typeof value === "string" && !value.trim())) return null;
  if (!isColorRef(value)) throw new SlidesEditError("background must be a theme color or #rrggbb.");
  return value;
}

function withSlideAppearance(slide: Slide, background: ColorRef | null, sectionBreak: boolean | null, section: string | null) {
  if (sectionBreak === false && section) throw new SlidesEditError("A named section requires a section break.");
  let next = slide;
  if (background !== null && (slide.background ?? "background") !== background) {
    next = { ...next };
    if (background === "background") delete next.background;
    else next.background = background;
  }
  if (sectionBreak === false) return stripSection(next);
  if (sectionBreak === true) return { ...next, section: section ?? next.section ?? "" };
  return next;
}

function alignRichDoc(doc: RichDoc, align: string | null): RichDoc {
  return {
    type: "doc",
    content: doc.content.map((block) => (
      block.type === "paragraph"
        ? { ...block, attrs: { align } }
        : block
    )),
  };
}

function hasRichFormattingInDoc(doc: RichDoc): boolean {
  if (doc.content.length > 1) return true;
  for (const block of doc.content) {
    if (block.type !== "paragraph") return true;
    for (const node of block.content ?? []) {
      if (node.type !== "text" || (node.marks && node.marks.length > 0)) return true;
    }
  }
  return false;
}

// ---- 版式を替えたときの収まり ----

// 版式を替える（2 段組みは本文を左右に分ける。文字を 1 つも変えない restyle_deck は split: false）。
function layoutSlide(slide: Slide, layout: LayoutId, split = true): Slide {
  return split && layout === "twoColumn" ? splitBodyIntoTwoColumns(slide) : applyLayout(slide, layout);
}

// 版式で置き場所の書式に替わった文字だけに、元の固定の文字色と書体を戻す（暗い背景の取り込みスライドを主題の文字色で読めなくしない）。
function keepSlideColors(before: Slide, after: Slide, theme: DeckTheme): Slide {
  const beforeById = new Map(before.elements.map((el) => [el.id, el]));
  const untouched = after.elements.filter((el) => {
    const prev = beforeById.get(el.id);
    if (!prev || prev.type !== el.type || !("style" in prev) || !("style" in el)) return Boolean(prev);
    return JSON.stringify(prev.style) === JSON.stringify(el.style) && ("fill" in prev ? prev.fill : null) === ("fill" in el ? el.fill : null);
  });
  return adoptSlideColors(before, after, theme, { keepIds: new Set(untouched.map((el) => el.id)) });
}

// 版式を替えてみて、文字が切れる・重なる問題があればその説明を返す。置き場所の文字は床まで小さくしてみる。
function tryLayout(slide: Slide, layout: LayoutId, theme: DeckTheme, split = true): { slide: Slide; problem: string | null } {
  if (layout === slide.layout) return { slide, problem: null };
  const next = keepSlideColors(slide, shrinkPlacedText(slide, layoutSlide(slide, layout, split)), theme);
  const problems = slideFitProblems(slide, next);
  return { slide: next, problem: problems.length ? describeFitProblems(problems) : null };
}

const hasMedia = (slide: Slide) => slide.elements.some(isPreservedMediaElement);
const IMAGE_LAYOUTS: ReadonlySet<LayoutId> = new Set<LayoutId>(["imageText", "fullImage"]);

// いまの文字のままで収まる版式。画像の無いスライドには画像の版式を勧めない（空の画像の置き場所は放映・書き出しで描かれず、半分が空になる）。
function layoutsThatFit(slide: Slide, theme: DeckTheme, split = true): LayoutId[] {
  return LAYOUT_IDS.filter((id) => id !== slide.layout && id !== "blank" && (hasMedia(slide) || !IMAGE_LAYOUTS.has(id)) && !tryLayout(slide, id, theme, split).problem);
}

function layoutMisfit(slide: Slide, layout: LayoutId, problem: string, theme: DeckTheme, split = true): string {
  const fits = layoutsThatFit(slide, theme, split);
  return `Layout "${layout}" does not fit slide ${slide.id}: ${problem}. ${fits.length ? `Layouts that fit its text as is: ${fits.join(", ")}.` : "No other layout fits its text as is."} To use "${layout}", shorten the text with update_slide (it can set layout and body together and adds continuation slides when needed) or use split_slide.`;
}

// 既存のスライドの版式を替える。切れる・重なる文字が残るなら、収まる版式を挙げて断る。
function layoutSlideChecked(slide: Slide, layout: LayoutId, theme: DeckTheme): Slide {
  const result = tryLayout(slide, layout, theme);
  if (result.problem) throw new SlidesEditError(layoutMisfit(slide, layout, result.problem, theme));
  return result.slide;
}

function newSlideMisfit(layout: LayoutId, problem: string): string {
  const slot = bodyRoleFor(layout);
  return `Layout "${layout}" cannot hold this slide's text: ${problem}. ${slot === "body" ? "Shorten the text" : `Layout "${layout}" has room only for a short ${slot}`}; use layout "bullets" or null for longer text (continuation slides are added automatically), or shorten it.`;
}

// 新しく作った 1 枚が、指定の版式で切れたり重なったりしないかを確かめる（置き場所の文字は床まで小さくしてみる）。
function fitNewSlide(slide: Slide, layout: LayoutId): Slide {
  const next = shrinkPlacedText(null, slide);
  const problems = slideFitProblems(null, next);
  if (problems.length) throw new SlideFitError(newSlideMisfit(layout, describeFitProblems(problems)));
  return next;
}

// 作った 1 枚目（noteToDeckResult の標準の組み方）を指定の版式に入れる。本文は版式の本文の置き場所へ移し（題名・章の版式は副題、
// 全面の画像は説明文、引用は引用文）、body の置き場所に入り切らない本文は入る分だけ残して残りを overflow で返す（続きのスライドにする）。
// 置き場所の文字サイズを床まで下げても切れる・重なる文字が残れば断る。
function placeBuiltInLayout(first: Slide, layout: LayoutId): { slide: Slide; overflow: RichBlock[] } {
  if (first.layout === layout) return { slide: first, overflow: [] };
  const slotRole = bodyRoleFor(layout);
  const source: Slide = slotRole === "body" || slotRole === "quote"
    ? first
    : { ...first, elements: first.elements.map((el) => (el.type === "text" && el.role === "body" ? { ...el, role: slotRole } : el)) };
  let placed = shrinkPlacedText(source, layoutSlide(source, layout));
  let overflow: RichBlock[] = [];
  if (slotRole === "body" && layout !== "twoColumn") {
    const bodyIdx = placed.elements.findIndex((el) => el.type === "text" && el.role === "body");
    const bodyEl = placed.elements[bodyIdx];
    if (bodyEl?.type === "text" && !fitsStrictlyInTextBox(bodyEl.doc, bodyEl)) {
      const split = splitDocToFitBox(bodyEl.doc, bodyEl);
      if (split.fitted) {
        const fitted = split.fitted;
        overflow = split.overflow;
        placed = { ...placed, elements: placed.elements.map((el, i) => (i === bodyIdx ? { ...bodyEl, doc: fitted } : el)) };
      }
    }
  }
  const problems = slideFitProblems(source, placed);
  if (problems.length) throw new SlideFitError(newSlideMisfit(layout, describeFitProblems(problems)));
  const covered = coveredImage(placed, layout);
  if (covered) throw new SlideFitError(imageAreaMisfit(layout, covered));
  return { slide: placed, overflow };
}

// 本文の画像（チャットの画像）を、画像の置き場所の無い版式へ移すと、広がった題名・本文の下に画像が残る。
// slideFitProblems は画像を見ないので、作った 1 枚の画像と文字の枠の重なりをここで確かめる（画像の版式は画像を置き場所へ移すので見ない）。
// 中身の範囲ではなく枠で見る（短い行でも、枠が画像の上に広がっていれば書き足した文字が画像の上に出る）。
// keptIds は元のスライドにあった要素（背景として置いた画像などは、これまでどおり重なりに数えない）。
function coveredImage(slide: Slide, layout: LayoutId, keptIds?: ReadonlySet<string>): string | null {
  if (IMAGE_LAYOUTS.has(layout)) return null;
  const texts = slide.elements.filter(isContentElement);
  for (const image of slide.elements) {
    if (image.type !== "image" || !image.src || keptIds?.has(image.id)) continue;
    const text = texts.find((el) => boxesOverlap(el, image));
    if (text) return `the image (${image.id}) would be covered by ${text.role ? `the ${text.role} (${text.id})` : `text box ${text.id}`}`;
  }
  return null;
}

function imageAreaMisfit(layout: LayoutId, covered: string): string {
  return `Layout "${layout}" has no image area, so ${covered}. Use layout "imageText" or null for a slide with an image, or put the image on its own slide.`;
}

// 版式を指定した本文の更新（update_slide・split_slide の 1 枚目）で、作り直したスライドを指定の版式に入れる。
// 本文で足した画像（チャットの画像）が、画像の置き場所の無い版式の文字の下に入るなら断る。
function layoutUpdatedSlideChecked(before: Slide, slide: Slide, layout: LayoutId, theme: DeckTheme): Slide {
  const next = layoutSlideChecked(slide, layout, theme);
  const covered = coveredImage(next, layout, new Set(before.elements.map((el) => el.id)));
  if (covered) throw new SlidesEditError(imageAreaMisfit(layout, covered));
  return next;
}

// 画像の置き場所に、まだ作っていない画像の説明（pendingImagePrompt）を入れる。画像はエディターの帯で利用者が「Resume」を押したときに作る（その時に画像の回数を使う）。
// 画像の版式なのに置き場所が無い（delete_element で画像ごと消した）ときは、版式の空の置き場所を奥に作り直す。
function placePendingImage(slide: Slide, prompt: string): Slide {
  const slot = slide.elements.find((el): el is ImageElement => el.type === "image" && el.role === "image");
  if (!slot && IMAGE_LAYOUTS.has(slide.layout)) {
    const emptySlot = createSlide(slide.layout).elements.find((el): el is ImageElement => el.type === "image" && el.role === "image");
    if (emptySlot) return { ...slide, elements: [{ ...emptySlot, pendingImagePrompt: prompt }, ...slide.elements] };
  }
  if (!slot) throw new SlidesEditError(`Slide ${slide.id} has no image slot for imagePrompt; use layout imageText or fullImage.`);
  if (slot.src) {
    throw new SlidesEditError(`Slide ${slide.id} already has an image in its image slot ("${slot.id}"). Remove it with delete_element first (in the same call) to replace it with a generated image.`);
  }
  return { ...slide, elements: slide.elements.map((el) => (el.id === slot.id ? { ...slot, pendingImagePrompt: prompt } : el)) };
}

function validateImagePrompt(raw: string | null, layout: LayoutId | null): string | null {
  if (raw === null) return null;
  const cleaned = oneLine(raw);
  if (!cleaned) return null;
  if (cleaned.length > MAX_SLIDE_IMAGE_PROMPT_CHARS) {
    throw new SlidesEditError(`imagePrompt must be at most ${MAX_SLIDE_IMAGE_PROMPT_CHARS} characters.`);
  }
  if (layout && !IMAGE_LAYOUTS.has(layout)) {
    throw new SlidesEditError(`imagePrompt needs layout "imageText", "fullImage" or null (the image goes into the layout's image slot), not "${layout}".`);
  }
  return cleaned;
}

type ParsedSlideInput = {
  title: string;
  titleInline?: readonly NoteRawInline[];
  titleDoc?: RichDoc;
  bodyBlocks: NoteRawBlock[];
  notes: string | null;
  layout: LayoutId | null;
  // 版式が元のスライドから引き継いだ「できれば」の指定なら true（収まらなければ版式を決めずに組む）。
  layoutPreferred?: boolean;
  section?: string | null;
  hidden?: boolean | null;
  transition?: SlideTransition | null;
  imagePrompt?: string | null;
};

// 1 枚分のタイトル・ブロック列・版式から、安全領域に収まる 1 枚以上のスライドを作る。
// 引き継いだ版式や bullets（表などを含む本文では標準の組み方が bullets にあたる）に収まらなければ、版式を決めずに組み直す。
function buildSlidesFromParsedBlocks(input: ParsedSlideInput, theme: DeckTheme): Slide[] {
  if (!input.layout || input.imagePrompt || !(input.layoutPreferred || input.layout === "bullets")) return buildSlidesInLayout(input, theme);
  try {
    return buildSlidesInLayout(input, theme);
  } catch (error) {
    if (!(error instanceof SlideFitError)) throw error;
    return buildSlidesInLayout({ ...input, layout: null }, theme);
  }
}

// imagePrompt があれば、版式（無ければ imageText）の画像の置き場所に生成待ちの画像を置く。
function buildSlidesInLayout(input: ParsedSlideInput, theme: DeckTheme): Slide[] {
  const title = input.title.trim();
  const imagePrompt = input.imagePrompt ?? null;
  const bodyParsed = input.bodyBlocks;
  const hasVisibleBody = blocksHaveVisibleContent(bodyParsed);
  const hasTitleDoc = Boolean(input.titleDoc && !isRichDocEmpty(input.titleDoc));
  const hasRichTitle = Boolean(input.titleDoc && hasRichFormattingInDoc(input.titleDoc)) || Boolean(
    input.titleInline?.some(
      (node) => node.type !== "text" || (node.styles && Object.keys(node.styles).length > 0),
    ),
  );

  if (!title && !hasTitleDoc && !input.titleInline?.length && !hasVisibleBody) {
    const empty = createSlide(input.layout ?? (imagePrompt ? "imageText" : "blank"));
    return [applyMetadata(imagePrompt ? placePendingImage(empty, imagePrompt) : empty, { notes: input.notes, hidden: input.hidden, transition: input.transition, section: input.section })];
  }

  // title / section / quote は単純な文字だけなら専用プレースホルダーに直接入れて自然な見た目を保つ。
  if (input.layout === "title" && !hasRichTitle) {
    const simpleSub = isSimpleBodyBlocks(bodyParsed, 320);
    if (simpleSub !== null) {
      const slide = withTitleDocs(createSlide("title", { ...(title ? { title } : {}), ...(simpleSub ? { subtitle: simpleSub } : {}) }), { title });
      if (!simpleSub) slide.elements = slide.elements.filter((el) => el.role !== "subtitle");
      return [applyMetadata(fitNewSlide(slide, "title"), { notes: input.notes, hidden: input.hidden, transition: input.transition, section: input.section })];
    }
  }
  if (input.layout === "section" && !hasRichTitle) {
    const simpleSub = isSimpleBodyBlocks(bodyParsed, 240);
    if (simpleSub !== null) {
      const slide = withTitleDocs(createSlide("section", { ...(title ? { title } : {}), ...(simpleSub ? { subtitle: simpleSub } : {}) }), { title });
      if (!simpleSub) slide.elements = slide.elements.filter((el) => el.role !== "subtitle");
      return [applyMetadata(fitNewSlide(slide, "section"), { notes: input.notes, hidden: input.hidden, transition: input.transition, section: input.section })];
    }
  }
  if (input.layout === "quote") {
    const simpleBody = isSimpleBodyBlocks(bodyParsed, 400);
    if (simpleBody !== null) {
      const hasAttr = Boolean(simpleBody && (title || hasTitleDoc));
      const quoteText = simpleBody || title;
      const attribution = hasAttr ? title : "";
      // 本文が無いときは題名が引用文になる（その引用文も、引用元も題名として読む）。
      const slide = withTitleDocs(createSlide("quote", { quote: quoteText, ...(attribution ? { attribution } : {}) }), simpleBody ? { attribution } : { quote: quoteText });
      if (hasTitleDoc && input.titleDoc) {
        const targetRole = hasAttr ? "attribution" : "quote";
        const idx = slide.elements.findIndex((el) => el.type === "text" && el.role === targetRole);
        if (idx >= 0) {
          const targetEl = slide.elements[idx] as TextElement;
          slide.elements[idx] = { ...targetEl, doc: normalizeRichDoc(alignRichDoc(input.titleDoc, targetEl.style.align)) };
        }
      }
      if (!hasAttr) slide.elements = slide.elements.filter((el) => el.role !== "attribution");
      return [applyMetadata(fitNewSlide(slide, "quote"), { notes: input.notes, hidden: input.hidden, transition: input.transition, section: input.section })];
    }
  }

  // quote 版式では title が引用元（attribution）を表すため、noteToDeckResult の見出しに入れると本文側（quote）へ誤流入する。
  const isQuoteRichBody = input.layout === "quote";
  const blocks = isQuoteRichBody
    ? bodyParsed
    : [...headingBlockFor(title, input.titleInline), ...bodyParsed];
  // 画像の版式（または版式の指定なし）で生成待ちの画像を置くときは、左に題名と本文・右に画像の枠で組む（入らない本文は続きのスライドへ）。
  const reserveImage = Boolean(imagePrompt && (input.layout === null || input.layout === "imageText"));
  const { deck, truncatedSlides } = noteToDeckResult({ title: "", blocks, theme, ...(reserveImage && imagePrompt ? { reservedImage: { prompt: imagePrompt } } : {}) });
  if (truncatedSlides > 0) {
    throw new SlidesEditError(`Slide content exceeds the maximum of ${MAX_SLIDES} slides.`);
  }
  const built = deck.slides.map(stripSection);
  if (!built.length) {
    const fallbackTexts = title ? (isQuoteRichBody ? { attribution: title } : { title }) : {};
    const fallbackLayout = input.layout ?? (imagePrompt ? "imageText" : "blank");
    const created = withTitleDocs(createSlide(fallbackLayout, fallbackTexts), fallbackTexts);
    const fallback = imagePrompt ? placePendingImage(created, imagePrompt) : created;
    if (hasTitleDoc && input.titleDoc) {
      const targetRole = isQuoteRichBody ? "attribution" : "title";
      const idx = fallback.elements.findIndex((el) => el.type === "text" && el.role === targetRole);
      if (idx >= 0) {
        const targetEl = fallback.elements[idx] as TextElement;
        fallback.elements[idx] = { ...targetEl, doc: normalizeRichDoc(alignRichDoc(input.titleDoc, targetEl.style.align)) };
      }
    }
    return [applyMetadata(fallback, { notes: input.notes, hidden: input.hidden, transition: input.transition, section: input.section })];
  }

  if (input.layout && !(reserveImage && built[0].layout === "imageText")) {
    const { slide, overflow } = placeBuiltInLayout(built[0], input.layout);
    built.splice(0, built.length, slide, ...repackContinuations(
      { title, ...(input.titleInline?.length ? { titleInline: input.titleInline } : {}), headingRole: isQuoteRichBody ? "attribution" : "title" },
      overflow,
      built.slice(1),
      theme,
    ));
  }
  if (imagePrompt && !built[0].elements.some((el) => el.type === "image" && el.pendingImagePrompt)) {
    built[0] = placePendingImage(IMAGE_LAYOUTS.has(built[0].layout) ? built[0] : placeBuiltInLayout(built[0], "imageText").slide, imagePrompt);
  }

  if (isQuoteRichBody) {
    const attrIdx = built[0].elements.findIndex((el) => el.type === "text" && el.role === "attribution");
    if (title || hasTitleDoc) {
      if (attrIdx >= 0) {
        const attrEl = built[0].elements[attrIdx] as TextElement;
        built[0].elements[attrIdx] = {
          ...attrEl,
          doc: hasTitleDoc && input.titleDoc
            ? normalizeRichDoc(alignRichDoc(input.titleDoc, attrEl.style.align))
            : titleDoc(title, attrEl.style.align),
        };
      } else {
        const addedAttr = createHeadingElement("quote", "attribution", title);
        if (addedAttr) {
          built[0].elements.push(
            hasTitleDoc && input.titleDoc
              ? { ...addedAttr, doc: normalizeRichDoc(alignRichDoc(input.titleDoc, addedAttr.style.align)) }
              : addedAttr,
          );
        }
      }
    } else if (attrIdx >= 0 && isRichDocEmpty((built[0].elements[attrIdx] as TextElement).doc)) {
      built[0].elements.splice(attrIdx, 1);
    }
  }

  built[0] = applyMetadata(built[0], {
    notes: input.notes,
    hidden: input.hidden,
    transition: input.transition,
    section: input.section,
  });
  if (input.hidden || input.transition) {
    for (let i = 1; i < built.length; i++) {
      built[i] = applyMetadata(built[i], { hidden: input.hidden, transition: input.transition });
    }
  }
  return built;
}

// 1 枚分のタイトル・Markdown 本文・版式から、安全領域に収まる 1 枚以上のスライドを作る。
function buildSlidesFromContent(
  input: {
    title: string;
    titleInline?: readonly NoteRawInline[];
    titleDoc?: RichDoc;
    body: string;
    notes: string | null;
    layout: LayoutId | null;
    layoutPreferred?: boolean;
    section?: string | null;
    hidden?: boolean | null;
    transition?: SlideTransition | null;
    imagePrompt?: string | null;
  },
  theme: DeckTheme,
): Slide[] {
  const bodyParsed = parseBodyMarkdown(input.body);
  return buildSlidesFromParsedBlocks(
    {
      title: input.title,
      titleInline: input.titleInline,
      titleDoc: input.titleDoc,
      bodyBlocks: bodyParsed,
      notes: input.notes,
      layout: input.layout,
      layoutPreferred: input.layoutPreferred,
      section: input.section,
      hidden: input.hidden,
      transition: input.transition,
      imagePrompt: input.imagePrompt,
    },
    theme,
  );
}

// 既存スライドから表示用の短いタイトルと要約を取り出す（提案カードの before/after 表示用）。
function slideTitleOf(slide: Slide): string {
  const titleEl = slide.elements.find((el) => el.type === "text" && el.role === "title")
    ?? slide.elements.find((el) => el.type === "text" && el.role === "quote")
    ?? slide.elements.find((el) => el.type === "text" && !isRichDocEmpty(el.doc));
  return titleEl?.type === "text" ? safeSlice(oneLine(richDocText(titleEl.doc)), 120) : "";
}

export function slideSummary(slide: Slide): string {
  const parts: string[] = [];
  for (const el of slide.elements) {
    if (el.type === "text" || el.type === "shape") {
      const txt = richDocText(el.doc).trim();
      if (txt) parts.push(txt);
    } else if (el.type === "table") {
      const rows = el.rows.map((row) => row.cells.map((cell) => cell.text.trim()).join(" | ")).filter(Boolean);
      if (rows.length) parts.push(rows.slice(0, 4).join("\n"));
    } else if (el.type === "image" && el.src) {
      parts.push(`[Image: ${el.alt.trim() || "image"}]`);
    } else if (el.type === "whiteboard" && el.src) {
      parts.push(`[Whiteboard: ${el.frameName.trim() || "whiteboard"}]`);
    }
  }
  if (slide.notes?.trim()) {
    parts.push(`Notes: ${safeSlice(oneLine(slide.notes), 140)}`);
  }
  const joined = parts.join("\n").trim();
  if (joined.length > 360) return `${safeSlice(joined, 359)}…`;
  return joined || `(${slide.layout})`;
}

// スライドの文字の文書（文字枠と図形）。書き直しで書式が外れたかを比べるときに使う。
function slideTextDocs(slides: readonly Slide[]): RichDoc[] {
  return slides.flatMap((slide) => slide.elements.flatMap((el) => (el.type === "text" || el.type === "shape" ? [el.doc] : [])));
}

// 書き直しで、残った文字から Markdown で書けない書式が外れるなら、カードで警告する（ノートと同じ dropsFormatting）。
export function formattingFlag(before: readonly Slide[], after: readonly Slide[]): { dropsFormatting?: true } {
  return dropsUnwritableFormatting(slideTextDocs(before), slideTextDocs(after)) ? { dropsFormatting: true } : {};
}

// 既存の画像・ホワイトボード枠など、本文の書き換えで消してはならない要素。
function isPreservedMediaElement(element: SlideElement): element is ImageElement | WhiteboardElement {
  if (element.type === "image") return Boolean(element.src || element.pendingImagePrompt);
  if (element.type === "whiteboard") return Boolean(element.src);
  return false;
}

// dropsMedia has a note-specific meaning on every client. Summarize the
// affected slide items in the localized proposal itself, without exposing a
// pending generation prompt or suggesting its image already exists.
export function slideMediaRemoval(
  before: readonly SlideElement[], t = english, remaining?: ReadonlyMap<string, SlideElement>,
) {
  const counts = new Map<string, number>();
  for (const el of before) {
    if (!isPreservedMediaElement(el)) continue;
    const kept = remaining?.get(el.id);
    if (kept && isPreservedMediaElement(kept) && (
      el.src ? sameImageFile(el.src, kept.src) : kept.type === "image" && !kept.src && kept.pendingImagePrompt
    )) continue;
    const label = el.type === "whiteboard" ? t("Whiteboard frame") : el.src ? t("Image") : t("Image description");
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (!counts.size) return "";
  return `\n[${t("Remove")} · ${[...counts].map(([label, count]) => `${label} × ${count}`).join(", ")}]`;
}

function isNonBodyDecoration(element: SlideElement): boolean {
  return isPreservedMediaElement(element) || element.type === "line" || element.type === "shape";
}

function isPreservedFreeText(element: SlideElement): element is TextElement {
  return element.type === "text" && !element.role && !isRichDocEmpty(element.doc);
}

// 既存メディアや表を避けるために本文枠を縮小・移動した後、枠内に収まる分だけを残し、溢れたブロック/箇条書きを続ページ用へ切り分ける。
function splitDocToFitBox(
  doc: RichDoc,
  box: Pick<TextElement, "w" | "h" | "style">,
): { fitted: RichDoc | null; overflow: RichBlock[] } {
  if (fitsStrictlyInTextBox(doc, box)) return { fitted: doc, overflow: [] };
  const kept: RichBlock[] = [];
  const overflow: RichBlock[] = [];
  for (const block of doc.content) {
    if (overflow.length > 0) {
      overflow.push(block);
      continue;
    }
    if (fitsStrictlyInTextBox({ type: "doc", content: [...kept, block] }, box)) {
      kept.push(block);
      continue;
    }
    if (block.type === "bullet_list" || block.type === "ordered_list") {
      const takenItems: typeof block.content = [];
      for (const item of block.content) {
        const candidateList: RichBlock = block.type === "ordered_list"
          ? { type: "ordered_list", attrs: block.attrs, content: [...takenItems, item] }
          : { type: "bullet_list", content: [...takenItems, item] };
        if (fitsStrictlyInTextBox({ type: "doc", content: [...kept, candidateList] }, box)) {
          takenItems.push(item);
        } else {
          break;
        }
      }
      if (takenItems.length > 0) {
        kept.push(
          block.type === "ordered_list"
            ? { type: "ordered_list", attrs: block.attrs, content: takenItems }
            : { type: "bullet_list", content: takenItems },
        );
        const remaining = block.content.slice(takenItems.length);
        if (remaining.length > 0) {
          overflow.push(
            block.type === "ordered_list"
              ? { type: "ordered_list", attrs: { order: (block.attrs?.order ?? 1) + takenItems.length }, content: remaining }
              : { type: "bullet_list", content: remaining },
          );
        }
        continue;
      }
    }
    overflow.push(block);
  }
  if (!kept.length) return { fitted: null, overflow };
  return { fitted: { type: "doc", content: kept }, overflow };
}

// 本文 Markdown が単一のリッチテキスト枠（表・コールアウト・複数カラム・あふれ無し）に収まるなら、その RichDoc を返す。
function singleBodyRichDoc(body: string, theme: DeckTheme): RichDoc | null {
  const parsed = parseBodyMarkdown(body);
  if (!blocksHaveVisibleContent(parsed)) return richDocFromText("");
  const { deck, truncatedSlides } = noteToDeckResult({ title: "", blocks: parsed, theme });
  if (truncatedSlides > 0 || deck.slides.length !== 1) return null;
  const elements = deck.slides[0].elements;
  if (elements.length === 1 && elements[0].type === "text") {
    return normalizeRichDoc(elements[0].doc);
  }
  return null;
}

// 位置・書式だけの変更は Markdown に戻さない（数式、文字ごとの色、画像メタ等を保持）。
function editOneElement(slide: Slide, before: SlideElement | undefined, raw: Record<string, unknown>, theme: DeckTheme) {
  const body = validateBodyText(asOptionalString(raw.body, "body"));
  const prompt = validateImagePrompt(asOptionalString(raw.imagePrompt, "imagePrompt"), null);
  let dropsFormatting = false;
  const element = editSlideElement(before, raw, body, prompt, (target, text) => {
    const rawDoc = textBoxContent(parseBodyMarkdown(text));
    const parsed = rawDoc && normalizeRichDoc(rawDoc);
    if (parsed && stableStringify(extractLosslessRichDocSignature(parsed)) !== stableStringify(extractLosslessRichDocSignature(rawDoc))) {
      throw new SlidesEditError("This text is too long or deeply nested for a single element. Split it into multiple elements.");
    }
    if (!parsed || (text.trim() && isRichDocEmpty(parsed))) {
      throw new SlidesEditError("Element body must fit in a single text box without tables, images or multi-slide overflow. Shorten the text or use update_slide.");
    }
    const titleLike = target.type === "text" && (target.role === "title" || target.role === "attribution") && !text.includes("\n");
    const doc = transferUnwritableMarks(target.doc, titleLike ? titleDoc(text, target.style.align) : parsed);
    dropsFormatting = dropsUnwritableFormatting([target.doc], [doc]);
    return doc;
  });
  if (!before && (element.type === "text" || element.type === "table" || element.type === "shape")) {
    const explicit = new Set(Array.isArray(raw.style) ? raw.style.map(item => item.property) : []);
    const adapted = adoptSlideColors(slide, { ...slide, elements: [element] }, theme, { explicit });
    return { element: adapted.elements[0], dropsFormatting };
  }
  return { element, dropsFormatting };
}

function elementSummary(el: SlideElement, t = english) {
  if (el.type === "text") return safeSlice(richDocText(el.doc).trim(), 360) || t("Text");
  if (el.type === "table") return `${t("Table")} · ${el.rows.length} × ${el.cols.length}`;
  if (el.type === "image") return el.alt || t("Image");
  if (el.type === "whiteboard") return el.frameName || t("Whiteboard frame");
  if (el.type === "shape" && !isRichDocEmpty(el.doc)) return safeSlice(richDocText(el.doc).trim(), 360);
  return `${el.type === "shape" ? t(SHAPE_LABELS[el.shape]) : t("Line")} · ${el.w} × ${el.h}`;
}

const REVERSE_NOTE_TEXT_COLORS: Record<string, string> = {
  muted: "gray",
  accent: "blue",
  "#dc2626": "red",
  "#ea580c": "orange",
  "#ca8a04": "yellow",
  "#16a34a": "green",
  "#9333ea": "purple",
  "#db2777": "pink",
  "#92400e": "brown",
};

// RichDoc / TableElement を Markdown 文字列へ落とさずに noteToDeckResult 用の BlockNote 生ブロックへ直接変換する（merge_slides 用）。
// リテラルな `![alt](url)`・`---`・`**...**` が再パースで画像・区切り線・太字に化けるのを防ぐ。
function richInlinesToNoteInlines(inlines: readonly RichInline[] | undefined): NoteRawInline[] {
  if (!inlines?.length) return [];
  const out: NoteRawInline[] = [];
  for (const node of inlines) {
    if (node.type === "hard_break") {
      const prev = out[out.length - 1];
      if (prev && prev.type === "text" && (!prev.styles || Object.keys(prev.styles).length === 0)) {
        prev.text += "\n";
      } else {
        out.push({ type: "text", text: "\n", styles: {} });
      }
      continue;
    }
    if (node.type === "math_inline") {
      out.push({ type: "mathInline", props: { latex: node.attrs.latex } });
      continue;
    }
    const styles: Record<string, unknown> = {};
    let linkHref: string | null = null;
    for (const mark of node.marks ?? []) {
      if (mark.type === "strong") styles.bold = true;
      else if (mark.type === "em") styles.italic = true;
      else if (mark.type === "underline") styles.underline = true;
      else if (mark.type === "strike") styles.strike = true;
      else if (mark.type === "code") styles.code = true;
      else if (mark.type === "color") {
        const mapped = REVERSE_NOTE_TEXT_COLORS[mark.attrs.color.toLowerCase()];
        styles.textColor = mapped ?? mark.attrs.color;
      } else if (mark.type === "size") {
        styles.fontSize = mark.attrs.size;
      } else if (mark.type === "link") {
        linkHref = mark.attrs.href;
      }
    }
    const textNode: NoteRawInline = { type: "text", text: node.text, styles };
    out.push(linkHref ? { type: "link", href: linkHref, content: [textNode] } : textNode);
  }
  return out;
}

function richDocToHeadingInline(doc: RichDoc): NoteRawInline[] {
  const out: NoteRawInline[] = [];
  for (const block of doc.content) {
    let nodes: NoteRawInline[] = [];
    if (block.type === "paragraph") {
      nodes = richInlinesToNoteInlines(block.content).map((node) => {
        if (node.type === "text") return { ...node, text: node.text.replace(/\r?\n/g, " ") };
        return node;
      });
    } else if (block.type === "code_block") {
      const text = oneLine((block.content ?? []).map((n) => n.text).join(""));
      if (text) nodes = [{ type: "text", text, styles: { code: true } }];
    } else if (block.type === "math_block") {
      nodes = [{ type: "mathInline", props: { latex: block.attrs.latex } }];
    } else {
      const text = oneLine(richDocText({ type: "doc", content: [block] }));
      if (text) nodes = [{ type: "text", text, styles: {} }];
    }
    if (nodes.length) {
      if (out.length) out.push({ type: "text", text: " ", styles: {} });
      out.push(...nodes);
    }
  }
  return out;
}

function richBlocksToNoteBlocks(blocks: readonly RichBlock[]): NoteRawBlock[] {
  const out: NoteRawBlock[] = [];
  for (const block of blocks) {
    if (block.type === "paragraph") {
      const content = richInlinesToNoteInlines(block.content);
      const align = block.attrs?.align;
      out.push({
        id: newId(),
        type: "paragraph",
        props: align ? { textAlignment: align } : {},
        content,
        children: [],
      });
    } else if (block.type === "bullet_list" || block.type === "ordered_list") {
      const order = block.type === "ordered_list" ? (block.attrs?.order ?? 1) : 1;
      block.content.forEach((item, idx) => {
        const [first, ...rest] = item.content;
        const headContent = first?.type === "paragraph" ? richInlinesToNoteInlines(first.content) : [];
        const align = first?.type === "paragraph" ? first.attrs?.align : null;
        const children = first?.type === "paragraph" ? richBlocksToNoteBlocks(rest) : richBlocksToNoteBlocks(item.content);
        const props: Record<string, unknown> = {};
        if (block.type === "ordered_list" && idx === 0 && order !== 1) props.start = order;
        if (align) props.textAlignment = align;
        out.push({
          id: newId(),
          type: block.type === "ordered_list" ? "numberedListItem" : "bulletListItem",
          props,
          content: headContent,
          children,
        });
      });
    } else if (block.type === "code_block") {
      const code = (block.content ?? []).map((n) => n.text).join("");
      const lang = block.attrs?.language ?? "";
      out.push({
        id: newId(),
        type: "codeBlock",
        props: lang ? { language: lang } : {},
        content: code ? [{ type: "text", text: code, styles: {} }] : [],
        children: [],
      });
    } else if (block.type === "math_block") {
      out.push({
        id: newId(),
        type: "mathBlock",
        props: { latex: block.attrs.latex },
        children: [],
      });
    }
  }
  return out;
}

function tableElementToNoteBlock(el: Extract<SlideElement, { type: "table" }>): NoteRawBlock {
  return {
    id: newId(),
    type: "table",
    props: {},
    content: {
      type: "tableContent",
      preserveCellWhitespace: true,
      columnWidths: el.cols.map((w) => (w > 0 ? w : null)),
      headerRows: el.header ? 1 : 0,
      rows: el.rows.map((row) => ({
        cells: row.cells.map((cell) => [{ type: "text", text: cell.text, styles: {} }]),
      })),
    },
    children: [],
  };
}

function createHeadingElement(layout: LayoutId, headingRole: "title" | "attribution", text: string): TextElement | undefined {
  const hasRole = layoutDefinition(layout).placeholders.some((p) => p.role === headingRole);
  const fallbackLayout: LayoutId = hasRole ? layout : headingRole === "attribution" ? "quote" : "bullets";
  const created = withTitleDocs(createSlide(fallbackLayout, { [headingRole]: text }), { [headingRole]: text });
  return created.elements.find((el): el is TextElement => el.type === "text" && el.role === headingRole);
}

// 本文（body）が入る置き場所の役目。title / section は副題、quote は引用、fullImage は説明文、ほかは body。
function bodyRoleFor(layout: LayoutId): Role {
  return layout === "title" || layout === "section" ? "subtitle" : layout === "quote" ? "quote" : layout === "fullImage" ? "caption" : "body";
}

type Frame = { x: number; y: number; w: number; h: number };

// 版式の置き場所が無いスライド（空白・取り込んだスライド）で、新しい本文が置かれるおおよその範囲。
const DEFAULT_BODY_AREA: Frame = { x: 120, y: 232, w: 1680, h: 772 };

function bodyAreaFor(layout: LayoutId): Frame {
  const role = bodyRoleFor(layout);
  const placeholder = layoutDefinition(layout).placeholders.find((p) => p.role === role);
  return placeholder ? { x: placeholder.x, y: placeholder.y, w: placeholder.w, h: placeholder.h } : DEFAULT_BODY_AREA;
}

function intersectionArea(a: Frame, b: Frame): number {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

// 本文の置き場所の大きな部分（15% 以上）に重なる、中身のある自由な文字枠（重なりの大きい順）。PowerPoint から取り込んだスライドでは本文がこれに入っていることが多い。
// 脚注・出典・吹き出しのような小さな枠は本文とみなさない（残して、新しい本文をよけて置く）。
function freeTextInArea(slide: Slide, area: Frame): TextElement[] {
  const minOverlap = 0.15 * area.w * area.h;
  return slide.elements
    .filter((el): el is TextElement => isPreservedFreeText(el) && intersectionArea(el, area) >= minOverlap)
    .sort((a, b) => intersectionArea(b, area) - intersectionArea(a, area));
}

// その場で書き換えてよい自由な文字枠：本文の置き場所と重なる枠が 1 つだけか、重なりがほかの 1.5 倍以上ある枠。決められなければ null。
function dominantFreeText(candidates: readonly TextElement[], area: Frame): TextElement | null {
  if (!candidates.length) return null;
  if (candidates.length === 1) return candidates[0];
  return intersectionArea(candidates[0], area) >= 1.5 * intersectionArea(candidates[1], area) ? candidates[0] : null;
}

const quoteIds = (ids: readonly string[]) => ids.map((id) => `"${id}"`).join(", ");

// 段落の文字を太字にする（題名の枠から本文の枠へ移す見出し用。色・大きさは枠の書式のまま）。
function boldBlock(block: RichBlock): RichBlock {
  if (block.type !== "paragraph" || !block.content) return block;
  return {
    ...block,
    content: block.content.map((node) => (node.type === "text" && !node.marks?.some((mark) => mark.type === "strong")
      ? { ...node, marks: [...(node.marks ?? []), { type: "strong" as const }] }
      : node)),
  };
}

// 本文 Markdown 全体を、ページに分けずに 1 つの RichDoc にする（自由な文字枠をその場で書き換えるとき）。表と画像は文字枠に入らない。
// 本文の見出しはページの題名の枠になるので、太字の行として枠に残す。続きのページで繰り返す同じ題名（「(2)」付き）は入れない。
function bodyRichDocAll(body: string, theme: DeckTheme): { doc: RichDoc; hasNonText: boolean } {
  const parsed = parseBodyMarkdown(body);
  if (!blocksHaveVisibleContent(parsed)) return { doc: richDocFromText(""), hasNonText: false };
  const { deck } = noteToDeckResult({ title: "", blocks: parsed, theme });
  const blocks: RichBlock[] = [];
  let hasNonText = false;
  let lastTitle: string | null = null;
  for (const slide of deck.slides) {
    for (const el of slide.elements) {
      if (el.type === "text") {
        if (el.role === "title") {
          const plain = oneLine(richDocText(el.doc));
          const repeated = lastTitle !== null && plain.startsWith(lastTitle) && /^ \(\d+\)$/.test(plain.slice(lastTitle.length));
          if (repeated || isRichDocEmpty(el.doc)) continue;
          lastTitle = plain;
          blocks.push(...el.doc.content.map(boldBlock));
        } else if (!isRichDocEmpty(el.doc)) {
          blocks.push(...el.doc.content);
        }
      } else {
        hasNonText = true;
      }
    }
  }
  return { doc: normalizeRichDoc({ type: "doc", content: blocks }), hasNonText };
}

// 本文の続き（入り切らなかったブロックと、後ろの続きのスライドの中身）を、全幅の標準本文レイアウト（layout: null）でページに分け直す。
// 画像などを含む続きのスライドは作り直さずに後ろへ残す。
function repackContinuations(
  input: { title: string; titleInline?: readonly NoteRawInline[]; headingRole: "title" | "attribution" },
  overflowBlocks: readonly RichBlock[],
  later: readonly Slide[],
  theme: DeckTheme,
): Slide[] {
  if (!overflowBlocks.length) return [...later];
  const heading = { title: input.title, ...(input.titleInline?.length ? { titleInline: input.titleInline } : {}), notes: null, layout: null };
  const canRepackTail = !later.some((s) => s.elements.some((el) => el.type !== "text" && el.type !== "table"));
  if (!canRepackTail) {
    return [...buildSlidesFromParsedBlocks({ ...heading, bodyBlocks: richBlocksToNoteBlocks(overflowBlocks) }, theme), ...later];
  }
  const tailBlocks: NoteRawBlock[] = richBlocksToNoteBlocks(overflowBlocks);
  for (const extraSlide of later) {
    for (const extraEl of extraSlide.elements) {
      if (extraEl.type === "text" && extraEl.role !== input.headingRole && !isRichDocEmpty(extraEl.doc)) {
        tailBlocks.push(...richBlocksToNoteBlocks(extraEl.doc.content));
      } else if (extraEl.type === "table") {
        tailBlocks.push(tableElementToNoteBlock(extraEl));
      }
    }
  }
  return buildSlidesFromParsedBlocks({ ...heading, bodyBlocks: tailBlocks }, theme);
}

// 残した文字枠・表（障害物）と重なる新しい本文枠を、左右・上下の空きへ逃がす。どこにも十分な余白が無ければ、障害物の ID を挙げて断る。
// 枠を縮めた本文は、入り切る分だけを残して残りを overflowBlocks に送る（読み順を保つため、後ろの本文枠もまとめて送る）。
function placeAroundObstacles(
  elements: SlideElement[],
  obstacles: readonly (TextElement | TableElement)[],
  headingRole: "title" | "attribution",
  extraAdjusted: ReadonlySet<string> = new Set(),
): { elements: SlideElement[]; overflowBlocks: RichBlock[] } {
  const adjustedElementIds = new Set<string>(extraAdjusted);
  const noRoom = (ids: string[]) => new SlidesEditError(
    `The slide's existing ${ids.length === 1 ? "element" : "elements"} ${quoteIds(ids)} ${ids.length === 1 ? "leaves" : "leave"} no room for the updated body text. Rewrite ${ids.length === 1 ? "it" : "them"} with update_element, remove ${ids.length === 1 ? "it" : "them"} first with delete_element (a table can also be replaced by including the updated table in body), or shorten the body.`,
  );
  let next = elements;
  if (obstacles.length) {
    next = elements.map((el) => {
      if (el.type !== "text" || el.role === headingRole) return el;
      let adjusted: TextElement = el;
      const hit: string[] = [];
      for (const ob of obstacles) {
        const box = contentBox(ob);
        if (!boxesOverlap(adjusted, box)) continue;
        hit.push(ob.id);
        adjustedElementIds.add(adjusted.id);
        // 障害物の左・右・下・上のうち、本文に一番広く使える側へ寄せる（幅 360px・高さ 120px 未満の側は使わない）。
        const bottom = adjusted.y + adjusted.h;
        const right = adjusted.x + adjusted.w;
        const options: TextElement[] = [
          { ...adjusted, w: box.x - 48 - adjusted.x },
          { ...adjusted, x: box.x + box.w + 48, w: right - (box.x + box.w + 48) },
          { ...adjusted, y: box.y + box.h + 24, h: Math.min(adjusted.h, SLIDE_HEIGHT - 48 - (box.y + box.h + 24)) },
          { ...adjusted, h: Math.min(bottom, box.y - 24) - adjusted.y },
        ].filter((option) => option.w >= 360 && option.h >= 120);
        if (!options.length) throw noRoom(hit);
        adjusted = options.reduce((best, option) => (option.w * option.h > best.w * best.h ? option : best));
      }
      for (const ob of obstacles) {
        if (boxesOverlap(adjusted, contentBox(ob))) throw noRoom([...hit, ob.id].filter((id, i, all) => all.indexOf(id) === i));
      }
      return adjusted;
    });
  }

  // 縮小・移動した本文枠から溢れるテキストを測り、入り切る分だけを残して残りは続ページへ送る。
  // 先行する本文枠が溢れた場合は、同じスライド内の後続本文枠（2 段組みの body2 等）も読み順を保つためまとめて続ページへ移す。
  // 1 項目も入らない狭い余白しか残らない場合は、はみ出しを許さず明示的にエラーを返す。
  const overflowBlocks: RichBlock[] = [];
  if (adjustedElementIds.size > 0) {
    next = next.map((el) => {
      if (el.type !== "text" || el.role === headingRole) return el;
      if (overflowBlocks.length > 0) {
        if (!isRichDocEmpty(el.doc)) {
          overflowBlocks.push(...el.doc.content);
          return { ...el, doc: richDocFromText("") };
        }
        return el;
      }
      if (!adjustedElementIds.has(el.id)) return el;
      const { fitted, overflow } = splitDocToFitBox(el.doc, el);
      if (!fitted) {
        throw new SlidesEditError(
          `The updated body overflows the space left around existing elements on this slide${obstacles.length ? ` (${quoteIds(obstacles.map((ob) => ob.id))})` : ""}. Shorten the body, use split_slide, or remove or rewrite those elements first (delete_element / update_element).`,
        );
      }
      if (overflow.length > 0) {
        overflowBlocks.push(...overflow);
        return { ...el, doc: fitted };
      }
      return el;
    });
  }
  return { elements: next, overflowBlocks };
}

// 残した題名の要素を作り直した題名の枠へ移す。元の文字サイズで入らなければ、作り直した題名の文字サイズにする（色・書体は元のまま）。
function moveKeptTitle(kept: TextElement, frame: TextElement): TextElement {
  const moved: TextElement = { ...kept, x: frame.x, y: frame.y, w: frame.w, h: frame.h };
  return fitsInTextBox(moved.doc, moved) ? moved : { ...moved, style: { ...moved.style, size: Math.min(moved.style.size, frame.style.size) } };
}

// 1 枚の題名・本文を更新する。できるだけ既存の要素をその場で書き換え（座標・書式・色・装飾を保つ）、
// 作り直すときも画像・ホワイトボード枠・図形・線・自由な文字枠・本文で置き換えない役目の文字・表を残して、重ならないように本文を置く。
// 作り直した文字には、元のスライドの実際の色（取り込んだスライドの固定色など）を引き継ぐ。
function applyContentUpdateToSlide(
  slide: Slide,
  updates: { title: string | null; body: string | null; targetLayout?: LayoutId | null; dropTables?: boolean },
  theme: DeckTheme,
): { primary: Slide; continuations: Slide[] } {
  const hasTitleUpdate = updates.title !== null;
  const hasBodyUpdate = updates.body !== null;
  if (!hasTitleUpdate && !hasBodyUpdate) return { primary: slide, continuations: [] };

  const targetLayout = updates.targetLayout ?? null;
  const layoutChanged = targetLayout !== null && targetLayout !== slide.layout;
  const effectiveLayout = targetLayout ?? slide.layout;
  const headingRole: "title" | "attribution" = effectiveLayout === "quote" ? "attribution" : "title";
  const originalIds = new Set(slide.elements.map((el) => el.id));
  // 新しく足した・作り直した要素だけに、元のスライドの色を引き継ぐ。
  const withSlideColors = (next: Slide, bodySource?: TextElement | null) => adoptSlideColors(slide, next, theme, { keepIds: originalIds, bodySource });

  // 題名だけを置き換える（無ければ足す）。
  const replaceTitle = (elements: SlideElement[], title: string, layout: LayoutId, prepend = false) => {
    const headingIdx = elements.findIndex((el) => el.type === "text" && el.role === headingRole);
    if (headingIdx >= 0) {
      const existing = elements[headingIdx] as TextElement;
      elements[headingIdx] = { ...existing, doc: transferUnwritableMarks(existing.doc, titleDoc(title, existing.style.align)) };
    } else if (title) {
      const addedHeading = createHeadingElement(layout, headingRole, title);
      if (addedHeading) {
        if (prepend) elements.unshift(addedHeading);
        else elements.push(addedHeading);
      }
    }
  };

  // 1. タイトルのみの更新：既存のタイトル枠（無ければ新規追加）だけを差し替える。
  if (hasTitleUpdate && !hasBodyUpdate) {
    let baseSlide: Slide = { ...slide, elements: slide.elements.map((el) => ({ ...el })) };
    if (layoutChanged) {
      // 既存の本文があるスライドを quote へ切り替えながら title（= attribution）を指定したときは、
      // 旧 title が FALLBACK_ROLES 経由で quote 本文に入らないよう先に外す。
      const quoteWithBody = effectiveLayout === "quote" && slide.elements.some((el) => el.type === "text" && (el.role === "body" || el.role === "quote") && !isRichDocEmpty(el.doc));
      // 題名の置き場所が無い版式（fullImage・blank）へ替えるときも、旧 title は新しい題名で置き換える
      // （applyLayout が自由な文字枠に落として残し、新しい題名と二重になる・重なって断ることになる）。
      const noHeadingSlot = !layoutDefinition(effectiveLayout).placeholders.some((p) => p.role === headingRole);
      if (quoteWithBody || noHeadingSlot) {
        baseSlide = { ...baseSlide, elements: baseSlide.elements.filter((el) => !(el.type === "text" && el.role === "title")) };
      }
      baseSlide = layoutSlideChecked(baseSlide, effectiveLayout, theme);
    }
    const elements = [...baseSlide.elements];
    replaceTitle(elements, updates.title!, effectiveLayout);
    return { primary: withSlideColors({ ...baseSlide, elements }), continuations: [] };
  }

  // 2. 本文（および任意でタイトル）の更新：版式が変わらず単純なリッチテキストで、実際の配置枠に収まるなら
  //    既存の枠をその場で差し替えて座標・書式・装飾をすべて保つ。
  const elements = slide.elements.map((el) => ({ ...el }));
  const simpleBody = singleBodyRichDoc(updates.body!, theme);
  const bodyRole = bodyRoleFor(effectiveLayout);
  const existingBody = elements.find((el): el is TextElement => el.type === "text" && el.role === bodyRole);
  const hasExtraBody2 = elements.some(
    (el) => el.type === "text" && el.role === "body2" && !isRichDocEmpty(el.doc),
  );
  const bodyOverlapsTable = Boolean(
    existingBody && elements.some((el) => el.type === "table" && boxesOverlap(existingBody, el)),
  );
  // 2 段組みで複数箇条書き・複数段落が来た場合は、左枠に詰め込まず 2 列へ分ける（空の body2 がある場合も含む）。
  const wantsTwoColumnSplit = effectiveLayout === "twoColumn" && simpleBody !== null && (
    simpleBody.content.length >= 2 ||
    (simpleBody.content.length === 1 &&
      (simpleBody.content[0].type === "bullet_list" || simpleBody.content[0].type === "ordered_list") &&
      simpleBody.content[0].content.length >= 2)
  );

  // 本文の置き場所が空（役目のある本文が無い）のに、自由な文字枠が本文の範囲にあるスライド（PowerPoint から取り込んだものなど）。
  // 本文はその枠に入っているので、空の置き場所に新しい本文を入れると枠と重なって二重になる。下の自由な文字枠の書き換えを先に使う。
  const hasRoleBody = Boolean(existingBody && !isRichDocEmpty(existingBody.doc));
  const area = existingBody ?? bodyAreaFor(effectiveLayout === "blank" ? "bullets" : effectiveLayout);
  const freeBodies = hasRoleBody ? [] : freeTextInArea(slide, area);

  if (!layoutChanged && simpleBody && existingBody && !freeBodies.length && !hasExtraBody2 && !bodyOverlapsTable && !wantsTwoColumnSplit && fitsInTextBox(simpleBody, existingBody)) {
    const existingBodyId = existingBody.id;
    if (hasTitleUpdate) replaceTitle(elements, updates.title!, effectiveLayout, true);
    // タイトルを先頭に差し込んでもズレないよう、必ず要素 ID で本文枠を探して書き換える。
    const bodyIdx = elements.findIndex((el) => el.id === existingBodyId);
    if (bodyIdx >= 0) {
      const targetBody = elements[bodyIdx] as TextElement;
      elements[bodyIdx] = { ...targetBody, doc: transferUnwritableMarks(targetBody.doc, simpleBody) };
    }
    return { primary: withSlideColors({ ...slide, elements }), continuations: [] };
  }

  // 本文が自由な文字枠にあるスライド：新しい本文を別に置くと二重になる。重なりの一番大きい枠をその場で書き換え（座標・書式・色を保ち、
  // 入り切らない分は続きのスライドへ）、どれか決められないときや版式も替えるときは、枠の ID を挙げて断る。
  if (freeBodies.length) {
    const target = layoutChanged ? null : dominantFreeText(freeBodies, area);
    if (!target) {
      const ids = freeBodies.map((el) => el.id);
      throw new SlidesEditError(layoutChanged
        ? `Slide ${slide.id} keeps its text in free text box${ids.length === 1 ? "" : "es"} ${quoteIds(ids)}, which a new layout would leave in place over the new body. Remove ${ids.length === 1 ? "it" : "the ones the body replaces"} with delete_element first (in the same call, before update_slide), or rewrite ${ids.length === 1 ? "it" : "them"} with update_element.`
        : `Slide ${slide.id} keeps its text in several free text boxes (${quoteIds(ids)}). Rewrite the right one with update_element, or remove the ones the new body replaces with delete_element first (in the same call, before update_slide).`);
    }
    const parsed = bodyRichDocAll(updates.body!, theme);
    if (parsed.hasNonText) {
      throw new SlidesEditError(`Slide ${slide.id} keeps its text in free text box "${target.id}", which can hold only text. To add a table or image, remove that box with delete_element first (in the same call, before update_slide), or put the table or image on a new slide with add_slide.`);
    }
    // 自動で高さが伸びる枠は、スライドの下端までを使える。
    const room: TextElement = target.autoHeight ? { ...target, h: Math.max(target.h, SLIDE_HEIGHT - Math.max(0, target.y) - 24) } : target;
    const { fitted, overflow } = splitDocToFitBox(parsed.doc, room);
    if (!fitted && !isRichDocEmpty(parsed.doc)) {
      throw new SlidesEditError(`The new body does not fit free text box "${target.id}", which holds the text of slide ${slide.id}. Shorten the body, use split_slide, or remove the box with delete_element first so the slide is laid out again.`);
    }
    const nextDoc = transferUnwritableMarks(target.doc, fitted ?? richDocFromText(""));
    const height = target.autoHeight ? Math.max(target.h, Math.ceil(measureRichDocHeight(nextDoc, target).requiredHeight + 24)) : target.h;
    if (hasTitleUpdate) replaceTitle(elements, updates.title!, effectiveLayout, true);
    const targetIdx = elements.findIndex((el) => el.id === target.id);
    elements[targetIdx] = { ...target, h: height, doc: nextDoc };
    const titleEl = elements.find((el): el is TextElement => el.type === "text" && el.role === headingRole);
    const continuations = repackContinuations(
      { title: titleEl ? oneLine(richDocText(titleEl.doc)) : "", ...(titleEl ? { titleInline: richDocToHeadingInline(titleEl.doc) } : {}), headingRole },
      overflow,
      [],
      theme,
    ).map((extra) => inheritSlideLook(slide, applyMetadata(extra, { hidden: slide.hidden ?? null, transition: slide.transition ?? null }), theme, target));
    return { primary: withSlideColors({ ...slide, elements }), continuations };
  }

  // 3. 表・複数要素・あふれ・版式変更・2段組み振り分けを含む本文更新、または既存本文枠が無いスライド：
  //    画像・ホワイトボード枠・図形・線・自由テキスト枠・本文で置き換えない役目の文字（副題・説明文など）・（新しい本文に表が無い場合の）既存表と、
  //    未変更の既存タイトル要素（ID・書式込み）を守りながら再レイアウトする。
  //    版式を替えるときは、元の版式の題名・本文の役目（quote の引用文と引用元、title の副題、fullImage の説明文など）も新しい題名・本文で置き換える（新しい本文の横に古い文を残さない）。
  const oldBodyRole = bodyRoleFor(slide.layout);
  // 題名の置き場所が無い版式（fullImage）。題名を作り直すと applyLayout が置き場所の無い題名を自由な文字枠に落とし、元の題名と二重になる
  // （重なれば断ることにもなる）。題名を指定しないときは題名を作らない：版式を替えるなら旧版式の題名も新しい本文で置き換え
  // （quote へ替えるときと同じ）、替えないならスライドにある題名の枠をそのまま残す。空白の版式は作り直すときに版式を選び直すので除く。
  const titleSlot = effectiveLayout === "blank" || layoutDefinition(effectiveLayout).placeholders.some((p) => p.role === headingRole);
  const keepsTitleBox = !hasTitleUpdate && !titleSlot && !layoutChanged;
  const replacedRoles = new Set<Role>([
    ...(keepsTitleBox ? [] : [headingRole]), bodyRole, ...(bodyRole === "body" ? ["body2" as Role] : []), ...(hasTitleUpdate ? ["title" as Role] : []),
    ...(layoutChanged ? [slide.layout === "quote" ? "attribution" as Role : "title" as Role, oldBodyRole, ...(oldBodyRole === "body" ? ["body2" as Role] : [])] : []),
  ]);
  const keptRoleText = slide.elements.filter((el): el is TextElement => el.type === "text" && Boolean(el.role) && !replacedRoles.has(el.role!) && !isRichDocEmpty(el.doc));
  const preservedBase = [
    ...slide.elements.filter((el) => isNonBodyDecoration(el) || isPreservedFreeText(el)),
    ...keptRoleText,
  ];
  const existingTables = slide.elements.filter((el) => el.type === "table");
  // 置き場所が無い版式では元の題名を作り直しに使わない（下で元の題名の要素を差し込み直すこともない）。
  const existingTitleEl = !titleSlot ? undefined : (slide.elements.find((el): el is TextElement => el.type === "text" && el.role === headingRole)
    ?? (headingRole !== "attribution" ? slide.elements.find((el): el is TextElement => el.type === "text" && el.role === "title") : undefined));
  const keepExistingTitleVerbatim = !hasTitleUpdate && existingTitleEl !== undefined && !isRichDocEmpty(existingTitleEl.doc);
  const effectiveTitle = hasTitleUpdate ? updates.title! : (existingTitleEl ? oneLine(richDocText(existingTitleEl.doc)) : "");

  // 題名を変えないときは、元の題名の書式つき文字をそのまま使う（文字に戻して読み直すと、文字としての $ や * が数式・太字に化ける）。
  const keptTitleInline = keepExistingTitleVerbatim && existingTitleEl ? richDocToHeadingInline(existingTitleEl.doc) : undefined;
  const rebuilt = buildSlidesFromContent(
    {
      title: effectiveTitle,
      ...(keptTitleInline?.length ? { titleInline: keptTitleInline } : {}),
      body: updates.body!,
      notes: null,
      layout: effectiveLayout === "blank" ? null : effectiveLayout,
      layoutPreferred: !layoutChanged,
    },
    theme,
  );
  const rebuiltHasTable = rebuilt.some((s) => s.elements.some((el) => el.type === "table"));
  const preservedDecorations = rebuiltHasTable || updates.dropTables ? preservedBase : [...preservedBase, ...existingTables];
  const first = rebuilt[0];
  let nextElements = [...first.elements];

  // タイトル未指定時は、再生成されたプレーンなタイトル枠を元のタイトル要素（ID・太字/数式などの書式）で差し替える。
  if (keepExistingTitleVerbatim && existingTitleEl) {
    const rebuiltHeadingIdx = nextElements.findIndex((el) => el.type === "text" && el.role === headingRole);
    if (rebuiltHeadingIdx >= 0) {
      nextElements[rebuiltHeadingIdx] = moveKeptTitle(existingTitleEl, nextElements[rebuiltHeadingIdx] as TextElement);
    } else {
      nextElements.unshift(existingTitleEl);
    }
  }

  // 元のスライドに画像・ホワイトボード枠があり、再構築側が空の画像プレースホルダーを作っていたら、空のプレースホルダーを外して元のメディアを残す。
  const hasPreservedMedia = preservedDecorations.some(isPreservedMediaElement);
  if (hasPreservedMedia) {
    nextElements = nextElements.filter((el) => !(el.type === "image" && !el.src && !el.pendingImagePrompt));
  }
  const existingIds = new Set(nextElements.map((el) => el.id));
  const toAttach = preservedDecorations.filter((el) => !existingIds.has(el.id));

  // 右半分に画像やホワイトボード枠がある場合は、新しく置いた文字枠が重ならないように幅を調整する。
  const rightMedia = toAttach.find((el) => isPreservedMediaElement(el) && el.x >= SLIDE_WIDTH * 0.45);
  const adjustedElementIds = new Set<string>();
  if (rightMedia) {
    const safeRight = Math.max(640, rightMedia.x - 48);
    nextElements = nextElements.map((el) => {
      if ((el.type === "text" || el.type === "table") && el.x < safeRight && el.x + el.w > safeRight) {
        adjustedElementIds.add(el.id);
        return { ...el, w: Math.max(360, safeRight - el.x) };
      }
      return el;
    });
  }

  // 残した文字枠・表と新しく置いた本文枠が重なる場合は、左右または上下の空き領域へ逃がし、入り切らない分は続ページへ送る。
  const obstacles = toAttach.filter((el): el is TextElement | TableElement => isContentElement(el));
  const placed = placeAroundObstacles(nextElements, obstacles, headingRole, adjustedElementIds);
  nextElements = placed.elements;

  // 画像は奥、テキストや表は手前に置く。
  const backMedia = toAttach.filter(isPreservedMediaElement);
  const frontDecor = toAttach.filter((el) => !isPreservedMediaElement(el));
  const mergedElements = [...backMedia, ...nextElements, ...frontDecor];
  if (mergedElements.length > MAX_SLIDE_ELEMENTS) {
    throw new SlidesEditError(`Slide exceeds the maximum of ${MAX_SLIDE_ELEMENTS} elements.`);
  }

  const bodySource = existingBody && !isRichDocEmpty(existingBody.doc) ? existingBody : null;
  const primary: Slide = withSlideColors({ ...slide, layout: first.layout, elements: mergedElements }, bodySource);
  const continuationSlides = repackContinuations(
    { title: effectiveTitle, ...(keptTitleInline?.length ? { titleInline: keptTitleInline } : {}), headingRole },
    placed.overflowBlocks,
    rebuilt.slice(1),
    theme,
  );
  const continuations = continuationSlides.map((extra) =>
    inheritSlideLook(slide, applyMetadata(extra, { hidden: slide.hidden ?? null, transition: slide.transition ?? null }), theme, bodySource),
  );
  return { primary, continuations };
}

// ---- Restyle 用の厳格なコンテンツ不変チェック（安定 slide.id・element.id 単位で構造比較） ----

function isEmptyLayoutPlaceholder(element: SlideElement): boolean {
  return Boolean(element.role) && !placeholderHasContent(element);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// applyLayout が正当に書き換えるレイアウト所有フィールドだけを外し、本文・書式・リンク・コード言語・数式・表・画像メタ・図形・線を厳密比較する。
// 自由要素および降格した元プレースホルダーの style / fill / autoHeight の変更検知は assertDeckTextPreserved 側で行う。
function canonicalPreservedElement(element: SlideElement): Record<string, unknown> {
  if (element.type === "text") {
    const {
      x: _x, y: _y, w: _w, h: _h, rotation: _rotation, role: _role,
      style: _style, fill: _fill, autoHeight: _autoHeight,
      ...rest
    } = element;
    void _x; void _y; void _w; void _h; void _rotation; void _role; void _style; void _fill; void _autoHeight;
    return { ...rest, doc: normalizeRichDoc(element.doc) };
  }
  if (element.type === "image" || element.type === "whiteboard") {
    const { x: _x, y: _y, w: _w, h: _h, rotation: _rotation, role: _role, ...rest } = element;
    void _x; void _y; void _w; void _h; void _rotation; void _role;
    return rest;
  }
  if (element.type === "table") {
    const { role: _role, cols, ...rest } = element;
    void _role;
    const sum = cols.reduce((acc, n) => acc + (n > 0 ? n : 0), 0);
    const normalizedCols = sum > 0 ? cols.map((n) => Math.round((n / sum) * 10_000) / 10_000) : cols;
    return { ...rest, cols: normalizedCols };
  }
  // shape / line は applyLayout が中身・書式を書き換えない（移らない role を外すだけ）。
  const { role: _role, ...rest } = element;
  void _role;
  return rest;
}

export type SlideTextInventory = {
  id: string;
  notes: string;
  section: string | null;
  hidden: boolean;
  transition: SlideTransition | null;
  background: unknown;
  elements: Record<string, Record<string, unknown>>;
};

export function extractDeckTextInventory(deck: Deck): SlideTextInventory[] {
  return deck.slides.map((slide) => {
    const elements: Record<string, Record<string, unknown>> = {};
    for (const el of slide.elements) {
      if (isEmptyLayoutPlaceholder(el)) continue;
      elements[el.id] = canonicalPreservedElement(el);
    }
    return {
      id: slide.id,
      notes: slide.notes ?? "",
      section: slide.section ?? null,
      hidden: Boolean(slide.hidden),
      transition: slide.transition ?? null,
      background: slide.background ?? null,
      elements,
    };
  });
}

// 整套换风格（restyle_deck）のサーバー側ハード不変条件：
// 1 文字・1 リンク・1 書式・1 コード言語・1 図形/線/表/画像メタでも書き換わったり消えたり増えていたら必ず拒否する。
export function assertDeckTextPreserved(
  before: Deck,
  after: Deck,
  options?: { allowPlaceholderToDemotedStyleChange?: boolean; allowSameLayoutStyleChange?: boolean },
): void {
  const beforeInv = extractDeckTextInventory(before);
  const afterInv = extractDeckTextInventory(after);
  if (beforeInv.length !== afterInv.length) {
    throw new SlidesEditError("Restyle invariant violated: slide count changed.");
  }
  for (let i = 0; i < beforeInv.length; i++) {
    const b = beforeInv[i];
    const a = afterInv[i];
    if (b.id !== a.id) {
      throw new SlidesEditError("Restyle invariant violated: slide order or IDs changed.");
    }
    if (b.notes !== a.notes) {
      throw new SlidesEditError(`Restyle invariant violated: speaker notes changed on slide ${b.id}.`);
    }
    if (b.section !== a.section) {
      throw new SlidesEditError(`Restyle invariant violated: section changed on slide ${b.id}.`);
    }
    if (b.hidden !== a.hidden || b.transition !== a.transition || stableStringify(b.background) !== stableStringify(a.background)) {
      throw new SlidesEditError(`Restyle invariant violated: slide metadata changed on slide ${b.id}.`);
    }
    const beforeIds = Object.keys(b.elements).sort();
    const afterIds = Object.keys(a.elements).sort();
    if (JSON.stringify(beforeIds) !== JSON.stringify(afterIds)) {
      throw new SlidesEditError(`Restyle invariant violated: elements added or removed on slide ${b.id}.`);
    }
    const sameLayout = before.slides[i].layout === after.slides[i].layout && !options?.allowSameLayoutStyleChange;
    const beforeById = new Map(before.slides[i].elements.map((el) => [el.id, el]));
    const afterById = new Map(after.slides[i].elements.map((el) => [el.id, el]));
    for (const id of beforeIds) {
      if (stableStringify(b.elements[id]) !== stableStringify(a.elements[id])) {
        throw new SlidesEditError(`Restyle invariant violated: content changed on slide ${b.id} element ${id}.`);
      }
      const beforeEl = beforeById.get(id);
      const afterEl = afterById.get(id);
      if (sameLayout && beforeEl && afterEl) {
        const beforeFrame = { x: beforeEl.x, y: beforeEl.y, w: beforeEl.w, h: beforeEl.h, rotation: beforeEl.rotation, role: beforeEl.role ?? null };
        const afterFrame = { x: afterEl.x, y: afterEl.y, w: afterEl.w, h: afterEl.h, rotation: afterEl.rotation, role: afterEl.role ?? null };
        if (stableStringify(beforeFrame) !== stableStringify(afterFrame)) {
          throw new SlidesEditError(`Restyle invariant violated: element layout changed on unchanged slide ${b.id} element ${id}.`);
        }
      }
      if (
        beforeEl?.type === "text"
        && afterEl?.type === "text"
        && (sameLayout || (options?.allowPlaceholderToDemotedStyleChange ? !beforeEl.role : (!beforeEl.role || !afterEl.role)))
        && stableStringify({ style: beforeEl.style, fill: beforeEl.fill, autoHeight: beforeEl.autoHeight })
          !== stableStringify({ style: afterEl.style, fill: afterEl.fill, autoHeight: afterEl.autoHeight })
      ) {
        throw new SlidesEditError(`Restyle invariant violated: style changed on slide ${b.id} element ${id}.`);
      }
    }
  }
}

const LOSSLESS_ALIGNS = ["left", "center", "right", "justify"];
const LOSSLESS_SIMPLE_MARKS = ["strong", "em", "underline", "strike", "code"];

function extractLosslessMarksSignature(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const marks: unknown[] = [];
  const seen = new Set<string>();
  for (const mark of value) {
    if (!isObject(mark) || typeof mark.type !== "string" || seen.has(mark.type)) continue;
    const attrs = isObject(mark.attrs) ? mark.attrs : {};
    if (LOSSLESS_SIMPLE_MARKS.includes(mark.type)) {
      marks.push({ type: mark.type });
    } else if (mark.type === "link") {
      marks.push({ type: "link", href: typeof attrs.href === "string" ? attrs.href.trim() : attrs.href });
    } else if (mark.type === "color") {
      marks.push({ type: "color", color: attrs.color });
    } else if (mark.type === "size") {
      marks.push({
        type: "size",
        size: typeof attrs.size === "number" && Number.isFinite(attrs.size) ? Math.min(800, Math.max(4, attrs.size)) : attrs.size,
      });
    } else {
      marks.push({ type: "unknown", raw: mark });
    }
    seen.add(mark.type);
  }
  return marks;
}

function extractLosslessInlineSignature(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const out: unknown[] = [];
  for (const node of value) {
    if (!isObject(node)) {
      out.push({ type: "unknown", raw: node });
      continue;
    }
    if (node.type === "text" && typeof node.text === "string") {
      const text = node.text.replace(/\u0000/g, "");
      if (text) out.push({ type: "text", text, marks: extractLosslessMarksSignature(node.marks) });
    } else if (node.type === "hard_break") {
      out.push({ type: "hard_break" });
    } else if (node.type === "math_inline") {
      const attrs = isObject(node.attrs) ? node.attrs : {};
      const latex = typeof attrs.latex === "string" ? attrs.latex.replace(/\u0000/g, "") : "";
      out.push({ type: "math_inline", latex });
    } else {
      out.push({ type: "unknown", raw: node });
    }
  }
  return out;
}

function extractLosslessBlocksSignature(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const blocks: unknown[] = [];
  for (const node of value) {
    if (!isObject(node)) {
      blocks.push({ type: "unknown", raw: node });
      continue;
    }
    if (node.type === "paragraph") {
      const align = isObject(node.attrs) && typeof node.attrs.align === "string" && LOSSLESS_ALIGNS.includes(node.attrs.align)
        ? node.attrs.align
        : null;
      blocks.push({ type: "paragraph", align, content: extractLosslessInlineSignature(node.content) });
    } else if (node.type === "bullet_list" || node.type === "ordered_list") {
      const items: unknown[] = [];
      for (const item of Array.isArray(node.content) ? node.content : []) {
        if (!isObject(item) || item.type !== "list_item") continue;
        const content = extractLosslessBlocksSignature(item.content);
        if (!content.length || (content[0] as { type?: string }).type !== "paragraph") {
          content.unshift({ type: "paragraph", align: null, content: [] });
        }
        items.push({ type: "list_item", content });
      }
      if (!items.length) continue;
      if (node.type === "bullet_list") {
        blocks.push({ type: "bullet_list", content: items });
      } else {
        const order = isObject(node.attrs) && typeof node.attrs.order === "number" && Number.isSafeInteger(node.attrs.order)
          ? Math.min(9999, Math.max(0, node.attrs.order))
          : 1;
        blocks.push({ type: "ordered_list", order, content: items });
      }
    } else if (node.type === "code_block") {
      const text = (Array.isArray(node.content) ? node.content : [])
        .map((child) => (isObject(child) && typeof child.text === "string" ? child.text.replace(/\u0000/g, "") : ""))
        .join("");
      const rawLang = isObject(node.attrs) && typeof node.attrs.language === "string"
        ? node.attrs.language.replace(/\u0000/g, "").trim()
        : "";
      const language = rawLang && !/^(text|plain|plaintext)$/i.test(rawLang) ? rawLang : "";
      blocks.push({ type: "code_block", language, text });
    } else if (node.type === "math_block") {
      const attrs = isObject(node.attrs) ? node.attrs : {};
      const latex = typeof attrs.latex === "string" ? attrs.latex.replace(/\u0000/g, "") : "";
      blocks.push({ type: "math_block", latex });
    } else {
      blocks.push({ type: "unknown", raw: node });
    }
  }
  return blocks;
}

function extractLosslessRichDocSignature(value: unknown): unknown[] {
  const blocks = isObject(value) && value.type === "doc" ? extractLosslessBlocksSignature(value.content) : [];
  return blocks.length ? blocks : [{ type: "paragraph", align: null, content: [] }];
}

type SlideRawExemptions = {
  entireSlide?: boolean;
  notes?: boolean;
  section?: boolean;
  bodyElements?: boolean;
  freeText?: boolean;
  tables?: boolean;
  headingRole?: "title" | "attribution";
  elementIds?: Set<string>;
  imageAltIds?: Set<string>;
};

function assertRawSlideNotLossy(rawSlide: unknown, initialSlide: Slide, index: number, exemption?: SlideRawExemptions): void {
  if (!isObject(rawSlide)) {
    throw new SlidesEditError(`Restyle invariant violated: stored slide ${index + 1} is malformed.`);
  }
  if (typeof rawSlide.id !== "string" || !rawSlide.id || rawSlide.id !== initialSlide.id) {
    throw new SlidesEditError(`Restyle invariant violated: stored slide ID changed on slide ${index + 1}.`);
  }
  if (!exemption?.section && typeof rawSlide.section === "string" && rawSlide.section !== (initialSlide.section ?? "")) {
    throw new SlidesEditError(`Restyle invariant violated: stored section would be truncated on slide ${initialSlide.id}.`);
  }
  if (!exemption?.notes && typeof rawSlide.notes === "string" && rawSlide.notes !== (initialSlide.notes ?? "")) {
    throw new SlidesEditError(`Restyle invariant violated: stored speaker notes would be altered on slide ${initialSlide.id}.`);
  }
  const rawElements = Array.isArray(rawSlide.elements) ? rawSlide.elements : [];
  if (rawElements.length !== initialSlide.elements.length) {
    throw new SlidesEditError(`Restyle invariant violated: stored elements would be dropped on slide ${initialSlide.id}.`);
  }
  const slideHeadingRole: "title" | "attribution" = initialSlide.layout === "quote" ? "attribution" : "title";
  for (let j = 0; j < rawElements.length; j++) {
    const rawEl = rawElements[j];
    const initEl = initialSlide.elements[j];
    if (!isObject(rawEl) || rawEl.id !== initEl.id || rawEl.type !== initEl.type) {
      throw new SlidesEditError(`Restyle invariant violated: stored element metadata would be altered on slide ${initialSlide.id}.`);
    }
    const isExemptedElement = Boolean(
      exemption?.elementIds?.has(initEl.id)
      || (exemption?.headingRole !== undefined && initEl.role === exemption.headingRole)
      || (exemption?.freeText && isPreservedFreeText(initEl))
      || (exemption?.tables && initEl.type === "table")
      || (exemption?.bodyElements && !isNonBodyDecoration(initEl) && !isPreservedFreeText(initEl) && initEl.type !== "table" && initEl.role !== slideHeadingRole),
    );
    if (isExemptedElement) continue;
    if (initEl.type === "text" || initEl.type === "shape") {
      if (stableStringify(extractLosslessRichDocSignature(rawEl.doc)) !== stableStringify(extractLosslessRichDocSignature(initEl.doc))) {
        throw new SlidesEditError(`Restyle invariant violated: stored text/math/code content would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
      }
    } else if (initEl.type === "table") {
      const rawRows = Array.isArray(rawEl.rows) ? rawEl.rows : [];
      if (rawRows.length > 0) {
        if (rawRows.length !== initEl.rows.length) {
          throw new SlidesEditError(`Restyle invariant violated: stored table rows would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
        }
        for (let r = 0; r < rawRows.length; r++) {
          const rawRow = rawRows[r];
          const rawCells = isObject(rawRow) && Array.isArray(rawRow.cells) ? rawRow.cells : [];
          if (rawCells.length > initEl.rows[r].cells.length) {
            throw new SlidesEditError(`Restyle invariant violated: stored table columns would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
          }
          for (let c = 0; c < rawCells.length; c++) {
            const rawCell = rawCells[c];
            const rawText = isObject(rawCell) && typeof rawCell.text === "string" ? rawCell.text : "";
            if (rawText !== initEl.rows[r].cells[c].text) {
              throw new SlidesEditError(`Restyle invariant violated: stored table cell would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
            }
          }
        }
      }
    } else if (initEl.type === "image") {
      if (!exemption?.imageAltIds?.has(initEl.id) && typeof rawEl.alt === "string" && rawEl.alt !== initEl.alt) {
        throw new SlidesEditError(`Restyle invariant violated: stored image alt would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
      }
      if (typeof rawEl.src === "string" && rawEl.src && rawEl.src !== initEl.src) {
        throw new SlidesEditError(`Restyle invariant violated: stored image source would be altered on slide ${initialSlide.id} element ${initEl.id}.`);
      }
      if (isObject(rawEl.generated) && typeof rawEl.generated.prompt === "string" && rawEl.generated.prompt !== (initEl.generated?.prompt ?? "")) {
        throw new SlidesEditError(`Restyle invariant violated: stored image prompt would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
      }
      if (!initEl.src && typeof rawEl.pendingImagePrompt === "string") {
        const cleaned = rawEl.pendingImagePrompt.replace(/\u0000/g, "").replace(/\s+/g, " ").trim();
        if (cleaned && cleaned !== (initEl.pendingImagePrompt ?? "")) {
          throw new SlidesEditError(`Restyle invariant violated: stored pending image prompt would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
        }
      }
    } else if (initEl.type === "whiteboard") {
      if (typeof rawEl.src === "string" && rawEl.src && rawEl.src !== initEl.src) {
        throw new SlidesEditError(`Restyle invariant violated: stored whiteboard source would be altered on slide ${initialSlide.id} element ${initEl.id}.`);
      }
      if (
        (typeof rawEl.pageId === "string" && rawEl.pageId !== initEl.pageId)
        || (typeof rawEl.frameId === "string" && rawEl.frameId !== initEl.frameId)
        || (typeof rawEl.frameName === "string" && rawEl.frameName !== initEl.frameName)
      ) {
        throw new SlidesEditError(`Restyle invariant violated: stored whiteboard metadata would be truncated on slide ${initialSlide.id} element ${initEl.id}.`);
      }
    }
  }
}

// normalizeDeck が保存済みデッキの section / notes / RichDoc / 表 / 画像メタ等を暗黙に切り詰めてしまわないか、生データと初期正規化結果を突き合わせて確かめる。
function assertRawStoredDeckNotLossyForRestyle(
  rawData: unknown,
  initialDeck: Deck,
  exemptions?: ReadonlyMap<string, SlideRawExemptions>,
): void {
  if (!isObject(rawData) || !Array.isArray(rawData.slides)) return;
  const rawSlides = rawData.slides;
  if (rawSlides.length !== initialDeck.slides.length) {
    throw new SlidesEditError("Restyle invariant violated: stored slide count does not match normalized deck.");
  }
  for (let i = 0; i < rawSlides.length; i++) {
    const rawSlide = rawSlides[i];
    const initialSlide = initialDeck.slides[i];
    const exemption = exemptions?.get(initialSlide.id);
    if (exemption?.entireSlide) continue;
    assertRawSlideNotLossy(rawSlide, initialSlide, i, exemption);
  }
}

// ---- 新規スライド作成（propose_slides_create） ----

function resolveThemeArg(raw: BuildAiSlidesDeckInput["theme"]): DeckTheme {
  if (raw === null || raw === undefined) return { ...DEFAULT_THEME };
  if (!isObject(raw)) throw new SlidesEditError("theme must be an object or null.");
  const themeId = raw.themeId === null || raw.themeId === undefined ? DEFAULT_THEME.id : raw.themeId;
  const mode = raw.mode === null || raw.mode === undefined ? DEFAULT_THEME.mode : raw.mode;
  if (!isValidThemeId(themeId)) {
    throw new SlidesEditError(`theme.themeId must be one of ${SLIDE_THEME_IDS.join(", ")}.`);
  }
  if (!isValidThemeMode(mode)) {
    throw new SlidesEditError('theme.mode must be "light" or "dark".');
  }
  return { id: themeId, mode };
}

function finalizeDeck(deck: Deck): { deck: Deck; data: CanvasData } {
  if (deck.slides.length > MAX_SLIDES) {
    throw new SlidesEditError(`Slide deck exceeds the maximum of ${MAX_SLIDES} slides.`);
  }
  for (const slide of deck.slides) {
    if (slide.elements.length > MAX_SLIDE_ELEMENTS) {
      throw new SlidesEditError(`Slide exceeds the maximum of ${MAX_SLIDE_ELEMENTS} elements.`);
    }
    if (slide.notes && slide.notes.length > MAX_SLIDE_NOTES) {
      throw new SlidesEditError(`Speaker notes must be at most ${MAX_SLIDE_NOTES} characters.`);
    }
  }
  const normalized = JSON.parse(JSON.stringify(normalizeDeck(deck))) as Deck;
  const validated = validateCanvasData("slides", normalized);
  if (validated.size > MAX_CANVAS_BYTES.slides) {
    throw new SlidesEditError("This page is larger than 2 MB and cannot be saved.");
  }
  return { deck: normalized, data: validated.data };
}

export function buildAiSlidesDeck(input: BuildAiSlidesDeckInput): BuildAiSlidesDeckResult {
  const title = oneLine(input.title);
  if (!title) throw new SlidesEditError("title must be a non-empty string.");
  if (title.length > MAX_SLIDE_TITLE_CHARS) {
    throw new SlidesEditError(`title must be at most ${MAX_SLIDE_TITLE_CHARS} characters.`);
  }

  const theme = resolveThemeArg(input.theme);
  const rawSlides = input.slides ?? [];
  if (!Array.isArray(rawSlides)) throw new SlidesEditError("slides must be an array.");
  if (rawSlides.length > MAX_AI_CREATE_SLIDES) {
    throw new SlidesEditError(`At most ${MAX_AI_CREATE_SLIDES} slides can be specified in one call.`);
  }

  const builtSlides: Slide[] = [];
  if (rawSlides.length === 0) {
    const cover = createSlide("title", { title });
    cover.elements = cover.elements.filter((el) => el.role !== "subtitle");
    builtSlides.push(cover);
  } else {
    for (let i = 0; i < rawSlides.length; i++) {
      const entry = rawSlides[i];
      if (!isObject(entry)) throw new SlidesEditError(`slides[${i}] must be an object.`);
      const slideTitle = validateTitleText(asOptionalString(entry.title, `slides[${i}].title`), `slides[${i}].title`) ?? "";
      const slideBody = validateBodyText(asOptionalString(entry.body, `slides[${i}].body`), `slides[${i}].body`) ?? "";
      const slideNotes = validateNotes(asOptionalString(entry.notes, `slides[${i}].notes`));
      const slideLayout = asOptionalLayout(entry.layout, `slides[${i}].layout`);
      const slideSection = validateSectionText(asOptionalString(entry.section, `slides[${i}].section`));
      const slideImagePrompt = validateImagePrompt(asOptionalString(entry.imagePrompt ?? null, `slides[${i}].imagePrompt`), slideLayout);

      const created = buildSlidesFromContent(
        { title: slideTitle, body: slideBody, notes: slideNotes, layout: slideLayout, section: slideSection, imagePrompt: slideImagePrompt },
        theme,
      );
      const background = backgroundColor(entry.background);
      const sectionBreak = asOptionalBoolean(entry.sectionBreak, "sectionBreak");
      const hidden = asOptionalBoolean(entry.hidden, "hidden");
      const transition = asOptionalTransition(entry.transition);
      for (const [index, slide] of created.entries()) {
        const styled = withSlideAppearance(applyMetadata(slide, { hidden, transition }), background, index ? null : sectionBreak, slideSection);
        created[index] = background ? adoptSlideColors(slide, styled, theme) : styled;
      }
      if (entry.elements != null) {
        if (!Array.isArray(entry.elements) || entry.elements.length > MAX_SLIDE_ELEMENTS) throw new SlidesEditError(`slides[${i}].elements must be an array of at most ${MAX_SLIDE_ELEMENTS} entries.`);
        const groups = new Map<string, string>();
        const additions = entry.elements.map((item, j) => {
          requireFields(item, ["elementType", "body", "imagePrompt", "group", ...ELEMENT_PATCH_FIELDS], `slides[${i}].elements[${j}]`);
          const { element } = editOneElement(created[0], undefined, item, theme);
          if (item.group == null || (typeof item.group === "string" && !item.group.trim())) return element;
          if (typeof item.group !== "string" || !item.group.trim() || item.group.length > 120) throw new SlidesEditError("group must be a short nonempty label.");
          const group = groups.get(item.group) ?? newId();
          groups.set(item.group, group);
          return { ...element, group };
        });
        const counts = new Map<string, number>();
        for (const el of additions) if (el.group) counts.set(el.group, (counts.get(el.group) ?? 0) + 1);
        if ([...counts.values()].includes(1)) throw new SlidesEditError("Each new group must contain at least two elements.");
        const next = appendElements(created[0], additions);
        checkElementLayout(created[0], next, new Set(additions.map((el) => el.id)));
        created[0] = next;
      }
      if (builtSlides.length + created.length > MAX_SLIDES) {
        throw new SlidesEditError(`Slide deck exceeds the maximum of ${MAX_SLIDES} slides.`);
      }
      builtSlides.push(...created);
    }
  }

  const { deck, data } = finalizeDeck({ format: DECK_FORMAT, theme, slides: builtSlides });
  return { data, deck, ...createdSlidesPreview(deck) };
}

export function createdSlidesPreview(deck: Deck) {

  const lines = [
    `Theme: ${deck.theme.id} (${deck.theme.mode}) · ${deck.slides.length} slide${deck.slides.length === 1 ? "" : "s"}`,
    ...deck.slides.slice(0, 12).map((slide, idx) => {
      const t = slideTitleOf(slide) || `(${slide.layout})`;
      return `${idx + 1}. ${t}`;
    }),
  ];
  if (deck.slides.length > 12) {
    lines.push(`… (+${deck.slides.length - 12} more slide${deck.slides.length - 12 === 1 ? "" : "s"})`);
  }

  const changes: ProposalChange[] = deck.slides.slice(0, 12).map((slide, idx) => ({
    op: "add",
    block: 0,
    target: { type: "slide", number: idx + 1 },
    after: slideSummary(slide),
  }));

  const focusIds = deck.slides.slice(0, 4).map((slide) => slide.id);
  return { content: lines.join("\n"), changes, focusIds };
}

// ---- 既存スライドの編集（propose_slides_edit） ----

// 保存済みのスライド ID は空白を含めて厳密一致で照合し、ローカル ref が既存スライド ID を上書きできないようにする。
function resolveSlideId(raw: string | null, deck: Deck, refs: Map<string, string>, field: string): string {
  if (raw === null || !raw.trim()) throw new SlidesEditError(`${field} is required.`);
  if (deck.slides.some((slide) => slide.id === raw)) return raw;
  return refs.get(raw) ?? raw;
}

function findSlideIndexOrThrow(deck: Deck, slideId: string): number {
  const index = deck.slides.findIndex((slide) => slide.id === slideId);
  if (index < 0) {
    throw new SlidesEditError(`Slide "${slideId}" was not found. Use stable slide IDs from read_note.`);
  }
  return index;
}

function parseSlideIdList(raw: unknown, deck: Deck, refs: Map<string, string>, field: string, minCount: number): string[] {
  if (!Array.isArray(raw) || raw.length < minCount) {
    throw new SlidesEditError(`${field} must be an array of at least ${minCount} slide ID${minCount === 1 ? "" : "s"}.`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !item.trim()) {
      throw new SlidesEditError(`${field} entries must be non-empty slide IDs.`);
    }
    const resolved = deck.slides.some((slide) => slide.id === item) ? item : (refs.get(item) ?? item);
    if (seen.has(resolved)) {
      throw new SlidesEditError(`Duplicate slide ID "${item}" in ${field}.`);
    }
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

function registerRef(refs: Map<string, string>, knownSlideIds: Set<string>, rawRef: string | null, realId: string) {
  knownSlideIds.add(realId);
  if (rawRef === null) return;
  if (!rawRef.trim() || rawRef !== rawRef.trim()) {
    throw new SlidesEditError("ref must be a non-empty string without leading or trailing whitespace, or null.");
  }
  if (refs.has(rawRef)) throw new SlidesEditError(`Duplicate local ref "${rawRef}".`);
  if (knownSlideIds.has(rawRef)) {
    throw new SlidesEditError(`Local ref "${rawRef}" conflicts with an existing slide ID.`);
  }
  refs.set(rawRef, realId);
}

// 複数枚を統合するとき、AI が title / body を省略した場合に、text と table を Markdown 再パース無しで直接ブロック配列へ結合する。
// 図形（shape）・線（line）・画像・白板枠はそのまま要素として引き継ぐため、本文側へ重複展開しない。
function combineSlidesToBlocks(
  slides: Slide[],
  targetLayout: LayoutId | null,
): { title: string; titleInline: NoteRawInline[]; titleDoc?: RichDoc; bodyBlocks: NoteRawBlock[] } {
  const first = slides[0];
  const explicitTitleEl = first.elements.find((el): el is TextElement => el.type === "text" && el.role === "title");
  const quoteAttrEl = targetLayout === "quote"
    ? first.elements.find((el): el is TextElement => el.type === "text" && el.role === "attribution")
    : undefined;
  const firstHeadingEl = explicitTitleEl ?? quoteAttrEl;
  const firstTitle = firstHeadingEl ? oneLine(richDocText(firstHeadingEl.doc)) : "";
  const titleInline = firstHeadingEl ? richDocToHeadingInline(firstHeadingEl.doc) : [];
  const firstTitleKey = stableStringify(titleInline);

  const bodyBlocks: NoteRawBlock[] = [];
  for (let i = 0; i < slides.length; i++) {
    const slide = slides[i];
    const titleEl = slide.elements.find((el): el is TextElement => el.type === "text" && el.role === "title");
    if (i > 0 && titleEl) {
      const headingText = oneLine(richDocText(titleEl.doc));
      const headingInline = richDocToHeadingInline(titleEl.doc);
      if (headingText && headingInline.length && stableStringify(headingInline) !== firstTitleKey) {
        bodyBlocks.push({
          id: newId(),
          type: "heading",
          props: { level: 3 },
          content: headingInline,
          children: [],
        });
      }
    }
    for (const el of slide.elements) {
      if (el === titleEl || (i === 0 && el === firstHeadingEl)) continue;
      if (el.type === "text") {
        if (isRichDocEmpty(el.doc)) continue;
        bodyBlocks.push(...richBlocksToNoteBlocks(el.doc.content));
      } else if (el.type === "table") {
        bodyBlocks.push(tableElementToNoteBlock(el));
      }
    }
  }
  return {
    title: firstTitle,
    titleInline,
    ...(firstHeadingEl ? { titleDoc: normalizeRichDoc(firstHeadingEl.doc) } : {}),
    bodyBlocks,
  };
}

function attachPreservedDecorations(
  baseElements: SlideElement[],
  decorations: SlideElement[],
): SlideElement[] {
  if (!decorations.length) return baseElements;
  const hasPreservedMedia = decorations.some(isPreservedMediaElement);
  let nextElements = hasPreservedMedia
    ? baseElements.filter((el) => !(el.type === "image" && !el.src && !el.pendingImagePrompt))
    : [...baseElements];
  const usedIds = new Set(nextElements.map((el) => el.id));
  const toAttach = decorations.map((el) => (usedIds.has(el.id) ? { ...el, id: newId() } : (usedIds.add(el.id), el)));
  const rightMedia = toAttach.find((el) => isPreservedMediaElement(el) && el.x >= SLIDE_WIDTH * 0.45);
  if (rightMedia) {
    const safeRight = Math.max(640, rightMedia.x - 48);
    nextElements = nextElements.map((el) => (
      (el.type === "text" || el.type === "table") && el.x < safeRight && el.x + el.w > safeRight
        ? { ...el, w: Math.max(360, safeRight - el.x) }
        : el
    ));
  }
  const backMedia = toAttach.filter(isPreservedMediaElement);
  const frontDecor = toAttach.filter((el) => !isPreservedMediaElement(el));
  const merged = [...backMedia, ...nextElements, ...frontDecor];
  if (merged.length > MAX_SLIDE_ELEMENTS) {
    throw new SlidesEditError(`Slide exceeds the maximum of ${MAX_SLIDE_ELEMENTS} elements.`);
  }
  return merged;
}

// 並び替え時のアンカー指定の妥当性検証。空白だけの afterSlideId や afterSlideId + atStart=true の矛盾を弾く。
function validateAnchorArgs(afterRaw: string | null, atStart: boolean | null): { afterRaw: string | null; atStart: boolean } {
  if (afterRaw !== null && !afterRaw.trim()) {
    throw new SlidesEditError("afterSlideId must be a non-empty slide ID or null.");
  }
  if (afterRaw !== null && atStart === true) {
    throw new SlidesEditError("Specify either afterSlideId or atStart=true, not both.");
  }
  return { afterRaw, atStart: atStart === true };
}

// 使わない項目は捨てずに断る。プロバイダーの strict 検査を通らない経路でも同じ契約にする。
const ELEMENT_FIELDS = ["elementType", "body", "imagePrompt", ...ELEMENT_PATCH_FIELDS];
const SLIDE_FIELDS = ["title", "body", "notes", "layout", "hidden", "transition", "section", "imagePrompt", "background", "sectionBreak"];
const OP_CONTENT_FIELDS: Record<string, readonly string[]> = {
  update_slide: ["slideId", ...SLIDE_FIELDS],
  update_slides: ["slideIds", "allSlides", "hidden", "transition", "background"],
  add_element: ["slideId", "ref", ...ELEMENT_FIELDS],
  update_element: ["slideId", "elementId", "notes", "hidden", "transition", "section", ...ELEMENT_FIELDS],
  arrange_elements: ["slideId", "elementIds", "action", "toSlideId", "offset", "ref"],
  delete_element: ["slideId", "elementId"],
  set_layout: ["slideId", "layout", "imagePrompt"],
  split_slide: ["slideId", "ref", "title", "body", "notes", "layout", "secondTitle", "secondBody", "secondNotes", "secondLayout"],
  merge_slides: ["slideIds", "title", "body", "notes", "layout", "hidden", "transition", "section"],
  add_slide: ["afterSlideId", "atStart", "ref", ...SLIDE_FIELDS],
  duplicate_slide: ["slideId", "afterSlideId", "atStart", "ref"],
  delete_slides: ["slideIds"],
  reorder_slides: ["slideIds", "afterSlideId", "atStart"],
  restyle_deck: ["themeId", "themeMode", "slideLayouts"],
};
export const SLIDES_EDIT_OPS = Object.keys(OP_CONTENT_FIELDS);
const ALL_FIELDS = ["op", ...new Set(Object.values(OP_CONTENT_FIELDS).flat())];

// strict のスキーマでは、使わない欄に null の代わりに ""・"none"・[] を入れるモデルがある。それは中身と見なさない。
function hasContent(field: string, value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "string") return field === "transition" ? value !== "none" && value.trim() !== "" : value.trim() !== "";
  return true;
}

// set_layout に題名か本文があれば、版式ごと書き換える update_slide として扱う
// （空の title / body / notes / section と transition "none" は埋め草なので、消す指示と取らない）。
function routeSlidesOp(rawOp: Record<string, unknown> & { op: string }): Record<string, unknown> & { op: string } {
  if (rawOp.op !== "set_layout" || !(hasContent("title", rawOp.title) || hasContent("body", rawOp.body))) return rawOp;
  return {
    ...rawOp,
    op: "update_slide",
    title: hasContent("title", rawOp.title) ? rawOp.title : null,
    body: hasContent("body", rawOp.body) ? rawOp.body : null,
    transition: hasContent("transition", rawOp.transition) ? rawOp.transition : null,
    notes: hasContent("notes", rawOp.notes) ? rawOp.notes : null,
    section: hasContent("section", rawOp.section) ? rawOp.section : null,
  };
}

function ignoredFieldHint(op: string, fields: readonly string[]): string {
  if (fields.some((field) => field.startsWith("second"))) return "only split_slide uses the second* fields";
  if (fields.some((field) => field === "themeId" || field === "themeMode" || field === "slideLayouts")) return "only restyle_deck uses themeId, themeMode and slideLayouts";
  if (fields.includes("imagePrompt")) return "imagePrompt works with update_slide, add_slide, set_layout and image elements";
  if (op === "update_element") return "update_element changes one element only; use update_slide to change the slide title or layout";
  return "use update_slide to change an existing slide's title, body, notes, layout, transition or section";
}

function assertNoIgnoredFields(rawOp: Record<string, unknown> & { op: string }) {
  if (!Object.hasOwn(OP_CONTENT_FIELDS, rawOp.op)) throw new SlidesEditError(`Unsupported slides operation: ${rawOp.op}`);
  requireFields(rawOp, ALL_FIELDS, rawOp.op);
  const used = OP_CONTENT_FIELDS[rawOp.op];
  const ignored = Object.keys(rawOp).filter((field) => field !== "op" && !used.includes(field) && hasContent(field, rawOp[field]));
  if (ignored.length) {
    throw new SlidesEditError(`${rawOp.op} does not use ${ignored.join(", ")}; pass null for them (${ignoredFieldHint(rawOp.op, ignored)}).`);
  }
}

// 編集の後に、変えた文字が切れたり（スライドの外・塗りの外へ出る）、ほかの文字や表と新しく重なったりしていないかを確かめる。
function assertReadableSlide(before: Slide | null, after: Slide): void {
  const problems = slideFitProblems(before, after);
  if (!problems.length) return;
  throw new SlidesEditError(`The edit would leave text on slide ${after.id} cut off or on top of other text: ${describeFitProblems(problems)}. Shorten the text, use split_slide, or rewrite or remove the other element first (update_element / delete_element).`);
}

// 失敗した操作の位置・種類・対象のスライドを、モデルに返すエラー文の先頭に付ける（何番目を直せばよいか分かるように）。
function withOpContext(error: unknown, rawOperations: unknown, opIndex: number): unknown {
  if (!(error instanceof SlidesEditError) || opIndex < 0 || error.message.startsWith("operations[") || !Array.isArray(rawOperations)) return error;
  const rawOp = rawOperations[opIndex];
  const op = isObject(rawOp) && typeof rawOp.op === "string" ? safeSlice(oneLine(rawOp.op), 40) : "?";
  const slideId = isObject(rawOp) && typeof rawOp.slideId === "string" && rawOp.slideId.trim() ? ` ${safeSlice(oneLine(rawOp.slideId), 80)}` : "";
  return new SlidesEditError(`operations[${opIndex}] (${op}${slideId}): ${error.message}`);
}

// 途中で投げたエラーには、何番目の操作だったかをログのために付ける（observability.ts の withOpIndex）。
export function applySlidesEdits(rawData: unknown, rawOperations: unknown, t = english): SlidesEditResult {
  return withOpIndex((at) => {
    try {
      return applySlidesEditsAt(rawData, rawOperations, at, t);
    } catch (error) {
      throw withOpContext(error, rawOperations, at.opIndex);
    }
  });
}

function applySlidesEditsAt(rawData: unknown, rawOperations: unknown, at: OpCursor, t: typeof english): SlidesEditResult {
  if (!Array.isArray(rawOperations)) {
    throw new SlidesEditError("operations must be an array.");
  }
  if (rawOperations.length > MAX_AI_SLIDES_OPS) {
    throw new SlidesEditError(`At most ${MAX_AI_SLIDES_OPS} operations are allowed in one call (this call has ${rawOperations.length}). Put all changes for this slide deck in one call and combine operations (one update_slide per slide with all of its changed fields, one delete_slides or reorder_slides with many slideIds) to stay within the limit. Do not split the changes into several proposals: each proposal is based on the same version of the deck, so only one of them could be applied.`);
  }

  const initialDeck = JSON.parse(JSON.stringify(normalizeDeck(rawData))) as Deck;
  let deck: Deck = JSON.parse(JSON.stringify(initialDeck)) as Deck;
  const changes: ProposalChange[] = [];
  const focusIds: string[] = [];
  const addFocus = (id: string) => {
    if (id && !focusIds.includes(id)) focusIds.push(id);
  };
  const refs = new Map<string, string>();
  const initialLayoutById = new Map<string, LayoutId>(initialDeck.slides.map((slide) => [slide.id, slide.layout]));
  const knownSlideIds = new Set<string>(initialDeck.slides.map((slide) => slide.id));
  const elementRefs = new Map<string, string>();
  const knownElements = new Set(initialDeck.slides.flatMap((slide) => slide.elements.map((el) => el.id)));
  const createdElements = new Set<string>();
  // 複製した枚では、同じ呼び出し中に元の要素 ID で複製先の対応する要素を指せる。
  const copiedIds = new Map<string, Map<string, string>>();
  function resolveElement(slide: Slide, rawId: unknown): SlideElement {
    if (typeof rawId !== "string" || !rawId.trim()) throw new SlidesEditError("A non-empty elementId is required.");
    const id = elementRefs.get(rawId) ?? rawId;
    const copy = copiedIds.get(slide.id)?.get(id);
    const target = slide.elements.find((el) => el.id === id) ?? slide.elements.find((el) => el.id === copy);
    if (!target) throw new SlidesEditError(`Element "${rawId}" was not found on slide "${slide.id}". Use element IDs from read_note.`);
    return target;
  }
  function recordAdded(elements: SlideElement[], ref: string | null) {
    for (const el of elements) {
      knownElements.add(el.id);
      createdElements.add(el.id);
    }
    if (ref === null) return;
    if (elements.length !== 1) throw new SlidesEditError("An element ref requires exactly one new element.");
    if (!ref || ref.trim() !== ref || ref.length > 120 || knownElements.has(ref) || elementRefs.has(ref)) {
      throw new SlidesEditError("Element ref must be unique, at most 120 characters and cannot shadow an existing element ID.");
    }
    elementRefs.set(ref, elements[0].id);
  }
  let preciseEdits = false;
  let allOpsAreRestyle = rawOperations.length > 0;
  let restyleOpCount = 0;
  const rawExemptions = new Map<string, SlideRawExemptions>();
  const exemptSlide = (slideId: string, patch: Omit<SlideRawExemptions, "elementIds" | "imageAltIds"> & { elementId?: string; altId?: string }) => {
    if (!initialLayoutById.has(slideId)) return;
    const prev = rawExemptions.get(slideId) ?? {};
    const elementIds = prev.elementIds ? new Set(prev.elementIds) : new Set<string>();
    if (patch.elementId) elementIds.add(patch.elementId);
    rawExemptions.set(slideId, {
      ...prev,
      ...(patch.entireSlide ? { entireSlide: true } : {}),
      ...(patch.notes ? { notes: true } : {}),
      ...(patch.section ? { section: true } : {}),
      ...(patch.bodyElements ? { bodyElements: true } : {}),
      ...(patch.freeText ? { freeText: true } : {}),
      ...(patch.tables ? { tables: true } : {}),
      ...(patch.headingRole ? { headingRole: patch.headingRole } : {}),
      ...(elementIds.size ? { elementIds } : {}),
      ...(patch.altId ? { imageAltIds: new Set([...(prev.imageAltIds ?? []), patch.altId]) } : {}),
    });
  };
  // 結果の要約に載せる注意（本文があふれて続きのスライドを足した、など）。スライドは番号ではなく ID で言う（番号は後の操作でずれる）。
  const warnings: string[] = [];
  const warn = (text: string) => {
    if (warnings.length < MAX_SUMMARY_WARNINGS) warnings.push(text);
  };
  const warnContinuations = (slideId: string, count: number) => {
    if (count > 0) warn(`The body of slide ${slideId} did not fit, so ${count} continuation slide${count === 1 ? " was" : "s were"} added after it.`);
  };
  const pendingImageSlides: string[] = [];
  const warnPendingImage = (slideId: string) => {
    if (!pendingImageSlides.includes(slideId)) pendingImageSlides.push(slideId);
  };
  // 画像の版式にしたのに画像が無い（空の置き場所は放映・書き出しで描かれない）。
  const warnEmptyImageSlot = (before: Slide, after: Slide) => {
    const empty = (slide: Slide) => slide.elements.some((el) => el.type === "image" && el.role === "image" && !el.src && !el.pendingImagePrompt);
    if (empty(after) && !empty(before) && !hasMedia(after)) {
      warn(`Slide ${after.id} has an empty image slot, which stays blank when presenting. Pass imagePrompt to queue a generated image, or put a chat image on the slide with update_slide (body line ![caption](attachment:ID)).`);
    }
  };

  for (let opIndex = 0; opIndex < rawOperations.length; opIndex++) {
    at.opIndex = opIndex;
    const givenOp = rawOperations[opIndex];
    if (!isObject(givenOp) || typeof givenOp.op !== "string") {
      throw new SlidesEditError(`operations[${opIndex}] must be an object with an op string.`);
    }
    // 操作が使わない中身の欄を黙って捨てない：set_layout に題名・本文があれば update_slide として扱い、ほかは断る。
    const rawOp = routeSlidesOp(givenOp as Record<string, unknown> & { op: string });
    assertNoIgnoredFields(rawOp);
    if (rawOp.op === "restyle_deck") restyleOpCount++;
    else allOpsAreRestyle = false;

    switch (rawOp.op) {
      case "update_slides": {
        const all = asOptionalBoolean(rawOp.allSlides, "allSlides");
        if (all && hasContent("slideIds", rawOp.slideIds)) throw new SlidesEditError("Use either allSlides=true or slideIds.");
        const ids = new Set(all ? deck.slides.map((slide) => slide.id) : parseSlideIdList(rawOp.slideIds, deck, refs, "slideIds", 1));
        for (const id of ids) findSlideIndexOrThrow(deck, id);
        const background = backgroundColor(rawOp.background);
        const hidden = asOptionalBoolean(rawOp.hidden, "hidden");
        const transition = asOptionalTransition(rawOp.transition);
        if (background === null && hidden === null && transition === null) throw new SlidesEditError("update_slides requires background, hidden or transition.");
        const before = deck;
        if (hidden !== null) deck = setHidden(deck, ids, hidden);
        if (transition !== null) deck = setTransition(deck, ids, transition);
        if (background) deck = { ...deck, slides: deck.slides.map((slide) => {
          if (!ids.has(slide.id)) return slide;
          const changed = withSlideAppearance(slide, background, null, null);
          return changed === slide ? slide : adoptSlideColors(slide, changed, deck.theme, { backgroundChange: true });
        }) };
        const describe = (s: Slide) => [
          s.hidden ? t("Hide slide") : t("Show slide"),
          s.background ? resolveColor(s.background, resolveTheme(deck.theme)) : t("Default"),
          s.transition === "fade" ? t("Fade") : s.transition === "slide" ? t("Slide in") : t("None"),
        ].join(" · ");
        deck.slides.forEach((slide, i) => {
          const prev = before.slides[i];
          if (!ids.has(slide.id) || (prev.hidden === slide.hidden && prev.background === slide.background && prev.transition === slide.transition)) return;
          addFocus(slide.id);
          changes.push({ op: "update", block: 0, target: { type: "slide", number: i + 1 }, before: describe(before.slides[i]), after: describe(slide) });
        });
        preciseEdits = true;
        break;
      }
      case "update_slide": {
        const slideId = resolveSlideId(asOptionalString(rawOp.slideId, "slideId"), deck, refs, "slideId");
        const idx = findSlideIndexOrThrow(deck, slideId);
        const beforeSlide = deck.slides[idx];
        const title = validateTitleText(asOptionalString(rawOp.title, "title"));
        const body = validateBodyText(asOptionalString(rawOp.body, "body"));
        const notes = validateNotes(asOptionalString(rawOp.notes, "notes"));
        const layout = asOptionalLayout(rawOp.layout);
        const hidden = asOptionalBoolean(rawOp.hidden, "hidden");
        const transition = asOptionalTransition(rawOp.transition);
        const section = validateSectionText(asOptionalString(rawOp.section, "section"));
        const imagePrompt = validateImagePrompt(asOptionalString(rawOp.imagePrompt ?? null, "imagePrompt"), layout);

        const background = backgroundColor(rawOp.background);
        const sectionBreak = asOptionalBoolean(rawOp.sectionBreak, "sectionBreak");
        if (background || sectionBreak !== null) preciseEdits = true;
        if (title === null && body === null && notes === null && layout === null && hidden === null && transition === null && section === null && imagePrompt === null && !background && sectionBreak === null) {
          throw new SlidesEditError("update_slide requires at least one field to update (title, body, notes, layout, hidden, transition, section, sectionBreak, background or imagePrompt).");
        }

        const beforeSummary = slideSummary(beforeSlide);
        // 生成待ちの画像を足すのに画像の版式でなければ、imageText にする（画像の版式で置き場所だけ消したときは placePendingImage が作り直す）。
        const hasImageSlot = beforeSlide.elements.some((el) => el.type === "image" && el.role === "image");
        const imageLayout = layout ?? (imagePrompt && !hasImageSlot && !IMAGE_LAYOUTS.has(beforeSlide.layout) ? "imageText" : null);
        const source = withSlideAppearance(beforeSlide, background, null, null);
        const { primary, continuations } = applyContentUpdateToSlide(source, { title, body, targetLayout: imageLayout }, deck.theme);
        const initLayout = initialLayoutById.get(slideId);
        if (initLayout) {
          const primaryIds = new Set(primary.elements.map((el) => el.id));
          const replacedTables = body !== null && beforeSlide.elements.some((el) => el.type === "table" && !primaryIds.has(el.id));
          exemptSlide(slideId, {
            notes: notes !== null,
            section: section !== null,
            bodyElements: body !== null,
            tables: replacedTables,
            headingRole: title !== null ? ((imageLayout ?? initLayout) === "quote" ? "attribution" : "title") : undefined,
          });
        }
        let updated = withSlideAppearance(applyMetadata(primary, { notes, hidden, transition, section }), background, sectionBreak, section);
        if (source !== beforeSlide) updated = adoptSlideColors(beforeSlide, updated, deck.theme, { backgroundChange: true });
        if (imageLayout && updated.layout !== imageLayout) {
          updated = layoutUpdatedSlideChecked(beforeSlide, updated, imageLayout, deck.theme);
        } else if (updated.layout === "twoColumn" && body !== null && continuations.length === 0) {
          updated = splitBodyIntoTwoColumns(updated);
        }
        if (imagePrompt) {
          updated = placePendingImage(updated, imagePrompt);
          warnPendingImage(updated.id);
        } else {
          warnEmptyImageSlot(beforeSlide, updated);
        }
        assertReadableSlide(beforeSlide, updated);

        if (deck.slides.length + continuations.length > MAX_SLIDES) {
          throw new SlidesEditError(`Slide deck exceeds the maximum of ${MAX_SLIDES} slides.`);
        }

        const nextSlides = [...deck.slides];
        nextSlides.splice(idx, 1, updated, ...continuations);
        deck = { ...deck, slides: nextSlides };

        addFocus(updated.id);
        for (const extra of continuations) {
          knownSlideIds.add(extra.id);
          addFocus(extra.id);
        }
        warnContinuations(updated.id, continuations.length);

        const metaNotes: string[] = [];
        if (beforeSlide.layout !== updated.layout) metaNotes.push(`layout: ${updated.layout}`);
        if (imagePrompt) metaNotes.push("image to generate");
        if (hidden !== null && Boolean(beforeSlide.hidden) !== Boolean(updated.hidden)) metaNotes.push(updated.hidden ? "hidden" : "visible");
        if (transition !== null && (beforeSlide.transition ?? "none") !== (updated.transition ?? "none")) metaNotes.push(`transition: ${updated.transition ?? "none"}`);
        if (background && beforeSlide.background !== updated.background) metaNotes.push(`${t("Background")} · ${resolveColor(background, resolveTheme(deck.theme))}`);
        if ((section !== null || sectionBreak !== null) && beforeSlide.section !== updated.section) metaNotes.push(updated.section === undefined ? "section break removed" : `section: ${updated.section || "(unnamed)"}`);
        const afterText = metaNotes.length ? `${slideSummary(updated)}\n[${metaNotes.join(", ")}]` : slideSummary(updated);

        changes.push({
          op: "update",
          block: 0,
          target: { type: "slide", number: idx + 1 },
          before: beforeSummary,
          after: afterText,
          ...formattingFlag([beforeSlide], [updated, ...continuations]),
        });
        for (let c = 0; c < continuations.length; c++) {
          changes.push({
            op: "add",
            block: 0,
            target: { type: "slide", number: idx + 2 + c },
            after: slideSummary(continuations[c]),
          });
        }
        break;
      }

      case "arrange_elements": {
        preciseEdits = true;
        const slideId = resolveSlideId(asOptionalString(rawOp.slideId, "slideId"), deck, refs, "slideId");
        const idx = findSlideIndexOrThrow(deck, slideId);
        const before = deck.slides[idx];
        const dest = !hasContent("toSlideId", rawOp.toSlideId) ? idx : findSlideIndexOrThrow(deck, resolveSlideId(asOptionalString(rawOp.toSlideId, "toSlideId"), deck, refs, "toSlideId"));
        if (!Array.isArray(rawOp.elementIds) || !rawOp.elementIds.length || rawOp.elementIds.length > MAX_SLIDE_ELEMENTS) {
          throw new SlidesEditError("arrange_elements requires a non-empty list of elementIds.");
        }
        const ids = new Set(rawOp.elementIds.map((id) => resolveElement(before, id).id));
        if (ids.size !== rawOp.elementIds.length) throw new SlidesEditError("Duplicate elementIds in selection.");
        const ref = asOptionalString(rawOp.ref, "ref")?.trim() || null;
        if (ref !== null && rawOp.action !== "duplicate") throw new SlidesEditError("Only duplicate can name a new element with ref.");
        const { next, target, added, selection } = arrangeSlideElements(before, deck.slides[dest], ids, rawOp);
        if (rawOp.action === "duplicate") {
          recordAdded(added, ref);
        }
        if (added.some((el) => el.type === "image" && el.pendingImagePrompt)) warnPendingImage(target.id);
        const deleted = rawOp.action === "delete";
        if (deleted) for (const elementId of selection) exemptSlide(slideId, { elementId });
        const removal = deleted ? slideMediaRemoval(before.elements.filter(el => selection.has(el.id)), t) : "";
        const slides = [...deck.slides];
        slides[idx] = next;
        slides[dest] = target;
        for (const index of new Set([idx, dest])) {
          const prior = deck.slides[index];
          const after = slides[index];
          if (prior === after) continue;
          addFocus(after.id);
          changes.push({
            op: "update", block: 0, target: { type: "slide", number: index + 1 },
            before: slideSummary(prior) + (index === idx ? removal : ""), after: slideSummary(after),
          });
        }
        deck = { ...deck, slides };
        break;
      }

      case "add_element":
      case "update_element":
      case "delete_element": {
        const slideId = resolveSlideId(asOptionalString(rawOp.slideId, "slideId"), deck, refs, "slideId");
        const idx = findSlideIndexOrThrow(deck, slideId);
        const beforeSlide = deck.slides[idx];
        const target = rawOp.op === "add_element" ? undefined : resolveElement(beforeSlide, rawOp.elementId);
        preciseEdits = true;
        if (rawOp.op === "delete_element" && target) {
          exemptSlide(slideId, { elementId: target.id });
          let updated = { ...beforeSlide, elements: beforeSlide.elements.filter((el) => el.id !== target.id) };
          if (target.group) {
            const rest = updated.elements.filter(el => el.group === target.group);
            if (rest.length === 1) updated = ungroupElements(updated, new Set([rest[0].id]));
          }
          deck = { ...deck, slides: deck.slides.map((s, i) => (i === idx ? updated : s)) };
          addFocus(slideId);
          changes.push({
            op: "delete", block: 0, target: { type: "slide", number: idx + 1 },
            before: elementSummary(target, t) + slideMediaRemoval([target], t),
          });
          break;
        }
        const { element, dropsFormatting } = editOneElement(beforeSlide, target, rawOp, deck.theme);
        if (!target) recordAdded([element], asOptionalString(rawOp.ref, "ref")?.trim() || null);
        if (element.type === "image" && element.pendingImagePrompt && (target?.type !== "image" || target.pendingImagePrompt !== element.pendingImagePrompt)) {
          warnPendingImage(slideId);
        }
        const notes = hasContent("notes", rawOp.notes) ? validateNotes(asOptionalString(rawOp.notes, "notes")) : null;
        const hidden = asOptionalBoolean(rawOp.hidden, "hidden");
        const transition = hasContent("transition", rawOp.transition) ? asOptionalTransition(rawOp.transition) : null;
        const section = hasContent("section", rawOp.section) ? validateSectionText(asOptionalString(rawOp.section, "section")) : null;
        exemptSlide(slideId, {
          notes: notes !== null, section: section !== null,
          altId: target?.type === "image" && hasContent("alt", rawOp.alt) ? target.id : undefined,
          elementId: target && (
            ((target.type === "text" || target.type === "shape") && rawOp.body != null &&
              (hasContent("body", rawOp.body) || (element.type === target.type && isRichDocEmpty(element.doc)))) ||
            (target.type === "table" && hasContent("rows", rawOp.rows)) ||
            (target.type === "image" && hasContent("body", rawOp.body)) ||
            (target.type === "whiteboard" && hasContent("boardId", rawOp.boardId))
          ) ? target.id : undefined,
        });
        const updated = applyMetadata(
          target ? { ...beforeSlide, elements: beforeSlide.elements.map((el) => el.id === target.id ? element : el) } : appendElements(beforeSlide, [element]),
          { notes, hidden, transition, section },
        );
        checkElementLayout(beforeSlide, updated, new Set([element.id]));
        deck = { ...deck, slides: deck.slides.map((s, i) => (i === idx ? updated : s)) };
        addFocus(slideId);
        changes.push({
          op: target ? "update" : "add", block: 0, target: { type: "slide", number: idx + 1 },
          ...(target ? { before: elementSummary(target, t) + slideMediaRemoval([target], t, new Map([[element.id, element]])) } : {}),
          after: elementSummary(element, t),
          ...(dropsFormatting ? { dropsFormatting: true } : {}),
        });
        break;
      }

      case "set_layout": {
        const slideId = resolveSlideId(asOptionalString(rawOp.slideId, "slideId"), deck, refs, "slideId");
        const layout = asOptionalLayout(rawOp.layout);
        if (!layout) throw new SlidesEditError("set_layout requires a valid layout.");
        const imagePrompt = validateImagePrompt(asOptionalString(rawOp.imagePrompt ?? null, "imagePrompt"), layout);
        const idx = findSlideIndexOrThrow(deck, slideId);
        const beforeSlide = deck.slides[idx];
        // 収まらない・重なる版式は、収まる版式を挙げて断る（文字を切ったり重ねたりしたまま適用しない）。
        let updated = layoutSlideChecked(beforeSlide, layout, deck.theme);
        if (imagePrompt) {
          updated = placePendingImage(updated, imagePrompt);
          warnPendingImage(updated.id);
        } else {
          warnEmptyImageSlot(beforeSlide, updated);
        }
        deck = { ...deck, slides: deck.slides.map((s, i) => (i === idx ? updated : s)) };
        addFocus(updated.id);
        changes.push({
          op: "update",
          block: 0,
          target: { type: "slide", number: idx + 1 },
          before: `Layout: ${beforeSlide.layout}`,
          after: `Layout: ${updated.layout}${imagePrompt ? " [image to generate]" : ""}`,
        });
        break;
      }

      case "split_slide": {
        const slideId = resolveSlideId(asOptionalString(rawOp.slideId, "slideId"), deck, refs, "slideId");
        const idx = findSlideIndexOrThrow(deck, slideId);
        const beforeSlide = deck.slides[idx];

        const firstTitle = validateTitleText(asOptionalString(rawOp.title, "title"));
        const firstBody = validateBodyText(asOptionalString(rawOp.body, "body"));
        const firstNotes = validateNotes(asOptionalString(rawOp.notes, "notes"));
        const firstLayout = asOptionalLayout(rawOp.layout);

        const secondTitle = validateTitleText(asOptionalString(rawOp.secondTitle, "secondTitle"), "secondTitle");
        const secondBody = validateBodyText(asOptionalString(rawOp.secondBody, "secondBody"), "secondBody");
        const secondNotes = validateNotes(asOptionalString(rawOp.secondNotes, "secondNotes"));
        const secondLayout = asOptionalLayout(rawOp.secondLayout, "secondLayout");
        const ref = asOptionalString(rawOp.ref, "ref");

        const initLayout = initialLayoutById.get(slideId);
        if (initLayout) {
          exemptSlide(slideId, {
            notes: firstNotes !== null,
            bodyElements: true,
            freeText: true,
            tables: true,
            headingRole: (firstLayout ?? initLayout) === "quote" ? "attribution" : "title",
          });
        }

        if ((firstTitle === null || !firstTitle) && (firstBody === null || !firstBody.trim())) {
          throw new SlidesEditError("split_slide requires title or body for the first slide.");
        }
        if ((secondTitle === null || !secondTitle) && (secondBody === null || !secondBody.trim())) {
          throw new SlidesEditError("split_slide requires secondTitle or secondBody for the second slide.");
        }

        // notes を省略したときは、secondNotes の有無にかかわらず 1 枚目の元のノートを保つ（空文字を渡したときだけ消去）。
        const effectiveFirstNotes = firstNotes !== null ? firstNotes : (beforeSlide.notes ?? null);

        const secondRebuilt = buildSlidesFromContent(
          {
            title: secondTitle ?? "",
            body: secondBody ?? "",
            notes: secondNotes,
            // 画像は 1 枚目に残るので、secondLayout を省いたときは画像の版式（と白紙）を引き継がず、内容から選ぶ（空の画像枠を作らない）。
            layout: secondLayout ?? (beforeSlide.layout === "blank" || IMAGE_LAYOUTS.has(beforeSlide.layout) ? null : beforeSlide.layout),
            layoutPreferred: secondLayout === null,
            hidden: beforeSlide.hidden ?? null,
            transition: beforeSlide.transition ?? null,
          },
          deck.theme,
        );
        // 2 枚目（と続き）は元のスライドの背景と文字色を引き継ぐ。
        const secondSlides = secondRebuilt.map((slide) => inheritSlideLook(beforeSlide, slide, deck.theme));
        const secondSlide = secondSlides[0];

        // 1 枚目は update_slide と同じく元のスライドを書き換える：題名が null なら元の題名を保ち、副題・自由な文字枠・画像・図形・線・表は残す
        // （本文が自由な文字枠にあるスライドはその枠を書き換える）。2 枚目の本文に表を入れたなら、表は 2 枚目へ移したとみなして 1 枚目から外す。
        const secondHasTable = secondRebuilt.some((slide) => slide.elements.some((el) => el.type === "table"));
        const firstUpdate = applyContentUpdateToSlide(
          beforeSlide,
          { title: firstTitle, body: firstBody ?? "", targetLayout: firstLayout, dropTables: secondHasTable },
          deck.theme,
        );
        let firstSlide = applyMetadata(firstUpdate.primary, { notes: effectiveFirstNotes });
        if (firstLayout && firstSlide.layout !== firstLayout) {
          firstSlide = layoutUpdatedSlideChecked(beforeSlide, firstSlide, firstLayout, deck.theme);
        } else if (firstSlide.layout === "twoColumn" && firstUpdate.continuations.length === 0) {
          firstSlide = splitBodyIntoTwoColumns(firstSlide);
        }
        assertReadableSlide(beforeSlide, firstSlide);
        registerRef(refs, knownSlideIds, ref, secondSlide.id);

        const firstSlides = [firstSlide, ...firstUpdate.continuations];
        const replacement = [...firstSlides, ...secondSlides];
        if (deck.slides.length - 1 + replacement.length > MAX_SLIDES) {
          throw new SlidesEditError(`Slide deck exceeds the maximum of ${MAX_SLIDES} slides.`);
        }

        const nextSlides = [...deck.slides];
        nextSlides.splice(idx, 1, ...replacement);
        deck = { ...deck, slides: nextSlides };

        for (const s of replacement) {
          knownSlideIds.add(s.id);
          addFocus(s.id);
        }
        warnContinuations(firstSlide.id, firstUpdate.continuations.length);
        warnContinuations(secondSlide.id, secondRebuilt.length - 1);
        changes.push({
          op: "update",
          block: 0,
          target: { type: "slide", number: idx + 1 },
          before: slideSummary(beforeSlide),
          after: slideSummary(replacement[0]),
          ...formattingFlag([beforeSlide], replacement),
        });
        for (let r = 1; r < replacement.length; r++) {
          changes.push({
            op: "add",
            block: 0,
            target: { type: "slide", number: idx + 1 + r },
            after: slideSummary(replacement[r]),
          });
        }
        break;
      }

      case "merge_slides": {
        const targetIds = parseSlideIdList(rawOp.slideIds, deck, refs, "slideIds", 2);
        const indices = targetIds.map((id) => findSlideIndexOrThrow(deck, id));
        const orderedTargets = targetIds
          .map((id, i) => ({ id, idx: indices[i], slide: deck.slides[indices[i]] }))
          .sort((a, b) => a.idx - b.idx);
        const primaryTarget = orderedTargets[0];
        const removedSet = new Set(orderedTargets.slice(1).map((entry) => entry.id));

        const requestedTitle = validateTitleText(asOptionalString(rawOp.title, "title"));
        const requestedBody = validateBodyText(asOptionalString(rawOp.body, "body"));
        const requestedNotes = validateNotes(asOptionalString(rawOp.notes, "notes"));
        const requestedLayout = asOptionalLayout(rawOp.layout);
        const effectiveLayout = requestedLayout ?? (primaryTarget.slide.layout === "blank" ? null : primaryTarget.slide.layout);
        // 統合したスライドの表示・切り替え・章名（指定が無ければ先頭のスライドのもの）。
        const requestedHidden = asOptionalBoolean(rawOp.hidden, "hidden");
        const requestedTransition = asOptionalTransition(rawOp.transition);
        const requestedSection = hasContent("section", rawOp.section) ? validateSectionText(asOptionalString(rawOp.section, "section")) : null;

        for (const entry of orderedTargets) {
          const initLayout = initialLayoutById.get(entry.id);
          if (!initLayout) continue;
          const isPrimary = entry.id === primaryTarget.id;
          exemptSlide(entry.id, {
            notes: requestedNotes !== null,
            section: requestedSection !== null,
            bodyElements: requestedBody !== null,
            freeText: requestedBody !== null,
            tables: requestedBody !== null,
            headingRole: requestedTitle !== null || (!isPrimary && requestedBody !== null)
              ? ((isPrimary && effectiveLayout === "quote") || initLayout === "quote" ? "attribution" : "title")
              : undefined,
          });
        }

        const combined = combineSlidesToBlocks(
          orderedTargets.map((entry) => entry.slide),
          effectiveLayout,
        );
        const mergedTitle = requestedTitle ?? combined.title;
        let mergedNotes: string | null = requestedNotes;
        if (mergedNotes === null) {
          const allNotes = orderedTargets.map((entry) => entry.slide.notes?.trim()).filter((n): n is string => Boolean(n));
          if (allNotes.length) {
            const joined = allNotes.join("\n\n");
            if (joined.length > MAX_SLIDE_NOTES) {
              throw new SlidesEditError(`Combined speaker notes exceed ${MAX_SLIDE_NOTES} characters.`);
            }
            mergedNotes = joined;
          }
        }

        const rebuilt = requestedBody !== null
          ? buildSlidesFromContent(
            {
              title: mergedTitle,
              ...(requestedTitle === null && combined.titleInline.length ? { titleInline: combined.titleInline } : {}),
              ...(requestedTitle === null && combined.titleDoc ? { titleDoc: combined.titleDoc } : {}),
              body: requestedBody,
              notes: mergedNotes,
              layout: effectiveLayout,
              layoutPreferred: requestedLayout === null,
              section: requestedSection ?? primaryTarget.slide.section ?? null,
              hidden: requestedHidden ?? primaryTarget.slide.hidden ?? null,
              transition: requestedTransition ?? primaryTarget.slide.transition ?? null,
            },
            deck.theme,
          )
          : buildSlidesFromParsedBlocks(
            {
              title: mergedTitle,
              ...(requestedTitle === null && combined.titleInline.length ? { titleInline: combined.titleInline } : {}),
              ...(requestedTitle === null && combined.titleDoc ? { titleDoc: combined.titleDoc } : {}),
              bodyBlocks: combined.bodyBlocks,
              notes: mergedNotes,
              layout: effectiveLayout,
              layoutPreferred: requestedLayout === null,
              section: requestedSection ?? primaryTarget.slide.section ?? null,
              hidden: requestedHidden ?? primaryTarget.slide.hidden ?? null,
              transition: requestedTransition ?? primaryTarget.slide.transition ?? null,
            },
            deck.theme,
          );

        // 統合対象の全スライドから画像・ホワイトボード枠・図形・線を回収して失わないようにする。
        const preservedDecorations = orderedTargets.flatMap((entry) => entry.slide.elements.filter(isNonBodyDecoration));
        // 作り直した文字には、先頭のスライドの背景の上で読める文字色を引き継ぐ（暗い背景の取り込みスライドなど）。
        const mergedSlide: Slide = adoptSlideColors(primaryTarget.slide, {
          ...rebuilt[0],
          id: primaryTarget.slide.id,
          ...(primaryTarget.slide.background !== undefined ? { background: primaryTarget.slide.background } : {}),
          elements: attachPreservedDecorations(rebuilt[0].elements, preservedDecorations),
        }, deck.theme, { keepIds: new Set(preservedDecorations.map((el) => el.id)) });

        const extraSlides = rebuilt.slice(1).map((slide) => inheritSlideLook(primaryTarget.slide, slide, deck.theme));
        // 削除対象を除いたうえで、最初のスライド位置を統合スライドに差し替える（章名引き継ぎは deleteSlides を利用）。
        const pruned = deleteSlides(deck, removedSet);
        const newPrimaryIdx = pruned.slides.findIndex((s) => s.id === primaryTarget.id);
        if (pruned.slides.length + extraSlides.length > MAX_SLIDES) {
          throw new SlidesEditError(`Slide deck exceeds the maximum of ${MAX_SLIDES} slides.`);
        }
        const nextSlides = [...pruned.slides];
        nextSlides.splice(newPrimaryIdx, 1, mergedSlide, ...extraSlides);
        deck = { ...deck, slides: nextSlides };

        for (const entry of orderedTargets) addFocus(entry.id);
        for (const extra of extraSlides) {
          knownSlideIds.add(extra.id);
          addFocus(extra.id);
        }
        warnContinuations(mergedSlide.id, extraSlides.length);

        changes.push({
          op: "update",
          block: 0,
          target: { type: "slide", number: newPrimaryIdx + 1 },
          before: orderedTargets.map((entry) => `Slide ${entry.idx + 1}: ${slideTitleOf(entry.slide) || slideSummary(entry.slide)}`).join("\n"),
          after: slideSummary(mergedSlide),
          ...formattingFlag(orderedTargets.map((entry) => entry.slide), [mergedSlide, ...extraSlides]),
        });
        for (let c = 0; c < extraSlides.length; c++) {
          changes.push({
            op: "add",
            block: 0,
            target: { type: "slide", number: newPrimaryIdx + 2 + c },
            after: slideSummary(extraSlides[c]),
          });
        }
        break;
      }

      case "add_slide": {
        const { afterRaw, atStart } = validateAnchorArgs(
          asOptionalString(rawOp.afterSlideId, "afterSlideId"),
          asOptionalBoolean(rawOp.atStart, "atStart"),
        );
        const ref = asOptionalString(rawOp.ref, "ref");
        const title = validateTitleText(asOptionalString(rawOp.title, "title")) ?? "";
        const body = validateBodyText(asOptionalString(rawOp.body, "body")) ?? "";
        const notes = validateNotes(asOptionalString(rawOp.notes, "notes"));
        const layout = asOptionalLayout(rawOp.layout);
        const hidden = asOptionalBoolean(rawOp.hidden, "hidden");
        const transition = asOptionalTransition(rawOp.transition);
        const section = validateSectionText(asOptionalString(rawOp.section, "section"));
        const imagePrompt = validateImagePrompt(asOptionalString(rawOp.imagePrompt ?? null, "imagePrompt"), layout);

        let insertAt: number;
        if (afterRaw !== null) {
          const afterId = resolveSlideId(afterRaw, deck, refs, "afterSlideId");
          insertAt = findSlideIndexOrThrow(deck, afterId) + 1;
        } else if (atStart) {
          insertAt = 0;
        } else {
          insertAt = deck.slides.length;
        }

        const created = buildSlidesFromContent(
          { title, body, notes, layout, section, hidden, transition, imagePrompt },
          deck.theme,
        );
        const background = backgroundColor(rawOp.background);
        const sectionBreak = asOptionalBoolean(rawOp.sectionBreak, "sectionBreak");
        if (background || sectionBreak !== null) preciseEdits = true;
        created.forEach((slide, i) => {
          const styled = withSlideAppearance(slide, background, i ? null : sectionBreak, section);
          created[i] = background ? adoptSlideColors(slide, styled, deck.theme) : styled;
        });
        if (imagePrompt) warnPendingImage(created[0].id);
        if (deck.slides.length + created.length > MAX_SLIDES) {
          throw new SlidesEditError(`Slide deck exceeds the maximum of ${MAX_SLIDES} slides.`);
        }
        registerRef(refs, knownSlideIds, ref, created[0].id);
        for (const extra of created.slice(1)) knownSlideIds.add(extra.id);
        warnContinuations(created[0].id, created.length - 1);

        const nextSlides = [...deck.slides];
        nextSlides.splice(insertAt, 0, ...created);
        deck = { ...deck, slides: nextSlides };

        created.forEach((slide, offset) => {
          addFocus(slide.id);
          changes.push({
            op: "add",
            block: 0,
            target: { type: "slide", number: insertAt + offset + 1 },
            after: slideSummary(slide),
          });
        });
        break;
      }

      case "duplicate_slide": {
        // エディターの「複製」と同じ：要素ごと写して新しい ID を付け、章の区切りは写さない。既定は元のすぐ後ろ。
        const slideId = resolveSlideId(asOptionalString(rawOp.slideId, "slideId"), deck, refs, "slideId");
        const idx = findSlideIndexOrThrow(deck, slideId);
        const { afterRaw, atStart } = validateAnchorArgs(
          asOptionalString(rawOp.afterSlideId, "afterSlideId"),
          asOptionalBoolean(rawOp.atStart, "atStart"),
        );
        const ref = asOptionalString(rawOp.ref, "ref");
        if (deck.slides.length + 1 > MAX_SLIDES) {
          throw new SlidesEditError(`Slide deck exceeds the maximum of ${MAX_SLIDES} slides.`);
        }
        const copy = stripSection(cloneSlide(deck.slides[idx]));
        copiedIds.set(copy.id, new Map(deck.slides[idx].elements.map((el, i) => [el.id, copy.elements[i].id])));
        if (copy.elements.some((el) => el.type === "image" && el.pendingImagePrompt)) warnPendingImage(copy.id);
        const insertAt = afterRaw !== null
          ? findSlideIndexOrThrow(deck, resolveSlideId(afterRaw, deck, refs, "afterSlideId")) + 1
          : atStart ? 0 : idx + 1;
        registerRef(refs, knownSlideIds, ref, copy.id);
        const nextSlides = [...deck.slides];
        nextSlides.splice(insertAt, 0, copy);
        deck = { ...deck, slides: nextSlides };
        addFocus(copy.id);
        changes.push({
          op: "add",
          block: 0,
          target: { type: "slide", number: insertAt + 1 },
          after: slideSummary(copy),
        });
        break;
      }

      case "delete_slides": {
        const targetIds = parseSlideIdList(rawOp.slideIds, deck, refs, "slideIds", 1);
        for (const id of targetIds) exemptSlide(id, { entireSlide: true });
        const targets = targetIds.map((id) => {
          const idx = findSlideIndexOrThrow(deck, id);
          return { id, idx, slide: deck.slides[idx] };
        });
        for (const target of targets) {
          addFocus(target.id);
          changes.push({
            op: "delete",
            block: 0,
            target: { type: "slide", number: target.idx + 1 },
            before: slideSummary(target.slide) + slideMediaRemoval(target.slide.elements, t),
          });
        }
        deck = deleteSlides(deck, new Set(targetIds));
        break;
      }

      case "reorder_slides": {
        const targetIds = parseSlideIdList(rawOp.slideIds, deck, refs, "slideIds", 1);
        const { afterRaw, atStart } = validateAnchorArgs(
          asOptionalString(rawOp.afterSlideId, "afterSlideId"),
          asOptionalBoolean(rawOp.atStart, "atStart"),
        );

        for (const id of targetIds) findSlideIndexOrThrow(deck, id);
        const beforeOrder = deck.slides.map((s, i) => `${i + 1}. ${slideTitleOf(s) || s.id}`).join("\n");

        const isFullPermutation = targetIds.length === deck.slides.length && afterRaw === null;
        if (isFullPermutation) {
          // 全体並び替え：元の行（章）所属を記憶し、並び替え後の連続区間の先頭だけに章見出しを付け直す。
          const originalRows = slideRows(deck.slides);
          const hasExplicitFirstSection = deck.slides[0]?.section !== undefined;
          const originRowOf = new Map<string, { rowIdx: number; title: string }>();
          originalRows.forEach((row, rowIdx) => {
            row.slides.forEach((slide) => originRowOf.set(slide.id, { rowIdx, title: row.title }));
          });
          const byId = new Map(deck.slides.map((s) => [s.id, s]));
          const reordered: Slide[] = [];
          let prevRowIdx: number | null = null;
          for (let i = 0; i < targetIds.length; i++) {
            const slide = stripSection(byId.get(targetIds[i])!);
            const origin = originRowOf.get(slide.id)!;
            if (i === 0) {
              if (origin.title || (origin.rowIdx === 0 && hasExplicitFirstSection) || origin.rowIdx > 0) {
                reordered.push({ ...slide, section: origin.title });
              } else {
                reordered.push(slide);
              }
            } else if (origin.rowIdx !== prevRowIdx) {
              reordered.push({ ...slide, section: origin.title });
            } else {
              reordered.push(slide);
            }
            prevRowIdx = origin.rowIdx;
          }
          deck = { ...deck, slides: reordered };
        } else {
          // 部分移動：エディターの moveSlides と同じ行（章）維持規則を使い、章の先頭スライドだけを移しても後続スライドの章名を残す。
          const targetSet = new Set(targetIds);
          const byId = new Map(deck.slides.map((s) => [s.id, s]));
          const moving = targetIds.map((id) => stripSection(byId.get(id)!));
          const rows = slideRows(deck.slides).map((row) => ({
            title: row.title,
            slides: row.slides.filter((s) => !targetSet.has(s.id)),
          }));

          if (afterRaw !== null) {
            const afterId = resolveSlideId(afterRaw, deck, refs, "afterSlideId");
            if (targetSet.has(afterId)) {
              throw new SlidesEditError("afterSlideId cannot be one of the slides being moved.");
            }
            const anchorRow = rows.find((row) => row.slides.some((s) => s.id === afterId));
            if (!anchorRow) {
              throw new SlidesEditError(`Slide "${afterId}" was not found. Use stable slide IDs from read_note.`);
            }
            const anchorPos = anchorRow.slides.findIndex((s) => s.id === afterId);
            anchorRow.slides.splice(anchorPos + 1, 0, ...moving);
          } else if (atStart) {
            const firstRow = rows.find((row) => row.slides.length > 0) ?? rows[0];
            if (firstRow) firstRow.slides.unshift(...moving);
            else rows.push({ title: "", slides: moving });
          } else {
            const lastRow = [...rows].reverse().find((row) => row.slides.length > 0) ?? rows[0];
            if (lastRow) lastRow.slides.push(...moving);
            else rows.push({ title: "", slides: moving });
          }
          deck = { ...deck, slides: slidesFromRows(rows) };
        }

        for (const id of targetIds) addFocus(id);
        const afterOrder = deck.slides.map((s, i) => `${i + 1}. ${slideTitleOf(s) || s.id}`).join("\n");
        changes.push({
          op: "reorder",
          block: 0,
          before: beforeOrder,
          after: afterOrder,
        });
        break;
      }

      case "restyle_deck": {
        const rawThemeId = asOptionalString(rawOp.themeId, "themeId");
        const rawThemeMode = asOptionalString(rawOp.themeMode, "themeMode");
        const rawSlideLayouts = rawOp.slideLayouts;

        if (rawThemeId !== null && !isValidThemeId(rawThemeId)) {
          throw new SlidesEditError(`themeId must be one of ${SLIDE_THEME_IDS.join(", ")}.`);
        }
        if (rawThemeMode !== null && !isValidThemeMode(rawThemeMode)) {
          throw new SlidesEditError('themeMode must be "light" or "dark".');
        }
        if (rawSlideLayouts !== null && rawSlideLayouts !== undefined && !Array.isArray(rawSlideLayouts)) {
          throw new SlidesEditError("slideLayouts must be an array or null.");
        }

        const layoutUpdates: { slideId: string; layout: LayoutId }[] = [];
        const seenLayoutIds = new Set<string>();
        for (const entry of (rawSlideLayouts as unknown[] | null | undefined) ?? []) {
          if (!isObject(entry)) throw new SlidesEditError("slideLayouts entries must be objects.");
          const slideId = resolveSlideId(asOptionalString(entry.slideId, "slideLayouts[].slideId"), deck, refs, "slideLayouts[].slideId");
          const layout = asOptionalLayout(entry.layout, "slideLayouts[].layout");
          if (!layout) throw new SlidesEditError("slideLayouts[].layout must be a valid slide layout.");
          if (seenLayoutIds.has(slideId)) throw new SlidesEditError(`Duplicate slideId "${slideId}" in slideLayouts.`);
          seenLayoutIds.add(slideId);
          findSlideIndexOrThrow(deck, slideId);
          layoutUpdates.push({ slideId, layout });
        }

        if (rawThemeId === null && rawThemeMode === null && layoutUpdates.length === 0) {
          throw new SlidesEditError("restyle_deck requires themeId, themeMode, or slideLayouts.");
        }

        const beforeRestyle = JSON.parse(JSON.stringify(deck)) as Deck;
        const nextTheme: DeckTheme = {
          id: rawThemeId ?? deck.theme.id,
          mode: (rawThemeMode as ThemeMode | null) ?? deck.theme.mode,
        };
        const layoutMap = new Map(layoutUpdates.map((item) => [item.slideId, item.layout]));
        // 収まらない・重なる版式、画像の無いスライドへの画像の版式は、そのスライドだけ元の版式のままにして知らせる（一括の変更全体は断らない）。
        const keptLayouts: string[] = [];
        const nextSlides = deck.slides.map((slide) => {
          const targetLayout = layoutMap.get(slide.id);
          if (!targetLayout || targetLayout === slide.layout) return slide;
          if (IMAGE_LAYOUTS.has(targetLayout) && !hasMedia(slide)) {
            keptLayouts.push(`${slide.id} (${targetLayout} would leave an empty image area)`);
            layoutMap.delete(slide.id);
            return slide;
          }
          const result = tryLayout(slide, targetLayout, nextTheme, false);
          if (result.problem) {
            keptLayouts.push(`${slide.id} (${targetLayout}: ${result.problem})`);
            layoutMap.delete(slide.id);
            return slide;
          }
          return result.slide;
        });
        if (keptLayouts.length) {
          warn(`restyle_deck kept the current layout of ${keptLayouts.length === 1 ? "slide" : "slides"} ${keptLayouts.join("; ")}. Shorten or split those slides first, then set their layout.`);
        }
        const restyledDeck: Deck = { ...deck, theme: nextTheme, slides: nextSlides };

        // ハード不変条件：一括スタイル変更では本文・書式・リンク・数式・表・ノート・画像・図形・スライド構成を一切変えない。
        assertDeckTextPreserved(beforeRestyle, restyledDeck);

        const beforeParts = [`Theme: ${beforeRestyle.theme.id} (${beforeRestyle.theme.mode})`];
        const afterParts = [`Theme: ${restyledDeck.theme.id} (${restyledDeck.theme.mode})`];
        const themeChanged = beforeRestyle.theme.id !== restyledDeck.theme.id || beforeRestyle.theme.mode !== restyledDeck.theme.mode;
        const changedLayoutIds: string[] = [];
        for (const { slideId, layout } of layoutUpdates) {
          const idx = beforeRestyle.slides.findIndex((s) => s.id === slideId);
          if (idx >= 0 && layoutMap.has(slideId) && beforeRestyle.slides[idx].layout !== layout) {
            beforeParts.push(`Slide ${idx + 1}: ${beforeRestyle.slides[idx].layout}`);
            afterParts.push(`Slide ${idx + 1}: ${layout}`);
            changedLayoutIds.push(slideId);
          }
        }
        for (const slideId of changedLayoutIds) addFocus(slideId);
        if (changedLayoutIds.length === 0) {
          for (const { slideId } of layoutUpdates) addFocus(slideId);
        }
        if (themeChanged || focusIds.length === 0) {
          for (const slide of restyledDeck.slides.slice(0, 3)) {
            if (focusIds.length >= 4) break;
            addFocus(slide.id);
          }
        }

        deck = restyledDeck;
        changes.push({
          op: "update",
          block: 0,
          before: beforeParts.join("\n"),
          after: afterParts.join("\n"),
        });
        break;
      }

      default:
        throw new SlidesEditError(`Unsupported slides operation: ${rawOp.op}`);
    }
  }
  // ここから先（全体の確認・仕上げ）の失敗は、どの操作のせいとも言えない。
  at.opIndex = -1;

  if (deck.slides.length === 0) {
    throw new SlidesEditError("A slide deck must keep at least one slide.");
  }

  let { deck: normalizedDeck, data } = finalizeDeck(deck);
  if (allOpsAreRestyle) {
    // 全体の最終検証結果についても、生データからの切り詰めや変質が無いことを再確認する（複数回の段組変更による降格も含む）。
    assertRawStoredDeckNotLossyForRestyle(rawData, initialDeck);
    assertDeckTextPreserved(
      initialDeck,
      normalizedDeck,
      restyleOpCount > 1
        ? { allowPlaceholderToDemotedStyleChange: true, allowSameLayoutStyleChange: true }
        : undefined,
    );
  } else if (restyleOpCount > 0 || preciseEdits) {
    // 複合操作でも、書き換えていない既存フィールド・要素が生データ正規化で黙って切り詰められていないか確かめる。
    assertRawStoredDeckNotLossyForRestyle(rawData, initialDeck, rawExemptions);
  }
  // Keep the lossless restyle checks above strict. Only after they succeed
  // can the deterministic contrast pass adjust theme-dependent foregrounds.
  if (initialDeck.theme.id !== normalizedDeck.theme.id || initialDeck.theme.mode !== normalizedDeck.theme.mode) {
    const slides = normalizedDeck.slides.map(slide => adaptFixedBackgrounds(slide, initialDeck.theme, normalizedDeck.theme));
    if (slides.some((slide, index) => slide !== normalizedDeck.slides[index])) {
      ({ deck: normalizedDeck, data } = finalizeDeck({ ...normalizedDeck, slides }));
    }
  }
  const unchanged = JSON.stringify(initialDeck) === JSON.stringify(normalizedDeck);

  // モデルに返す要約：新しくできたスライド（続きのスライド・追加・分割・複製）の ID と位置、消した枚数、最終の枚数、注意。
  const initialIds = new Set(initialDeck.slides.map((slide) => slide.id));
  const finalIds = new Set(normalizedDeck.slides.map((slide) => slide.id));
  const refOf = new Map([...refs].map(([ref, id]) => [id, ref]));
  const created = normalizedDeck.slides.flatMap((slide, index) => (initialIds.has(slide.id) ? [] : [{
    id: slide.id, slide: index + 1, title: safeSlice(slideTitleOf(slide), 60), ...(refOf.has(slide.id) ? { ref: refOf.get(slide.id)! } : {}),
  }]));
  const deleted = initialDeck.slides.filter((slide) => !finalIds.has(slide.id)).length;
  const pendingImages = pendingImageSlides.filter((id) => normalizedDeck.slides.some((slide) => slide.id === id && slide.elements.some((el) => el.type === "image" && Boolean(el.pendingImagePrompt))));
  if (pendingImages.length) {
    warn(`Images to generate were queued on ${pendingImages.length === 1 ? "slide" : "slides"} ${pendingImages.join(", ")}. They are created only after the user applies the change and taps Resume in the editor's banner (it uses their image allowance), so say so instead of saying the images exist.`);
  }
  if (changes.some((change) => change.dropsFormatting)) {
    warn("Some underline, text color or text size formatting on rewritten text could not be kept; the card warns the user. Keep unchanged words as they are to keep it.");
  }
  const elementRefOf = new Map([...elementRefs].map(([ref, id]) => [id, ref]));
  const additions = normalizedDeck.slides.flatMap((slide) => slide.elements.filter((el) => createdElements.has(el.id)).map((el) => ({
    slideId: slide.id, id: el.id, ...(elementRefOf.has(el.id) ? { ref: elementRefOf.get(el.id)! } : {}),
  })));
  const summary: SlidesEditSummary = {
    slides: normalizedDeck.slides.length,
    ...(created.length ? { created: created.slice(0, MAX_SUMMARY_CREATED) } : {}),
    ...(created.length > MAX_SUMMARY_CREATED ? { moreCreated: created.length - MAX_SUMMARY_CREATED } : {}),
    ...(additions.length ? { createdElements: additions.slice(0, MAX_SUMMARY_CREATED) } : {}),
    ...(additions.length > MAX_SUMMARY_CREATED ? { moreCreatedElements: additions.length - MAX_SUMMARY_CREATED } : {}),
    ...(deleted ? { deleted } : {}),
    ...(warnings.length ? { warnings } : {}),
  };

  return {
    data,
    deck: normalizedDeck,
    changes,
    focusIds: focusIds.slice(0, 200),
    unchanged,
    summary,
  };
}
