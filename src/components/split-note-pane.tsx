"use client";

import { ChevronDown, FileText, Lock, Maximize2, Plus, Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useBackToClose } from "@/lib/use-back-to-close";
import { foldSearchText } from "@/lib/search-fold";
import { useI18n } from "@/components/i18n-provider";
import { NotePageMenu } from "@/components/note-page-menu";
import { PageFindBar } from "@/components/page-find-bar";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { FIND_BARS_INTENT_HANDLERS } from "@/lib/lazy-dialogs";
import { NotesWorkspace } from "@/components/notes-workspace";
import { localizeSystemText } from "@/lib/i18n/translate";
import { drawNoteDiagram } from "@/lib/draw-diagram-jobs";
import { openSlidesWizard } from "@/lib/slides-wizard-jobs";
import { openPptxImport } from "@/lib/pptx-import-jobs";
import { dispatchSlidesCommand } from "@/lib/native-bridge";
import { isSlidesCommandHostReady, subscribeSlidesCommandHost } from "@/lib/slides/ai-context";
import { recentPages } from "@/lib/notes-home-text";
import { useLivePageList } from "@/lib/live-page-titles";
import type { useNotePages } from "@/lib/use-note-pages";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { useNoteQueueSelector } from "@/lib/use-note-queue";
import { pageKindFeatures, pageKindOf, type PageKind } from "@/lib/page-kinds";
import { pageSettingsOf, type NotePageSummary } from "@/types/notes";
import type { PageSelection } from "@/lib/page-ai/types";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { SubscribedTopbarPageTitle } from "@/components/topbar-page-title";
import { NoteSaveStatusBadge } from "@/components/note-topbar-status";

type SplitNotePaneProps = {
  notes: ReturnType<typeof useNotePages>;
  model: string;
  reasoning: string;
  onSelectNote: (id: string, reveal?: string) => void;
  // バックリンクの会話を左のチャットで開く。
  onOpenChat: (id: string, messageId?: string) => void;
  onCreateNote: (parentId?: string) => void;
  onOpenFullView: (id: string) => void;
  onOpenHistory: (id: string) => void;
  onShareNote?: (id: string) => void;
  onMoveNote: (id: string) => void;
  onCopyMarkdownNote?: (id: string) => boolean | void | Promise<boolean | void>;
  onExportNote: (id: string) => void;
  onTrashNote: (id: string) => void;
  onAskSelectionInChat: (selection: PageSelection) => void;
  onClose: () => void;
};

// 分割表示ヘッダーのページ選択ボタン内アイコン＋題名。キューの title / icon だけを購読し、本文入力で親を再描画させない。
export function SubscribedSplitPickerLabel({
  queue,
  fallbackTitle,
  fallbackIcon,
  kind,
}: {
  queue: NoteQueueHandle | undefined;
  fallbackTitle: string;
  fallbackIcon: string | null;
  kind?: PageKind;
}) {
  const liveTitle = useNoteQueueSelector(queue, (s) => s.content.title.trim());
  const liveIcon = useNoteQueueSelector(queue, (s) => s.content.icon);
  const { t } = useI18n();
  const currentTitle = liveTitle ?? fallbackTitle;
  const currentIcon = liveIcon ?? fallbackIcon;
  return (
    <>
      <span className="shrink-0 text-[15px] leading-none" aria-hidden="true">
        <NoteIcon icon={currentIcon} fallback={<PageKindIcon kind={kind} size={15} />} />
      </span>
      <span className={pageTitleClassName("truncate", currentTitle)}>{displayPageTitle(currentTitle, t, kind)}</span>
    </>
  );
}

// デスクトップ幅でチャットの右側に並べるノートパネル。
// 既存の useNotePages と NotesWorkspace をそのまま共有するため、左のチャットで提案を適用すると右側が即座に更新される。
export function SplitNotePane({
  notes,
  model,
  reasoning,
  onSelectNote,
  onOpenChat,
  onCreateNote,
  onOpenFullView,
  onOpenHistory,
  onShareNote,
  onMoveNote,
  onCopyMarkdownNote,
  onExportNote,
  onTrashNote,
  onAskSelectionInChat,
  onClose,
}: SplitNotePaneProps) {
  const { t } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);
  useBackToClose(pickerOpen, () => setPickerOpen(false));
  // ページ内検索（PageFindBar）を開いたページ。別のページに替えたら消える。
  const [findPageId, setFindPageId] = useState<string | null>(null);
  const findOpen = findPageId !== null && findPageId === notes.activeId;
  // 離れたら閉じたことにする（同じページへ戻ったときに、空の欄がひとりでに出ないように）。
  if (findPageId !== null && !findOpen) setFindPageId(null);
  const [query, setQuery] = useState("");
  const pickerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const paneRef = useRef<HTMLElement>(null);
  const pickerId = useId();

  // 題名の入力中に一覧より先に進んでいる題名を重ねる（ページ選択を開いたときなど、描き直すたびに今の題名になる）。
  const pages = useLivePageList(notes.pages);
  const activeSummary: NotePageSummary | undefined = notes.activeId
    ? pages.find((page) => page.id === notes.activeId)
    : undefined;
  const activeSlidesId = activeSummary && pageKindOf(activeSummary) === "slides" ? activeSummary.id : null;
  const slidesEditorReady = useSyncExternalStore(
    subscribeSlidesCommandHost,
    () => isSlidesCommandHostReady(activeSlidesId),
    () => false,
  );
  const activeSlidesReady = Boolean(
    activeSummary &&
    notes.active?.pageId === activeSummary.id &&
    (pageKindOf(activeSummary) !== "slides" || slidesEditorReady),
  );
  const activeSettings = pageSettingsOf(activeSummary);
  const recent = useMemo(() => recentPages(pages, 8), [pages]);

  const filteredPages = useMemo(() => {
    const trimmed = foldSearchText(query.trim());
    if (!trimmed) return pages.slice(0, 60);
    return pages.filter((page) => foldSearchText(displayPageTitle(page.title, t, page.kind)).includes(trimmed)).slice(0, 60);
  }, [pages, query, t]);

  useEffect(() => {
    if (!pickerOpen) return;
    queueMicrotask(() => searchInputRef.current?.focus());
    const onPointerDown = (event: MouseEvent) => {
      if (!pickerRef.current?.contains(event.target as Node)) setPickerOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setPickerOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [pickerOpen]);

  const currentKind = activeSummary?.kind ?? notes.active?.kind;

  // 右上の × で閉じるとき、フォーカスがペインと一緒に消えて body に落ちないよう、先に上部バーの分割表示のボタン（開き直す場所）へ移す。
  // フォーカスがペインの外（左のチャットなど）にあるときは動かさない。
  const closePane = () => {
    const pane = paneRef.current;
    const active = document.activeElement;
    if (pane && (!active || active === document.body || pane.contains(active))) {
      document.querySelector<HTMLElement>("[data-split-view-toggle]")?.focus({ preventScroll: true });
    }
    onClose();
  };

  return (
    <aside ref={paneRef} className="workspace-split-note" aria-label={t("Workspace")}>
      <header className="notion-topbar workspace-split-header">
        <div className="relative min-w-0 flex-1" ref={pickerRef}>
          {notes.active && (activeSummary?.kind ?? notes.active.kind) === "whiteboard" ? (
            <div className="workspace-split-title-row">
              <SubscribedTopbarPageTitle
                key={notes.active.pageId}
                queue={notes.active}
                kind="whiteboard"
                busy={notes.busy}
                lockedOverride={activeSettings.locked}
              />
              <button
                type="button"
                className="workspace-split-picker-chevron"
                aria-haspopup="listbox"
                aria-expanded={pickerOpen}
                aria-controls={pickerId}
                aria-label={t("Switch page")}
                title={t("Switch page")}
                onClick={() => { setQuery(""); setPickerOpen((open) => !open); }}
              >
                <ChevronDown size={14} aria-hidden="true" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              className="workspace-split-picker-trigger"
              aria-haspopup="listbox"
              aria-expanded={pickerOpen}
              aria-controls={pickerId}
              onClick={() => { setQuery(""); setPickerOpen((open) => !open); }}
            >
              <SubscribedSplitPickerLabel
                queue={notes.active}
                fallbackTitle={activeSummary?.title ?? t("Workspace")}
                fallbackIcon={activeSummary?.icon ?? null}
                kind={currentKind}
              />
              <ChevronDown size={14} className="shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />
            </button>
          )}
          {pickerOpen && (
            <div id={pickerId} className="workspace-split-picker" role="dialog" aria-label={t("Switch page")}>
              <div className="workspace-split-picker-search">
                <Search size={14} className="shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />
                <input
                  ref={searchInputRef}
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t("Filter pages…")}
                  className="min-w-0 flex-1 bg-transparent text-sm text-[var(--notion-text)] outline-none placeholder:text-[var(--notion-faint)]"
                />
              </div>
              <button
                type="button"
                className="chat-menu-item workspace-split-picker-new"
                disabled={notes.busy}
                onClick={() => { setPickerOpen(false); onCreateNote(); }}
              >
                <Plus size={15} aria-hidden="true" />
                <span>{t("New note")}</span>
              </button>
              <hr className="chat-menu-divider" />
              <div className="workspace-split-picker-list" role="listbox">
                {filteredPages.length ? filteredPages.map((page) => (
                  <button
                    key={page.id}
                    type="button"
                    role="option"
                    aria-selected={page.id === notes.activeId}
                    className={`chat-menu-item${page.id === notes.activeId ? " is-selected" : ""}`}
                    onPointerEnter={(event) => { if (event.pointerType !== "touch") notes.prefetch(page.id, false); }}
                    onPointerLeave={() => notes.cancelPrefetch(page.id)}
                    onPointerDown={(event) => { if (event.pointerType !== "touch" && event.button === 0) notes.prefetch(page.id, true); }}
                    onFocus={() => notes.prefetch(page.id, true)}
                    onClick={() => { setPickerOpen(false); onSelectNote(page.id); }}
                  >
                    <span className="shrink-0 text-[14px] leading-none" aria-hidden="true">
                      <NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} />
                    </span>
                    <span className={pageTitleClassName("truncate", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                  </button>
                )) : (
                  <p className="px-3 py-2 text-xs text-[var(--notion-muted)]">{t("No results")}</p>
                )}
              </div>
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {activeSummary && activeSettings.locked && (
            <button
              type="button"
              className="notes-locked-button"
              disabled={notes.busy}
              onClick={() => void notes.updateSettings(activeSummary.id, { locked: false })}
              aria-label={t("Unlock page")}
              title={t("Unlock page")}
            >
              <Lock size={14} />
            </button>
          )}
          {activeSummary && (
            <button
              type="button"
              className="notion-icon-button grid"
              {...FIND_BARS_INTENT_HANDLERS}
              onClick={() => setFindPageId(activeSummary.id)}
              data-page-find-trigger=""
              aria-label={t("Find in page")}
              title={t("Find in page")}
            >
              <Search size={18} />
            </button>
          )}
          {notes.active && <NoteSaveStatusBadge queue={notes.active} />}
          {activeSummary && (
            <NotePageMenu
              page={activeSummary}
              busy={notes.busy}
              error={notes.groupError}
              onSettings={(settings) => void notes.updateSettings(activeSummary.id, settings)}
              onPresent={() => dispatchSlidesCommand({ action: "present" })}
              onExportSlides={(format) => dispatchSlidesCommand({ action: "export", format })}
              slidesReady={activeSlidesReady}
              onShare={onShareNote && pageKindFeatures(pageKindOf(activeSummary)).publicShare ? () => onShareNote(activeSummary.id) : undefined}
              onHistory={notes.active && notes.activeId ? () => onOpenHistory(notes.activeId!) : undefined}
              onFavorite={(favorite) => void notes.setFavorite(activeSummary.id, favorite)}
              onDuplicate={() => void notes.duplicate(activeSummary.id)}
              onAddSubpage={() => onCreateNote(activeSummary.id)}
              // サーバーは保存済みのノートを読むので、入力中の内容を先に保存してから始める（窓は page.tsx の DrawDiagramHost）。
              onDrawDiagram={() => void drawNoteDiagram(activeSummary.id, model, () => (notes.active?.pageId === activeSummary.id ? notes.active.flush() : Promise.resolve(true)))}
              onGenerateSlides={() => openSlidesWizard({ entry: { type: "note", pageId: activeSummary.id, title: activeSummary.title, icon: activeSummary.icon }, model })}
              onImportPptx={() => openPptxImport({ groupId: activeSummary.groupId })}
              onMove={() => onMoveNote(activeSummary.id)}
              onCopyMarkdown={onCopyMarkdownNote ? () => onCopyMarkdownNote(activeSummary.id) : undefined}
              onExport={() => onExportNote(activeSummary.id)}
              onTrash={() => onTrashNote(activeSummary.id)}
            />
          )}
          {notes.activeId && (
            <button
              type="button"
              className="notion-icon-button grid"
              onClick={() => onOpenFullView(notes.activeId!)}
              aria-label={t("Open in full view")}
              title={t("Open in full view")}
            >
              <Maximize2 size={17} />
            </button>
          )}
          <button
            type="button"
            className="notion-icon-button grid"
            onClick={closePane}
            data-close-split=""
            aria-label={t("Close split view")}
            title={t("Close split view")}
          >
            <X size={18} />
          </button>
        </div>
        {findOpen && findPageId && <PageFindBar key={findPageId} pageId={findPageId} onClose={() => setFindPageId(null)} />}
      </header>

      {notes.active && notes.activeId ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <NotesWorkspace
            notes={notes}
            listMode={false}
            split
            model={model}
            reasoning={reasoning}
            onOpen={onSelectNote}
            onOpenChat={onOpenChat}
            onCreate={() => onCreateNote()}
            onWorkspaceChange={() => {}}
            onAskSelectionInChat={onAskSelectionInChat}
          />
        </div>
      ) : notes.loading ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <p className="notes-loading">{t("Loading page…")}</p>
        </div>
      ) : (
        <div className="workspace-split-empty">
          {/* ノートを開いていない間は NotesWorkspace が無いので、読み込み・取り込みの失敗はここで出す。 */}
          {notes.error && <div className="notion-error mb-4" role="alert">{localizeSystemText(notes.error, t)}<button type="button" className="notion-button ml-3" onClick={() => void notes.load()}>{t("Retry")}</button></div>}
          {notes.actionError && <div className="notion-error mb-4" role="alert">{localizeSystemText(notes.actionError, t)}<button type="button" className="notion-button ml-3" onClick={notes.dismissActionError}>{t("Close")}</button></div>}
          <FileText size={26} strokeWidth={1.4} className="text-[var(--notion-faint)]" />
          <p className="mt-3 text-sm text-[var(--notion-muted)]">
            {t("Open a page beside this chat to read and edit while talking with AI.")}
          </p>
          <button type="button" className="notes-empty-new mt-4" disabled={notes.busy} onClick={() => onCreateNote()}>
            <Plus size={16} />{t("New note")}
          </button>
          {recent.length > 0 && (
            <div className="workspace-split-recent">
              <p className="chat-section-label">{t("Recently edited")}</p>
              <ul className="space-y-1">
                {recent.map((page) => (
                  <li key={page.id}>
                    <button type="button" className="chat-menu-item"
                      onPointerEnter={(event) => { if (event.pointerType !== "touch") notes.prefetch(page.id, false); }}
                      onPointerLeave={() => notes.cancelPrefetch(page.id)}
                      onPointerDown={(event) => { if (event.pointerType !== "touch" && event.button === 0) notes.prefetch(page.id, true); }}
                      onFocus={() => notes.prefetch(page.id, true)}
                      onClick={() => onSelectNote(page.id)}>
                      <span className="shrink-0 text-[14px] leading-none" aria-hidden="true"><NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} /></span>
                      <span className={pageTitleClassName("truncate", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </aside>
  );
}
