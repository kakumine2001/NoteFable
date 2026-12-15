"use client";

import { CloudAlert, CloudCheck, CloudUpload } from "lucide-react";
import { useT } from "@/components/i18n-provider";
import { PageTopbarIcon } from "@/components/note-icon";
import { displayPageTitle, isUntitledPageTitle } from "@/lib/page-title";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { useNoteQueueLocked, useNoteQueueSelector } from "@/lib/use-note-queue";
import type { PageKind } from "@/types/notes";

// 上部バー・分割表示の保存状態バッジ。保存とアップロードの状態だけを購読し、親を再描画させない。
export function NoteSaveStatusBadge({ queue }: { queue: NoteQueueHandle }) {
  const t = useT();
  const status = useNoteQueueSelector(queue, (s) => s.status);
  const uploading = useNoteQueueSelector(queue, (s) => s.uploadIds.size > 0);
  const failed = status === "error" || status === "conflict";
  const labels = { saved: t("Saved"), saving: t("Saving…"), uploading: t("Uploading…"), error: t("Not saved"), conflict: t("Conflict") };
  const label = uploading && !failed ? labels.uploading : labels[status === "pending" ? "saving" : status];
  const Icon = failed ? CloudAlert : status === "saved" ? CloudCheck : CloudUpload;
  return (
    <span
      role="status"
      data-status={status}
      data-labels={Object.values(labels).join("\n")}
      className={`notes-save-status ${failed ? "has-error" : ""}`}
      title={label}
    >
      <span className="notes-save-line">
        <span className="notes-save-dot" aria-hidden="true" />
        <Icon className="notes-save-icon" size={18} aria-hidden="true" />
        <span className="notes-save-label">{label}</span>
      </span>
    </span>
  );
}

// 上部バーの現在ページ題名テキスト。保存キューの title だけを購読し、本文入力や保存状態の変化で再描画しない。
export function SubscribedPageTitleText({ queue, kind }: { queue: NoteQueueHandle; kind?: PageKind }) {
  const title = useNoteQueueSelector(queue, (s) => s.content.title);
  const t = useT();
  return <span className={isUntitledPageTitle(title) ? "is-untitled" : undefined}>{displayPageTitle(title, t, kind)}</span>;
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
  const locked = useNoteQueueLocked(queue, lockedOverride);
  return <PageTopbarIcon icon={icon} kind={kind} disabled={busy || locked} onChange={onChange} />;
}
