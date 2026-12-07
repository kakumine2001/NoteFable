import {
  computeBoundTextPosition,
  computeContainerDimensionForBoundText,
  getBoundTextMaxHeight,
  getBoundTextMaxWidth,
  getStickyNoteLayout,
  measureText,
  setCustomTextMetricsProvider,
  wrapText,
} from "@excalidraw/element";
import type { WhiteboardElement } from "@/lib/whiteboard/scene";
import { withServerDom } from "@/lib/whiteboard/server-dom";
import { estimateLineWidth } from "@/lib/whiteboard/text-measure";

// AI が書く文字の折り返しと大きさ。Excalidraw 自身の関数（wrapText・measureText・getStickyNoteLayout など）で決めるので、
// 利用者があとで画面で編集・拡大縮小したときと同じ結果になる。幅の見積もりはサーバーでも測れる text-measure.ts。
// 保存する元の文（originalText）には改行を足さない。折り返しは表示用の text にだけ入る（Excalidraw と同じ持ち方）。

// 自由な文字（どこにも付いていない text）の 1 行の最大の幅。これより長い段落は折り返して幅を固定する。
export const FREE_TEXT_MAX_WIDTH = 360;
const DEFAULT_LINE_HEIGHT = 1.25;

let metricsReady = false;
export function ensureTextMetrics() {
  if (metricsReady) return;
  metricsReady = true;
  setCustomTextMetricsProvider({ getLineWidth: (text, font) => estimateLineWidth(text, Number.parseFloat(font) || 20) });
}

// 見積もりは字の大きさしか見ないので、字体名は何でもよい。
const fontOf = (fontSize: number) => `${fontSize}px Nunito` as never;
const num = (value: unknown, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const lineHeightOf = (el: WhiteboardElement) => (typeof el.lineHeight === "number" && el.lineHeight > 0 ? el.lineHeight : DEFAULT_LINE_HEIGHT);

function withMetrics<T>(run: () => T): T {
  ensureTextMetrics();
  return withServerDom(run);
}

// 1 段落が 1 行に収まるなら幅は自動（autoResize）のまま、収まらなければ FREE_TEXT_MAX_WIDTH で折り返して幅を固定する。
// 幅が固定済み（autoResize: false）の文字は、その幅で折り返し直す。
export function freeTextLayout(
  originalText: string,
  fontSize: number,
  opts: { lineHeight?: number; fixedWidth?: number | null } = {},
): { text: string; width: number; height: number; autoResize: boolean } {
  const lineHeight = (opts.lineHeight ?? DEFAULT_LINE_HEIGHT) as never;
  return withMetrics(() => {
    const font = fontOf(fontSize);
    if (opts.fixedWidth && opts.fixedWidth > 0) {
      const text = wrapText(originalText, font, opts.fixedWidth);
      const metrics = measureText(text, font, lineHeight);
      return { text, width: Math.max(opts.fixedWidth, metrics.width), height: metrics.height, autoResize: false };
    }
    const natural = measureText(originalText, font, lineHeight);
    if (natural.width <= FREE_TEXT_MAX_WIDTH) {
      return { text: originalText, width: natural.width, height: natural.height, autoResize: true };
    }
    const text = wrapText(originalText, font, FREE_TEXT_MAX_WIDTH);
    const metrics = measureText(text, font, lineHeight);
    return { text, width: FREE_TEXT_MAX_WIDTH, height: metrics.height, autoResize: false };
  });
}

// 自由な文字の要素の文・大きさを変える（左上は動かさない）。
export function fitFreeText(textEl: WhiteboardElement, originalText: string, fontSize: number) {
  const fixedWidth = textEl.autoResize === false ? num(textEl.width) : null;
  const laid = freeTextLayout(originalText, fontSize, { lineHeight: lineHeightOf(textEl), fixedWidth });
  textEl.originalText = originalText;
  textEl.text = laid.text;
  textEl.fontSize = fontSize;
  textEl.width = laid.width;
  textEl.height = laid.height;
  textEl.autoResize = laid.autoResize;
  if (laid.autoResize) delete textEl.baseFontSize;
}

// 図形（矩形・楕円・ひし形）と矢印に付いた文字を、入れ物の今の幅で折り返し直す。
// 図形は、足りない高さだけ下へ伸ばし（左上は動かさない）、1 語が幅に入らないときだけ幅も広げる（Excalidraw の redrawTextBoundingBox と同じ）。
// 矢印は文字を矢印の外接矩形の中央に置く。
export function fitContainerLabel(container: WhiteboardElement, label: WhiteboardElement, originalText: string, fontSize: number) {
  withMetrics(() => {
    label.originalText = originalText;
    label.fontSize = fontSize;
    label.lineHeight = lineHeightOf(label);
    label.textAlign = "center";
    label.verticalAlign = "middle";
    label.autoResize = true;
    const font = fontOf(fontSize);
    const maxWidth = getBoundTextMaxWidth(container as never, label as never);
    const text = wrapText(originalText, font, maxWidth);
    const metrics = measureText(text, font, label.lineHeight as never);
    label.text = text;
    label.width = metrics.width;
    label.height = metrics.height;
    if (container.type === "arrow") {
      const box = pointsBox(container);
      label.x = Math.round(box.x + (box.width - metrics.width) / 2);
      label.y = Math.round(box.y + (box.height - metrics.height) / 2);
      return;
    }
    if (metrics.height > getBoundTextMaxHeight(container as never, label as never)) {
      container.height = Math.ceil(computeContainerDimensionForBoundText(metrics.height, container.type as never));
    }
    if (metrics.width > maxWidth) {
      container.width = Math.ceil(computeContainerDimensionForBoundText(metrics.width, container.type as never));
    }
    const pos = computeBoundTextPosition(container as never, label as never, new Map() as never);
    label.x = pos.x;
    label.y = pos.y;
  });
}

// 付箋の文字。幅は変えない。fontSize を渡したときは、その大きさのまま入る高さまで baseHeight を上げてから、
// Excalidraw の付箋の配置（getStickyNoteLayout）にかける。baseFontSize も一緒に書く（書かないと、次に Excalidraw が
// 付箋を並べ直したときに元の大きさへ戻る）。文だけ変えたときは Excalidraw と同じく、字を縮めて今の高さに収める。
export function fitStickyNoteLabel(container: WhiteboardElement, label: WhiteboardElement, originalText: string, fontSize: number | null) {
  withMetrics(() => {
    const ceiling = fontSize ?? num(label.baseFontSize, num(label.fontSize, 18));
    const textEl = { ...label, originalText, lineHeight: lineHeightOf(label) };
    let baseHeight: number | undefined;
    if (fontSize !== null) {
      const tall = getStickyNoteLayout(container as never, { ...textEl, fontSize } as never, { originalText, baseFontSize: fontSize, baseHeight: 100_000 });
      const inset = num(container.height) - getBoundTextMaxHeight(container as never, label as never);
      const needed = Math.ceil(num(tall.text?.height) + inset);
      baseHeight = Math.max(num(container.baseHeight, num(container.height)), needed);
    }
    const layout = getStickyNoteLayout(container as never, textEl as never, { originalText, baseFontSize: ceiling, ...(baseHeight ? { baseHeight } : {}) });
    Object.assign(container, layout.container);
    if (layout.text) Object.assign(label, layout.text);
    label.originalText = originalText;
    label.lineHeight = textEl.lineHeight;
  });
}

function pointsBox(el: WhiteboardElement) {
  const x = num(el.x);
  const y = num(el.y);
  const points = Array.isArray(el.points) ? (el.points as unknown[]).filter((p): p is [number, number] => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number") : [];
  if (!points.length) return { x, y, width: num(el.width), height: num(el.height) };
  const xs = points.map((p) => x + p[0]);
  const ys = points.map((p) => y + p[1]);
  const minX = Math.min(...xs);
  const minY = Math.min(...ys);
  return { x: minX, y: minY, width: Math.max(...xs) - minX, height: Math.max(...ys) - minY };
}
