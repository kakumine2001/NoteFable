"use client";

import { useState } from "react";
import "@/components/emoji-picker.css";
import { emojiAssetUrl } from "@/lib/emoji-assets";

// ローカル配信の絵文字セット（Twemoji SVG）で 1 つの Unicode 絵文字を描画する。
// ピッカーとページ表示（ノート見出し・トップバー・サイドバー・コールアウト等）を同じ見た目に揃え、
// 未対応の新しい Unicode 絵文字や読み込み失敗時だけは元の Unicode 文字へフォールバックする。
export function EmojiGlyph({ emoji, className }: { emoji: string; className?: string }) {
  const src = emojiAssetUrl(emoji);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (!src || failedSrc === src) {
    return <span className={className ? `nf-emoji-fallback ${className}` : "nf-emoji-fallback"} data-emoji={emoji}>{emoji}</span>;
  }

  return (
    // eslint-disable-next-line @next/next/no-img-element -- public/emoji/twemoji の静的 SVG をそのまま配る（next/image 不要）
    <img
      src={src}
      alt={emoji}
      data-emoji={emoji}
      draggable={false}
      loading="lazy"
      decoding="async"
      className={className ? `nf-emoji-img ${className}` : "nf-emoji-img"}
      onError={() => setFailedSrc(src)}
    />
  );
}
