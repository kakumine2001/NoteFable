import { english, markLabel, propertyText } from "./change-text";
import { MAX_NOTE_BYTES, validNoteColor, validNoteHref } from "@/lib/note-document";
import { blocksToMarkdown, parseInline } from "@/lib/note-markdown";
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
    if (typeof value === "string" && value !== "default" && validNoteColor(value)) out[key] = value;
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

// ブロック先頭の記号や空白を保つため、段落そのものを組み立てずに本文のパーサーを共有する。
export function parseInlineMarkdown(markdown: string): RichInlineNode[] {
  if (!markdown) return [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length === 1) return normalizeInlineNodes(parseInline(lines[0]));
  const out: RichInlineNode[] = [];
  lines.forEach((line, index) => {
    if (index > 0) out.push({ type: "text", text: "\n", styles: {} });
    out.push(...normalizeInlineNodes(parseInline(line)));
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

function segmentRanges(segments: Segment[]) {
  const ranges = [];
  let fullText = "";
  for (const seg of segments) {
    const start = fullText.length;
    fullText += seg.kind === "text" ? seg.text : seg.matchText;
    ranges.push({ seg, start, end: fullText.length });
  }
  return { ranges, fullText };
}

function* inlineMatches(
  { fullText, ranges }: ReturnType<typeof segmentRanges>, match: string | null, occurrence: number | null, targetLabel: string,
): Generator<{ start: number; end: number }, void> {
  const atoms = ranges.filter(entry => entry.seg.kind !== "text");
  let atom = 0;
  const partiallyOverlapsAtomic = (start: number, end: number) => {
    while (atom < atoms.length && atoms[atom].end <= start) atom++;
    for (let i = atom; i < atoms.length && atoms[i].start < end; i++) {
      if (atoms[i].start < start || atoms[i].end > end) return true;
    }
    return false;
  };

  // Offsets refer to the original text. Walking matches and segments in the
  // same direction avoids splitting and copying the whole block per match.
  if (match === null) {
    yield { start: 0, end: fullText.length };
    return;
  }
  if (!match || !match.isWellFormed()) throw new PageEditError("match needs a non-empty Unicode string.");
  let count = 0, partial = false, cursor = 0;
  let selected: { start: number; end: number } | undefined;
  while (cursor < fullText.length) {
    const start = fullText.indexOf(match, cursor);
    if (start < 0) break;
    const end = start + match.length;
    if (partiallyOverlapsAtomic(start, end)) {
      partial = true;
      cursor = start + 1;
      continue;
    }
    count++;
    if (occurrence === 0) yield { start, end };
    else if (count === (occurrence ?? 1)) selected = { start, end };
    cursor = end;
  }
  const label = `"${previewMatch(match)}"`;
  if (!count) {
    if (partial) throw new PageEditError(`Match ${label} overlaps part of an inline equation or mention in ${targetLabel}; include the full equation or mention.`);
    throw new PageEditError(`Text ${label} not found in ${targetLabel}.`);
  }
  if (occurrence === null && count > 1) throw new PageEditError(`Text ${label} appears ${count} times in ${targetLabel}; specify occurrence (1-${count}) or 0 for all matches.`);
  if (occurrence && !selected) throw new PageEditError(`occurrence ${occurrence} is out of range; ${label} appears ${count} time(s) in ${targetLabel}.`);
  if (selected) yield selected;
}

// Measurements use exactly the same offsets as edit_inline, including text
// inside links. A missing, ambiguous or mixed result must not pass as false.
export function measureInlineStyles(content: unknown) {
  const indexed = segmentRanges(toSegments(content));
  return (key: keyof InlineStyleMap, match?: string | null) => {
    let span;
    try {
      span = inlineMatches(indexed, match ?? null, null, "target").next().value;
    } catch (error) {
      if (error instanceof PageEditError) return;
      throw error;
    }
    if (!span) return;
    const { start, end } = span;
    const fallback = key === "textColor" || key === "backgroundColor" ? "default" : false;
    let value: string | boolean | undefined;
    for (const range of indexed.ranges) {
      if (range.start >= end) break;
      if (range.end <= start) continue;
      if (range.seg.kind !== "text") continue;
      const style = range.seg.styles[key] ?? fallback;
      if (value !== undefined && style !== value) return;
      value = style;
    }
    return value;
  };
}

export function applyInlineEdit(content: unknown, spec: InlineEditSpec, targetLabel: string): RichInlineNode[] {
  const segments = toSegments(content);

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
  const indexed = segmentRanges(segments);
  const { ranges, fullText } = indexed;

  let index = 0, cursor = 0;
  function consume(until: number) {
    const out: Segment[] = [];
    while (index < ranges.length && cursor < until) {
      const { seg, start, end } = ranges[index];
      const next = Math.min(until, end);
      out.push(seg.kind === "text" ? { ...seg, text: seg.text.slice(cursor - start, next - start) } : seg);
      cursor = next;
      if (cursor === end) index++;
    }
    return out;
  }

  const result: Segment[] = [];
  let size = 0;
  function append(pieces: Segment[]) {
    for (const piece of pieces) {
      const prev = result.at(-1);
      if (piece.kind === "text" && prev?.kind === "text" && piece.href === prev.href && sameStyles(piece.styles, prev.styles)) {
        prev.text += piece.text;
        size += piece.text.length;
      } else {
        size += piece.kind === "text" ? 36 + piece.text.length + (piece.href?.length ?? 0) : piece.matchText.length;
        result.push(piece);
      }
      if (size > MAX_NOTE_BYTES) throw new PageEditError(`The result in ${targetLabel} would exceed the note size limit.`);
    }
  }
  const parsed = spec.markdown === null ? null : toSegments(parseInlineMarkdown(spec.markdown));
  for (const { start, end } of inlineMatches(indexed, spec.match, spec.occurrence, targetLabel)) {
    append(consume(start));
    const slice = consume(end);
    let nextSlice: Segment[];
    if (parsed) {
      const baseStyles = inheritedBaseStyles(slice);
      const baseHref = spec.link === null ? inheritedBaseHref(slice) : null;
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

    append(nextSlice);
  }
  append(consume(fullText.length));
  return fromSegments(result);
}

// 提案カードで、Markdown だけでは見えないインライン書式変更（下線・色・リンク）を簡潔に示す。
export function describeInlineEdit(spec: InlineEditSpec, t = english): string | null {
  const parts: string[] = [];
  for (const style of spec.addStyles) parts.push(`+${markLabel(style, t)}`);
  for (const style of spec.removeStyles) parts.push(`−${markLabel(style, t)}`);
  for (const key of ["textColor", "backgroundColor"] as const) {
    if (spec[key] !== null) parts.push(propertyText(key, spec[key], t));
  }
  if (spec.link === "") parts.push(t("Remove link"));
  else if (spec.link !== null) parts.push(`${t("Link")} · ${spec.link}`);
  if (!parts.length) return null;
  const scope = spec.match === null ? "" : `“${previewMatch(spec.match)}” · `;
  return `[${scope}${parts.join(", ")}]`;
}
