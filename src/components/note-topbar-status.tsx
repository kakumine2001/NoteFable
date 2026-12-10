"use client";

import { useT } from "@/components/i18n-provider";
import { PageTopbarIcon } from "@/components/note-icon";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { useNoteQueueSelector } from "@/lib/use-note-queue";
import type { PageKind } from "@/types/notes";

// 上部バー・分割表示の保存状態バッジ。保存キューの status だけを購読し、親を再描画させない。
export function NoteSaveStatusBadge({ queue }: { queue: NoteQueueHandle }) {
  const t = useT();
  const status = useNoteQueueSelector(queue, (s) => s.status);
  return (
    <span
      role="status"
      data-status={status}
      className={`notes-save-status ${status === "error" || status === "conflict" ? "has-error" : ""}`}
    >
      <span className="notes-save-dot" aria-hidden="true" />
      <span>{({ saved: t("Saved"), pending: t("Saving…"), saving: t("Saving…"), error: t("Not saved"), conflict: t("Conflict") })[status]}</span>
    </span>
  );
}

// 上部バーの現在ページ題名テキスト。保存キューの title だけを購読し、本文入力や保存状態の変化で再描画しない。
export function SubscribedPageTitleText({ queue, fallback }: { queue: NoteQueueHandle; fallback: string }) {
  const title = useNoteQueueSelector(queue, (s) => s.content.title);
  return <>{title || fallback}</>;
}

// 保存キューのアイコン（および一覧未確定時のロック状態）だけを購読する PageTopbarIcon。
export function SubscribedPageTopbarIcon({
  queue, kind, busy = false, lockedOverride, onChange,
}: {
  queue: NoteQueueHandle;
  kind?: PageKind;
  busy?: boolean;
  lockedOverride?: boolean;
  onChange: (icon: string | null) => void;
}) {
  const icon = useNoteQueueSelector(queue, (s) => s.content.icon);
  const queueLocked = useNoteQueueSelector(lockedOverride === undefined ? queue : undefined, (s) => Boolean(s.page.locked));
  return <PageTopbarIcon icon={icon} kind={kind} disabled={busy || (lockedOverride ?? queueLocked ?? false)} onChange={onChange} />;
}
