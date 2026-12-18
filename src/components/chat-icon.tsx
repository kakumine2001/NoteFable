"use client";

import { MessageSquareText } from "lucide-react";
import { useRef, useState } from "react";
import { EmojiGlyph } from "@/components/emoji-glyph";
import { FloatingEmojiPopover, floatingPositionFor, usePickerBackToClose, type FloatingPosition } from "@/components/emoji-picker";
import { useT } from "@/components/i18n-provider";

type ChatIconProps = {
  icon: string | null | undefined;
  onChange: (icon: string | null) => void;
};

// 上部バーのタイトル横のアイコン。スマホでも押せる大きさにし、押すと絵文字の選択を開く。
export function ChatTopbarIcon({ icon, onChange }: ChatIconProps) {
  const t = useT();
  const [position, setPosition] = useState<FloatingPosition | null>(null);
  const open = position !== null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  usePickerBackToClose(open, () => setPosition(null));
  return (
    <span className="chat-icon-wrap">
      <button type="button" className="chat-icon-button" aria-label={t("Change chat icon")} title={t("Change icon")} aria-haspopup="dialog" aria-expanded={open} ref={triggerRef}
        onClick={(event) => setPosition(open ? null : floatingPositionFor(event.currentTarget.getBoundingClientRect()))}>
        {icon ? <span className="chat-icon-emoji"><EmojiGlyph emoji={icon} /></span> : <MessageSquareText size={15} />}
      </button>
      {position && <FloatingEmojiPopover position={position} trigger={triggerRef} current={icon ?? null} onChange={onChange} onClose={() => setPosition(null)} />}
    </span>
  );
}

// 会話ページ見出しの左に出すアイコン。未設定のときは既定の吹き出しを出し、押して絵文字を変えられる。
// 見出しの文字サイズに合わせて大きさが変わるので、<h1> の中の先頭に置く。
export function ChatTitleIcon({ icon, onChange }: ChatIconProps) {
  const t = useT();
  const [position, setPosition] = useState<FloatingPosition | null>(null);
  const open = position !== null;
  const triggerRef = useRef<HTMLButtonElement>(null);
  usePickerBackToClose(open, () => setPosition(null));
  return (
    <span className="chat-icon-wrap chat-title-icon">
      <button type="button" className="chat-title-icon-button" aria-label={t("Change chat icon")} title={t("Change icon")} aria-haspopup="dialog" aria-expanded={open} ref={triggerRef}
        onClick={(event) => setPosition(open ? null : floatingPositionFor(event.currentTarget.getBoundingClientRect()))}>
        {icon ? <span className="chat-title-emoji"><EmojiGlyph emoji={icon} /></span> : <MessageSquareText size="0.7em" strokeWidth={1.8} />}
      </button>
      {position && <FloatingEmojiPopover position={position} trigger={triggerRef} current={icon ?? null} onChange={onChange} onClose={() => setPosition(null)} />}
    </span>
  );
}
