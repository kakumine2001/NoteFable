import {
  SLIDE_HEIGHT,
  SLIDE_WIDTH,
  normalizeDeck,
  type FontRole,
  type ImageElement,
  type LineCap,
  type LineElement,
  type ShapeElement,
  type SlideElement,
  type TableElement,
  type TextElement,
  type TextStyle,
  type WhiteboardElement,
} from "@/lib/slides/model";
import { isRichDocEmpty, type RichBlock, type RichDoc, type RichInline } from "@/lib/slides/rich-text";
import { shapePath } from "@/lib/slides/shapes";
import { resolveColor, resolveTheme, type ResolvedTheme } from "@/lib/slides/themes";
import {
  FONT_MONO,
  FONT_SANS,
  FONT_SERIF,
  MAX_SVG_NODES,
  cleanXmlText,
  createIdGen,
  createSvgBudget,
  escapeXml,
  fmt,
  formatMathDisplay,
  hexLuminance,
  parseSafeColor,
  renderPlaceholderCardSvg,
  renderWrappedLineSvg,
  sanitizeOpaqueColor,
  wrapStyledRuns,
  type StyledRun,
  type SvgBudget,
  type WrappedLine,
} from "@/lib/page-ai/visual-preview-svg";
import type { AssetLookup, RenderedSvg } from "./visual-preview-svg";

// Server-side slides visual preview renderer.
// Uses NoteFable's persisted slide deck model, themes, and exact PPTX-aligned shape paths.

const SLIDE_PREVIEW_WIDTH = 1440;
const SLIDE_PREVIEW_HEIGHT = 810;
// Matches TEXT_INSET in src/components/slides/slide-render.tsx (0.1" / 0.05" PPTX default margins).
const TEXT_INSET_X = 14.4;
const TEXT_INSET_Y = 7.2;

const DASH_PATTERN: Record<string, readonly number[] | undefined> = {
  solid: undefined,
  dash: [4, 2],
  dot: [1, 1.6],
};

function slideFontFamily(role: FontRole, theme: ResolvedTheme): string {
  if (role === "mono") return FONT_MONO;
  const css = theme.fonts[role].css.toLowerCase();
  if (css.includes("monospace")) return FONT_MONO;
  if (css.includes("serif") && !css.includes("sans-serif")) return FONT_SERIF;
  return FONT_SANS;
}

function docHasMath(doc: RichDoc): boolean {
  const walk = (blocks: readonly RichBlock[]): boolean => blocks.some((block) =>
    block.type === "math_block"
    || (block.type === "paragraph" && (block.content ?? []).some((node) => node.type === "math_inline"))
    || ((block.type === "bullet_list" || block.type === "ordered_list") && block.content.some((item) => walk(item.content))),
  );
  return walk(doc.content);
}

function isHiddenInSlidePreview(element: SlideElement): boolean {
  if (!element.role) return false;
  if (element.type === "text") return isRichDocEmpty(element.doc) && !docHasMath(element.doc) && !element.fill;
  if (element.type === "image") return !element.src && !element.pendingImagePrompt;
  if (element.type === "whiteboard") return !element.src;
  return false;
}

function dashAttr(dash: string, strokeWidth: number): string {
  const pattern = DASH_PATTERN[dash];
  if (!pattern) return "";
  const scale = Math.max(1, strokeWidth);
  return ` stroke-dasharray="${pattern.map((v) => fmt(v * scale)).join(" ")}"`;
}

function inlineToStyledRuns(
  nodes: readonly RichInline[] | undefined,
  style: TextStyle,
  theme: ResolvedTheme,
  baseFontFamily: string,
  baseColor: string,
): StyledRun[] {
  if (!nodes?.length) return [];
  const runs: StyledRun[] = [];
  const isDark = theme.mode === "dark";
  const codeBg = isDark ? "#2d3340" : "#eef0f4";
  const accentColor = sanitizeOpaqueColor(theme.palette.accent, "#2563eb");

  for (const node of nodes) {
    if (node.type === "hard_break") {
      runs.push({ text: "\n", fontSize: style.size, fontFamily: baseFontFamily, color: baseColor });
      continue;
    }
    if (node.type === "math_inline") {
      const display = formatMathDisplay(node.attrs.latex, 200);
      if (display) {
        runs.push({
          text: display,
          fontSize: style.size,
          fontFamily: FONT_SERIF,
          color: baseColor,
          italic: true,
        });
      }
      continue;
    }
    if (!node.text) continue;
    let fontSize = style.size;
    let fontFamily = baseFontFamily;
    let color = baseColor;
    let backgroundColor: string | undefined;
    let bold = style.bold;
    let italic = style.italic;
    let underline = false;
    let strike = false;
    let code = false;

    for (const mark of node.marks ?? []) {
      if (mark.type === "strong") bold = true;
      else if (mark.type === "em") italic = true;
      else if (mark.type === "underline") underline = true;
      else if (mark.type === "strike") strike = true;
      else if (mark.type === "code") {
        code = true;
        fontFamily = FONT_MONO;
        backgroundColor = codeBg;
      } else if (mark.type === "link") {
        underline = true;
        if (!node.marks?.some(mark => mark.type === "color")) color = accentColor;
      } else if (mark.type === "color") {
        color = sanitizeOpaqueColor(resolveColor(mark.attrs.color, theme), baseColor);
      } else if (mark.type === "size") {
        fontSize = mark.attrs.size;
      }
    }

    if (code) fontSize = Math.max(10, Math.round(fontSize * 0.88));
    runs.push({ text: node.text, fontSize, fontFamily, color, backgroundColor, bold, italic, underline, strike, code });
  }
  return runs;
}

type LaidOutItem =
  | { kind: "line"; line: WrappedLine; x: number; y: number; width: number; align: TextStyle["align"]; marker?: string; markerX?: number; markerSize?: number }
  | { kind: "code"; x: number; y: number; width: number; height: number; language: string; lines: string[]; fontSize: number }
  | { kind: "math"; x: number; y: number; width: number; height: number; text: string; fontSize: number };

const BULLETS = ["•", "◦", "▪"];

function layoutRichDoc(
  doc: RichDoc,
  boxW: number,
  boxH: number,
  style: TextStyle,
  theme: ResolvedTheme,
): { items: LaidOutItem[]; totalHeight: number } {
  const innerW = Math.max(20, boxW - TEXT_INSET_X * 2);
  const baseFontFamily = slideFontFamily(style.font, theme);
  const baseColor = sanitizeOpaqueColor(resolveColor(style.color, theme), theme.palette.text);
  const items: LaidOutItem[] = [];
  let cursorY = 0;

  const walk = (blocks: readonly RichBlock[], listDepth: number, firstBullet?: { marker: string }) => {
    let pendingMarker = firstBullet;
    for (let idx = 0; idx < blocks.length; idx++) {
      if (items.length >= 160) break;
      const block = blocks[idx];
      const indent = listDepth * Math.max(24, style.size * 0.9);
      const availW = Math.max(20, innerW - indent);

      if (block.type === "paragraph") {
        const align = (block.attrs?.align as TextStyle["align"] | null) ?? style.align;
        const runs = inlineToStyledRuns(block.content, style, theme, baseFontFamily, baseColor);
        const wrapped = runs.length
          ? wrapStyledRuns(runs, availW, style.size, 60)
          : [{ runs: [], width: 0, maxFontSize: style.size }];

        for (let lineIdx = 0; lineIdx < wrapped.length; lineIdx++) {
          const line = wrapped[lineIdx];
          const lineH = line.maxFontSize * style.lineHeight;
          const baselineY = cursorY + line.maxFontSize * 0.88;
          const marker = lineIdx === 0 && pendingMarker ? pendingMarker.marker : undefined;
          items.push({
            kind: "line",
            line,
            x: TEXT_INSET_X + indent,
            y: baselineY,
            width: availW,
            align,
            ...(marker ? { marker, markerX: TEXT_INSET_X + Math.max(0, indent - Math.max(22, style.size * 0.72)), markerSize: style.size } : {}),
          });
          cursorY += lineH;
          if (lineIdx === 0) pendingMarker = undefined;
        }
        cursorY += style.size * 0.22;
      } else if (block.type === "bullet_list" || block.type === "ordered_list") {
        const startOrder = block.type === "ordered_list" ? (block.attrs?.order ?? 1) : 1;
        for (let itemIdx = 0; itemIdx < block.content.length; itemIdx++) {
          if (items.length >= 160) break;
          const marker = block.type === "bullet_list"
            ? BULLETS[listDepth % BULLETS.length]
            : `${startOrder + itemIdx}.`;
          walk(block.content[itemIdx].content, listDepth + 1, { marker });
        }
      } else if (block.type === "code_block") {
        const codeFontSize = Math.max(14, Math.round(style.size * 0.78));
        const codeLineH = codeFontSize * 1.35;
        const rawCode = (block.content?.[0]?.text ?? "").replace(/\r\n?/g, "\n");
        const rawLines = rawCode.split("\n").slice(0, 40);
        const padY = 12;
        const lang = block.attrs?.language ?? "";
        const langHeader = lang ? Math.max(22, Math.round(codeFontSize * 0.72) + 10) : 0;
        const height = rawLines.length * codeLineH + padY * 2 + langHeader;
        items.push({
          kind: "code",
          x: TEXT_INSET_X + indent,
          y: cursorY,
          width: availW,
          height,
          language: lang,
          lines: rawLines,
          fontSize: codeFontSize,
        });
        cursorY += height + style.size * 0.25;
        pendingMarker = undefined;
      } else if (block.type === "math_block") {
        const text = formatMathDisplay(block.attrs.latex, 240);
        const fontSize = Math.max(18, Math.round(style.size * 1.05));
        const height = fontSize * 1.8;
        items.push({
          kind: "math",
          x: TEXT_INSET_X + indent,
          y: cursorY,
          width: availW,
          height,
          text: text || " ",
          fontSize,
        });
        cursorY += height + style.size * 0.25;
        pendingMarker = undefined;
      }
    }
  };

  walk(doc.content, 0);
  const totalHeight = Math.max(0, cursorY - style.size * 0.22);
  void boxH;
  return { items, totalHeight };
}

function renderRichDocSvg(
  doc: RichDoc,
  boxW: number,
  boxH: number,
  style: TextStyle,
  theme: ResolvedTheme,
  budget: SvgBudget,
): string {
  const { items, totalHeight } = layoutRichDoc(doc, boxW, boxH, style, theme);
  if (!items.length) return "";
  const innerH = Math.max(0, boxH - TEXT_INSET_Y * 2);
  const yOffset = style.valign === "middle"
    ? TEXT_INSET_Y + (innerH - totalHeight) / 2
    : style.valign === "bottom"
      ? TEXT_INSET_Y + innerH - totalHeight
      : TEXT_INSET_Y;

  const baseFontFamily = slideFontFamily(style.font, theme);
  const baseColor = sanitizeOpaqueColor(resolveColor(style.color, theme), theme.palette.text);
  const isDark = theme.mode === "dark";
  const codeBg = isDark ? "#1e2430" : "#f1f5f9";
  const codeBorder = isDark ? "#334155" : "#cbd5e1";
  const mutedColor = sanitizeOpaqueColor(theme.palette.muted, "#64748b");

  const parts: string[] = [];
  for (const item of items) {
    if (!budget.take()) break;
    if (item.kind === "line") {
      const baselineY = item.y + yOffset;
      if (item.marker && item.markerX !== undefined && item.markerSize !== undefined) {
        parts.push(
          `<text x="${fmt(item.markerX)}" y="${fmt(baselineY)}" font-family="${baseFontFamily}" font-size="${fmt(item.markerSize)}" fill="${baseColor}">${escapeXml(item.marker)}</text>`,
        );
      }
      const lineSvg = renderWrappedLineSvg(
        item.line,
        item.x,
        baselineY,
        item.width,
        item.align,
        baseFontFamily,
        style.size,
        baseColor,
        style.bold,
        style.italic,
      );
      if (lineSvg) parts.push(lineSvg);
    } else if (item.kind === "code") {
      const topY = item.y + yOffset;
      const lineH = item.fontSize * 1.35;
      parts.push(
        `<rect x="${fmt(item.x)}" y="${fmt(topY)}" width="${fmt(item.width)}" height="${fmt(item.height)}" rx="8" fill="${codeBg}" stroke="${codeBorder}" stroke-width="1.5"/>`,
      );
      const langSize = item.language ? Math.max(16, Math.round(item.fontSize * 0.72)) : 0;
      if (item.language) {
        parts.push(
          `<text x="${fmt(item.x + item.width - 14)}" y="${fmt(topY + langSize + 6)}" font-family="${FONT_SANS}" font-size="${langSize}" fill="${mutedColor}" text-anchor="end">${escapeXml(cleanXmlText(item.language, 40))}</text>`,
        );
      }
      const codeStartY = topY + 12 + (langSize ? Math.max(22, langSize + 10) : 0) + item.fontSize * 0.9;
      for (let i = 0; i < item.lines.length; i++) {
        if (!budget.take()) break;
        const text = item.lines[i];
        if (!text) continue;
        parts.push(
          `<text x="${fmt(item.x + 16)}" y="${fmt(codeStartY + i * lineH)}" font-family="${FONT_MONO}" font-size="${fmt(item.fontSize)}" fill="${baseColor}" xml:space="preserve">${escapeXml(text, 200)}</text>`,
        );
      }
    } else if (item.kind === "math") {
      const topY = item.y + yOffset;
      parts.push(
        `<text x="${fmt(item.x + item.width / 2)}" y="${fmt(topY + item.height * 0.62)}" font-family="${FONT_SERIF}" font-size="${fmt(item.fontSize)}" font-style="italic" fill="${baseColor}" text-anchor="middle">${escapeXml(item.text)}</text>`,
      );
    }
  }
  return parts.join("");
}

function renderTextElement(el: TextElement, theme: ResolvedTheme, budget: SvgBudget): string {
  const parts: string[] = [];
  if (el.fill) {
    const fill = parseSafeColor(resolveColor(el.fill, theme), "none");
    if (fill.color !== "none") {
      parts.push(`<rect x="0" y="0" width="${fmt(el.w)}" height="${fmt(el.h)}" fill="${fill.color}"/>`);
    }
  }
  if (!isRichDocEmpty(el.doc) || docHasMath(el.doc)) {
    parts.push(renderRichDocSvg(el.doc, el.w, el.h, el.style, theme, budget));
  }
  return parts.join("");
}

function renderShapeElement(el: ShapeElement, theme: ResolvedTheme, budget: SvgBudget): string {
  if (el.w <= 0 && el.h <= 0) return "";
  const fill = el.fill ? parseSafeColor(resolveColor(el.fill, theme), "none").color : "none";
  const stroke = el.stroke && el.strokeWidth > 0 ? parseSafeColor(resolveColor(el.stroke, theme), "none").color : "none";
  const d = shapePath(el.shape, Math.max(0.01, el.w), Math.max(0.01, el.h));
  const dash = stroke !== "none" ? dashAttr(el.dash, el.strokeWidth) : "";
  const parts = [
    `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${fmt(el.strokeWidth)}" stroke-linejoin="round"${dash}/>`,
  ];
  if (!isRichDocEmpty(el.doc) || docHasMath(el.doc)) {
    parts.push(renderRichDocSvg(el.doc, el.w, el.h, el.style, theme, budget));
  }
  return parts.join("");
}

function renderLineMarker(id: string, cap: LineCap, color: string): string {
  if (cap === "none") return "";
  const shape = cap === "oval"
    ? `<circle cx="5" cy="5" r="3.5" fill="${color}"/>`
    : cap === "triangle"
      ? `<path d="M0,0 L10,5 L0,10 Z" fill="${color}"/>`
      : `<path d="M0,0 L10,5 L0,10" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`;
  const refX = cap === "oval" ? 5 : 9;
  return `<marker id="${id}" viewBox="0 0 10 10" refX="${refX}" refY="5" markerWidth="4" markerHeight="4" orient="auto-start-reverse" markerUnits="strokeWidth">${shape}</marker>`;
}

function renderLineElement(el: LineElement, theme: ResolvedTheme, defs: string[], nextId: () => string): string {
  const color = sanitizeOpaqueColor(resolveColor(el.stroke, theme), theme.palette.text);
  const x1 = el.flipH ? el.w : 0;
  const x2 = el.flipH ? 0 : el.w;
  const y1 = el.flipV ? el.h : 0;
  const y2 = el.flipV ? 0 : el.h;
  const dash = dashAttr(el.dash, el.strokeWidth);
  const lineCap = el.dash === "dot" ? "round" : "butt";

  let startAttr = "";
  let endAttr = "";
  if (el.start !== "none") {
    const id = nextId();
    defs.push(renderLineMarker(id, el.start, color));
    startAttr = ` marker-start="url(#${id})"`;
  }
  if (el.end !== "none") {
    const id = nextId();
    defs.push(renderLineMarker(id, el.end, color));
    endAttr = ` marker-end="url(#${id})"`;
  }

  return `<line x1="${fmt(x1)}" y1="${fmt(y1)}" x2="${fmt(x2)}" y2="${fmt(y2)}" stroke="${color}" stroke-width="${fmt(el.strokeWidth)}" stroke-linecap="${lineCap}"${dash}${startAttr}${endAttr}/>`;
}

function renderTableElement(
  el: TableElement,
  theme: ResolvedTheme,
  defs: string[],
  nextId: () => string,
  budget: SvgBudget,
): string {
  if (!el.rows.length || !el.cols.length || el.w <= 1 || el.h <= 1) return "";
  const totalCols = el.cols.reduce((sum, c) => sum + c, 0) || 1;
  const colWidths = el.cols.map((c) => (c / totalCols) * el.w);
  const colXs: number[] = [];
  let accX = 0;
  for (const cw of colWidths) {
    colXs.push(accX);
    accX += cw;
  }

  const fontFamily = slideFontFamily(el.style.font, theme);
  const fontSize = el.style.size;
  const textColor = sanitizeOpaqueColor(resolveColor(el.style.color, theme), theme.palette.text);
  const borderColor = sanitizeOpaqueColor(resolveColor(el.style.border, theme), theme.palette.line);
  const headerFill = sanitizeOpaqueColor(resolveColor(el.style.headerFill, theme), theme.palette.surface);
  const cellPadX = Math.max(8, Math.min(18, fontSize * 0.45));
  const cellPadY = Math.max(6, Math.min(14, fontSize * 0.35));
  const lineH = fontSize * 1.28;

  // Wrap every cell first to estimate row heights while honoring el.h as minimum table height.
  const wrappedGrid: WrappedLine[][][] = [];
  const naturalRowHeights: number[] = [];
  for (let r = 0; r < el.rows.length; r++) {
    const row = el.rows[r];
    const rowLines: WrappedLine[][] = [];
    let maxH = fontSize * 1.4 + cellPadY * 2;
    const isHeader = el.header && r === 0;
    for (let c = 0; c < colWidths.length; c++) {
      const cellText = row.cells[c]?.text ?? "";
      const innerW = Math.max(16, colWidths[c] - cellPadX * 2);
      const lines = cellText
        ? wrapStyledRuns([{ text: cellText, fontSize, fontFamily, color: textColor, bold: isHeader }], innerW, fontSize, 12)
        : [];
      rowLines.push(lines);
      const neededH = Math.max(1, lines.length) * lineH + cellPadY * 2;
      if (neededH > maxH) maxH = neededH;
    }
    wrappedGrid.push(rowLines);
    naturalRowHeights.push(maxH);
  }

  const equalRowH = el.h / el.rows.length;
  const rowHeights = naturalRowHeights.map((nh) => Math.max(equalRowH, nh));
  // Keep table inside its persisted height proportionally if natural heights only slightly exceed el.h,
  // or allow natural sizing when content genuinely wraps beyond el.h (matching browser HTML <table>).
  const totalNaturalH = rowHeights.reduce((sum, h) => sum + h, 0);
  const finalRowHeights = totalNaturalH <= el.h * 1.02
    ? rowHeights.map(() => equalRowH)
    : rowHeights;

  const parts: string[] = [];
  let rowY = 0;
  for (let r = 0; r < el.rows.length; r++) {
    if (!budget.take()) break;
    const rh = finalRowHeights[r];
    const isHeader = el.header && r === 0;
    for (let c = 0; c < colWidths.length; c++) {
      if (!budget.take()) break;
      const cx = colXs[c];
      const cw = colWidths[c];
      parts.push(
        `<rect x="${fmt(cx)}" y="${fmt(rowY)}" width="${fmt(cw)}" height="${fmt(rh)}" fill="${isHeader ? headerFill : "none"}" stroke="${borderColor}" stroke-width="1.5"/>`,
      );
      const lines = wrappedGrid[r][c];
      if (!lines.length) continue;
      const clipId = nextId();
      defs.push(`<clipPath id="${clipId}"><rect x="${fmt(cx + 2)}" y="${fmt(rowY + 2)}" width="${fmt(Math.max(1, cw - 4))}" height="${fmt(Math.max(1, rh - 4))}"/></clipPath>`);
      const textBlockH = lines.length * lineH;
      const startY = rowY + Math.max(cellPadY, (rh - textBlockH) / 2) + fontSize * 0.85;
      const cellTextSvg = lines.map((line, lineIdx) =>
        renderWrappedLineSvg(line, cx + cellPadX, startY + lineIdx * lineH, Math.max(12, cw - cellPadX * 2), "left", fontFamily, fontSize, textColor, isHeader, false),
      ).join("");
      parts.push(`<g clip-path="url(#${clipId})">${cellTextSvg}</g>`);
    }
    rowY += rh;
  }

  return parts.join("");
}

function renderMediaElement(el: ImageElement | WhiteboardElement, theme: ResolvedTheme): string {
  const isDark = theme.mode === "dark";
  const bg = sanitizeOpaqueColor(theme.palette.surface, isDark ? "#1f2430" : "#f3f4f6");
  const border = sanitizeOpaqueColor(theme.palette.line, isDark ? "#3b4252" : "#cbd5e1");
  const textColor = sanitizeOpaqueColor(theme.palette.text, isDark ? "#e5e7eb" : "#1f2937");
  const mutedColor = sanitizeOpaqueColor(theme.palette.muted, isDark ? "#9ca3af" : "#64748b");

  if (el.type === "whiteboard") {
    return renderPlaceholderCardSvg({
      x: 0,
      y: 0,
      w: el.w,
      h: el.h,
      kind: "whiteboard",
      title: el.frameName ? `Whiteboard: ${el.frameName}` : "Whiteboard snapshot",
      radius: 8,
      bg,
      border,
      textColor,
      mutedColor,
    });
  }

  if (!el.src && el.pendingImagePrompt) {
    return renderPlaceholderCardSvg({
      x: 0,
      y: 0,
      w: el.w,
      h: el.h,
      kind: "pending-image",
      title: "Pending AI image",
      subtitle: el.pendingImagePrompt,
      radius: el.radius || 8,
      bg,
      border,
      textColor,
      mutedColor,
      dashed: true,
    });
  }

  const label = el.alt.trim()
    ? `Image: ${el.alt.trim()}`
    : el.generated
      ? "AI Image"
      : "Image";
  return renderPlaceholderCardSvg({
    x: 0,
    y: 0,
    w: el.w,
    h: el.h,
    kind: "image",
    title: label,
    radius: el.radius || 8,
    bg,
    border,
    textColor,
    mutedColor,
    dashed: !el.src,
  });
}

export function renderSlideSvg(data: unknown, slideNumber?: number, asset?: AssetLookup): RenderedSvg | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const deck = normalizeDeck(data);
  if (!deck.slides.length) return null;

  const targetNum = slideNumber === undefined ? 1 : slideNumber;
  if (typeof targetNum !== "number" || !Number.isSafeInteger(targetNum) || targetNum < 1 || targetNum > deck.slides.length) {
    return null;
  }

  const slide = deck.slides[targetNum - 1];
  const theme = resolveTheme(deck.theme);
  const bg = sanitizeOpaqueColor(resolveColor(slide.background ?? "background", theme, "background"), "#ffffff");
  const nextId = createIdGen("nf-sl");
  const budget = createSvgBudget(MAX_SVG_NODES);
  const defs: string[] = [];
  const body: string[] = [];

  // normalizeDeck already enforces the editor's element cap. Foreground
  // elements are last, so a truncated preview can hide the entire edit.
  for (const el of slide.elements) {
    if (!budget.take()) return null;
    if (isHiddenInSlidePreview(el)) continue;
    const opacity = el.opacity ?? 1;
    if (opacity <= 0) continue;

    let inner = "";
    switch (el.type) {
      case "text":
        inner = renderTextElement(el, theme, budget);
        break;
      case "shape":
        inner = renderShapeElement(el, theme, budget);
        break;
      case "line":
        inner = renderLineElement(el, theme, defs, nextId);
        break;
      case "table":
        inner = renderTableElement(el, theme, defs, nextId, budget);
        break;
      case "image":
      case "whiteboard": {
        const photo = el.src ? asset?.(el.src) : undefined;
        if (!photo) {
          inner = renderMediaElement(el, theme);
          break;
        }
        const clip = nextId();
        const radius = el.type === "image" ? Math.min(el.radius, el.w / 2, el.h / 2) : 0;
        defs.push(`<clipPath id="${clip}"><rect width="${fmt(el.w)}" height="${fmt(el.h)}" rx="${fmt(radius)}" ry="${fmt(radius)}"/></clipPath>`);
        const fit = el.type === "image" && el.fit === "cover" ? "slice" : "meet";
        inner = `<image width="${fmt(el.w)}" height="${fmt(el.h)}" clip-path="url(#${clip})" preserveAspectRatio="xMidYMid ${fit}" xlink:href="data:image/png;base64,${photo.base64}"/>`;
        break;
      }
    }
    if (budget.truncated) return null;
    if (!inner) continue;

    const rot = el.rotation && Math.abs(el.rotation) > 1e-4
      ? ` rotate(${fmt(el.rotation)} ${fmt(el.w / 2)} ${fmt(el.h / 2)})`
      : "";
    const opAttr = opacity < 1 ? ` opacity="${fmt(opacity)}"` : "";
    body.push(`<g transform="translate(${fmt(el.x)} ${fmt(el.y)})${rot}"${opAttr}>${inner}</g>`);
  }

  // Subtle 1px frame border for contrast on light-on-light or dark-on-dark previews.
  const borderColor = hexLuminance(bg) < 0.35 ? "#2e3440" : "#e2e8f0";
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${SLIDE_PREVIEW_WIDTH}" height="${SLIDE_PREVIEW_HEIGHT}" viewBox="0 0 ${SLIDE_WIDTH} ${SLIDE_HEIGHT}">`,
    defs.length ? `<defs>${defs.join("")}</defs>` : "",
    `<rect x="0" y="0" width="${SLIDE_WIDTH}" height="${SLIDE_HEIGHT}" fill="${bg}"/>`,
    body.join(""),
    `<rect x="1" y="1" width="${SLIDE_WIDTH - 2}" height="${SLIDE_HEIGHT - 2}" fill="none" stroke="${borderColor}" stroke-width="2"/>`,
    `</svg>`,
  ].join("");

  return { svg, width: SLIDE_PREVIEW_WIDTH, height: SLIDE_PREVIEW_HEIGHT };
}
