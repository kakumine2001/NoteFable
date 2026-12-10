"use client";

import { useRef, useState, type ReactNode } from "react";
import { FloatingEmojiPopover, floatingPositionFor, usePickerBackToClose, type FloatingPosition } from "@/components/emoji-picker";
import { useT } from "@/components/i18n-provider";
import { PageKindIcon } from "@/components/page-kind-icon";
import { noteIconImageUrl } from "@/lib/note-icon";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { useNoteQueueSelector } from "@/lib/use-note-queue";
import type { PageKind } from "@/types/notes";

// ノートのアイコン。絵文字はそのまま、アップロード画像は所有者確認付きの API から読む <img> にする。
// アイコンがないときは fallback（ファイルのアイコンなど）を出す。imageUrl を渡すと、その URL の画像にする（公開ページ用）。
// 公開ページでは、所有者 ID を含む画像のキーを渡さず、imageUrl（共有用の URL）だけを渡す（icon は絵文字か null）。
export function NoteIcon({ icon, fallback = null, imageUrl }: { icon: string | null | undefined; fallback?: ReactNode; imageUrl?: string | null }) {
  const src = imageUrl ?? noteIconImageUrl(icon);
  // eslint-disable-next-line @next/next/no-img-element -- 所有者確認付き API から返す private 画像のため next/image の最適化は使わない
  if (src) return <img src={src} alt="" draggable={false} loading="lazy" decoding="async" className="note-icon-image" />;
  if (!icon) return <>{fallback}</>;
  return <>{icon}</>;
}

// 上部バーのページ題名横のアイコン。ノート・ホワイトボード・スライドのどれでもここから絵文字 / 画像アイコンを替えられる。
export function PageTopbarIcon({ icon, kind, disabled = false, onChange }: {
  icon: string | null | undefined;
  kind?: PageKind;
  disabled?: boolean;
  onChange: (icon: string | null) => void;
}) {
  const t = useT();
  const [position, setPosition] = useState<FloatingPosition | null>(null);
  const open = position !== null && !disabled;
  const triggerRef = useRef<HTMLButtonElement>(null);
  usePickerBackToClose(open, () => setPosition(null));
  return (
    <span className="chat-icon-wrap">
      <button type="button" className="chat-icon-button" disabled={disabled} aria-label={t("Change icon")} title={t("Change icon")}
        aria-haspopup="dialog" aria-expanded={open} ref={triggerRef}
        onClick={(event) => setPosition(open ? null : floatingPositionFor(event.currentTarget.getBoundingClientRect()))}>
        <NoteIcon icon={icon} fallback={<PageKindIcon kind={kind} size={15} className="shrink-0 topbar-kind-icon" />} />
      </button>
      {open && position && (
        <FloatingEmojiPopover position={position} trigger={triggerRef} current={icon ?? null} allowUpload onChange={onChange} onClose={() => setPosition(null)} />
      )}
    </span>
  );
}

// 保存キューのアイコン（および一覧未確定時のロック状態）だけを購読する PageTopbarIcon。
export function SubscribedPageTopbarIcon({
  queue,
  kind,
  busy = false,
  lockedOverride,
  onChange,
}: {
  queue: NoteQueueHandle;
  kind?: PageKind;
  busy?: boolean;
  lockedOverride?: boolean;
  onChange: (icon: string | null) => void;
}) {
  const icon = useNoteQueueSelector(queue, (s) => s.content.icon);
  const queueLocked = useNoteQueueSelector(lockedOverride === undefined ? queue : undefined, (s) => Boolean(s.page.locked));
  const disabled = busy || (lockedOverride ?? queueLocked ?? false);
  return <PageTopbarIcon icon={icon} kind={kind} disabled={disabled} onChange={onChange} />;
}
