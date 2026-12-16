import { ArrowUpRight, Check, ChevronRight } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { CHAT_RECENT_COUNT } from "@/types/notes";
import { recentPages } from "@/lib/notes-home-text";
import { MAX_MESSAGE_NOTES, type AttachedPage } from "@/types/chat";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { NOTE_COVERS, coverImageUrl, isPresetCover } from "@/lib/note-document";
import { pageKindOf } from "@/lib/page-kinds";
import { getDialogCacheEpoch, subscribeDialogCacheClear } from "@/lib/dialog-cache";
import { getIdentityRevision, identityFetch, subscribeCrossTabIdentityChange } from "@/lib/web-identity";
import { usePageListRevalidation, type PageListRevalidateOutcome } from "@/lib/page-list-sync";

type RecentNote = AttachedPage & { cover?: string | null; coverPosition?: number | null; updatedAt: string };

// 識別子（別タブでのログイン・ログアウト・削除で rev、アカウントの切り替わりで epoch が進む）。
type IdentityStamp = { rev: number; epoch: number };
const readIdentity = (): IdentityStamp => ({ rev: getIdentityRevision(), epoch: getDialogCacheEpoch() });
const sameIdentity = (a: IdentityStamp, b: IdentityStamp) => a.rev === b.rev && a.epoch === b.epoch;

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
  // 表示し始めたときの識別子。開いていたエディターの保存（lastEditor.flush）は、この識別子のままの間だけ先に済ませる
  // （別タブで識別子が変わった後に、前の利用者の編集を新しい識別子で送らない）。
  const [mountedIdentity] = useState(readIdentity);
  // いま表示しているカードの識別子。変わったらカードを外し、新しい識別子で読み直す（前の識別子の応答は捨てる）。
  const identityRef = useRef(mountedIdentity);
  const lastEditorRef = useRef(lastEditor);
  const loadSeq = useRef(0);
  const loadController = useRef<AbortController | null>(null);
  useEffect(() => { lastEditorRef.current = lastEditor; }, [lastEditor]);

  const canRefresh = useCallback(() => sameIdentity(identityRef.current, readIdentity()), []);

  // 最近のページを読む。新しい読み込みが始まると前のものは取り消す（遅れて届いた応答で戻さない）。結果は page-list-sync の
  // 試し直しの判断に使う：失敗（非 2xx・通信エラー・読めない本文）は "failed"、取り消し・古くなった・識別子が変わったは "skipped"。
  const loadRecent = useCallback(async (): Promise<PageListRevalidateOutcome> => {
    const identity = readIdentity();
    if (!sameIdentity(identity, identityRef.current)) return "skipped";
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    const seq = ++loadSeq.current;
    const current = () => (
      !controller.signal.aborted &&
      seq === loadSeq.current &&
      sameIdentity(identity, identityRef.current) &&
      sameIdentity(identity, readIdentity())
    );
    try {
      // Leaving the editor can start a save. Fetch after it so the edited note ranks first.
      const editor = lastEditorRef.current;
      if (editor && sameIdentity(identity, mountedIdentity)) await editor.flush();
      if (!current()) return "skipped";
      const response = await identityFetch("/api/pages?recent=1", { cache: "no-store", signal: controller.signal });
      if (!current()) return "skipped";
      if (!response.ok) return "failed";
      const data = await response.json();
      if (!current()) return "skipped";
      if (!Array.isArray(data?.pages)) return "failed";
      setPages(recentPages<RecentNote>(data.pages, CHAT_RECENT_COUNT));
      return "ok";
    } catch {
      // The optional shortcuts stay as they are (hidden when none were read) when notes are unavailable.
      return current() ? "failed" : "skipped";
    } finally {
      if (loadController.current === controller) loadController.current = null;
    }
  }, [mountedIdentity]);

  // 別タブでの新規作成・編集や、タブへ戻ったときにも読み直す（間隔と回数・失敗時の試し直しの決まりは page-list-sync.ts）。
  // 表示のたびに下で読むので、表示し始めたときの読み直しはしない。
  const pageListSync = usePageListRevalidation({ enabled: true, refreshOnEnable: false, canRun: canRefresh, run: loadRecent });

  useEffect(() => {
    const invalidate = () => setRevision((value) => value + 1);
    window.addEventListener("notefable:page-created", invalidate);
    window.addEventListener("notefable:page-updated", invalidate);
    return () => {
      window.removeEventListener("notefable:page-created", invalidate);
      window.removeEventListener("notefable:page-updated", invalidate);
    };
  }, []);

  // 別タブでのログイン・ログアウト・削除、アカウントの切り替わり：前の識別子のカード（題名・アイコン・カバー）をすぐ外し、
  // 読み込み中の応答は捨て、新しい識別子で読み直す（見えているときに、いつもの間隔で。ページ全体は読み直さない）。
  useEffect(() => {
    const onIdentityChange = () => {
      const next = readIdentity();
      if (sameIdentity(next, identityRef.current)) return;
      identityRef.current = next;
      loadSeq.current += 1;
      loadController.current?.abort();
      setPages([]);
      pageListSync.remoteChanged();
    };
    const offCrossTab = subscribeCrossTabIdentityChange(onIdentityChange);
    const offCacheClear = subscribeDialogCacheClear(onIdentityChange);
    return () => {
      offCrossTab();
      offCacheClear();
    };
  }, [pageListSync]);

  useEffect(() => {
    if (!canRefresh()) return;
    let active = true;
    // 描画を終えてから読み始める（use-note-pages.ts の初回読み込みと同じ）。
    queueMicrotask(() => {
      if (!active) return;
      pageListSync.readStarted();
      void loadRecent().then((outcome) => { if (active) pageListSync.readSettled(outcome); });
    });
    return () => {
      active = false;
      loadController.current?.abort();
    };
  }, [canRefresh, lastEditor, loadRecent, revision, pageListSync]);

  if (!pages.length) return null;
  return <section translate="no" className="chat-recent notion-page-column" aria-labelledby="chat-recent-title">
    <header>
      <h2 id="chat-recent-title">{t("Recently edited")}</h2>
      <button type="button" className="chat-recent-all" onClick={onViewAll}>{t("All pages")}<ChevronRight size={14} className="rtl-mirror" aria-hidden="true" /></button>
    </header>
    <ul>{pages.map(({ id, kind, title, icon, cover, coverPosition }) => {
      const attached = selected.some((page) => page.id === id);
      const name = displayPageTitle(title, t, kind);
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
          <span className={pageTitleClassName("chat-recent-title", title)}>{name}</span>
          <span className="chat-recent-action">{attached && <Check size={12} aria-hidden="true" />}<span>{attached ? t("Attached") : t("Attach")}</span></span>
        </button>
        <button type="button" className="chat-recent-open" aria-label={t("Open {title}", { title: name })} onClick={() => onOpen(id)}>
          <span className="chat-recent-open-chip"><ArrowUpRight size={14} aria-hidden="true" /></span>
        </button>
      </li>;
    })}</ul>
  </section>;
}
