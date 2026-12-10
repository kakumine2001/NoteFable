"use client";

import { useEffect, useRef, useState } from "react";
import { FloatingEmojiPopover, floatingPositionFor, usePickerBackToClose, type FloatingPosition } from "@/components/emoji-picker";
import { useT } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { useNoteQueueSelector } from "@/lib/use-note-queue";
import type { PageKind } from "@/types/notes";

// 上部バーで直接ページのアイコンと題名を編集する部品（ホワイトボードの全画面・分割表示で使用）。
// 普段は従来のパンくずタイトルと同じ見た目で、押すとそのまま題名入力・アイコン選択ができる。
export function TopbarPageTitle({
  kind,
  title,
  icon,
  editable,
  onTitleChange,
  onIconChange,
  ariaLabel,
}: {
  kind: PageKind;
  title: string;
  icon: string | null;
  editable: boolean;
  onTitleChange: (title: string) => void;
  onIconChange: (icon: string | null) => void;
  ariaLabel?: string;
}) {
  const t = useT();
  const [draft, setDraft] = useState(title === "Untitled" ? "" : title);
  const [picker, setPicker] = useState<FloatingPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const editing = useRef(false);
  usePickerBackToClose(picker !== null, () => setPicker(null));

  useEffect(() => {
    if (!editing.current) setDraft(title === "Untitled" ? "" : title);
  }, [title]);

  const placeholder = t("Untitled");

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="topbar-page-icon"
        disabled={!editable}
        aria-label={t("Change icon")}
        title={t("Change icon")}
        aria-haspopup="dialog"
        aria-expanded={picker !== null}
        onClick={(event) => setPicker(picker ? null : floatingPositionFor(event.currentTarget.getBoundingClientRect()))}
      >
        <NoteIcon icon={icon} fallback={<PageKindIcon kind={kind} size={15} className="topbar-kind-icon" />} />
      </button>
      <span className="topbar-page-title-box">
        <span className="topbar-page-title-sizer" aria-hidden="true">{draft || placeholder}</span>
        <input
          className="topbar-page-title-input"
          value={draft}
          readOnly={!editable}
          placeholder={placeholder}
          aria-label={ariaLabel ?? t("Whiteboard title")}
          maxLength={200}
          onFocus={() => { editing.current = true; }}
          onBlur={() => { editing.current = false; setDraft(title === "Untitled" ? "" : title); }}
          onChange={(event) => {
            const next = event.target.value.replace(/\r?\n/g, " ");
            setDraft(next);
            onTitleChange(next);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Enter" || event.key === "Escape") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
      </span>
      {picker && (
        <FloatingEmojiPopover
          position={picker}
          trigger={triggerRef}
          current={icon}
          allowUpload
          onChange={(next) => {
            onIconChange(next);
            setPicker(null);
          }}
          onClose={() => setPicker(null)}
        />
      )}
    </>
  );
}

// 保存キューの題名・アイコン（および一覧未確定時のロック状態）だけを購読する TopbarPageTitle。
export function SubscribedTopbarPageTitle({
  queue,
  kind,
  busy,
  lockedOverride,
  ariaLabel,
}: {
  queue: NoteQueueHandle;
  kind: PageKind;
  busy: boolean;
  lockedOverride?: boolean;
  ariaLabel?: string;
}) {
  const title = useNoteQueueSelector(queue, (s) => s.content.title);
  const icon = useNoteQueueSelector(queue, (s) => s.content.icon);
  const queueLocked = useNoteQueueSelector(lockedOverride === undefined ? queue : undefined, (s) => Boolean(s.page.locked));
  const editable = !busy && !(lockedOverride ?? queueLocked ?? false);
  return (
    <TopbarPageTitle
      kind={kind}
      title={title}
      icon={icon}
      editable={editable}
      ariaLabel={ariaLabel}
      onTitleChange={(nextTitle) => {
        const current = queue.readCurrent().content;
        if (nextTitle !== current.title) queue.edit({ ...current, title: nextTitle });
      }}
      onIconChange={(nextIcon) => {
        const current = queue.readCurrent().content;
        if (nextIcon !== current.icon) queue.edit({ ...current, icon: nextIcon });
      }}
    />
  );
}
