import { isEmojiIcon } from "@/lib/emoji-icon";

export const EMOJI_ASSET_BASE = "/emoji/twemoji";

const HEX_SEGMENT = /^[0-9a-f]+$/;

// 絵文字の unified コード（例: "0031-fe0f-20e3", "2764-FE0F", "1f44d-1f3fd"）を
// ローカル SVG ファイル名（例: "31-20e3", "2764", "1f44d-1f3fd"）に揃える。
// U+FE0F（異体字セレクタ）と先頭ゼロを除き、ピッカーとページ表示で常に同じファイルへ解決する。
export function normalizeEmojiUnified(unified: string): string {
  const trimmed = unified.trim().toLowerCase();
  if (!trimmed) return "";
  const parts = trimmed
    .split("-")
    .map((part) => (HEX_SEGMENT.test(part) ? part.replace(/^0+/, "") || "0" : ""))
    .filter((part) => part !== "fe0f");
  if (parts.length === 0 || parts.some((part) => !part)) return "";
  return parts.join("-");
}

// Unicode 絵文字 1 文字分を正規化 unified コードへ変換する。絵文字でない文字列は null。
export function emojiToNormalizedUnified(emoji: string | null | undefined): string | null {
  if (!emoji || !isEmojiIcon(emoji)) return null;
  const parts: string[] = [];
  for (const ch of emoji) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp === 0xfe0f) continue;
    parts.push(cp.toString(16));
  }
  return parts.length > 0 ? parts.join("-") : null;
}

// 絵文字ピッカー（getEmojiUrl）用のローカル SVG URL。外部 CDN へは一切リクエストしない。
export function emojiAssetUrlFromUnified(unified: string): string {
  const normalized = normalizeEmojiUnified(unified);
  return normalized ? `${EMOJI_ASSET_BASE}/${normalized}.svg` : "";
}

// 保存済み Unicode 絵文字（NotePage.icon / callout.emoji など）用のローカル SVG URL。
export function emojiAssetUrl(emoji: string | null | undefined): string | null {
  const normalized = emojiToNormalizedUnified(emoji);
  return normalized ? `${EMOJI_ASSET_BASE}/${normalized}.svg` : null;
}

// 肌色切り替えボタンに使う ✋（U+270B）のローカル SVG URL。
export function skinToneHandAssetUrl(skinTone: string): string {
  const normalizedTone = normalizeEmojiUnified(skinTone);
  if (!normalizedTone || skinTone === "neutral") return `${EMOJI_ASSET_BASE}/270b.svg`;
  return `${EMOJI_ASSET_BASE}/270b-${normalizedTone}.svg`;
}
