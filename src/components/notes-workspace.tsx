"use client";

// ごみ箱と履歴の共用 CSS は、履歴の先読みに失敗してもほかの小窓を開けるよう先に読む。
import "@/components/note-trash-history.css";
import type { Block } from "@blocknote/core";
import { LayoutGrid, RefreshCw, Upload } from "lucide-react";
import dynamic from "next/dynamic";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type ComponentType, type RefObject } from "react";
import { isImeKeyEvent } from "@/lib/ime";
import { useAccount } from "@/lib/account-store";
import { focusNewNoteTitle, trackNotePosition, type NoteEditorConnection, type NoteEditorHandle } from "@/lib/note-position";
import type { NoteAnswerEditor } from "@/components/note-answer-insertion";
import { LazyCanvasPagePlaceholder } from "@/lib/lazy-dialogs";
import { CANVAS_EDITORS, pageEditor, type CanvasEditorProps } from "@/components/canvas-editors";
import { flushCanvasEditors } from "@/lib/canvas-flush";
import { isChunkLoadFailedMessage, reloadPage } from "@/lib/chunk-load-error";
import {
  applyExplicitSelection, applyLiveSelection, clearActiveSelection, resolveActiveSelection, restoreDismissedLiveSelection, type CanvasAiSelectionState,
} from "@/lib/canvas-selection-state";
import { PageAssistant } from "@/components/page-assistant";
import { NoteFloatingToc } from "@/components/note-floating-toc";
import { NotePageHeader } from "@/components/note-page-header";
import { NewPageButtons, NotesHome } from "@/components/notes-home";
import { WorkspaceAiEntry } from "@/components/ai-generate-panel";
import type { AiGenerateKind } from "@/lib/ai-generate";
import type { ProjectEditorPayload } from "@/components/project-editor-dialog";
import { WorkspaceSwitch, type WorkspaceView } from "@/components/workspace-nav";
import type { ChatProjectSummary } from "@/types/chat";
import { applyCanvasEditorChange, type useNotePages } from "@/lib/use-note-pages";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { sameJson } from "@/lib/same-json";
import { editQueueField, useNoteQueueLocked, useNoteQueueSelector, useNoteQueueSnapshot } from "@/lib/use-note-queue";
import { useI18n, useT } from "@/components/i18n-provider";
import { localizeSystemText } from "@/lib/i18n/translate";
import { StorageLimitPrompt } from "@/components/guest-limit-prompt";
import { nativeCanEditPageMeta, nativeCanOpenChat, nativeCanOpenPage, nativeCanShowStorageLimit, postToNative } from "@/lib/native-bridge";
import { NoteBacklinksSection } from "@/components/note-backlinks";
import { SLIDES_EVENTS } from "@/lib/slides/ai-context";
import { creatablePageKinds, isCanvasKind, pageKindFeatures, pageKindOf, type CanvasKind } from "@/lib/page-kinds";
import { resolveWorkspaceLoadPhase, type NewPageRequest } from "@/lib/workspace-sections";
import { STORAGE_LIMIT_EVENT, type StorageLimitDetail } from "@/lib/storage-limit-client";
import { pageSettingsOf, type NotePageSummary } from "@/types/notes";
import type { PageSelection } from "@/lib/page-ai/types";
import { normalizeQuote } from "@/lib/chat-quote";

const NoteEditor = pageEditor("note", EditorLoading);
// ノートの一時放映は「放映」を押したときだけ読み込む（通常のノート表示の初回バンドルにスライドのコード・CSS を入れない）。
const NotePresentPlayer = dynamic(() => import("@/components/slides/note-present-player"), { ssr: false });

function NotePresentationBridge({
  queue, activeSummary, embedded, onOpenSaved,
}: {
  queue: NoteQueueHandle;
  activeSummary: NotePageSummary | undefined;
  embedded: boolean;
  onOpenSaved: (id: string) => void;
}) {
  const [presenting, setPresenting] = useState(false);
  useEffect(() => {
    const onCommand = (event: Event) => {
      const detail = (event as CustomEvent<{ action?: string }>).detail;
      if (detail?.action === "present") setPresenting(true);
    };
    window.addEventListener(SLIDES_EVENTS.command, onCommand);
    return () => window.removeEventListener(SLIDES_EVENTS.command, onCommand);
  }, []);
  // 放映している間だけキューを購読する（ふだんの本文入力では描き直さない）。
  const snap = useNoteQueueSnapshot(presenting ? queue : undefined);
  if (!presenting || !snap) return null;
  return (
    <NotePresentPlayer
      title={snap.content.title}
      icon={snap.content.icon}
      blocks={snap.content.blocks}
      parentId={activeSummary && activeSummary.parentId !== undefined ? activeSummary.parentId : (snap.page.parentId ?? null)}
      groupId={activeSummary ? activeSummary.groupId : (snap.page.groupId ?? null)}
      embedded={embedded}
      onExit={() => setPresenting(false)}
      onSaved={(id) => { setPresenting(false); onOpenSaved(id); }}
    />
  );
}

function EditorLoading() {
  const t = useT();
  return <p className="notes-loading">{t("Loading editor…")}</p>;
}

// エディターから届いたブロックが、いま保存キューが持つ内容と変わらないか。空のノート（[]）は、エディターが空の段落を 1 つ足して返すので、それも同じとみなす。
function isUnchanged(next: Block[], current: Block[]) {
  if (sameJson(next, current)) return true;
  const [only] = next;
  return current.length === 0 && next.length === 1 && only.type === "paragraph" && Array.isArray(only.content) && only.content.length === 0 && only.children.length === 0;
}

// ノートの画像・ファイル・カバー・アイコンが容量の上限で断られたときの案内（storage-limit-client.ts のイベント）。
// アプリに埋め込んだ編集画面では、案内を出せるアプリならアプリの画面に任せ、古いアプリでは理由だけを出す（ボタンなし）。
function NoteStorageLimitNotice({ embedded }: { embedded: boolean }) {
  const [limit, setLimit] = useState<StorageLimitDetail | null>(null);
  useEffect(() => {
    const onLimit = (event: Event) => {
      const detail = (event as CustomEvent<StorageLimitDetail>).detail;
      if (!detail) return;
      if (embedded && nativeCanShowStorageLimit() && postToNative({ type: "storageLimit", tier: detail.tier, used: detail.used, limit: detail.limit })) return;
      setLimit(detail);
    };
    window.addEventListener(STORAGE_LIMIT_EVENT, onLimit);
    return () => window.removeEventListener(STORAGE_LIMIT_EVENT, onLimit);
  }, [embedded]);
  if (!limit) return null;
  // 長いノートの下の方で貼り付けたときも見えるよう、書き出しの失敗と同じくスクロールする領域の上端に留める。
  return <div className="notes-storage-limit notes-column pt-6"><StorageLimitPrompt limit={limit} actions={!embedded} className="" onClose={() => setLimit(null)} /></div>;
}

// 保存できなかった・衝突したときの案内（ノートとホワイトボード・スライドで共通）。衝突は「新しいページとして保存」か「最新版を読み込む」。
// キューの error と conflict 状態だけを購読し、通常の入力・保存では再描画しない。
export function NoteSaveWarnings({ notes, wrapperClassName }: { notes: ReturnType<typeof useNotePages>; wrapperClassName?: string }) {
  const t = useT();
  const { active, busy, backupError } = notes;
  const error = useNoteQueueSelector(active, (s) => s.error) ?? "";
  const isConflict = useNoteQueueSelector(active, (s) => s.status === "conflict") ?? false;
  const rejectedBlocks = useNoteQueueSelector(active, (s) => s.hasRejectedBlocks) ?? false;
  if (!active || (!backupError && !error)) return null;
  const content = <>
    {backupError && <div className="notion-warning mb-4" role="alert">{t(backupError)}</div>}
    {!!error && <div className="notion-warning mb-5" role="alert">
      <p>{localizeSystemText(error, t)}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        {isConflict
          ? <button type="button" className="notion-button" disabled={busy} onClick={() => void notes.create(true)}>{t("Save as new page")}</button>
          : <button type="button" className="notion-button inline-flex items-center gap-2" disabled={busy} onClick={() => void active.flush()}><RefreshCw size={13} />{t("Retry save")}</button>}
        {(isConflict || rejectedBlocks) && <button type="button" className="notion-button" disabled={busy}
          onClick={() => { if (window.confirm(t("Discard this unsaved draft and load the latest version?"))) void notes.loadLatest(); }}>{t("Load latest")}</button>}
      </div>
    </div>}
  </>;
  return wrapperClassName ? <div className={wrapperClassName}>{content}</div> : content;
}

function fitNoteTitle(element: HTMLTextAreaElement) {
  if (!element.clientWidth) return;
  element.style.height = "auto";
  element.style.height = `${element.scrollHeight}px`;
}

// ノートヘッダー（題名・アイコン・カバー）。キューの該当フィールドだけを購読し、本文入力で再描画しない。
export function SubscribedNotePageHeader({
  queue, editable, titleRef, editorRef, inlineCover, inlineIcon, embedded = false, workspaceHidden = false,
}: {
  queue: NoteQueueHandle;
  editable: boolean;
  inlineCover?: boolean;
  inlineIcon?: boolean;
  titleRef: RefObject<HTMLTextAreaElement | null>;
  editorRef: NoteEditorConnection;
  embedded?: boolean;
  workspaceHidden?: boolean;
}) {
  const title = useNoteQueueSelector(queue, (s) => s.content.title);
  const icon = useNoteQueueSelector(queue, (s) => s.content.icon);
  const cover = useNoteQueueSelector(queue, (s) => s.content.cover);
  const coverPosition = useNoteQueueSelector(queue, (s) => s.content.coverPosition);
  const generation = useNoteQueueSelector(queue, (s) => s.generation);
  // 題名の高さを中身に合わせる（開いたとき・題名が変わったとき）。題名を購読するこの部品で行い、題名の入力で親の NotesWorkspace
  // （エディター列全体）を描き直さない。ページの切り替え・読み込みの後は key でこの部品ごと作り直されるので、開いたときにも合わせる。
  useLayoutEffect(() => {
    if (!workspaceHidden && titleRef.current) fitNoteTitle(titleRef.current);
  }, [title, titleRef, workspaceHidden]);
  // 回転、分割の幅変更、サイドバーの開閉でも折り返し行数が変わる。
  useLayoutEffect(() => {
    const element = titleRef.current;
    if (workspaceHidden || !element || typeof ResizeObserver === "undefined") return;
    let width = element.clientWidth;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => fitNoteTitle(element));
    });
    observer.observe(element);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [titleRef, workspaceHidden]);
  useLayoutEffect(() => {
    // チャットへ切り替えると裏のエディターは残る。非表示で高さが 0 になる前に位置を記録する。
    if (workspaceHidden || !titleRef.current) return;
    return trackNotePosition(queue, generation, titleRef.current, editorRef, embedded);
  }, [queue, generation, titleRef, editorRef, embedded, workspaceHidden]);
  useLayoutEffect(() => {
    if (editable && titleRef.current) focusNewNoteTitle(queue, titleRef.current, embedded);
  }, [queue, editable, titleRef, embedded]);

  return (
    <NotePageHeader
      content={{ title, icon, cover, coverPosition }}
      inlineCover={inlineCover} inlineIcon={inlineIcon}
      editable={editable}
      titleRef={titleRef}
      onPatch={(patch) => {
        const current = queue.readCurrent().content;
        queue.edit({ ...current, ...patch });
      }}
      onTitleKeyDown={(event) => {
        if (isImeKeyEvent(event.nativeEvent)) return;
        if (event.key === "Enter" || (event.key === "ArrowDown" && event.currentTarget.selectionStart === event.currentTarget.value.length)) {
          event.preventDefault();
          if (editorRef.current) editorRef.current.focusStart();
          else editorRef.ready = (editor) => {
            if (document.activeElement === titleRef.current && !editor.locating()) editor.focusStart();
          };
        }
      }}
    />
  );
}

// ノート本文エディター。キューの blocks だけを購読して渡す。
function SubscribedNoteEditor({
  queue,
  ...rest
}: Omit<ComponentProps<typeof NoteEditor>, "blocks" | "onChange"> & {
  queue: NoteQueueHandle;
}) {
  const blocks = useNoteQueueSelector(queue, (s) => s.content.blocks);
  return (
    <NoteEditor
      {...rest}
      uploadQueue={queue}
      blocks={blocks}
      // 作成・削除の間（busy）に editable が切り替わると、エディターは内容が同じでも変更通知を出す。編集として扱うと、不要な保存（ゴミ箱へ移したノートへの保存を含む）が走る。
      onChange={(nextBlocks) => {
        const current = queue.readCurrent().content;
        if (!isUnchanged(nextBlocks, current.blocks)) queue.edit({ ...current, blocks: nextBlocks });
      }}
    />
  );
}

// 右端アウトライン目次。キューの blocks だけを購読する。
export function SubscribedNoteFloatingToc({
  queue, scrollRootRef, activeId,
}: {
  queue: NoteQueueHandle;
  scrollRootRef: RefObject<HTMLElement | null>;
  activeId: string;
}) {
  const blocks = useNoteQueueSelector(queue, (s) => s.content.blocks);
  return <NoteFloatingToc blocks={blocks} scrollRootRef={scrollRootRef} activeId={activeId} />;
}

// ページ内 AI アシスタント。キューの title（と一覧未確定時の locked）だけを購読し、本文入力や保存状態の変化で再描画しない。
function SubscribedPageAssistant({
  queue, lockedOverride, ...rest
}: Omit<ComponentProps<typeof PageAssistant>, "pageTitle" | "pageLocked"> & {
  queue: NoteQueueHandle;
  lockedOverride?: boolean;
}) {
  const pageTitle = useNoteQueueSelector(queue, (s) => s.content.title);
  const pageLocked = useNoteQueueLocked(queue, lockedOverride);
  return <PageAssistant {...rest} pageTitle={pageTitle} pageLocked={pageLocked} />;
}

// ホワイトボード・スライドのエディター本体。キューのスナップショットをここで購読し、親の NotesWorkspace を再描画させない。
function SubscribedCanvasEditor({
  queue, CanvasEditor, isPageLocked, ...rest
}: Omit<CanvasEditorProps, "title" | "icon" | "data" | "version" | "generation" | "saveStatus" | "onChange" | "onTitleChange" | "onIconChange"> & {
  queue: NoteQueueHandle;
  CanvasEditor: ComponentType<CanvasEditorProps>;
  isPageLocked: (id: string, fallback?: boolean) => boolean;
}) {
  const snap = useNoteQueueSnapshot(queue);
  const canvasData = snap.content.data ?? snap.page.data;
  if (!canvasData) return null;
  const canvasGeneration = snap.generation;
  return (
    <CanvasEditor
      {...rest}
      title={snap.content.title}
      icon={snap.content.icon}
      data={canvasData}
      version={snap.version}
      generation={canvasGeneration}
      saveStatus={snap.status}
      // 同じ内容の通知（作成・削除の途中で editable が替わったときなど）では、要らない保存を走らせない。
      // 中身をサーバーの版で置き換えた後（最新の版を読む・版の復元）は、置き換える前のエディターが閉じる時に渡す古い変更を捨てる。
      onChange={(change) => { applyCanvasEditorChange(queue, canvasGeneration, isPageLocked(rest.pageId, queue.readCurrent().page.locked), change); }}
      onTitleChange={(title) => editQueueField(queue, "title", title)}
      onIconChange={(icon) => editQueueField(queue, "icon", icon)}
    />
  );
}

// エディター未対応のキャンバス種別の読み取り専用プレースホルダー。
function SubscribedCanvasPagePlaceholder({ queue, kind }: { queue: NoteQueueHandle; kind: CanvasKind }) {
  const snap = useNoteQueueSnapshot(queue);
  return <LazyCanvasPagePlaceholder kind={kind} title={snap.content.title} icon={snap.content.icon} data={snap.page.data} />;
}

export function NotesWorkspace({ notes, projects = [], projectsLoaded = true, projectsLoading = false, projectError = "", onRetryProjects, onCreateProject, onOpenProject, listMode, model, reasoning, onModelChange, onReasoningChange, onOpen, onOpenChat, onCreate, onGenerate, onImportPptx, onImport, onWorkspaceChange, embedded = false, split = false, workspaceHidden = false, historyPreview = false, onAskSelectionInChat, onNativeOpenReveal }: {
  notes: ReturnType<typeof useNotePages>;
  projects?: ChatProjectSummary[];
  projectsLoaded?: boolean;
  projectsLoading?: boolean;
  projectError?: string;
  onRetryProjects?: () => void;
  onCreateProject?: (payload: ProjectEditorPayload) => Promise<ChatProjectSummary | null>;
  onOpenProject?: (projectId: string) => void;
  listMode: boolean;
  // ノートの AI アシスタントが使うモデルと推論強度（チャットで選んでいるものと同じ）。
  model: string;
  reasoning: string;
  // AI アシスタントの入力欄からモデルと推論強度を変える。/note-embed では渡さない（アプリ側で選ぶ）。
  onModelChange?: (model: string) => void;
  onReasoningChange?: (reasoning: string) => void;
  onOpen: (id: string, reveal?: string) => void;
  // バックリンクの会話を開く（messageId はそのページを添付した発言）。/note-embed では渡さず、アプリに openChat を送る。
  onOpenChat?: (id: string, messageId?: string) => void;
  // 新しいページを作る（ホームと空状態の作成ボタン）。省略はプロジェクトなしのノート。
  onCreate: (request?: NewPageRequest) => void;
  // ホームと空状態の統合「AI で生成」・スライド専用の「Import PowerPoint」。
  onGenerate?: (opts: { kind: AiGenerateKind; prompt?: string; autoStart?: boolean }) => void;
  onImportPptx?: () => void;
  onImport?: (files: File[]) => void;
  onWorkspaceChange: (view: WorkspaceView) => void;
  // Android アプリの WebView に載せる 1 ページだけの画面（/note-embed）。ノートを開く前に Notes のホームを出さない。
  embedded?: boolean;
  // デスクトップの分割表示（チャットと並べて表示）。余白を詰め、右下の AI ボタンは隠す。
  split?: boolean;
  // The editor remains mounted behind Chat. Hide the assistant too, including its recording controls.
  workspaceHidden?: boolean;
  historyPreview?: boolean;
  // 分割表示中にエディターで「Ask AI」を押したとき、左のチャットへ選択内容（引用・要素 ID・選区画像）を渡す。
  onAskSelectionInChat?: (selection: PageSelection) => void;
  // /note-embed で別ページの特定要素（ホワイトボードの枠など）へ飛ぶ時、アプリの openPage 応答をまたいで目標要素を覚える。
  onNativeOpenReveal?: (id: string, reveal: string) => void;
}) {
  const { t, locale } = useI18n();
  const { active, activeId, loading, listLoading, openingId, busy, error, actionError } = notes;
  // エディターで選んで「Ask NoteFable / Ask AI」に渡した抜粋、またはキャンバス上でリアルタイムに選んでいる要素と、アシスタントを開く合図。
  // どのノートのものかを持ち、別のノートへ移ったら効かない（PageSelection）。
  const [aiAsk, setAiAsk] = useState<CanvasAiSelectionState | null>(null);
  // ホワイトボード・スライドのエディターが空けた AI ボタンの置き場所（CanvasEditorProps.aiSlot の目印）。
  const [aiAnchor, setAiAnchor] = useState<HTMLElement | null>(null);
  const [generateImageRequest, setGenerateImageRequest] = useState<{ pageId: string; signal: number } | null>(null);
  const pageGenerateImageSignal = generateImageRequest && generateImageRequest.pageId === activeId ? generateImageRequest.signal : 0;
  const requestPageImageGeneration = useCallback(() => {
    if (!activeId) return;
    setGenerateImageRequest((current) => ({ pageId: activeId, signal: (current?.signal ?? 0) + 1 }));
  }, [activeId]);
  const consumePageImageGeneration = useCallback(() => {
    if (!activeId) return;
    setGenerateImageRequest((current) => (current?.pageId === activeId ? null : current));
  }, [activeId]);
  const aiSelection = resolveActiveSelection(aiAsk, activeId);
  const aiOpenSignal = aiAsk && aiAsk.noteId === activeId ? aiAsk.signal : 0;
  const handleCanvasSelectionChange = useCallback((selection: PageSelection | null) => {
    if (!activeId) return;
    setAiAsk((current) => applyLiveSelection(current, activeId, selection));
  }, [activeId]);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const editorRef: NoteEditorConnection = useRef<NoteEditorHandle>(null);
  const [answerEditor, setAnswerEditor] = useState<NoteAnswerEditor | null>(null);
  const openChat = !embedded ? onOpenChat : nativeCanOpenChat() ? (id: string, messageId?: string) => {
    postToNative(messageId ? { type: "openChat", id, messageId } : { type: "openChat", id });
  } : undefined;
  const emptyImportRef = useRef<HTMLInputElement>(null);
  // ページの表示設定（全幅・小さな文字・字体）とロック。一覧の 1 件が持つ（/note-embed では開いたページの 1 件だけ）。
  const activeSummary = activeId ? notes.pages.find((page) => page.id === activeId) : undefined;
  const pagesRef = useRef(notes.pages);
  useLayoutEffect(() => { pagesRef.current = notes.pages; }, [notes.pages]);
  const isPageLocked = (id: string, fallback?: boolean) => {
    const summary = pagesRef.current.find((page) => page.id === id);
    return summary ? Boolean(summary.locked) : Boolean(fallback);
  };
  const settings = pageSettingsOf(activeSummary);
  const lockedOverride = activeSummary ? settings.locked : undefined;
  // ページの種類。一覧の 1 件（/note-embed では開いたページの 1 件だけ）か、読み込んだページの行が持つ。
  const activeKind = activeSummary?.kind ? pageKindOf(activeSummary) : (active?.kind ?? "note");
  // ホワイトボード・スライドのエディター（種類の表でエディターがあり、画面に登録があるときだけ）。
  // 本体を持たないキュー（本体なしの応答から作られたもの）には作らない（空の本体で編集を始めさせない）。
  const hasCanvasData = useNoteQueueSelector(
    isCanvasKind(activeKind) ? active : undefined,
    (s) => Boolean(s.content.data ?? s.page.data),
  ) ?? false;
  const CanvasEditor = isCanvasKind(activeKind) && pageKindFeatures(activeKind).editor && hasCanvasData ? CANVAS_EDITORS[activeKind] : undefined;
  const canvasEditorOpen = Boolean(CanvasEditor && active && activeId && !listMode && !loading);
  const editable = !busy && !settings.locked;
  const pageClass = active && activeId && !listMode
    ? `${settings.fullWidth ? " is-full-width" : ""}${settings.smallText ? " is-small-text" : ""}${settings.font !== "default" ? ` notes-font-${settings.font}` : ""}${settings.locked ? " is-locked" : ""}${split ? " is-split" : ""}`
    : "";

  const listPhase = resolveWorkspaceLoadPhase({
    pagesLoaded: notes.listLoaded,
    pagesLoading: listLoading,
    pagesError: error,
    pagesCount: notes.pages.length,
    projectsLoaded,
    projectsLoading,
    projectsError: projectError,
    projectsCount: projects.length,
  });
  const showHome = listMode && listPhase === "ready";
  const showHomeLoading = listMode && listPhase === "loading";
  const workspaceError = listMode ? (error || projectError) : error;
  const retryWorkspace = () => {
    if (!notes.listLoaded || error) void notes.load();
    if (!projectsLoaded || projectError) onRetryProjects?.();
  };
  // 一覧が中身なしのあいだ（読み込み中・失敗・空）は、スマホの「聊天 / 笔记」切り替えを 1 つだけ出し続ける（消えない・作り直さない）。
  // 中身が届いて NotesHome の切り替えに替わるときは、切り替えにあったキーボードのフォーカスを新しい方の同じボタン（聊天 / 笔记）へ移す。
  // フォーカスしていたボタンの位置。切り替えの外なら null。
  const switchFocused = useRef<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // ページ切り替え・ホームとの行き来で前のスクロール位置を残さない（同じページの裏同期では維持する）。
  useLayoutEffect(() => {
    if (rootRef.current) rootRef.current.scrollTop = 0;
  }, [activeId, listMode]);
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (switchFocused.current === null || (focused && focused !== document.body)) return;
    rootRef.current?.querySelectorAll<HTMLElement>(".notion-home-switch button")[switchFocused.current]?.focus({ preventScroll: true });
  }, [showHome, loading, showHomeLoading, workspaceError]);

  return <div ref={rootRef} className={`notes-workspace flex-1 overflow-y-auto${pageClass}${canvasEditorOpen ? " is-canvas-editor" : ""}`}
    onFocus={(event) => {
      const button = (event.target as HTMLElement).closest(".notion-home-switch button");
      switchFocused.current = button?.parentElement ? Array.from(button.parentElement.children).indexOf(button) : null;
    }}
    // 要素が消えて外れたフォーカス（relatedTarget なし）は覚えたままにして、上で付け直す。
    onBlur={(event) => { if (event.relatedTarget) switchFocused.current = null; }}>
    {openingId && (listMode || active) && <div className="notes-switch-progress" role="progressbar" aria-label={t("Loading page…")} />}
    {listMode && !showHome && <div className="notes-column"><div className="notion-home-switch lg:hidden"><WorkspaceSwitch view="pages" onChange={onWorkspaceChange} /></div></div>}
    {/* コードのダウンロードに失敗してページを開けなかったときは、やり直しても読めないので「再試行」の代わりに再読み込みを出す。 */}
    {workspaceError && <div className="notes-column pt-6"><div className="notion-error" role="alert">{localizeSystemText(workspaceError, t)}{isChunkLoadFailedMessage(workspaceError)
      ? <button type="button" className="notion-button ml-3" onClick={reloadPage}>{t("Reload page")}</button>
      : <button type="button" className="notion-button ml-3" onClick={retryWorkspace}>{t("Retry")}</button>}</div></div>}
    <NoteStorageLimitNotice embedded={embedded} />
    {actionError && <div className="notes-action-error notes-column pt-6"><div className="notion-error" role="alert">{localizeSystemText(actionError, t)}<button type="button" className="notion-button ml-3" onClick={notes.dismissActionError}>{t("Close")}</button></div></div>}
    {showHome ? (
      <NotesHome pages={notes.pages} projects={projects} groupError={notes.groupError} busy={busy} onOpen={onOpen}
        onPrefetch={notes.prefetch} onCancelPrefetch={notes.cancelPrefetch} onCreate={onCreate} onGenerate={onGenerate} onImportPptx={onImportPptx} onImport={onImport}
        onWorkspaceChange={onWorkspaceChange} onReorder={notes.reorder} onMoveNote={notes.moveNote}
        onCreateProject={onCreateProject ?? (async () => null)} onOpenProject={onOpenProject} onMoveToPage={notes.moveToPage} />
    ) : showHomeLoading || (!listMode && loading) ? <div className="notes-column pt-24"><p className="notes-loading">{listMode ? t("Loading pages…") : t("Loading page…")}</p></div>
    // ホワイトボード・スライドは種類ごとのエディター（canvas-editors.tsx）。エディターがまだ無い種類は読み取り専用の仮の画面
    // （ノートのエディター・AI ボタンは出さない。保存もしない）。
    : active && activeId && !listMode && isCanvasKind(activeKind) ? <>
      {CanvasEditor ? <div className="canvas-editor-shell">
        <div className="canvas-editor-warnings"><NoteSaveWarnings notes={notes} /></div>
        <SubscribedCanvasEditor
          key={`${activeId}:${notes.editorEpoch}`}
          queue={active}
          CanvasEditor={CanvasEditor}
          pageId={activeId}
          kind={activeKind}
          editable={editable}
          embedded={embedded}
          split={split}
          isPageLocked={isPageLocked}
          // 埋め込み（/note-embed）は一覧を持たない。リンク先を選ぶ時にエディターが自分で読む。
          pages={embedded || (listLoading && !notes.pages.length) ? undefined : notes.pages}
          onOpenPage={(id, reveal) => {
            if (!embedded) { onOpen(id, reveal); return true; }
            if (!nativeCanOpenPage()) return false;
            if (reveal) onNativeOpenReveal?.(id, reveal);
            return postToNative({ type: "openPage", id, ...(reveal ? { reveal } : {}) });
          }}
          // 選んだ要素・スライドについて AI に聞く（AI パネルを開き、選んだものを文脈として渡す）。
          onAskAi={(selection) => {
            // 分割表示では AI パネルを出さないので、選んだ抜粋・要素 ID・選区画像コールバックを左のチャットへ渡す。
            if (split && onAskSelectionInChat) {
              if (normalizeQuote(selection.text) || selection.ids?.length || selection.captureImage) {
                onAskSelectionInChat(selection);
              }
              return;
            }
            setAiAsk((current) => applyExplicitSelection(current, activeId, selection));
          }}
          // キャンバス上の選択が変わったことをリアルタイムに AI パネルへ同期する（分割表示時は明示の「Ask NoteFable」のみチャットへ渡す）。
          onSelectionChange={split ? undefined : handleCanvasSelectionChange}
          // 分割表示では AI ボタンを出さないので、置き場所も作らない。
          aiSlot={split ? undefined : <span ref={setAiAnchor} className="page-ai-anchor" aria-hidden="true" />}
          generateImageSignal={pageGenerateImageSignal}
          onConsumeGenerateImage={consumePageImageGeneration}
        />
      </div> : <>
        <NoteSaveWarnings notes={notes} wrapperClassName="notes-column pt-6" />
        <SubscribedCanvasPagePlaceholder key={`${activeId}:${notes.editorEpoch}`} queue={active} kind={activeKind} />
      </>}
      {/* AI パネル（AI 操控底座）。エディターが選んだ要素・スライドを selection で渡す。AI が操作できない種類は読むだけ。
          送る前の flush は、ホワイトボードなどがまだ保存キューへ渡していない変更（描き終わり・文字の確定の直後）も先に渡してもらう（版の履歴と同じ）。 */}
      <SubscribedPageAssistant key={activeId} queue={active} pageId={activeId} pageKind={activeKind} lockedOverride={lockedOverride} model={model} reasoning={reasoning}
        onModelChange={onModelChange} onReasoningChange={onReasoningChange} flush={async () => { if (!(await flushCanvasEditors(active.pageId))) return false; return active.flush(); }} embedded={embedded}
        selection={aiSelection} onClearSelection={(sent) => setAiAsk((current) => clearActiveSelection(current, activeId, sent))}
        openSignal={aiOpenSignal} hidden={split || workspaceHidden} anchor={CanvasEditor && !split ? aiAnchor : null}
        onOpen={() => setAiAsk((current) => restoreDismissedLiveSelection(current, activeId))}
        onGenerateImage={CanvasEditor && editable ? requestPageImageGeneration : undefined} />
    </>
    : active && activeId && !listMode ? <>
      <SubscribedNotePageHeader key={`header:${activeId}`} queue={active} editable={editable} titleRef={titleRef} editorRef={editorRef}
        embedded={embedded} workspaceHidden={workspaceHidden} inlineCover={embedded || !activeSummary} inlineIcon={embedded ? !nativeCanEditPageMeta() : split && !activeSummary} />
      <div className="notes-column notes-body">
        <NoteSaveWarnings notes={notes} />
        <SubscribedNoteEditor onAnswerEditor={setAnswerEditor} onOpenChat={openChat} key={`${activeId}:${notes.editorEpoch}:${locale}`} queue={active} editable={editable}
          embedded={embedded}
          generateImageSignal={pageGenerateImageSignal}
          onConsumeGenerateImage={consumePageImageGeneration}
          workspaceRef={rootRef}
          onUploadError={notes.reportActionError}
          // 埋め込み（/note-embed）は一覧を持たないので、エディターが自分で読む。メンションを押したらアプリに開いてもらう。
          // 一覧の読み込み中（まだ空）は「不明」として渡さない。空の一覧を渡すと、すべてのメンションが「開けない」表示になる。
          pages={embedded || (listLoading && !notes.pages.length) ? undefined : notes.pages} currentPageId={activeId} pageMentions={!embedded || nativeCanOpenPage()}
          // 埋め込みでは、openPage を処理できるアプリにだけ送る。古いアプリ・ブラウザでは false を返し、エディターは元どおりリンクを新しいウィンドウで開く。
          onOpenPage={(id, reveal) => {
            if (!embedded) { onOpen(id, reveal); return true; }
            if (!nativeCanOpenPage()) return false;
            if (reveal) onNativeOpenReveal?.(id, reveal);
            return postToNative({ type: "openPage", id, ...(reveal ? { reveal } : {}) });
          }}
          editorRef={editorRef} onFocusTitle={() => {
            titleRef.current?.focus();
            const end = titleRef.current?.value.length ?? 0;
            titleRef.current?.setSelectionRange(end, end);
          }}
          onSelectionChange={split ? undefined : handleCanvasSelectionChange}
          onAskAi={(selection) => {
            if (split && onAskSelectionInChat) {
              if (normalizeQuote(selection.text) || selection.ids?.length) onAskSelectionInChat(selection);
              return;
            }
            setAiAsk((current) => applyExplicitSelection(current, activeId, selection));
          }} />
        {/* バックリンク：このページを指すページと、このページを使った会話。埋め込みでは、開く手段をアプリが持つものだけを出す。 */}
        <NoteBacklinksSection pageId={activeId} embedded={embedded}
          onOpenPage={!embedded ? onOpen : nativeCanOpenPage() ? (id) => { postToNative({ type: "openPage", id }); } : undefined}
          onOpenChat={openChat} />
      </div>
      {!embedded && !split && <SubscribedNoteFloatingToc queue={active} scrollRootRef={rootRef} activeId={activeId} />}
      <SubscribedPageAssistant key={activeId} queue={active} pageId={activeId} lockedOverride={lockedOverride} model={model} reasoning={reasoning}
        onModelChange={onModelChange} onReasoningChange={onReasoningChange} flush={() => active.flush()} embedded={embedded}
        selection={aiSelection} onClearSelection={(sent) => setAiAsk((current) => clearActiveSelection(current, activeId, sent))} openSignal={aiOpenSignal} hidden={split || workspaceHidden}
        noteEditor={editable && !openingId && !historyPreview && answerEditor?.pageId === activeId ? answerEditor : undefined}
        onGenerateImage={editable ? requestPageImageGeneration : undefined} />
      <NotePresentationBridge
        key={`present:${activeId}`}
        queue={active}
        activeSummary={activeSummary}
        embedded={embedded}
        onOpenSaved={(id) => { if (!embedded) onOpen(id); else void notes.select(id, "none"); }}
      />
    </> : embedded ? !error && <div className="notes-column pt-24"><p className="notes-loading">{t("Loading page…")}</p></div>
    : !workspaceError && (!listMode || listPhase === "empty") && <>{!listMode && <div className="notes-column"><div className="notion-home-switch lg:hidden"><WorkspaceSwitch view="pages" onChange={onWorkspaceChange} /></div></div>}<div className="notes-column notes-empty">
      <div className="notes-empty-emblem" aria-hidden="true"><LayoutGrid size={26} strokeWidth={1.6} /></div>
      <h1 className="notes-empty-title">{t("Workspace")}</h1>
      <p className="notes-empty-subtitle">{t("Write notes, build slide decks and sketch on whiteboards. In a note, type {key} for headings, lists, to-dos and code.").split("{key}").flatMap((part, index) => index ? [<kbd key={index} className="notes-kbd">/</kbd>, part] : [part])}</p>
      <div className="notes-empty-actions">
        {onGenerate && (
          <WorkspaceAiEntry kinds={creatablePageKinds()} busy={busy} onOpen={onGenerate} />
        )}
        <NewPageButtons kinds={creatablePageKinds()} busy={busy} className="!mt-0" onCreate={(kind) => onCreate({ kind })} />
        {onImport && (
          <div className="ws-create-actions">
            <input ref={emptyImportRef} type="file" multiple accept=".md,.markdown,.txt,text/markdown,text/plain" className="sr-only"
              onChange={(event) => {
                const picked = Array.from(event.target.files ?? []);
                event.target.value = "";
                if (picked.length) onImport(picked);
              }} />
            <button type="button" disabled={busy} className="ws-util-pill notes-empty-import" onClick={() => emptyImportRef.current?.click()}><Upload size={14} aria-hidden="true" /><span>{t("Import Markdown")}</span></button>
          </div>
        )}
      </div>
      <GuestWorkspaceNotice />
    </div></>}
  </div>;
}

function GuestWorkspaceNotice() {
  const { account } = useAccount();
  const t = useT();
  if (!account?.configured || account.user) return null;
  return <p className="notes-empty-footnote">{t("Your Workspace is saved on the server and linked to this device. Sign in to open it on other devices. If you clear app or site data before signing in, you lose access to it.")}</p>;
}
