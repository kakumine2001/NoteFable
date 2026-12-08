// AI が白板に書く・白板から読む、色と文字の大きさの名前（ai-edit.ts が書くとき、page-ai/canvas-adapter.ts が読むときに同じ表を使う）。
// 読むときの名前は、書くときに渡せる名前だけにする（読んだ名前をそのまま update_element の color に渡せる）。

export const AI_FONT_SIZES = ["small", "medium", "large", "xl"] as const;
export type AiFontSize = (typeof AI_FONT_SIZES)[number];

// Excalidraw の文字の大きさ（FONT_SIZES：sm 16・md 20・lg 28・xl 36）と同じ。
export const FONT_SIZE_PX: Record<AiFontSize, number> = { small: 16, medium: 20, large: 28, xl: 36 };

export type ColorSwatch = { stroke: string; fill: string };

export const NAMED_COLORS: Record<string, ColorSwatch> = {
  default: { stroke: "#1e1e1e", fill: "transparent" },
  neutral: { stroke: "#1e1e1e", fill: "transparent" },
  yellow: { stroke: "#e67700", fill: "#fff3bf" },
  blue: { stroke: "#1971c2", fill: "#d0ebff" },
  green: { stroke: "#2f9e44", fill: "#d3f9d8" },
  orange: { stroke: "#e8590c", fill: "#ffe8cc" },
  red: { stroke: "#e03131", fill: "#ffc9c9" },
  purple: { stroke: "#9c36b5", fill: "#f3d9fa" },
  teal: { stroke: "#0c8599", fill: "#c5f6fa" },
  pink: { stroke: "#c2255c", fill: "#ffdeeb" },
  gray: { stroke: "#495057", fill: "#f1f3f5" },
  grey: { stroke: "#495057", fill: "#f1f3f5" },
};

export const STICKY_DEFAULT: ColorSwatch = { stroke: "#e67700", fill: "#fff3bf" };

// 黒の線（何も選んでいない色）。読むときは書かない。
const PLAIN_STROKES = new Set(["#1e1e1e", "#000000", "#000"]);

// Excalidraw の色見本（@excalidraw/common の COLOR_PALETTE と、付箋の色 STICKY_NOTE_BACKGROUND_PICKS）を、AI の色の名前に。
// 利用者が画面で選んだ色も名前で読める。名前の無い色（白・ブロンズ・自由な色）は色番号のまま読む。
const PALETTE: Record<string, readonly string[]> = {
  gray: ["#f8f9fa", "#e9ecef", "#ced4da", "#868e96", "#343a40"],
  red: ["#fff5f5", "#ffc9c9", "#ff8787", "#fa5252", "#e03131"],
  pink: ["#fff0f6", "#fcc2d7", "#f783ac", "#e64980", "#c2255c"],
  purple: [
    "#f8f0fc", "#eebefa", "#da77f2", "#be4bdb", "#9c36b5", // grape
    "#f3f0ff", "#d0bfff", "#9775fa", "#7950f2", "#6741d9", // violet
  ],
  blue: ["#e7f5ff", "#a5d8ff", "#4dabf7", "#228be6", "#1971c2"],
  teal: [
    "#e3fafc", "#99e9f2", "#3bc9db", "#15aabf", "#0c8599", // cyan
    "#e6fcf5", "#96f2d7", "#38d9a9", "#12b886", "#099268", // teal
  ],
  green: ["#ebfbee", "#b2f2bb", "#69db7c", "#40c057", "#2f9e44"],
  yellow: ["#fff9db", "#ffec99", "#ffd43b", "#fab005", "#f08c00", "#ffdf6b"],
  orange: ["#fff4e6", "#ffd8a8", "#ffa94d", "#fd7e14", "#e8590c"],
};

const NAME_OF_COLOR = (() => {
  const map = new Map<string, string>();
  for (const [name, swatch] of Object.entries(NAMED_COLORS)) {
    if (name === "default" || name === "neutral" || name === "grey") continue;
    for (const color of [swatch.stroke, swatch.fill]) if (!map.has(color)) map.set(color, name);
  }
  for (const [name, colors] of Object.entries(PALETTE)) {
    for (const color of colors) if (!map.has(color)) map.set(color, name);
  }
  return map;
})();

// 色番号（小文字にしてから比べる）。読むときと書くとき（ai-edit.ts の color）で同じ形を受ける（透明度付きの 8 桁も）。
export const HEX_COLOR = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/;

// 色の名前（書くときに渡せる名前）か、名前の無い色なら色番号。透明・色でない値は null。
export function colorName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const color = value.trim().toLowerCase();
  if (!color || color === "transparent") return null;
  const named = NAME_OF_COLOR.get(color);
  if (named) return named;
  return HEX_COLOR.test(color) ? color : null;
}

// 線の色が、何も選んでいない黒か。
export const isPlainStroke = (value: unknown) => typeof value !== "string" || !value.trim() || PLAIN_STROKES.has(value.trim().toLowerCase());

// 文字の大きさ（px）に近い名前。17px 以下は small、24px 以上は large、32px 以上は xl、それ以外は medium。
export function fontSizePreset(px: unknown): AiFontSize | null {
  if (typeof px !== "number" || !Number.isFinite(px) || px <= 0) return null;
  if (px <= 17) return "small";
  if (px < 24) return "medium";
  if (px < 32) return "large";
  return "xl";
}
