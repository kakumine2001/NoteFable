let segmenter: Intl.Segmenter | undefined;

// 絵文字 1 つ分（肌色や ZWJ 結合を含む）だけを許可する。Notes とチャットのアイコンで共有する。
export function isEmojiIcon(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || /\s/.test(value)) return false;
  // 書記素クラスタ 1 つだけ（「📚abc」や「📚📚」は不可、国旗や ZWJ 結合は可）。
  // Older WebViews support Unicode properties but lack Intl.Segmenter.
  // Accept a flag, keycap, tag flag, or one (possibly joined) pictograph.
  if (typeof Intl.Segmenter !== "function") {
    return /^(?:\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3|\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}|\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)$/u.test(value);
  }
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const clusters = [...segmenter.segment(value)];
  return clusters.length === 1 && /^(\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u.test(value);
}
