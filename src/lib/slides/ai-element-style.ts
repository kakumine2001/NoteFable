import { requireFields, SlidesEditError } from "@/lib/slides/ai-edit-error";
import { isColorRef, normalizeElement, type SlideElement } from "@/lib/slides/model";
import { safeHref, type RichBlock, type RichDoc, type RichInline, type RichMark, type RichParagraph } from "@/lib/slides/rich-text";

// strict なツールで毎回数十個の null を書かせず、変更する項目だけを渡す。
// 保存形式そのもの（src・id・group・generated・role など）は決して受け取らない。
const textStyle = ["font", "size", "color", "align", "valign", "lineHeight", "bold", "italic"];
const tableStyle = ["font", "size", "color", "border", "headerFill"];
const styleFields: Record<SlideElement["type"], string[]> = {
  text: [...textStyle, "fill", "autoHeight"],
  shape: [...textStyle, "fill", "stroke", "strokeWidth", "dash"],
  line: ["stroke", "strokeWidth", "dash", "start", "end", "flipH", "flipV"],
  image: ["fit", "radius"],
  table: [...tableStyle, "header"],
  whiteboard: [],
};
export const ELEMENT_STYLES = [...new Set(Object.values(styleFields).flat())];
export const INLINE_STYLES = ["bold", "italic", "underline", "strike", "code", "link", "color", "size", "align"] as const;

function numberValue(value: string): number {
  if (!/^-?(?:\d+\.?\d*|\.\d+)$/.test(value) || !Number.isFinite(Number(value))) throw new SlidesEditError("Expected a numeric style value.");
  return Number(value);
}

function boolValue(value: string): boolean {
  if (value === "true" || value === "false") return value === "true";
  throw new SlidesEditError('Boolean style values must be "true" or "false".');
}

function styleValue(property: string, value: string) {
  switch (property) {
    case "bold": case "italic": case "autoHeight": case "flipH": case "flipV": case "header":
      return boolValue(value);
    case "size": case "strokeWidth": case "radius": case "lineHeight":
      return numberValue(value);
    case "fill": case "stroke": return value === "none" ? null : value;
    default: return value;
  }
}

function mapParagraphs(blocks: RichBlock[], map: (p: RichParagraph) => RichParagraph): RichBlock[] {
  return blocks.map((block) => {
    if (block.type === "paragraph") return map(block);
    if (block.type === "bullet_list" || block.type === "ordered_list") {
      return { ...block, content: block.content.map((item) => ({ ...item, content: mapParagraphs(item.content, map) })) };
    }
    return block;
  });
}

export function styleSlideElement(element: SlideElement, raw: unknown): SlideElement {
  if (raw == null) return element;
  const allowed = styleFields[element.type];
  if (!Array.isArray(raw) || raw.length > ELEMENT_STYLES.length) throw new SlidesEditError("style must be a list of distinct property/value pairs.");
  const nested = element.type === "table" ? tableStyle : textStyle;
  const patch: Record<string, unknown> = {};
  const style: Record<string, unknown> = {};
  for (const pair of raw) {
    requireFields(pair, ["property", "value"], "style");
    const { property, value } = pair;
    if (typeof property !== "string" || !allowed.includes(property) || typeof value !== "string") {
      throw new SlidesEditError(`Invalid style for ${element.type}. Use string values for: ${allowed.join(", ") || "(no style properties)"}.`);
    }
    const target = nested.includes(property) ? style : patch;
    if (Object.hasOwn(target, property)) throw new SlidesEditError(`Duplicate style property "${property}".`);
    target[property] = styleValue(property, value);
  }
  if (element.type === "shape" && patch.stroke && !element.strokeWidth && patch.strokeWidth === undefined) patch.strokeWidth = 4;
  const next = normalizeElement({
    ...element, ...patch, ...("style" in element ? { style: { ...element.style, ...style } } : {}),
  }, element.id)!;
  // normalizeElement は手書きの不正な値を既定値へ直す。AI では直されたらエラーとして返す。
  for (const [key, value] of Object.entries({ ...patch, ...style })) {
    const target = "style" in next && nested.includes(key) ? next.style : next;
    if (Reflect.get(target, key) !== value) throw new SlidesEditError(`Invalid ${element.type} style value for "${key}".`);
  }
  // 段落に残る明示指定は箱の寄せより優先するため、箱ごと揃えるときは既定に戻す。
  if (style.align && (next.type === "text" || next.type === "shape")) {
    next.doc = { type: "doc", content: mapParagraphs(next.doc.content, (p) => ({ ...p, attrs: { align: null } })) };
  }
  return next;
}

function inlineMark(property: string, value: string): { type: RichMark["type"]; mark?: RichMark } {
  if (property === "size") {
    if (value === "none") return { type: "size" };
    const size = numberValue(value);
    if (size >= 4 && size <= 800) return { type: "size", mark: { type: "size", attrs: { size } } };
  } else if (property === "color") {
    if (value === "none") return { type: "color" };
    if (isColorRef(value)) return { type: "color", mark: { type: "color", attrs: { color: value } } };
  } else if (property === "link") {
    if (value === "none") return { type: "link" };
    const href = safeHref(value);
    if (href) return { type: "link", mark: { type: "link", attrs: { href } } };
  } else {
    const type = property === "bold" ? "strong" : property === "italic" ? "em" : property;
    if (type === "strong" || type === "em" || type === "underline" || type === "strike" || type === "code") {
      return { type, ...(boolValue(value) ? { mark: { type } } : {}) };
    }
  }
  throw new SlidesEditError(`Invalid inline value for "${property}".`);
}

// 見出しやリストの中も、装飾の境目をまたいだ選択も扱う。数式・改行・段落の境界はまたがない。
// 一致が複数なら何番目かを必須にし、曖昧な選択が意図せず別の文にかからないようにする。
export function formatSlideSpans(doc: RichDoc, raw: unknown): RichDoc {
  if (raw == null) return doc;
  if (!Array.isArray(raw) || raw.length > 100) throw new SlidesEditError("spans must be an array of at most 100 entries.");
  let content = doc.content;
  for (const span of raw) {
    requireFields(span, ["text", "occurrence", "property", "value"], "span");
    const { text, occurrence, property, value } = span;
    if (typeof text !== "string" || !text || /[\r\n\u0000]/.test(text) || typeof property !== "string"
        || !(INLINE_STYLES as readonly string[]).includes(property) || typeof value !== "string"
        || (occurrence != null && (typeof occurrence !== "number" || !Number.isSafeInteger(occurrence) || occurrence < 1))) {
      throw new SlidesEditError("Each span needs literal text, a style property, a string value and optionally a 1-based occurrence.");
    }
    if (property === "align" && !["left", "center", "right", "justify", "none"].includes(value)) throw new SlidesEditError("Invalid paragraph alignment.");
    const mark = property === "align" ? null : inlineMark(property, value);
    let matches = 0;
    content = mapParagraphs(content, (p) => {
      const plain = (p.content ?? []).map((node) => node.type === "text" ? node.text : "\u0000").join("");
      let from = -1;
      for (let pos = plain.indexOf(text); pos >= 0; pos = plain.indexOf(text, pos + text.length)) {
        if (++matches === (occurrence ?? 1)) from = pos;
      }
      if (from < 0) return p;
      if (!mark) return { ...p, attrs: { align: value === "none" ? null : value } };
      const to = from + text.length;
      let offset = 0;
      const nodes: RichInline[] = [];
      for (const node of p.content ?? []) {
        const start = offset;
        offset += node.type === "text" ? node.text.length : 1;
        if (node.type !== "text" || offset <= from || start >= to) {
          nodes.push(node);
          continue;
        }
        const current = node.marks?.find((m) => m.type === mark.type);
        if (JSON.stringify(current) === JSON.stringify(mark.mark)) {
          nodes.push(node);
          continue;
        }
        if (start < from) nodes.push({ ...node, text: node.text.slice(0, from - start) });
        const marks = (node.marks ?? []).filter((m) => m.type !== mark.type);
        if (mark.mark) marks.push(mark.mark);
        nodes.push({ type: "text", text: node.text.slice(Math.max(0, from - start), to - start), ...(marks.length ? { marks } : {}) });
        if (offset > to) nodes.push({ ...node, text: node.text.slice(to - start) });
      }
      return { ...p, content: nodes };
    });
    if (matches < (occurrence ?? 1)) throw new SlidesEditError("Span text or occurrence was not found. Use literal text from one paragraph.");
    if (matches > 1 && occurrence == null) throw new SlidesEditError("Span text is ambiguous. Specify a 1-based occurrence.");
  }
  return { type: "doc", content };
}
