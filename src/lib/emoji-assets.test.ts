import { describe, expect, it } from "vitest";
import {
  EMOJI_ASSET_BASE,
  emojiAssetUrl,
  emojiAssetUrlFromUnified,
  emojiToNormalizedUnified,
  normalizeEmojiUnified,
  skinToneHandAssetUrl,
} from "./emoji-assets";

describe("emoji-assets", () => {
  it("normalizes unified codes consistently by lowercasing and stripping leading zeros and FE0F", () => {
    expect(normalizeEmojiUnified("1F600")).toBe("1f600");
    expect(normalizeEmojiUnified("2764-FE0F")).toBe("2764");
    expect(normalizeEmojiUnified("0031-fe0f-20e3")).toBe("31-20e3");
    expect(normalizeEmojiUnified("00a9-fe0f")).toBe("a9");
    expect(normalizeEmojiUnified("1f44d-1f3fd")).toBe("1f44d-1f3fd");
    expect(normalizeEmojiUnified("1f468-200d-2764-fe0f-200d-1f468")).toBe("1f468-200d-2764-200d-1f468");
    expect(normalizeEmojiUnified("")).toBe("");
    expect(normalizeEmojiUnified("../evil")).toBe("");
  });

  it("maps picker unified codes and stored Unicode emojis to the exact same local SVG URL", () => {
    const cases: Array<[emoji: string, unified: string, expectedFile: string]> = [
      ["📄", "1f4c4", "1f4c4.svg"],
      ["❤️", "2764-fe0f", "2764.svg"],
      ["❤", "2764", "2764.svg"],
      ["1️⃣", "0031-fe0f-20e3", "31-20e3.svg"],
      ["👍🏽", "1f44d-1f3fd", "1f44d-1f3fd.svg"],
      ["🇯🇵", "1f1ef-1f1f5", "1f1ef-1f1f5.svg"],
      ["👨‍👩‍👧‍👦", "1f468-200d-1f469-200d-1f467-200d-1f466", "1f468-200d-1f469-200d-1f467-200d-1f466.svg"],
      ["🐦‍🔥", "1f426-200d-1f525", "1f426-200d-1f525.svg"],
    ];

    for (const [emoji, unified, file] of cases) {
      const fromEmoji = emojiAssetUrl(emoji);
      const fromUnified = emojiAssetUrlFromUnified(unified);
      expect(fromEmoji).toBe(`${EMOJI_ASSET_BASE}/${file}`);
      expect(fromUnified).toBe(fromEmoji);
      expect(fromEmoji?.startsWith("/emoji/")).toBe(true);
    }
  });

  it("rejects non-emoji strings and uploaded icon keys", () => {
    expect(emojiToNormalizedUnified(null)).toBeNull();
    expect(emojiToNormalizedUnified("")).toBeNull();
    expect(emojiToNormalizedUnified("abc")).toBeNull();
    expect(emojiToNormalizedUnified("📄📝")).toBeNull();
    expect(emojiAssetUrl("upload:page-covers/user/icon.png")).toBeNull();
  });

  it("resolves local hand SVGs for neutral and toned skin tone selectors", () => {
    expect(skinToneHandAssetUrl("neutral")).toBe(`${EMOJI_ASSET_BASE}/270b.svg`);
    expect(skinToneHandAssetUrl("1f3fb")).toBe(`${EMOJI_ASSET_BASE}/270b-1f3fb.svg`);
    expect(skinToneHandAssetUrl("1f3ff")).toBe(`${EMOJI_ASSET_BASE}/270b-1f3ff.svg`);
  });
});
