import { validNoteHref } from "@/lib/note-document";
import { blocksToMarkdown, markdownToBlocks } from "@/lib/note-markdown";
import { mentionText, type MentionProps } from "@/lib/note-mention";
import {
  NOTE_COLOR_NAMES,
  NOTE_INLINE_STYLES,
  PageEditError,
  type NoteColorName,
  type NoteInlineStyle,
} from "@/lib/page-ai/note-schema";

// BlockNote のインライン要素（text / link / mathInline / mention）を非破壊で編集するエンジン。
// 他の範囲の色・下線・リンク・数式・メンションを壊さずに、部分書式・リンク設定/解除・部分置換を行える。

export type InlineStyleMap = {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  textColor?: string;
  backgroundColor?: string;
};

export type RichInlineNode =
  | { type: "text"; text: string; styles: InlineStyleMap }
  | { type: "link"; href: string; content: { type: "text"; text: string; styles: InlineStyleMap }[] }
  | { type: "mathInline"; props: { latex: string } }
  | { type: "mention"; props: MentionProps };

type TextSegment = { kind: "text"; text: string; styles: InlineStyleMap; href: string | null };
type MathSegment = { kind: "mathInline"; latex: string; matchText: string };
type MentionSegment = { kind: "mention"; props: MentionProps; matchText: string };
type Segment = TextSegment | MathSegment | MentionSegment;

export type InlineEditSpec = {
  match: string | null;
  occurrence: number | null;
  addStyles: readonly NoteInlineStyle[];
  removeStyles: readonly NoteInlineStyle[];
  textColor: NoteColorName | null;
  backgroundColor: NoteColorName | null;
  // null = リンク不変、"" = リンク解除、URL = リンク設定・変更（http/https/mailto/tel のみ）。
  link: string | null;
  // null = テキスト不変、"" = 一致箇所の削除（または全体クリア）、非空 = インライン Markdown で置換。
  markdown: string | null;
};

const COLOR_SET = new Set<string>(NOTE_COLOR_NAMES);
const STYLE_SET = new Set<string>(NOTE_INLINE_STYLES);

export function cleanInlineStyles(raw: unknown): InlineStyleMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const input = raw as Record<string, unknown>;
  const out: InlineStyleMap = {};
  for (const key of NOTE_INLINE_STYLES) {
    if (input[key] === true) out[key] = true;
  }
  for (const key of ["textColor", "backgroundColor"] as const) {
    const value = input[key];
    if (typeof value === "string" && value !== "default" && COLOR_SET.has(value)) out[key] = value;
  }
  return out;
}

function sameStyles(a: InlineStyleMap, b: InlineStyleMap): boolean {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((key) => a[key as keyof InlineStyleMap] === b[key as keyof InlineStyleMap]);
}

function mathMatchText(latex: string): string {
  const rendered = blocksToMarkdown([
    { type: "paragraph", props: {}, content: [{ type: "mathInline", props: { latex } }], children: [] },
  ]);
  return rendered || `$${latex}$`;
}

// 既存の markdownToBlocks（note-markdown.ts）を使って 1 行のインライン Markdown を解析する。
// 先頭・末尾に安全な番兵 "X " / " X" を挟むことで、# や - や | や空白から始まっても常に段落のインラインとして解釈される。
function parseInlineLine(line: string): RichInlineNode[] {
  if (!line) return [];
  const parsed = markdownToBlocks(`X ${line} X`);
  const raw = Array.isArray(parsed[0]?.content) ? parsed[0].content : [];
  const nodes = raw.map((node) => structuredClone(node) as RichInlineNode);
  const first = nodes[0];
  if (first?.type === "text" && first.text.startsWith("X ")) {
    first.text = first.text.slice(2);
    if (!first.text) nodes.shift();
  }
  const last = nodes[nodes.length - 1];
  if (last?.type === "text" && last.text.endsWith(" X")) {
    last.text = last.text.slice(0, -2);
    if (!last.text) nodes.pop();
  }
  return nodes;
}

export function parseInlineMarkdown(markdown: string): RichInlineNode[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length === 1) return normalizeInlineNodes(parseInlineLine(lines[0]));
  const out: RichInlineNode[] = [];
  lines.forEach((line, index) => {
    if (index > 0) out.push({ type: "text", text: "\n", styles: {} });
    out.push(...parseInlineLine(line));
  });
  return normalizeInlineNodes(out);
}

function toSegments(content: unknown): Segment[] {
  if (!Array.isArray(content)) return [];
  const out: Segment[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (entry.type === "text" && typeof entry.text === "string") {
      if (entry.text) out.push({ kind: "text", text: entry.text, styles: cleanInlineStyles(entry.styles), href: null });
    } else if (entry.type === "link" && typeof entry.href === "string" && Array.isArray(entry.content)) {
      for (const child of entry.content) {
        if (!child || typeof child !== "object") continue;
        const inner = child as Record<string, unknown>;
        if (inner.type === "text" && typeof inner.text === "string" && inner.text) {
          out.push({ kind: "text", text: inner.text, styles: cleanInlineStyles(inner.styles), href: entry.href });
        }
      }
    } else if (entry.type === "mathInline" && entry.props && typeof entry.props === "object") {
      const latex = String((entry.props as Record<string, unknown>).latex ?? "");
      out.push({ kind: "mathInline", latex, matchText: mathMatchText(latex) });
    } else if (entry.type === "mention" && entry.props && typeof entry.props === "object") {
      const props = structuredClone(entry.props) as MentionProps;
      out.push({ kind: "mention", props, matchText: mentionText(props as Record<string, unknown>) });
    }
  }
  return out;
}

function fromSegments(segments: Segment[]): RichInlineNode[] {
  // 隣接する同じ書式・同じリンクのテキストを結合し、同じ href が続くテキストを 1 つの link ノードへまとめる。
  const merged: Segment[] = [];
  for (const seg of segments) {
    if (seg.kind === "text") {
      if (!seg.text) continue;
      const styles = cleanInlineStyles(seg.styles);
      const prev = merged[merged.length - 1];
      if (prev?.kind === "text" && prev.href === seg.href && sameStyles(prev.styles, styles)) {
        prev.text += seg.text;
      } else {
        merged.push({ kind: "text", text: seg.text, styles, href: seg.href });
      }
    } else {
      merged.push(seg);
    }
  }

  const out: RichInlineNode[] = [];
  for (const seg of merged) {
    if (seg.kind === "mathInline") {
      out.push({ type: "mathInline", props: { latex: seg.latex } });
      continue;
    }
    if (seg.kind === "mention") {
      out.push({ type: "mention", props: seg.props });
      continue;
    }
    const textNode = { type: "text" as const, text: seg.text, styles: seg.styles };
    if (seg.href) {
      const prev = out[out.length - 1];
      if (prev?.type === "link" && prev.href === seg.href) prev.content.push(textNode);
      else out.push({ type: "link", href: seg.href, content: [textNode] });
    } else {
      out.push(textNode);
    }
  }
  return out;
}

export function normalizeInlineNodes(content: unknown): RichInlineNode[] {
  return fromSegments(toSegments(content));
}

function applyStyleMutation(base: InlineStyleMap, spec: InlineEditSpec): InlineStyleMap {
  const next: InlineStyleMap = { ...base };
  for (const key of spec.addStyles) next[key] = true;
  for (const key of spec.removeStyles) delete next[key];
  if (spec.textColor !== null) {
    if (spec.textColor === "default") delete next.textColor;
    else next.textColor = spec.textColor;
  }
  if (spec.backgroundColor !== null) {
    if (spec.backgroundColor === "default") delete next.backgroundColor;
    else next.backgroundColor = spec.backgroundColor;
  }
  return cleanInlineStyles(next);
}

// 一致箇所で既存のテキスト書式・リンクを引き継ぐための共通スタイルを求める。
function inheritedBaseStyles(slice: Segment[]): InlineStyleMap {
  const texts = slice.filter((seg): seg is TextSegment => seg.kind === "text");
  if (!texts.length) return {};
  const first = texts[0].styles;
  const common: InlineStyleMap = {};
  for (const key of NOTE_INLINE_STYLES) {
    if (first[key] && texts.every((seg) => seg.styles[key] === true)) common[key] = true;
  }
  for (const key of ["textColor", "backgroundColor"] as const) {
    if (first[key] && texts.every((seg) => seg.styles[key] === first[key])) common[key] = first[key];
  }
  return common;
}

function inheritedBaseHref(slice: Segment[]): string | null {
  if (!slice.length) return null;
  if (!slice.every((seg): seg is TextSegment => seg.kind === "text" && seg.href !== null)) return null;
  const href = (slice[0] as TextSegment).href;
  return slice.every((seg) => (seg as TextSegment).href === href) ? href : null;
}

function splitAtOffsets(segments: Segment[], start: number, end: number): { segments: Segment[]; fromIndex: number; toIndex: number } {
  const result: Segment[] = [];
  let cursor = 0;
  let fromIndex = -1;
  let toIndex = -1;

  for (const seg of segments) {
    const len = seg.kind === "text" ? seg.text.length : seg.matchText.length;
    const segStart = cursor;
    const segEnd = cursor + len;
    cursor = segEnd;

    if (seg.kind !== "text") {
      if (fromIndex < 0 && segStart >= start) fromIndex = result.length;
      result.push(seg);
      if (segStart >= start && segEnd <= end) toIndex = result.length;
      continue;
    }

    const cutPoints: number[] = [];
    if (start > segStart && start < segEnd) cutPoints.push(start - segStart);
    if (end > segStart && end < segEnd && !cutPoints.includes(end - segStart)) cutPoints.push(end - segStart);

    let local = 0;
    const pieces = [...cutPoints, seg.text.length];
    for (const cut of pieces) {
      const pieceStart = segStart + local;
      const pieceEnd = segStart + cut;
      const pieceText = seg.text.slice(local, cut);
      local = cut;
      if (!pieceText) continue;
      if (fromIndex < 0 && pieceStart >= start) fromIndex = result.length;
      result.push({ kind: "text", text: pieceText, styles: { ...seg.styles }, href: seg.href });
      if (pieceStart >= start && pieceEnd <= end) toIndex = result.length;
    }
  }

  if (fromIndex < 0) fromIndex = result.length;
  if (toIndex < fromIndex) toIndex = fromIndex;
  return { segments: result, fromIndex, toIndex };
}

function previewMatch(text: string): string {
  const single = text.replace(/\s+/g, " ");
  return single.length > 40 ? `${single.slice(0, 39)}…` : single;
}

export function validateInlineEditSpec(spec: InlineEditSpec, where: string): void {
  for (const style of spec.addStyles) {
    if (!STYLE_SET.has(style)) throw new PageEditError(`${where}.addStyles contains unsupported style "${style}".`);
  }
  for (const style of spec.removeStyles) {
    if (!STYLE_SET.has(style)) throw new PageEditError(`${where}.removeStyles contains unsupported style "${style}".`);
    if (spec.addStyles.includes(style)) throw new PageEditError(`${where} cannot both add and remove style "${style}".`);
  }
  if (spec.textColor !== null && !COLOR_SET.has(spec.textColor)) {
    throw new PageEditError(`${where}.textColor must be one of ${NOTE_COLOR_NAMES.join(", ")}.`);
  }
  if (spec.backgroundColor !== null && !COLOR_SET.has(spec.backgroundColor)) {
    throw new PageEditError(`${where}.backgroundColor must be one of ${NOTE_COLOR_NAMES.join(", ")}.`);
  }
  if (spec.link !== null && spec.link !== "" && !validNoteHref(spec.link)) {
    throw new PageEditError(`${where}.link must be an http, https, mailto or tel URL (or empty string to remove a link).`);
  }
  if (spec.match !== null && !spec.match.length) {
    throw new PageEditError(`${where}.match must be a non-empty string or null.`);
  }
  if (spec.match === null && spec.occurrence !== null) {
    throw new PageEditError(`${where}.occurrence can only be used when match is set.`);
  }
  if (spec.occurrence !== null && (!Number.isInteger(spec.occurrence) || spec.occurrence < 0)) {
    throw new PageEditError(`${where}.occurrence must be 0 (all matches) or a positive integer (1-based match index).`);
  }
  const hasMutation = spec.addStyles.length > 0
    || spec.removeStyles.length > 0
    || spec.textColor !== null
    || spec.backgroundColor !== null
    || spec.link !== null
    || spec.markdown !== null;
  if (!hasMutation) {
    throw new PageEditError(`${where} must specify at least one of addStyles, removeStyles, textColor, backgroundColor, link, or markdown.`);
  }
}

export function applyInlineEdit(content: unknown, spec: InlineEditSpec, targetLabel: string): RichInlineNode[] {
  let segments = toSegments(content);

  // 空ブロック / 空セルの場合。
  if (!segments.length) {
    if (spec.match !== null) {
      throw new PageEditError(`Text "${previewMatch(spec.match)}" not found in ${targetLabel}.`);
    }
    if (spec.markdown === null) {
      throw new PageEditError(`${targetLabel} has no text to format.`);
    }
    const replacement = toSegments(parseInlineMarkdown(spec.markdown));
    if (spec.link !== null && spec.link !== "" && replacement.some((seg) => seg.kind !== "text")) {
      throw new PageEditError(`Links cannot contain inline equations or mentions in ${targetLabel}.`);
    }
    const styled = replacement.map((seg) => seg.kind === "text"
      ? {
          ...seg,
          styles: applyStyleMutation(seg.styles, spec),
          href: spec.link === "" ? null : spec.link ?? seg.href,
        }
      : seg);
    return fromSegments(styled);
  }

  // 各セグメントの文字範囲を構築して検索する。
  const ranges: { seg: Segment; start: number; end: number }[] = [];
  let fullText = "";
  for (const seg of segments) {
    const piece = seg.kind === "text" ? seg.text : seg.matchText;
    const start = fullText.length;
    fullText += piece;
    ranges.push({ seg, start, end: fullText.length });
  }

  const partiallyOverlapsAtomic = (start: number, end: number) => ranges.some((entry) =>
    entry.seg.kind !== "text"
    && entry.start < end
    && entry.end > start
    && !(start <= entry.start && end >= entry.end),
  );

  let targets: { start: number; end: number }[];
  if (spec.match === null) {
    targets = [{ start: 0, end: fullText.length }];
  } else {
    const validMatches: { start: number; end: number }[] = [];
    let partialAtomicHits = 0;
    let cursor = 0;
    while (cursor <= fullText.length) {
      const found = fullText.indexOf(spec.match, cursor);
      if (found < 0) break;
      const end = found + spec.match.length;
      if (partiallyOverlapsAtomic(found, end)) {
        partialAtomicHits += 1;
        cursor = found + 1;
        continue;
      }
      validMatches.push({ start: found, end });
      cursor = end;
    }
    if (!validMatches.length) {
      if (partialAtomicHits > 0) {
        throw new PageEditError(`Match "${previewMatch(spec.match)}" overlaps part of an inline equation or mention in ${targetLabel}; include the full $equation$ or @mention.`);
      }
      throw new PageEditError(`Text "${previewMatch(spec.match)}" not found in ${targetLabel}.`);
    }
    if (spec.occurrence === null) {
      if (validMatches.length > 1) {
        throw new PageEditError(`Text "${previewMatch(spec.match)}" appears ${validMatches.length} times in ${targetLabel}; specify occurrence (1-${validMatches.length}) or 0 for all matches.`);
      }
      targets = [validMatches[0]];
    } else if (spec.occurrence === 0) {
      targets = validMatches;
    } else {
      if (spec.occurrence > validMatches.length) {
        throw new PageEditError(`occurrence ${spec.occurrence} is out of range; "${previewMatch(spec.match)}" appears ${validMatches.length} time(s) in ${targetLabel}.`);
      }
      targets = [validMatches[spec.occurrence - 1]];
    }
  }

  // 右から左へ適用することで、置換で長さが変わっても手前のオフセットがずれない。
  for (let idx = targets.length - 1; idx >= 0; idx -= 1) {
    const { start, end } = targets[idx];
    const split = splitAtOffsets(segments, start, end);
    segments = split.segments;
    const slice = segments.slice(split.fromIndex, split.toIndex);

    let nextSlice: Segment[];
    if (spec.markdown !== null) {
      const baseStyles = inheritedBaseStyles(slice);
      const baseHref = spec.link === null ? inheritedBaseHref(slice) : null;
      const parsed = toSegments(parseInlineMarkdown(spec.markdown));
      if (spec.link !== null && spec.link !== "" && parsed.some((seg) => seg.kind !== "text")) {
        throw new PageEditError(`Links cannot contain inline equations or mentions in ${targetLabel}.`);
      }
      const parsedHasLinkOrAtomic = parsed.some((seg) => seg.kind !== "text" || seg.href !== null);
      nextSlice = parsed.map((seg) => {
        if (seg.kind !== "text") return seg;
        const mergedStyles = applyStyleMutation({ ...baseStyles, ...seg.styles }, spec);
        const href = spec.link === ""
          ? null
          : spec.link !== null
            ? spec.link
            : seg.href ?? (parsedHasLinkOrAtomic ? null : baseHref);
        return { kind: "text", text: seg.text, styles: mergedStyles, href };
      });
    } else {
      const hasAtomic = slice.some((seg) => seg.kind !== "text");
      const hasText = slice.some((seg) => seg.kind === "text");
      if (spec.link !== null && spec.link !== "") {
        if (spec.match !== null && hasAtomic) {
          throw new PageEditError(`Links cannot contain inline equations or mentions in ${targetLabel}.`);
        }
        if (!hasText) {
          throw new PageEditError(`Cannot add a link to an inline equation or mention in ${targetLabel}.`);
        }
      }
      if (!hasText && (spec.addStyles.length || spec.removeStyles.length || spec.textColor !== null || spec.backgroundColor !== null)) {
        throw new PageEditError(`${targetLabel} has no text to style at the selected range.`);
      }
      nextSlice = slice.map((seg) => {
        if (seg.kind !== "text") return seg;
        return {
          kind: "text",
          text: seg.text,
          styles: applyStyleMutation(seg.styles, spec),
          href: spec.link === "" ? null : spec.link !== null ? spec.link : seg.href,
        };
      });
    }

    segments = [
      ...segments.slice(0, split.fromIndex),
      ...nextSlice,
      ...segments.slice(split.toIndex),
    ];
  }

  return fromSegments(segments);
}

// 提案カードで、Markdown だけでは見えないインライン書式変更（下線・色・リンク）を簡潔に示す。
export function describeInlineEdit(spec: InlineEditSpec): string | null {
  const parts: string[] = [];
  if (spec.addStyles.length) parts.push(`+${spec.addStyles.join(", +")}`);
  if (spec.removeStyles.length) parts.push(`-${spec.removeStyles.join(", -")}`);
  if (spec.textColor !== null) parts.push(`textColor: ${spec.textColor}`);
  if (spec.backgroundColor !== null) parts.push(`backgroundColor: ${spec.backgroundColor}`);
  if (spec.link === "") parts.push("unlink");
  else if (spec.link !== null) parts.push(`link: ${spec.link}`);
  if (!parts.length) return null;
  const scope = spec.match === null ? "all text" : `"${previewMatch(spec.match)}"`;
  return `[inline ${scope}: ${parts.join(", ")}]`;
}
