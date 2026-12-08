import { extractCanvasSegments, validateCanvasData, type CanvasData } from "@/lib/canvas-document";
import { validateNoteContent } from "@/lib/note-document";
import { markdownToBlocks, type NoteBlock } from "@/lib/note-markdown";
import { buildAiSlidesDeck, type CreateSlideInput } from "@/lib/slides/ai-edit";
import { normalizeDeck, type Deck, type Slide } from "@/lib/slides/model";
import {
  buildStructuredWhiteboard,
  type StructuredCreateConnection,
  type StructuredCreateFrame,
  type StructuredCreateItem,
} from "@/lib/whiteboard/ai-edit";
import type { WhiteboardElement } from "@/lib/whiteboard/scene";
import type { EvalFixturePage } from "./types";

// 評価ケース用のページフィクスチャを本番の保存形式そのままに組み立てるヘルパー。
// すべてのフィクスチャは作成時に本番バリデーター（validateNoteContent / validateCanvasData）を通して整合性を保証する。

const SEEDED_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

// 本番のランダムなスライド要素 ID と同じ見た目（16 文字英小数字）を、シードから決定論的に生成する。
// 推測可能な `${slideId}-body` 形式にしないことで、read_note で読んでいない要素を当てずっぽうで編集できないようにする。
export function seededRandomId(seedKey: string, length = 16): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedKey.length; i += 1) {
    h ^= seedKey.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let state = h || 0x9e3779b9;
  let out = "";
  for (let i = 0; i < length; i += 1) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const rand = ((t ^ (t >>> 14)) >>> 0) % SEEDED_ID_ALPHABET.length;
    out += SEEDED_ID_ALPHABET[rand];
  }
  return out;
}

// ブロックツリーへ決定論的な ID（b1, b2, ...）を深さ優先で割り振る。
function assignDeterministicBlockIds(blocks: NoteBlock[], prefix: string, counter = { n: 0 }): NoteBlock[] {
  return blocks.map((block) => {
    counter.n += 1;
    const id = `${prefix}${counter.n}`;
    const children = Array.isArray(block.children)
      ? assignDeterministicBlockIds(block.children as NoteBlock[], prefix, counter)
      : [];
    return { ...block, id, children };
  });
}

export function noteBlocksFromMarkdown(markdown: string, idPrefix = "b"): NoteBlock[] {
  const parsed = markdownToBlocks(markdown) as NoteBlock[];
  return assignDeterministicBlockIds(parsed, idPrefix);
}

export function makeNotePage(opts: {
  id: string;
  title: string;
  markdown: string;
  version?: number;
  icon?: string | null;
  projectId?: string | null;
  parentId?: string | null;
  blockIdPrefix?: string;
  updatedAt?: Date;
}): EvalFixturePage {
  const blocks = noteBlocksFromMarkdown(opts.markdown, opts.blockIdPrefix ?? "b");
  const checked = validateNoteContent({ title: opts.title, icon: opts.icon ?? null, blocks });
  return {
    id: opts.id,
    kind: "note",
    title: checked.title,
    icon: checked.icon,
    version: opts.version ?? 1,
    projectId: opts.projectId ?? null,
    parentId: opts.parentId ?? null,
    updatedAt: opts.updatedAt ?? new Date("2026-11-01T00:00:00.000Z"),
    blocks: checked.blocks,
  };
}

// 構造化仕様からホワイトボード本体を生成し、任意の ref → 固定 ID へ決定論的に差し替える。
// 矢印やバインド文字・枠の参照（containerId / frameId / boundElements / startBinding / endBinding）も一括で付け替える。
export function makeWhiteboardPage(opts: {
  id: string;
  title: string;
  frames?: StructuredCreateFrame[];
  items?: (StructuredCreateItem & { id?: string })[];
  connections?: StructuredCreateConnection[];
  version?: number;
  icon?: string | null;
  projectId?: string | null;
  updatedAt?: Date;
}): EvalFixturePage {
  const built = buildStructuredWhiteboard({
    frames: opts.frames ?? null,
    items: opts.items?.map(({ ref, type, text, color, frameRef }) => ({ ref, type, text, color, frameRef })) ?? null,
    connections: opts.connections ?? null,
  });

  // item.id の指定があれば生成 ID を安定したフィクスチャ ID に置換する。
  const idMap = new Map<string, string>();
  if (opts.items?.length) {
    // buildStructuredWhiteboard の focusIds は枠の後に items の順で ID が並ぶ。
    const frameCount = opts.frames?.length ?? 0;
    const itemElements = built.data.elements.filter((el) => el.type !== "frame" && !(el.type === "text" && el.containerId) && el.type !== "arrow" && el.type !== "line");
    opts.items.forEach((item, index) => {
      const generated = itemElements[index]?.id ?? built.focusIds[frameCount + index];
      if (item.id && generated) idMap.set(generated, item.id);
    });
  }

  const remap = (value: unknown): unknown => (typeof value === "string" && idMap.has(value) ? idMap.get(value) : value);
  const remappedElements: WhiteboardElement[] = built.data.elements.map((raw) => {
    const next: WhiteboardElement = { ...raw, id: String(remap(raw.id)) };
    if (typeof next.containerId === "string") next.containerId = String(remap(next.containerId));
    if (typeof next.frameId === "string") next.frameId = String(remap(next.frameId));
    if (Array.isArray(next.boundElements)) {
      next.boundElements = next.boundElements.map((entry) =>
        entry && typeof entry === "object"
          ? { ...(entry as Record<string, unknown>), id: remap((entry as Record<string, unknown>).id) }
          : entry,
      );
    }
    for (const key of ["startBinding", "endBinding"] as const) {
      const binding = next[key];
      if (binding && typeof binding === "object" && "elementId" in binding) {
        next[key] = { ...(binding as Record<string, unknown>), elementId: remap((binding as Record<string, unknown>).elementId) };
      }
    }
    return next;
  });

  const data: CanvasData = { ...built.data, elements: remappedElements };
  const checked = validateCanvasData("whiteboard", data);
  return {
    id: opts.id,
    kind: "whiteboard",
    title: opts.title,
    icon: opts.icon ?? null,
    version: opts.version ?? 1,
    projectId: opts.projectId ?? null,
    updatedAt: opts.updatedAt ?? new Date("2026-11-01T00:00:00.000Z"),
    blocks: [],
    data: checked.data,
  };
}

// スライド本体を生成し、スライドには安定 ID、各要素にはシード付きランダム風 ID を割り振る。
export function makeSlidesPage(opts: {
  id: string;
  title: string;
  theme?: { themeId?: string | null; mode?: string | null } | null;
  slides: (CreateSlideInput & { slideId?: string })[];
  version?: number;
  icon?: string | null;
  projectId?: string | null;
  updatedAt?: Date;
}): EvalFixturePage {
  const built = buildAiSlidesDeck({
    title: opts.title,
    theme: opts.theme ?? { themeId: "simple", mode: "light" },
    slides: opts.slides.map(({ title, body, notes, layout, section }) => ({
      title: title ?? null,
      body: body ?? null,
      notes: notes ?? null,
      layout: layout ?? null,
      section: section ?? null,
    })),
  });

  const deck = built.deck;
  const remappedSlides: Slide[] = deck.slides.map((slide, index) => {
    const customId = opts.slides[index]?.slideId ?? `slide-${index + 1}`;
    const roleCounts = new Map<string, number>();
    const elements = slide.elements.map((element, elIdx) => {
      const roleKey = element.role ?? `${element.type}${elIdx + 1}`;
      const seen = (roleCounts.get(roleKey) ?? 0) + 1;
      roleCounts.set(roleKey, seen);
      const id = seededRandomId(`${opts.id}:${customId}:${roleKey}:${seen}`);
      return { ...element, id };
    });
    return { ...slide, id: customId, elements };
  });

  const nextDeck: Deck = { ...deck, slides: remappedSlides };
  const checked = validateCanvasData("slides", nextDeck as unknown as CanvasData);
  return {
    id: opts.id,
    kind: "slides",
    title: opts.title,
    icon: opts.icon ?? null,
    version: opts.version ?? 1,
    projectId: opts.projectId ?? null,
    updatedAt: opts.updatedAt ?? new Date("2026-11-01T00:00:00.000Z"),
    blocks: [],
    data: checked.data,
  };
}

// フィクスチャのスライドから role で要素 ID を引く（ケース定義・チェックがシード付き ID を参照するため）。
export function findSlideElementId(page: EvalFixturePage, slideId: string, role: string, occurrence = 1): string {
  if (page.kind !== "slides") throw new Error(`Page "${page.id}" is not a slides deck.`);
  const deck = normalizeDeck(page.data);
  const slide = deck.slides.find((s) => s.id === slideId);
  if (!slide) throw new Error(`Slide "${slideId}" not found in fixture page "${page.id}".`);
  const matches = slide.elements.filter((el) => el.role === role);
  const target = matches[occurrence - 1];
  if (!target) throw new Error(`Slide "${slideId}" has no element with role "${role}" (#${occurrence}).`);
  return target.id;
}

// フィクスチャのホワイトボードから表示テキストで要素 ID を引く（中立 ID の要素をチェックやスクリプトから参照するため）。
export function findWhiteboardElementIdByText(page: EvalFixturePage, text: string): string {
  if (page.kind !== "whiteboard") throw new Error(`Page "${page.id}" is not a whiteboard.`);
  const raw = (page.data as { elements?: unknown } | undefined)?.elements;
  const elements = Array.isArray(raw)
    ? raw.filter((el): el is WhiteboardElement => Boolean(el && typeof el === "object" && (el as WhiteboardElement).isDeleted !== true))
    : [];
  const needle = text.trim();
  for (const el of elements) {
    if (el.type === "text" && el.containerId) continue;
    const own = String(el.originalText ?? el.text ?? "").trim();
    const bound = elements
      .filter((item) => item.type === "text" && item.containerId === el.id)
      .map((item) => String(item.originalText ?? item.text ?? "").trim())
      .filter(Boolean)
      .join(" ");
    if (own === needle || bound === needle) return el.id;
  }
  throw new Error(`Whiteboard "${page.id}" has no element with text "${text}".`);
}

// Canvas ページの検索用 segments を本体から抽出するユーティリティ（インメモリストアの初期投入用）。
export function canvasSegmentsFor(page: EvalFixturePage) {
  if (page.kind === "note") return [];
  return extractCanvasSegments(page.kind, page.data ?? (page.kind === "whiteboard" ? { elements: [] } : { slides: [] }));
}
