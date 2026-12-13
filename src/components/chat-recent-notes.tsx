import { ArrowUpRight, Check, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/i18n-provider";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { CHAT_RECENT_COUNT } from "@/types/notes";
import { recentPages } from "@/lib/notes-home-text";
import { MAX_MESSAGE_NOTES, type AttachedPage } from "@/types/chat";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { NOTE_COVERS, coverImageUrl, isPresetCover } from "@/lib/note-document";
import { pageKindOf } from "@/lib/page-kinds";
import { getDialogCacheEpoch } from "@/lib/dialog-cache";
import { getIdentityRevision, identityFetch } from "@/lib/web-identity";
import { usePageListRevalidation, type PageListRevalidateOutcome } from "@/lib/page-list-sync";

type RecentNote = AttachedPage & { cover?: string | null; coverPosition?: number | null; updatedAt: string };

export function ChatRecentNotes({ selected, disabled, lastEditor, onToggle, onOpen, onViewAll }: {
  selected: AttachedPage[];
  disabled: boolean;
  lastEditor?: Pick<NoteQueueHandle, "flush">;
  onToggle: (page: AttachedPage) => void;
  onOpen: (id: string) => void;
  onViewAll: () => void;
}) {
  const t = useT();
  const [pages, setPages] = useState<RecentNote[]>([]);
  const [revision, setRevision] = useState(0);
  const [mountedIdentity] = useState(() => ({ rev: getIdentityRevision(), epoch: getDialogCacheEpoch() }));
  // マウント時の識別子が変わった後（別タブでのログイン・ログアウト・削除）は読み直して混ぜない。
  const canRefresh = useCallback(() => (
    mountedIdentity.rev === getIdentityRevision() &&
    mountedIdentity.epoch === getDialogCacheEpoch()
  ), [mountedIdentity]);
  // 別タブでの新規作成・編集や、タブへ戻ったときにも読み直す（間隔と回数の決まりは page-list-sync.ts）。表示のたびに下で読むので、
  // 表示し始めたときの読み直しはしない。
  const refresh = useCallback(async (): Promise<PageListRevalidateOutcome> => {
    if (!canRefresh()) return "skipped";
    setRevision((value) => value + 1);
    return "ok";
  }, [canRefresh]);
  const pageListSync = usePageListRevalidation({ enabled: true, refreshOnEnable: false, canRun: canRefresh, run: refresh });
  useEffect(() => {
    const invalidate = () => setRevision((value) => value + 1);
    window.addEventListener("notefable:page-created", invalidate);
    window.addEventListener("notefable:page-updated", invalidate);
    return () => {
      window.removeEventListener("notefable:page-created", invalidate);
      window.removeEventListener("notefable:page-updated", invalidate);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const startedRev = getIdentityRevision();
    const startedEpoch = getDialogCacheEpoch();
    if (mountedIdentity.rev !== startedRev || mountedIdentity.epoch !== startedEpoch) {
      return;
    }
    pageListSync.readStarted();
    async function load() {
      // Leaving the editor can start a save. Fetch after it so the edited note ranks first.
      if (lastEditor) await lastEditor.flush();
      if (controller.signal.aborted) return;
      const response = await identityFetch("/api/pages?recent=1", { cache: "no-store", signal: controller.signal });
      if (!response.ok) return;
      const data = await response.json();
      if (controller.signal.aborted || startedRev !== getIdentityRevision() || startedEpoch !== getDialogCacheEpoch()) return;
      if (Array.isArray(data.pages)) setPages(recentPages<RecentNote>(data.pages, CHAT_RECENT_COUNT));
    }
    void load()
      .catch(() => { /* The optional shortcuts stay hidden when notes are unavailable. */ })
      .finally(() => { if (!controller.signal.aborted) pageListSync.readSettled(); });
    return () => controller.abort();
  }, [lastEditor, mountedIdentity, revision, pageListSync]);

  if (!pages.length) return null;
  return <section translate="no" className="chat-recent notion-page-column" aria-labelledby="chat-recent-title">
    <header>
      <h2 id="chat-recent-title">{t("Recently edited")}</h2>
      <button type="button" className="chat-recent-all" onClick={onViewAll}>{t("All pages")}<ChevronRight size={14} className="rtl-mirror" aria-hidden="true" /></button>
    </header>
    <ul>{pages.map(({ id, kind, title, icon, cover, coverPosition }) => {
      const attached = selected.some((page) => page.id === id);
      const name = title || t("Untitled");
      const resolvedKind = pageKindOf({ kind });
      const preset = isPresetCover(cover) ? NOTE_COVERS[cover] : null;
      const imageUrl = coverImageUrl(cover);
      // Every card keeps the same strip (the cover, or a kind-tinted one) so the row stays one size.
      return <li key={id}>
        <button type="button" className="notes-recent-card" aria-pressed={attached}
          disabled={disabled || (!attached && selected.length >= MAX_MESSAGE_NOTES)}
          onClick={() => onToggle({ id, kind, title, icon })}>
          <span className={`chat-recent-cover is-${resolvedKind}`} style={preset ? { background: preset } : undefined} aria-hidden="true">
            {/* eslint-disable-next-line @next/next/no-img-element -- 所有者確認付き API から返す private 画像のため next/image の最適化は使わない */}
            {imageUrl ? <img src={imageUrl} alt="" draggable={false} loading="lazy" className="notes-recent-cover-image" style={{ objectPosition: `center ${coverPosition ?? 50}%` }} /> : null}
          </span>
          <span aria-hidden="true" className="chat-recent-icon"><NoteIcon icon={icon} fallback={<PageKindIcon kind={resolvedKind} size={17} />} /></span>
          <span className="chat-recent-title">{name}</span>
          <span className="chat-recent-action">{attached && <Check size={12} aria-hidden="true" />}<span>{attached ? t("Attached") : t("Attach")}</span></span>
        </button>
        <button type="button" className="chat-recent-open" aria-label={t("Open {title}", { title: name })} onClick={() => onOpen(id)}>
          <span className="chat-recent-open-chip"><ArrowUpRight size={14} aria-hidden="true" /></span>
        </button>
      </li>;
    })}</ul>
  </section>;
}
