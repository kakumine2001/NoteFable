import sharp from "sharp";
import type { ToolImage } from "@/lib/chat-tools";
import { safeSlice } from "@/lib/page-ai/clip";
import { estimateLineWidth, isWideCodePoint } from "@/lib/whiteboard/text-measure";

// Server-side SVG builder helpers, strict sanitization, styled-text line wrapping,
// and bounded PNG/WebP rasterization via sharp (librsvg + pango).
// Never fetches external resources, never touches global DOM, and rejects/sanitizes untrusted SVG tokens.

export type RenderedSvg = { svg: string; width: number; height: number };
export type PreviewAsset = { base64: string; width: number; height: number };
export type AssetLookup = (src: string) => PreviewAsset | undefined;

export const MAX_PREVIEW_WIDTH = 1568;
export const MAX_PREVIEW_HEIGHT = 1568;
export const MAX_PREVIEW_PIXELS = MAX_PREVIEW_WIDTH * MAX_PREVIEW_HEIGHT;
export const MAX_PREVIEW_BYTES = 512 * 1024;
export const MAX_SVG_BYTES = 2 * 1024 * 1024;
export const MAX_SVG_NODES = 12_000;
export const MAX_TEXT_CHARS_PER_NODE = 4_000;
export const MAX_LINES_PER_TEXT = 200;

export const FONT_SANS = "DejaVu Sans, Liberation Sans, Noto Sans CJK SC, Noto Sans CJK JP, Noto Sans CJK KR, Noto Color Emoji, sans-serif";
export const FONT_SERIF = "DejaVu Serif, Liberation Serif, Noto Serif CJK SC, Noto Serif CJK JP, Noto Color Emoji, serif";
export const FONT_MONO = "DejaVu Sans Mono, Liberation Mono, Noto Sans Mono CJK SC, Noto Sans Mono CJK JP, monospace";

// Strip XML 1.0 illegal control characters (keeping \t, \n, \r) and lone UTF-16 surrogates
// so libxml2/librsvg never aborts parsing on corrupt or adversarial text.
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/g;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function cleanXmlText(raw: string, maxChars = MAX_TEXT_CHARS_PER_NODE): string {
  const cleaned = raw.replace(INVALID_XML_CHARS, "").replace(LONE_SURROGATE, "");
  if (cleaned.length <= maxChars) return cleaned;
  return `${safeSlice(cleaned, Math.max(0, maxChars - 1))}…`;
}

export function escapeXml(raw: string, maxChars = MAX_TEXT_CHARS_PER_NODE): string {
  return cleanXmlText(raw, maxChars)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function fmt(value: number): string {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

export function clampFinite(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

// Monotonically incrementing safe internal SVG IDs — untrusted element IDs are never interpolated into XML id/url(#...).
export function createIdGen(prefix: string): () => string {
  let seq = 0;
  return () => `${prefix}-${++seq}`;
}

export type SvgBudget = {
  nodes: number;
  maxNodes: number;
  truncated: boolean;
  take(count?: number): boolean;
};

export function createSvgBudget(maxNodes = MAX_SVG_NODES): SvgBudget {
  const budget: SvgBudget = {
    nodes: 0,
    maxNodes,
    truncated: false,
    take(count = 1) {
      if (budget.nodes + count > budget.maxNodes) {
        budget.truncated = true;
        return false;
      }
      budget.nodes += count;
      return true;
    },
  };
  return budget;
}

const SAFE_NAMED_COLORS: Record<string, string> = {
  black: "#000000",
  white: "#ffffff",
  red: "#ff0000",
  green: "#008000",
  blue: "#0000ff",
  gray: "#808080",
  grey: "#808080",
  yellow: "#ffff00",
  orange: "#ffa500",
  purple: "#800080",
  pink: "#ffc0cb",
  cyan: "#00ffff",
  teal: "#008080",
  brown: "#a52a2a",
  silver: "#c0c0c0",
  navy: "#000080",
};

const HEX_3 = /^#([0-9a-f]{3})$/i;
const HEX_4 = /^#([0-9a-f]{4})$/i;
const HEX_6 = /^#([0-9a-f]{6})$/i;
const HEX_8 = /^#([0-9a-f]{8})$/i;
const RGB_FN = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i;

export type SafeColor = { color: string; opacity?: number };

// Parses only strict hex / rgb(a) / small named-color whitelist. Rejects url(...), CSS functions, quotes, etc.
export function parseSafeColor(value: unknown, fallback: string): SafeColor {
  if (typeof value !== "string") return parseSafeColorFallback(fallback);
  const trimmed = value.trim().toLowerCase();
  if (!trimmed) return parseSafeColorFallback(fallback);
  if (trimmed === "transparent" || trimmed === "none") return { color: "none" };
  if (Object.hasOwn(SAFE_NAMED_COLORS, trimmed)) return { color: SAFE_NAMED_COLORS[trimmed] };

  let match = HEX_6.exec(trimmed);
  if (match) return { color: `#${match[1]}` };

  match = HEX_3.exec(trimmed);
  if (match) {
    const [r, g, b] = match[1];
    return { color: `#${r}${r}${g}${g}${b}${b}` };
  }

  match = HEX_8.exec(trimmed);
  if (match) {
    const hex = match[1];
    const alpha = parseInt(hex.slice(6, 8), 16) / 255;
    if (alpha <= 0) return { color: "none" };
    return alpha >= 1 ? { color: `#${hex.slice(0, 6)}` } : { color: `#${hex.slice(0, 6)}`, opacity: Math.round(alpha * 1000) / 1000 };
  }

  match = HEX_4.exec(trimmed);
  if (match) {
    const [r, g, b, a] = match[1];
    const alpha = parseInt(`${a}${a}`, 16) / 255;
    if (alpha <= 0) return { color: "none" };
    return alpha >= 1 ? { color: `#${r}${r}${g}${g}${b}${b}` } : { color: `#${r}${r}${g}${g}${b}${b}`, opacity: Math.round(alpha * 1000) / 1000 };
  }

  match = RGB_FN.exec(trimmed);
  if (match) {
    const r = Math.min(255, Number(match[1]));
    const g = Math.min(255, Number(match[2]));
    const b = Math.min(255, Number(match[3]));
    const alpha = match[4] !== undefined ? Math.min(1, Math.max(0, Number(match[4]))) : 1;
    if (alpha <= 0) return { color: "none" };
    const hex = `#${[r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
    return alpha >= 1 ? { color: hex } : { color: hex, opacity: Math.round(alpha * 1000) / 1000 };
  }

  return parseSafeColorFallback(fallback);
}

function parseSafeColorFallback(fallback: string): SafeColor {
  if (fallback === "none" || fallback === "transparent") return { color: "none" };
  return HEX_6.test(fallback) ? { color: fallback.toLowerCase() } : { color: "#1e1e1e" };
}

export function sanitizeOpaqueColor(value: unknown, fallback = "#ffffff"): string {
  const parsed = parseSafeColor(value, fallback);
  return parsed.color === "none" ? fallback : parsed.color;
}

// Determine relative luminance of a #rrggbb color (0..1) for readable contrast decisions.
export function hexLuminance(hex: string): number {
  const match = HEX_6.exec(hex);
  if (!match) return 1;
  const r = parseInt(match[1].slice(0, 2), 16) / 255;
  const g = parseInt(match[1].slice(2, 4), 16) / 255;
  const b = parseInt(match[1].slice(4, 6), 16) / 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// ---- Math TeX -> readable Unicode text ----

const LATEX_SYMBOLS: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ",
  eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν",
  xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", varphi: "φ",
  chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  times: "×", cdot: "·", div: "÷", pm: "±", mp: "∓", ast: "∗", star: "⋆", circ: "∘", bullet: "•",
  le: "≤", leq: "≤", ge: "≥", geq: "≥", ne: "≠", neq: "≠", approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", propto: "∝",
  to: "→", rightarrow: "→", leftarrow: "←", leftrightarrow: "↔", Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔", mapsto: "↦",
  infty: "∞", partial: "∂", nabla: "∇", forall: "∀", exists: "∃", neg: "¬", land: "∧", lor: "∨",
  in: "∈", notin: "∉", subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇", cup: "∪", cap: "∩", emptyset: "∅",
  sum: "∑", prod: "∏", int: "∫", iint: "∬", oint: "∮",
  angle: "∠", perp: "⊥", parallel: "∥", degree: "°", ldots: "…", cdots: "⋯", vdots: "⋮",
  quad: " ", qquad: "  ", ",": " ", ";": " ", "!": "", " ": " ",
};

const SUPERSCRIPTS: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "=": "⁼", "(": "⁽", ")": "⁾", "n": "ⁿ", "i": "ⁱ",
};

const SUBSCRIPTS: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "=": "₌", "(": "₍", ")": "₎",
  "a": "ₐ", "e": "ₑ", "h": "ₕ", "i": "ᵢ", "j": "ⱼ", "k": "ₖ", "l": "ₗ", "m": "ₘ", "n": "ₙ",
  "o": "ₒ", "p": "ₚ", "r": "ᵣ", "s": "ₛ", "t": "ₜ", "u": "ᵤ", "v": "ᵥ", "x": "ₓ",
};

function readBraceArg(src: string, start: number): { value: string; next: number } | null {
  let i = start;
  while (i < src.length && src[i] === " ") i++;
  if (i >= src.length) return null;
  if (src[i] !== "{") return { value: src[i], next: i + 1 };
  let depth = 0;
  const begin = i + 1;
  for (; i < src.length; i++) {
    if (src[i] === "\\" && i + 1 < src.length) { i++; continue; }
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return { value: src.slice(begin, i), next: i + 1 };
    }
  }
  return { value: src.slice(begin), next: src.length };
}

function mapScript(text: string, table: Record<string, string>, fallbackPrefix: string): string {
  const mapped = [...text].map((ch) => table[ch]);
  if (mapped.every((ch) => ch !== undefined)) return mapped.join("");
  return text.length === 1 ? `${fallbackPrefix}${text}` : `${fallbackPrefix}(${text})`;
}

// Lightweight LaTeX -> readable Unicode math formatter for SVG text rendering.
export function formatMathDisplay(latex: string, maxChars = 400): string {
  const cleaned = cleanXmlText(latex, maxChars).replace(/\r\n?/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";

  const convert = (src: string, depth: number): string => {
    if (depth > 8) return src;
    let out = "";
    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      if (ch === "\\") {
        if (src[i + 1] === "\\") { out += " ; "; i++; continue; }
        let j = i + 1;
        if (j < src.length && /[A-Za-z]/.test(src[j])) {
          while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
          const cmd = src.slice(i + 1, j);
          if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac" || cmd === "cfrac") {
            const num = readBraceArg(src, j);
            const den = num ? readBraceArg(src, num.next) : null;
            if (num && den) {
              const a = convert(num.value, depth + 1);
              const b = convert(den.value, depth + 1);
              const wrap = (s: string) => (s.length > 2 && /[+\- ]/.test(s) ? `(${s})` : s);
              out += `${wrap(a)}/${wrap(b)}`;
              i = den.next - 1;
              continue;
            }
          }
          if (cmd === "sqrt") {
            const arg = readBraceArg(src, j);
            if (arg) {
              const inner = convert(arg.value, depth + 1);
              out += inner.length <= 1 ? `√${inner}` : `√(${inner})`;
              i = arg.next - 1;
              continue;
            }
          }
          if (cmd === "text" || cmd === "mathrm" || cmd === "mathbf" || cmd === "mathit" || cmd === "operatorname") {
            const arg = readBraceArg(src, j);
            if (arg) {
              out += convert(arg.value, depth + 1);
              i = arg.next - 1;
              continue;
            }
          }
          if (cmd === "left" || cmd === "right" || cmd === "big" || cmd === "Big" || cmd === "displaystyle") {
            i = j - 1;
            continue;
          }
          if (Object.hasOwn(LATEX_SYMBOLS, cmd)) {
            out += LATEX_SYMBOLS[cmd];
            i = j - 1;
            continue;
          }
          out += cmd;
          i = j - 1;
          continue;
        }
        if (j < src.length) {
          const sym = src[j];
          out += Object.hasOwn(LATEX_SYMBOLS, sym) ? LATEX_SYMBOLS[sym] : sym;
          i = j;
          continue;
        }
      } else if (ch === "^" || ch === "_") {
        const arg = readBraceArg(src, i + 1);
        if (arg) {
          const inner = convert(arg.value, depth + 1);
          out += mapScript(inner, ch === "^" ? SUPERSCRIPTS : SUBSCRIPTS, ch);
          i = arg.next - 1;
          continue;
        }
      } else if (ch === "{" || ch === "}") {
        continue;
      }
      out += ch;
    }
    return out;
  };

  return cleanXmlText(convert(cleaned, 0).replace(/\s+/g, " ").trim(), maxChars);
}

// ---- Styled inline run wrapping & SVG <tspan> emission ----

export type StyledRun = {
  text: string;
  fontSize: number;
  fontFamily?: string;
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
};

export type WrappedLine = {
  runs: StyledRun[];
  width: number;
  maxFontSize: number;
};

function runCharWidth(ch: string, fontSize: number, bold?: boolean, code?: boolean): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (ch === " " || ch === "\t") return fontSize * (code ? 0.6 : 0.32);
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x200b || cp === 0x200d) return 0;
  const base = isWideCodePoint(cp) ? 1.0 : (code ? 0.62 : 0.58);
  return fontSize * base * (bold ? 1.04 : 1);
}

export function measureRunWidth(run: StyledRun): number {
  let width = 0;
  for (const ch of run.text) width += runCharWidth(ch, run.fontSize, run.bold, run.code);
  return width;
}

function tokenizeText(text: string): string[] {
  const tokens: string[] = [];
  let word = "";
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\n") {
      if (word) { tokens.push(word); word = ""; }
      tokens.push("\n");
    } else if (isWideCodePoint(cp)) {
      if (word) { tokens.push(word); word = ""; }
      tokens.push(ch);
    } else if (ch === " ") {
      tokens.push(`${word} `);
      word = "";
    } else {
      word += ch;
    }
  }
  if (word) tokens.push(word);
  return tokens;
}

function sameStyle(a: StyledRun, b: StyledRun): boolean {
  return a.fontSize === b.fontSize
    && a.fontFamily === b.fontFamily
    && a.color === b.color
    && a.backgroundColor === b.backgroundColor
    && Boolean(a.bold) === Boolean(b.bold)
    && Boolean(a.italic) === Boolean(b.italic)
    && Boolean(a.underline) === Boolean(b.underline)
    && Boolean(a.strike) === Boolean(b.strike)
    && Boolean(a.code) === Boolean(b.code);
}

export function wrapStyledRuns(
  runs: readonly StyledRun[],
  maxWidth: number,
  defaultFontSize: number,
  maxLines = MAX_LINES_PER_TEXT,
): WrappedLine[] {
  const limitW = Math.max(20, maxWidth);
  const lines: WrappedLine[] = [];
  let curRuns: StyledRun[] = [];
  let curW = 0;
  let curMaxFont = defaultFontSize;

  const pushLine = () => {
    // Trim trailing spaces on the last run so right/center alignment stays accurate.
    while (curRuns.length) {
      const last = curRuns[curRuns.length - 1];
      const trimmed = last.text.trimEnd();
      if (trimmed !== last.text) {
        if (!trimmed) {
          curRuns.pop();
          continue;
        }
        curRuns[curRuns.length - 1] = { ...last, text: trimmed };
      }
      break;
    }
    const width = curRuns.reduce((sum, r) => sum + measureRunWidth(r), 0);
    lines.push({ runs: curRuns, width, maxFontSize: curMaxFont });
    curRuns = [];
    curW = 0;
    curMaxFont = defaultFontSize;
  };

  const appendPiece = (style: StyledRun, text: string, pieceW: number) => {
    if (!text) return;
    curMaxFont = Math.max(curMaxFont, style.fontSize);
    const prev = curRuns[curRuns.length - 1];
    if (prev && sameStyle(prev, style)) {
      prev.text += text;
    } else {
      curRuns.push({ ...style, text });
    }
    curW += pieceW;
  };

  for (const run of runs) {
    if (lines.length >= maxLines) break;
    const cleaned = cleanXmlText(run.text.replace(/\r\n?/g, "\n"));
    if (!cleaned) continue;
    for (const token of tokenizeText(cleaned)) {
      if (lines.length >= maxLines) break;
      if (token === "\n") {
        pushLine();
        continue;
      }
      const trimmedToken = token.trimEnd();
      const trimmedW = measureRunWidth({ ...run, text: trimmedToken });
      const tokenW = measureRunWidth({ ...run, text: token });
      if (curW > 0 && curW + trimmedW > limitW) {
        pushLine();
        if (lines.length >= maxLines) break;
      }
      if (curW === 0 && trimmedToken === "") continue;
      if (curW === 0 && trimmedW > limitW) {
        // Hard-wrap an overlong unbroken word/URL by character.
        let chunk = "";
        let chunkW = 0;
        for (const ch of token) {
          const cw = runCharWidth(ch, run.fontSize, run.bold, run.code);
          if (chunk && chunkW + cw > limitW) {
            appendPiece(run, chunk, chunkW);
            pushLine();
            chunk = "";
            chunkW = 0;
            if (lines.length >= maxLines) break;
          }
          if (!chunk && ch === " ") continue;
          chunk += ch;
          chunkW += cw;
        }
        if (chunk && lines.length < maxLines) appendPiece(run, chunk, chunkW);
        continue;
      }
      appendPiece(run, token, tokenW);
    }
  }

  if (curRuns.length || !lines.length) {
    if (lines.length < maxLines) pushLine();
  }
  return lines;
}

export function renderWrappedLineSvg(
  line: WrappedLine,
  x: number,
  baselineY: number,
  boxWidth: number,
  align: "left" | "center" | "right" | "justify",
  baseFontFamily: string,
  baseFontSize: number,
  baseColor: string,
  baseBold = false,
  baseItalic = false,
): string {
  if (!line.runs.length) return "";
  const startX = align === "center"
    ? x + Math.max(0, (boxWidth - line.width) / 2)
    : align === "right"
      ? x + Math.max(0, boxWidth - line.width)
      : x;

  // Emit background highlight rectangles behind highlighted/code runs before the text element.
  let bgRects = "";
  let cursorX = startX;
  for (const run of line.runs) {
    const w = measureRunWidth(run);
    if (run.backgroundColor && run.backgroundColor !== "none") {
      const h = run.fontSize * 1.24;
      const topY = baselineY - run.fontSize * 0.92;
      bgRects += `<rect x="${fmt(cursorX - 2)}" y="${fmt(topY)}" width="${fmt(Math.max(4, w + 4))}" height="${fmt(h)}" rx="3" fill="${run.backgroundColor}"/>`;
    }
    cursorX += w;
  }

  const tspans = line.runs.map((run) => {
    const attrs: string[] = [];
    if (run.fontFamily && run.fontFamily !== baseFontFamily) attrs.push(`font-family="${escapeXml(run.fontFamily)}"`);
    if (run.fontSize !== baseFontSize) attrs.push(`font-size="${fmt(run.fontSize)}"`);
    if (run.color && run.color !== baseColor) attrs.push(`fill="${run.color}"`);
    const bold = run.bold ?? baseBold;
    const italic = run.italic ?? baseItalic;
    if (bold !== baseBold) attrs.push(`font-weight="${bold ? "700" : "400"}"`);
    if (italic !== baseItalic) attrs.push(`font-style="${italic ? "italic" : "normal"}"`);
    const deco: string[] = [];
    if (run.underline) deco.push("underline");
    if (run.strike) deco.push("line-through");
    if (deco.length) attrs.push(`text-decoration="${deco.join(" ")}"`);
    const attrStr = attrs.length ? ` ${attrs.join(" ")}` : "";
    return `<tspan${attrStr}>${escapeXml(run.text)}</tspan>`;
  }).join("");

  const textAttrs = [
    `x="${fmt(startX)}"`,
    `y="${fmt(baselineY)}"`,
    `font-family="${escapeXml(baseFontFamily)}"`,
    `font-size="${fmt(baseFontSize)}"`,
    `fill="${baseColor}"`,
    baseBold ? `font-weight="700"` : "",
    baseItalic ? `font-style="italic"` : "",
    `xml:space="preserve"`,
  ].filter(Boolean).join(" ");

  return `${bgRects}<text ${textAttrs}>${tspans}</text>`;
}

// Render a clean vector placeholder box for omitted binary assets (uploaded images, files, whiteboard embeds).
export function renderPlaceholderCardSvg(opts: {
  x: number;
  y: number;
  w: number;
  h: number;
  kind: "image" | "file" | "whiteboard" | "pending-image";
  title: string;
  subtitle?: string;
  radius?: number;
  bg?: string;
  border?: string;
  textColor?: string;
  mutedColor?: string;
  dashed?: boolean;
}): string {
  const { x, y, w, h, kind, title, subtitle } = opts;
  if (w <= 1 || h <= 1) return "";
  const rx = Math.min(opts.radius ?? 8, w / 2, h / 2);
  const bg = opts.bg ?? "#f3f4f6";
  const border = opts.border ?? "#cbd5e1";
  const textColor = opts.textColor ?? "#334155";
  const mutedColor = opts.mutedColor ?? "#64748b";
  const dash = opts.dashed ? ` stroke-dasharray="8 6"` : "";

  const parts: string[] = [];
  parts.push(`<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" rx="${fmt(rx)}" ry="${fmt(rx)}" fill="${bg}" stroke="${border}" stroke-width="1.5"${dash}/>`);

  // Compact icon scaled smoothly to box size.
  const minSide = Math.min(w, h);
  const compact = minSide < 56;
  const iconSize = Math.max(14, Math.min(36, minSide * 0.24));
  const showIcon = minSide >= 28;
  const fontSize = Math.max(11, Math.min(20, Math.round(minSide * 0.11)));

  if (compact) {
    // Single-line compact label for small boxes.
    const label = clipLabelToWidth(title, Math.max(20, w - 12), fontSize);
    if (label && h >= 16) {
      parts.push(`<text x="${fmt(x + w / 2)}" y="${fmt(y + h / 2 + fontSize * 0.35)}" font-family="${FONT_SANS}" font-size="${fmt(fontSize)}" fill="${textColor}" text-anchor="middle">${escapeXml(label)}</text>`);
    }
    return parts.join("");
  }

  const cx = x + w / 2;
  const cy = y + h / 2;
  const hasSubtitle = Boolean(subtitle && h >= 92);
  const textBlockH = fontSize * 1.3 + (hasSubtitle ? fontSize * 1.15 : 0);
  const totalH = (showIcon ? iconSize + 10 : 0) + textBlockH;
  let curY = cy - totalH / 2;

  if (showIcon) {
    const ix = cx - iconSize / 2;
    const iy = curY;
    if (kind === "image" || kind === "pending-image") {
      parts.push(
        `<rect x="${fmt(ix)}" y="${fmt(iy)}" width="${fmt(iconSize)}" height="${fmt(iconSize * 0.8)}" rx="3" fill="none" stroke="${mutedColor}" stroke-width="1.8"/>`,
        `<circle cx="${fmt(ix + iconSize * 0.3)}" cy="${fmt(iy + iconSize * 0.28)}" r="${fmt(iconSize * 0.1)}" fill="${mutedColor}"/>`,
        `<path d="M${fmt(ix + iconSize * 0.12)},${fmt(iy + iconSize * 0.7)} L${fmt(ix + iconSize * 0.42)},${fmt(iy + iconSize * 0.42)} L${fmt(ix + iconSize * 0.62)},${fmt(iy + iconSize * 0.58)} L${fmt(ix + iconSize * 0.76)},${fmt(iy + iconSize * 0.46)} L${fmt(ix + iconSize * 0.9)},${fmt(iy + iconSize * 0.7)} Z" fill="${mutedColor}" fill-opacity="0.7"/>`,
      );
    } else if (kind === "whiteboard") {
      parts.push(
        `<rect x="${fmt(ix + iconSize * 0.08)}" y="${fmt(iy + iconSize * 0.12)}" width="${fmt(iconSize * 0.44)}" height="${fmt(iconSize * 0.44)}" rx="2" fill="none" stroke="${mutedColor}" stroke-width="1.8"/>`,
        `<circle cx="${fmt(ix + iconSize * 0.72)}" cy="${fmt(iy + iconSize * 0.66)}" r="${fmt(iconSize * 0.22)}" fill="none" stroke="${mutedColor}" stroke-width="1.8"/>`,
      );
    } else {
      parts.push(
        `<path d="M${fmt(ix + iconSize * 0.2)},${fmt(iy + iconSize * 0.08)} H${fmt(ix + iconSize * 0.62)} L${fmt(ix + iconSize * 0.82)},${fmt(iy + iconSize * 0.28)} V${fmt(iy + iconSize * 0.9)} H${fmt(ix + iconSize * 0.2)} Z" fill="none" stroke="${mutedColor}" stroke-width="1.8" stroke-linejoin="round"/>`,
      );
    }
    curY += iconSize + 10;
  }

  const label = clipLabelToWidth(title, Math.max(30, w - 24), fontSize);
  if (label) {
    parts.push(`<text x="${fmt(cx)}" y="${fmt(curY + fontSize * 0.9)}" font-family="${FONT_SANS}" font-size="${fmt(fontSize)}" font-weight="600" fill="${textColor}" text-anchor="middle">${escapeXml(label)}</text>`);
    curY += fontSize * 1.3;
  }
  if (hasSubtitle && subtitle) {
    const subSize = Math.max(10, Math.round(fontSize * 0.82));
    const sub = clipLabelToWidth(subtitle, Math.max(30, w - 28), subSize);
    if (sub) {
      parts.push(`<text x="${fmt(cx)}" y="${fmt(curY + subSize * 0.9)}" font-family="${FONT_SANS}" font-size="${fmt(subSize)}" fill="${mutedColor}" text-anchor="middle">${escapeXml(sub)}</text>`);
    }
  }
  return parts.join("");
}

export function clipLabelToWidth(text: string, maxWidth: number, fontSize: number): string {
  const clean = cleanXmlText(text, 240).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (estimateLineWidth(clean, fontSize) <= maxWidth) return clean;
  let out = "";
  let width = 0;
  const ellipsisW = fontSize * 0.9;
  for (const ch of clean) {
    const cw = runCharWidth(ch, fontSize);
    if (width + cw + ellipsisW > maxWidth) break;
    out += ch;
    width += cw;
  }
  return out ? `${out.trimEnd()}…` : "…";
}

// ---- Bounded SVG -> PNG/WebP rasterization via sharp ----

export async function rasterizeSvgToToolImage(
  svg: string,
  width: number,
  height: number,
): Promise<ToolImage | null> {
  if (!svg || !Number.isFinite(width) || !Number.isFinite(height)) return null;
  const w = Math.round(width);
  const h = Math.round(height);
  if (w < 1 || h < 1 || w > MAX_PREVIEW_WIDTH || h > MAX_PREVIEW_HEIGHT || w * h > MAX_PREVIEW_PIXELS) {
    return null;
  }
  const svgBuffer = Buffer.from(svg, "utf8");
  if (svgBuffer.byteLength === 0 || svgBuffer.byteLength > MAX_SVG_BYTES) return null;

  try {
    const input = () => sharp(svgBuffer, { limitInputPixels: 16_000_000, density: 72 });
    const png = await input().png({ compressionLevel: 9 }).toBuffer();
    if (png.byteLength > 0 && png.byteLength <= MAX_PREVIEW_BYTES) {
      return { mimeType: "image/png", base64: png.toString("base64") };
    }

    // Fall back to WebP for dense scenes where lossless PNG exceeds the transport cap.
    const webp = await input().webp({ quality: 84, effort: 4 }).toBuffer();
    if (webp.byteLength > 0 && webp.byteLength <= MAX_PREVIEW_BYTES) {
      return { mimeType: "image/webp", base64: webp.toString("base64") };
    }

    // Progressive quality/size fallback so complex scenes still fit cleanly within MAX_PREVIEW_BYTES.
    const steps: readonly { scale: number; quality: number }[] = [
      { scale: 1, quality: 70 },
      { scale: 0.8, quality: 72 },
      { scale: 0.65, quality: 68 },
      { scale: 0.5, quality: 62 },
    ];
    for (const step of steps) {
      const rw = Math.max(1, Math.round(w * step.scale));
      const rh = Math.max(1, Math.round(h * step.scale));
      const candidate = await input()
        .resize({ width: rw, height: rh, fit: "inside", withoutEnlargement: true })
        .webp({ quality: step.quality, effort: 4 })
        .toBuffer();
      if (candidate.byteLength > 0 && candidate.byteLength <= MAX_PREVIEW_BYTES) {
        return { mimeType: "image/webp", base64: candidate.toString("base64") };
      }
    }
    return null;
  } catch {
    return null;
  }
}
