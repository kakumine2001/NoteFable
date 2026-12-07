import { extractCanvasSegments, validateCanvasData, type CanvasData } from "@/lib/canvas-document";
import { validateNoteContent } from "@/lib/note-document";
import { markdownToBlocks, type NoteBlock } from "@/lib/note-markdown";
import { buildAiSlidesDeck, type CreateSlideInput } from "@/lib/slides/ai-edit";
import type { Deck, Slide } from "@/lib/slides/model";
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

// スライド本体を生成し、各スライドと要素へ決定論的な安定 ID（例: slide-1, s1-title, s1-body）を割り振る。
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
      const suffix = seen === 1 ? roleKey : `${roleKey}-${seen}`;
      return { ...element, id: `${customId}-${suffix}` };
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

// Canvas ページの検索用 segments を本体から抽出するユーティリティ（インメモリストアの初期投入用）。
export function canvasSegmentsFor(page: EvalFixturePage) {
  if (page.kind === "note") return [];
  return extractCanvasSegments(page.kind, page.data ?? (page.kind === "whiteboard" ? { elements: [] } : { slides: [] }));
}
