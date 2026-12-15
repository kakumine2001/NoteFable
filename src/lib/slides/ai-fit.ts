import { SLIDE_HEIGHT, type ColorRef, type DeckTheme, type Slide, type SlideElement, type TableElement, type TextElement } from "@/lib/slides/model";
import { isRichDocEmpty, richDocText, type RichBlock, type RichDoc } from "@/lib/slides/rich-text";
import { resolveColor, resolveTheme } from "@/lib/slides/themes";

// スライドの文字が枠に収まるか・ほかの文字と重ならないか・背景に対して読めるか（AI の編集エンジンの確かめ）。
// 文字の高さは概算（フォントを測らない）なので、収まる判定には少し余裕を持たせる。prisma・DOM には依存しない。

export function boxesOverlap(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

// テキスト枠の実際の幅・高さ・文字サイズに対して、RichDoc が溢れず収まるかを概算する。
function visualWidthUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code > 0x2e7f ? 1.85 : 1;
  }
  return units;
}

const DISPLAY_FRAC_CMDS = new Set(["dfrac", "cfrac", "dbinom"]);
const STACK_CMDS = new Set(["dfrac", "cfrac", "frac", "tfrac", "binom", "dbinom", "genfrac", "stackrel", "overset", "underset"]);
const INFIX_FRAC_CMDS = new Set(["over", "atop", "above"]);
const BIG_OP_CMDS = new Set(["sum", "int", "iint", "iiint", "oint", "prod", "coprod", "bigcup", "bigcap", "bigoplus", "bigotimes", "lim", "sup", "inf"]);

// 分数（\dfrac / \cfrac / \frac / \over 等）・大型演算子・複数行（\\）の入れ子から KaTeX 表示高さの倍率を概算する。
function estimateLatexHeightMultiplier(latex: string, displayMode: boolean): number {
  const src = latex.trim();
  if (!src) return displayMode ? 1.8 : 1.0;

  const parseSequence = (start: number, stopOnClose: boolean, depth: number, inDisplay: boolean): { em: number; next: number } => {
    if (depth > 32) return { em: 1.0, next: start };
    let i = start;
    let totalRowEm = 0;
    let rowMaxEm = 1.0;
    let infixNumEm: number | null = null;
    let infixWeight = inDisplay ? 1.0 : 0.72;

    const readArg = (pos: number, argDisplay: boolean): { em: number; next: number } => {
      let j = pos;
      while (j < src.length && /\s/.test(src[j])) j++;
      if (j >= src.length) return { em: 1.0, next: j };
      if (src[j] === "{") {
        return parseSequence(j + 1, true, depth + 1, argDisplay);
      }
      if (src[j] === "\\") {
        let k = j + 1;
        if (k < src.length && /[A-Za-z]/.test(src[k])) {
          while (k < src.length && /[A-Za-z]/.test(src[k])) k++;
        } else if (k < src.length) {
          k++;
        }
        return { em: 1.0, next: k };
      }
      return { em: 1.0, next: j + 1 };
    };

    const finalizeRow = () => {
      let em = rowMaxEm;
      if (infixNumEm !== null) {
        em = infixWeight * (infixNumEm + rowMaxEm + 0.15);
        infixNumEm = null;
      }
      totalRowEm += em;
      rowMaxEm = 1.0;
    };

    while (i < src.length) {
      const ch = src[i];
      if (stopOnClose && ch === "}") {
        finalizeRow();
        return { em: Math.max(1.0, totalRowEm), next: i + 1 };
      }
      if (ch === "{") {
        const inner = parseSequence(i + 1, true, depth + 1, inDisplay);
        rowMaxEm = Math.max(rowMaxEm, inner.em);
        i = inner.next;
        continue;
      }
      if (ch === "\\") {
        if (src[i + 1] === "\\") {
          finalizeRow();
          i += 2;
          continue;
        }
        let j = i + 1;
        if (j < src.length && /[A-Za-z]/.test(src[j])) {
          while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
          const cmd = src.slice(i + 1, j);
          if (INFIX_FRAC_CMDS.has(cmd)) {
            infixNumEm = rowMaxEm;
            infixWeight = inDisplay ? 1.0 : 0.72;
            rowMaxEm = 1.0;
            i = j;
            continue;
          }
          if (STACK_CMDS.has(cmd)) {
            const argDisplay = DISPLAY_FRAC_CMDS.has(cmd) ? true : cmd === "tfrac" ? false : inDisplay;
            let cursor = j;
            while (cursor < src.length && /\s/.test(src[cursor])) cursor++;
            if (cmd === "cfrac" && src[cursor] === "[") {
              const closeBracket = src.indexOf("]", cursor + 1);
              if (closeBracket >= 0) cursor = closeBracket + 1;
            } else if (cmd === "genfrac") {
              for (let g = 0; g < 4; g++) cursor = readArg(cursor, argDisplay).next;
            }
            const first = readArg(cursor, argDisplay);
            const second = readArg(first.next, argDisplay);
            const weight = (cmd === "stackrel" || cmd === "overset" || cmd === "underset")
              ? 0.75
              : (argDisplay ? 1.0 : 0.72);
            const stackedEm = weight * (first.em + second.em + 0.15);
            rowMaxEm = Math.max(rowMaxEm, stackedEm);
            i = second.next;
            continue;
          }
          if (BIG_OP_CMDS.has(cmd)) {
            rowMaxEm = Math.max(rowMaxEm, inDisplay ? 1.65 : 1.35);
          }
          i = j;
          continue;
        }
        i = Math.min(src.length, i + 2);
        continue;
      }
      i++;
    }
    finalizeRow();
    return { em: Math.max(1.0, totalRowEm), next: i };
  };

  const result = parseSequence(0, false, 0, displayMode).em;
  return displayMode ? Math.max(1.8, result) : Math.max(1.0, result);
}

export function measureRichDocHeight(doc: RichDoc, box: Pick<TextElement, "w" | "h" | "style">): { requiredHeight: number; innerHeight: number } {
  const innerHeight = Math.max(16, box.h - 24);
  if (isRichDocEmpty(doc)) {
    return { requiredHeight: 0, innerHeight };
  }
  const fontSize = Math.max(12, box.style.size || 40);
  const lineHeight = Math.max(1.0, box.style.lineHeight || 1.3);
  const innerWidth = Math.max(20, box.w - 32);
  const unitsPerLine = Math.max(1, innerWidth / (fontSize * 0.56));
  const linePx = fontSize * lineHeight;

  const measureBlocks = (blocks: readonly RichBlock[], indentUnits: number): number => {
    let heightPx = 0;
    for (const block of blocks) {
      if (block.type === "paragraph") {
        let paraFontSize = fontSize;
        for (const node of block.content ?? []) {
          if (node.type === "text") {
            for (const mark of node.marks ?? []) {
              if (mark.type === "size" && mark.attrs.size > paraFontSize) paraFontSize = mark.attrs.size;
            }
          }
        }
        let maxInlineMathPx = 0;
        for (const node of block.content ?? []) {
          if (node.type === "math_inline") {
            maxInlineMathPx = Math.max(maxInlineMathPx, paraFontSize * estimateLatexHeightMultiplier(node.attrs.latex, false));
          }
        }
        const paraUnitsPerLine = Math.max(1, innerWidth / (paraFontSize * 0.56));
        const paraLinePx = paraFontSize * lineHeight;
        const text = richDocText({ type: "doc", content: [block] });
        const lines = text.split("\n").reduce(
          (sum, seg) => sum + Math.max(1, Math.ceil(visualWidthUnits(seg) / Math.max(1, paraUnitsPerLine - indentUnits))),
          0,
        );
        heightPx += Math.max(0, lines - 1) * paraLinePx + Math.max(paraLinePx, maxInlineMathPx) + paraFontSize * 0.25;
      } else if (block.type === "bullet_list" || block.type === "ordered_list") {
        for (const item of block.content) {
          heightPx += measureBlocks(item.content, indentUnits + 2.5);
        }
      } else if (block.type === "code_block") {
        const text = (block.content ?? []).map((n) => n.text).join("");
        const lines = text.split("\n").reduce(
          (sum, seg) => sum + Math.max(1, Math.ceil(visualWidthUnits(seg) / Math.max(1, unitsPerLine - indentUnits - 2))),
          0,
        );
        heightPx += lines * linePx * 0.9 + fontSize * 0.6;
      } else if (block.type === "math_block") {
        const mathMult = estimateLatexHeightMultiplier(block.attrs.latex, true);
        heightPx += Math.max(linePx * 1.8, fontSize * mathMult + fontSize * 0.5);
      }
    }
    return heightPx;
  };

  return { requiredHeight: measureBlocks(doc.content, 0), innerHeight };
}

export function fitsInTextBox(doc: RichDoc, box: Pick<TextElement, "w" | "h" | "style">): boolean {
  const { requiredHeight, innerHeight } = measureRichDocHeight(doc, box);
  return requiredHeight <= innerHeight * 1.05;
}

export function fitsStrictlyInTextBox(doc: RichDoc, box: Pick<TextElement, "w" | "h" | "style">): boolean {
  const { requiredHeight, innerHeight } = measureRichDocHeight(doc, box);
  return requiredHeight <= innerHeight;
}


// ---- 収まり・重なり ----

type Box = { x: number; y: number; w: number; h: number };
// 枠より文字が高いとき「あふれ」とみなす割合（高さの概算の誤差で断らないための余裕）。
export const FIT_TOLERANCE = 1.05;

// 中身のある文字枠と表（重なりを調べる相手）。図形・線・画像は背景や飾りとして文字と重ねて使うので数えない。
export function isContentElement(el: SlideElement): el is TextElement | TableElement {
  if (el.type === "text") return !isRichDocEmpty(el.doc);
  return el.type === "table";
}

// 折り返さない短い文字だけの枠は、いちばん長い行の幅（文字の寄せに合わせた位置）まで横も縮める。
// 折り返す行・コード・数式のブロック・段落ごとに違う寄せがあるときは枠の幅のまま。
function contentSpan(el: TextElement): { x: number; w: number } {
  const full = { x: el.x, w: el.w };
  const fontSize = Math.max(12, el.style.size || 40);
  const innerWidth = Math.max(20, el.w - 32);
  let widest = 0;
  let align: string | null | undefined;
  const visit = (blocks: readonly RichBlock[], indentUnits: number): boolean => {
    for (const block of blocks) {
      if (block.type === "paragraph") {
        const blockAlign = block.attrs?.align ?? null;
        if (align === undefined) align = blockAlign;
        else if (align !== blockAlign) return false;
        let size = fontSize;
        for (const node of block.content ?? []) {
          if (node.type !== "text") continue;
          for (const mark of node.marks ?? []) {
            if (mark.type === "size" && mark.attrs.size > size) size = mark.attrs.size;
          }
        }
        for (const seg of richDocText({ type: "doc", content: [block] }).split("\n")) {
          const px = (visualWidthUnits(seg) + indentUnits) * size * 0.56;
          if (px > innerWidth) return false;
          widest = Math.max(widest, px);
        }
      } else if (block.type === "bullet_list" || block.type === "ordered_list") {
        for (const item of block.content) {
          if (!visit(item.content, indentUnits + 2.5)) return false;
        }
      } else {
        return false;
      }
    }
    return true;
  };
  if (!visit(el.doc.content, 0)) return full;
  const w = Math.min(el.w, Math.ceil(widest) + 32);
  const effectiveAlign = align ?? el.style.align;
  const x = effectiveAlign === "center" ? el.x + (el.w - w) / 2 : effectiveAlign === "right" ? el.x + el.w - w : el.x;
  return { x, w };
}

// 文字が実際に占める範囲。枠の上下の寄せ（valign）と測った中身の高さ、短い行なら横幅でも縮める（大きな枠の中の 1 行が、隣の要素と重なったことにしない）。
export function contentBox(el: TextElement | TableElement): Box {
  if (el.type === "table") return { x: el.x, y: el.y, w: el.w, h: el.h };
  const contentH = measureRichDocHeight(el.doc, el).requiredHeight + 24;
  const y = el.style.valign === "bottom" ? el.y + el.h - contentH : el.style.valign === "middle" ? el.y + (el.h - contentH) / 2 : el.y;
  return { y, h: contentH, ...contentSpan(el) };
}

export type SlideFitProblem =
  | { kind: "overflow"; id: string; role?: string; need: number; have: number }
  | { kind: "overlap"; a: { id: string; role?: string }; b: { id: string; role?: string } };

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// before から変わった（または新しい）文字枠のうち、あふれて困るもの：スライドの外へ出て切れる文字と、塗りのある枠からはみ出す文字。
// 枠の下の空いた所へ少しはみ出すだけの文字は見えるので数えない（重なりは overlapProblems が見る）。
// 変わっていない要素の元からのあふれは数えない（取り込んだスライドを編集できなくしない）。
export function overflowProblems(before: Slide | null, after: Slide): SlideFitProblem[] {
  const prior = new Map((before?.elements ?? []).map((el) => [el.id, el]));
  const problems: SlideFitProblem[] = [];
  for (const el of after.elements) {
    if (el.type !== "text") continue;
    const old = prior.get(el.id);
    if (old?.type === "text" && old.x === el.x && old.y === el.y && old.w === el.w && old.h === el.h && sameJson(old.style, el.style) && sameJson(old.doc, el.doc)) continue;
    const overflow = textOverflow(el);
    if (overflow) problems.push({ kind: "overflow", id: el.id, role: el.role, need: overflow.need, have: overflow.have });
  }
  return problems;
}

// 見えて困るあふれ：スライドの端で切れる文字と、塗りのある枠からはみ出す文字（read_note でも知らせる）。
// 枠の下の空いた所へ少しはみ出すだけの文字は見えるので数えない。
export function textOverflow(el: TextElement): { need: number; have: number; cut: boolean } | null {
  if (isRichDocEmpty(el.doc)) return null;
  const { requiredHeight, innerHeight } = measureRichDocHeight(el.doc, el);
  const box = contentBox(el);
  const cut = box.y < -2 || box.y + box.h > SLIDE_HEIGHT + 2;
  const spills = !el.autoHeight && requiredHeight > innerHeight * FIT_TOLERANCE;
  if (!cut && !(spills && el.fill)) return null;
  const have = el.autoHeight ? Math.max(0, Math.floor(SLIDE_HEIGHT - el.y - 24)) : Math.floor(innerHeight);
  return { need: Math.ceil(requiredHeight), have, cut };
}

// after で重なる中身のある要素の組のうち、before では重なっていなかった組（新しい要素はいつも数える）。
// 取り込んだスライドで元から重ねてある文字は、その要素を動かさない限り問題にしない。
export function overlapProblems(before: Slide | null, after: Slide): SlideFitProblem[] {
  const items = after.elements.filter(isContentElement);
  const priorBoxes = new Map((before?.elements ?? []).filter(isContentElement).map((el) => [el.id, contentBox(el)]));
  const problems: SlideFitProblem[] = [];
  const boxes = items.map((el) => contentBox(el));
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      if (!boxesOverlap(boxes[i], boxes[j])) continue;
      const a = priorBoxes.get(items[i].id);
      const b = priorBoxes.get(items[j].id);
      if (a && b && boxesOverlap(a, b)) continue;
      problems.push({ kind: "overlap", a: { id: items[i].id, role: items[i].role }, b: { id: items[j].id, role: items[j].role } });
    }
  }
  return problems;
}

export function slideFitProblems(before: Slide | null, after: Slide): SlideFitProblem[] {
  return [...overflowProblems(before, after), ...overlapProblems(before, after)];
}

const describeElement = (el: { id: string; role?: string }) => (el.role ? `the ${el.role} (${el.id})` : `text box ${el.id}`);

// モデルに返す短い説明（例：「the body (abc) needs 570px but its box has 536px」）。
export function describeFitProblems(problems: readonly SlideFitProblem[], limit = 3): string {
  const parts = problems.slice(0, limit).map((problem) => (problem.kind === "overflow"
    ? `${describeElement(problem)} needs ${problem.need}px but its box has ${problem.have}px, so text would be cut off or spill out of its box`
    : `${describeElement(problem.a)} would overlap ${describeElement(problem.b)}`));
  if (problems.length > limit) parts.push(`${problems.length - limit} more`);
  return parts.join("; ");
}

// 版式の置き場所に移した文字が収まらないときは、置き場所の文字サイズを床（元の 7 割、24px）まで下げてみる。
// 変わっていない要素と、自分で置いた（役目の無い）文字は触らない。
export function shrinkPlacedText(before: Slide | null, after: Slide): Slide {
  const prior = new Map((before?.elements ?? []).map((el) => [el.id, el]));
  let changed = false;
  const elements = after.elements.map((el) => {
    if (el.type !== "text" || !el.role || el.autoHeight || isRichDocEmpty(el.doc)) return el;
    const old = prior.get(el.id);
    if (old?.type === "text" && old.w === el.w && old.h === el.h && sameJson(old.style, el.style)) return el;
    if (fitsInTextBox(el.doc, el)) return el;
    const floor = Math.max(24, Math.round(el.style.size * 0.7));
    let size = el.style.size;
    while (size > floor) {
      size = Math.max(floor, Math.round(size * 0.92));
      if (fitsInTextBox(el.doc, { ...el, style: { ...el.style, size } })) break;
    }
    if (!fitsInTextBox(el.doc, { ...el, style: { ...el.style, size } })) return el;
    changed = true;
    return { ...el, style: { ...el.style, size } };
  });
  return changed ? { ...after, elements } : after;
}

// ---- 色（暗い背景のスライドで、作り直した文字が読めなくならないように） ----

const HEX_COLOR = /^#[0-9a-f]{6}$/i;
export const isHexColor = (value: unknown): value is `#${string}` => typeof value === "string" && HEX_COLOR.test(value);

function channel(value: number) {
  const c = value / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

// WCAG の相対輝度とコントラスト比。
export function relativeLuminance(hex: string): number {
  const n = Number.parseInt(hex.slice(1), 16);
  return 0.2126 * channel((n >> 16) & 255) + 0.7152 * channel((n >> 8) & 255) + 0.0722 * channel(n & 255);
}

export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// 大きな文字（スライドの文字はほぼ全部）の読みやすさの下限（WCAG AA の大きな文字）。
export const MIN_TEXT_CONTRAST = 3;

export function slideBackgroundHex(slide: Pick<Slide, "background">, theme: DeckTheme): string {
  return resolveColor(slide.background ?? "background", resolveTheme(theme), "background");
}

// A fixed slide background or shape fill does not follow a theme switch.
// Re-evaluate only the default foreground tokens that lose contrast during
// this switch. Preserve pinned colors, accents and inline marks.
export function adaptFixedBackgrounds(slide: Slide, before: DeckTheme, after: DeckTheme): Slide {
  const prev = resolveTheme(before), next = resolveTheme(after);
  const keepIds = new Set<string>();
  for (const el of slide.elements) {
    if (el.type !== "text" && el.type !== "shape" && el.type !== "table") continue;
    const bg = (el.type !== "table" && el.fill) || slide.background;
    const color = el.style.color;
    if (!isHexColor(bg) || !["text", "heading", "background"].includes(color) ||
        contrastRatio(resolveColor(color, prev), bg) < MIN_TEXT_CONTRAST ||
        contrastRatio(resolveColor(color, next), bg) >= MIN_TEXT_CONTRAST) {
      keepIds.add(el.id);
    }
  }
  return adoptSlideColors(slide, slide, after, { keepIds, backgroundChange: true });
}

// 元のスライドで使っている固定の文字色のうち、背景の上で読めるもの（同じ役目のものを先に、次に多く使われている順）。
function readablePinnedColors(source: Slide, against: string, role: string | undefined): string[] {
  const counts = new Map<string, number>();
  for (const el of source.elements) {
    if (el.type !== "text" || isRichDocEmpty(el.doc) || !isHexColor(el.style.color)) continue;
    if (contrastRatio(el.style.color, against) < MIN_TEXT_CONTRAST) continue;
    const weight = (el.role && el.role === role ? 1000 : 0) + richDocText(el.doc).length;
    counts.set(el.style.color, (counts.get(el.style.color) ?? 0) + weight);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([color]) => color);
}

function readableColor(source: Slide, against: string, role: string | undefined): ColorRef {
  return (readablePinnedColors(source, against, role)[0] ?? (relativeLuminance(against) < 0.18 ? "#ffffff" : "#111111")) as ColorRef;
}

// 作り直した・新しく置いた要素（keepIds に無いもの）に、元のスライドの実際の色を引き継ぐ。
// 1) 同じ役目の要素（本文は bodySource）が固定の文字色なら、その色と書体を使う。
// 2) それでも背景（または枠の塗り）の上で読めない主題の色なら、元のスライドの読める固定色、無ければ白か濃い灰色にする。
// スライドに固定の背景も固定の文字色も無い（主題どおりの）ときは何もしない。
export function adoptSlideColors(
  source: Slide,
  target: Slide,
  theme: DeckTheme,
  options: { keepIds?: ReadonlySet<string>; bodySource?: TextElement | null; explicit?: ReadonlySet<string>; backgroundChange?: boolean } = {},
): Slide {
  const pinnedText = source.elements.some((el) => el.type === "text" && isHexColor(el.style.color));
  if (!target.background && !source.background && !pinnedText && !options.explicit && !options.backgroundChange) return target;
  const resolved = resolveTheme(theme);
  const background = slideBackgroundHex(options.backgroundChange ? target : { background: target.background ?? source.background }, theme);
  const contrasting = (against: string, role: string | undefined) => {
    // Keep automatic foregrounds adaptive even on the first insertion.
    // A literal chosen here would look like a user-pinned color next time.
    for (const token of ["heading", "text", "background"] as const) {
      if (contrastRatio(resolved.palette[token], against) >= MIN_TEXT_CONTRAST) return token;
    }
    return readableColor(source, against, role);
  };
  const roleSource = (role: string | undefined): TextElement | undefined => {
    if (role === "body" && options.bodySource) return options.bodySource;
    if (!role) return undefined;
    return source.elements.find((el): el is TextElement => el.type === "text" && el.role === role && !isRichDocEmpty(el.doc));
  };
  let changed = false;
  const elements = target.elements.map((el) => {
    if (options.keepIds?.has(el.id)) return el;
    if (el.type === "text" || (el.type === "shape" && !isRichDocEmpty(el.doc))) {
      if (options.explicit?.has("color") || (options.backgroundChange && isHexColor(el.style.color))) return el;
      const from = roleSource(el.role);
      let style = el.style;
      if (!options.backgroundChange && !options.explicit && from && isHexColor(from.style.color)) style = { ...style, color: from.style.color, font: from.style.font };
      const against = el.fill ? resolveColor(el.fill, resolved, "surface") : background;
      if (contrastRatio(resolveColor(style.color, resolved, "text"), against) < MIN_TEXT_CONTRAST) {
        style = { ...style, color: contrasting(against, el.role) };
      }
      if (style === el.style) return el;
      changed = true;
      return { ...el, style };
    }
    if (el.type === "table") {
      const keep = (field: "color" | "border" | "headerFill") => options.explicit?.has(field) || (options.backgroundChange && isHexColor(el.style[field]));
      const readable = (color: ColorRef) => contrastRatio(resolveColor(color, resolved, "text"), background) >= MIN_TEXT_CONTRAST;
      const color = keep("color") || readable(el.style.color) ? el.style.color : contrasting(background, "body");
      const border = keep("border") || readable(el.style.border) || color === el.style.color ? el.style.border : color;
      // A copied hex background would appear to be manually pinned on the
      // next change. Keep automatic headers adaptive like the body text.
      const readableHeader = (fill: ColorRef) =>
        contrastRatio(resolveColor(color, resolved, "text"), resolveColor(fill, resolved, "surface")) >= MIN_TEXT_CONTRAST;
      const headerFill = keep("headerFill") || readableHeader(el.style.headerFill)
        ? el.style.headerFill : (["surface", "background", "heading", "text"] as const).find(readableHeader) ?? "background";
      if (color === el.style.color && headerFill === el.style.headerFill && border === el.style.border) return el;
      changed = true;
      return { ...el, style: { ...el.style, color, border, headerFill } };
    }
    return el;
  });
  return changed ? { ...target, elements } : target;
}

// 続きのスライド・分けた 2 枚目など、元のスライドから作った新しいスライドに背景を写して、色をそろえる。
export function inheritSlideLook(source: Slide, target: Slide, theme: DeckTheme, bodySource?: TextElement | null): Slide {
  const withBackground = source.background !== undefined && source.background !== null && target.background === undefined
    ? { ...target, background: source.background }
    : target;
  return adoptSlideColors(source, withBackground, theme, { bodySource });
}
