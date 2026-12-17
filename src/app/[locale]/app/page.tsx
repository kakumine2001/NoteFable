"use client";

import {
  ArrowDown,
  ArrowUp,
  ChevronLeft,
  ChevronRight,
  FileText,
  ImagePlus,
  LayoutGrid,
  Lock,
  Menu,
  Paperclip,
  PanelLeft,
  PanelRight,
  PanelRightClose,
  Plus,
  Search,
  Square,
  X,
} from "lucide-react";
import dynamic from "next/dynamic";
import Image from "next/image";
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { flushSync } from "react-dom";
import { VoiceComposerActions } from "@/components/voice-input-bar";
import { ChatSidebar } from "@/components/chat-sidebar";
import { ProjectBadge } from "@/components/project-badge";
import { LazyProjectHub, LazyProjectsOverview } from "@/components/lazy-project-views";
import { ChatTitleIcon, ChatTopbarIcon } from "@/components/chat-icon";
import { SubscribedTopbarPageTitle } from "@/components/topbar-page-title";
import { NoteSaveStatusBadge, SubscribedPageTitleText, SubscribedPageTopbarIcon } from "@/components/note-topbar-status";
import { SubscribedComposerFileCard, SubscribedUploadTileStatus } from "@/components/file-attachment";
import { QuoteSelectionButton } from "@/components/quote-selection";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { composeQuotedMessage, normalizeQuote, splitQuotedMessage } from "@/lib/chat-quote";
import { isRestoredSentText, remainingComposerText, withoutSent } from "@/lib/composer-after-send";
import { dispatchBacklinksStale } from "@/lib/note-backlinks";
import { serviceWorkerUrl } from "@/lib/hosts";
import type { TurnActions } from "@/components/turn-actions";
import { AccountAppIconSync, AccountLocaleSync } from "@/components/account-button";
import { preloadEmojiPicker } from "@/components/emoji-picker";
import { drawAnswerDiagram, drawNoteDiagram, resetDiagramJobs } from "@/lib/draw-diagram-jobs";
import { openSlidesWizard, resetSlidesWizard } from "@/lib/slides-wizard-jobs";
import { openAiGenerate, resetAiGenerate } from "@/lib/ai-generate-jobs";
import { openPptxImport, resetPptxImport } from "@/lib/pptx-import-jobs";
import { EmptyConversation, StarterPrompts } from "@/components/empty-conversation";
import { BillingReturnNotice, GuestLimitPrompt, StorageLimitPrompt, UpgradePrompt } from "@/components/guest-limit-prompt";
import { AttachMenu, AttachSheet } from "@/components/attach-sheet";
import { ChatRecentNotes } from "@/components/chat-recent-notes";
import { FIND_BARS_INTENT_HANDLERS, LazyAttachPageDialog } from "@/lib/lazy-dialogs";
import { ModelSelect } from "@/components/model-controls";
import { NotePageMenu } from "@/components/note-page-menu";
import { PageFindBar } from "@/components/page-find-bar";
import { ancestorsOf } from "@/lib/note-tree";
import { pageSettingsOf } from "@/types/notes";
import { NotesSidebar } from "@/components/notes-sidebar";
import { useSearchShortcut } from "@/components/search-launcher";
import { ChatFindBar } from "@/components/chat-find-bar";
import { requestChatHistory } from "@/lib/chat-history-request";
import type { WorkspaceView } from "@/components/workspace-nav";
import { NotesWorkspace } from "@/components/notes-workspace";
import { SplitNotePane } from "@/components/split-note-pane";
import { clampSplitRatio, DEFAULT_SPLIT_RATIO } from "@/lib/split-view";
import { chatsTurns, notePanelTurns } from "@/lib/session-turns";
import { useNotePages } from "@/lib/use-note-pages";
import { isTouchPrimaryDevice, planTouchEditorWarmupKinds, scheduleIdleTask, scheduleStaggeredIdleTasks } from "@/lib/idle-preload";
import {
  createChatPrefetchCoordinator,
  IDLE_CHAT_PREFETCH_LIMIT,
  selectTopChatSessionIds,
  type ChatPrefetchCoordinator,
} from "@/lib/chat-prefetch";
import { beginAnswerHistory } from "@/lib/answer-save-state";
import { isPageEditorPreloaded, preloadPageEditor } from "@/lib/preload-editor";
import { getIdentityRevision, hasEstablishedIdentity, identityFetch, isIdentityCurrent, subscribeCrossTabIdentityChange, subscribeIdentityReady } from "@/lib/web-identity";
import {
  cacheToken,
  evictCached,
  messagesCacheKey,
  persistableMessages,
  PROJECTS_CACHE_KEY,
  isCachedRow,
  readCached,
  SESSIONS_CACHE_KEY,
  subscribePersistentCacheWipe,
  writeCached,
  type CacheToken,
} from "@/lib/persistent-cache";
import { applyActivityEvent } from "@/lib/chat-activity";
import { appendLiveReply, createChatStreamStore, liveReplyHasOutput, liveReplyOf, withLiveReply } from "@/lib/chat-stream-store";
import type { ChatStreamContextValue } from "@/components/chat-stream-context";
import { ComposerDraft, ComposerTextarea } from "@/components/composer-input";
import { createComposerTextStore } from "@/lib/composer-text-store";
import { createUploadFile, getClipboardFiles, getUploadRequestError, getUploadValidationError, revokeUploadPreviews } from "@/lib/client-files";
import { cleanupClientUploads, uploadOptionalChatFile } from "@/lib/client-chat-upload";
import { failedStorageLimit, failedUploadMessage, type DetachedUploads } from "@/lib/eager-uploads";
import { isSelectionId, MAX_SELECTION_IDS, type PageSelection } from "@/lib/page-ai/types";
import { detachSessionsFromProject } from "@/lib/session-organization-sync";
import { readChatEventStream } from "@/lib/chat-stream";
import { applyAnswerModel, canReconcileTurnLocally, patchSessionsWithDone, reconcileTurnIds, type ChatStreamDone } from "@/lib/chat-turn-done";
import { deriveTurnCharacterState, type CharacterTurnOutcome } from "@/lib/characters";
import { useDocumentHidden } from "@/lib/use-document-hidden";
import { runTransition } from "@/lib/view-transition";
import { useModels } from "@/components/models-provider";
import { flushCanvasEditors } from "@/lib/canvas-flush";
import { getSubmissionValidationError } from "@/lib/submission-validation";
import { afterSheetHistory, isSheetCleanupPopState, replaceSheetUrl, restoreSheetMarker } from "@/lib/use-back-to-close";
import { useMediaQuery } from "@/lib/use-media-query";
import { StorageLimitError, UsageLimitError } from "@/lib/usage-plans";
import { RejectedSendError, sendErrorFrom, shouldRestoreSend } from "@/lib/rejected-send";
import { keepRejectedDraft } from "@/lib/pending-draft";
import { consumeWebShare, mergeDraftWithShare, pruneExpiredWebShares, saveShareDraft, takeShareDraft } from "@/lib/share-target";
import { MAX_MESSAGE_NOTES, toggleAttachedPage, type AttachedPage, type ChatProjectSummary, type ImageGenerationResult, type Message, type Session, type UploadFile } from "@/types/chat";
import { useI18n } from "@/components/i18n-provider";
import { localizeSystemText, msg, type Translate } from "@/lib/i18n/translate";
import { failureText } from "@/lib/failure-text";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { isPageKind, pageKindFeatures, pageKindOf, type PageKind } from "@/lib/page-kinds";
import { dispatchSlidesCommand } from "@/lib/native-bridge";
import { isSlidesCommandHostReady, subscribeSlidesCommandHost } from "@/lib/slides/ai-context";
import { resolveImportTargetDecision, type NewPageRequest } from "@/lib/workspace-sections";
import {
  getMessagesKey,
  isDraftMessagesKey,
  readErrorMessage,
  readJsonObject,
  stripAttachmentPreviewUrls,
  type ErrorText,
} from "@/lib/workspace-page/helpers";
import { acceptedDraftSession, appendChatTarget, updateDraftChatUrl } from "@/lib/workspace-page/new-chat-draft";
import { useWorkspaceSidebar } from "@/lib/workspace-page/use-workspace-sidebar";
import { useModelSelection } from "@/lib/workspace-page/use-model-selection";
import { useCharacterOutcomes } from "@/lib/workspace-page/use-character-outcomes";
import { useRevealQueue } from "@/lib/workspace-page/use-reveal-queue";
import { useWorkspaceEvents } from "@/lib/workspace-page/use-workspace-events";
import {
  useChatProjects,
  useChatProjectsCachePersist,
  useChatProjectsInitialLoad,
  useChatProjectsSyncListener,
} from "@/lib/workspace-page/use-chat-projects";
import { useChatScrollEffects, useChatScrollState } from "@/lib/workspace-page/use-chat-scroll";
import {
  useChatAttachments,
  useChatAttachmentsState,
  useFileDragState,
  useSyncAddUploadFilesRef,
} from "@/lib/workspace-page/use-chat-attachments";
import { useLimitPrompts, usePendingDraftRestore } from "@/lib/workspace-page/use-limit-prompts";
import { useActiveSessionIdSync, useMessageCache } from "@/lib/workspace-page/use-message-cache";
import { createChatIdentity } from "@/lib/workspace-page/chat-identity";
import { useSessionList, useSessionListCachePersist, useSessionListInitialLoad } from "@/lib/workspace-page/use-session-list";
import { useSplitView, useSplitViewState } from "@/lib/workspace-page/use-split-view";
import { WorkspaceMessageList } from "@/components/workspace-page/workspace-message-list";
import { WorkspaceDialogs } from "@/components/workspace-page/workspace-dialogs";
import { NOTE_CHAT_DELETED_EVENT } from "@/lib/page-assistant-events";
import { PHONE_MEDIA_QUERY, SLIDES_PHONE_QUERY } from "@/lib/breakpoints";
import { getCachedWorkspacePages } from "@/lib/dialog-cache";
import { OPEN_ONBOARDING_EVENT, readOnboardingSeen, resolveOnboardingAutoAction, writeOnboardingSeen } from "@/lib/onboarding";

const loadOnboarding = () => import("@/components/onboarding-dialog");
const OnboardingDialog = dynamic(loadOnboarding, { ssr: false });

const INPUT_RESTORE_GUARD_MS = 5000;

// 会話の発言を端末に残す（persistent-cache.ts）。手元だけの仮の発言・生成中のものが混じっていれば残さない。
function persistSessionMessages(sessionId: string, messages: readonly Message[], token: CacheToken) {
  if (!sessionId || isDraftMessagesKey(sessionId)) return;
  const clean = persistableMessages(messages);
  if (clean) void writeCached(messagesCacheKey(sessionId), clean, token);
}

async function fetchSessionMessages(sessionId: string, signal?: AbortSignal) {
  // 取得を始める前の世代。取得中に識別子が変わったら、この応答は端末に残さない。
  const revision = getIdentityRevision();
  const token = cacheToken();
  const reconcileAnswerHistory = beginAnswerHistory(sessionId);
  try {
    // 冷たい ?chat= のリンクでも、識別子の確立前に別の匿名 ID を発行させない（identityFetch）。
    const response = await identityFetch(`/api/sessions/${sessionId}/messages`, {
      cache: "no-store",
      signal,
    });

    // 存在しない・他人の会話（404）は、一時的な失敗と区別する。呼び出し側が、消えた会話に入力欄を結びつけたままにしないため。
    if (!isIdentityCurrent(revision) || signal?.aborted) return null;
    if (response.status === 404) {
      void evictCached(messagesCacheKey(sessionId));
      return "missing" as const;
    }
    if (!response.ok) return null;

    const data = await readJsonObject(response);
    if (!isIdentityCurrent(revision) || signal?.aborted) return null;
    const messages = Array.isArray(data.messages) ? reconcileAnswerHistory(data.messages as Message[]) : [];
    persistSessionMessages(sessionId, messages, token);
    return messages;
  } catch {
    return null;
  }
}

// Notes のホームを出すのは「Notes・URL に page= が無い」とき。
function computeNotesList() {
  const params = new URL(window.location.href).searchParams;
  return params.get("view") === "pages" && !params.get("page");
}

export default function Home() {
  const { t, dir, locale } = useI18n();
  const [identity, setIdentity] = useState(createChatIdentity);
  const sameIdentity = identity.isCurrent;
  const [onboardingOpen, setOnboardingOpen] = useState(false);
  const onboardingHandled = useRef(false);
  const initialUrlTarget = useRef(false);
  useEffect(() => {
    // Capture targets before navigation consumes chat and share parameters.
    const params = new URLSearchParams(window.location.search);
    initialUrlTarget.current = ["chat", "page", "view", "share"].some((key) => params.has(key));
    const openGuide = () => {
      onboardingHandled.current = true;
      setOnboardingOpen(true);
    };
    window.addEventListener(OPEN_ONBOARDING_EVENT, openGuide);
    return () => window.removeEventListener(OPEN_ONBOARDING_EVENT, openGuide);
  }, []);
  const closeGuide = () => {
    writeOnboardingSeen();
    setOnboardingOpen(false);
  };
  const [identityReady, setIdentityReady] = useState(false);
  useEffect(() => {
    const sync = () => setIdentityReady(hasEstablishedIdentity());
    queueMicrotask(sync);
    return subscribeIdentityReady(sync);
  }, []);
  const { defaultModel, getModelOption, options: modelOptions } = useModels();
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>("chat");
  const {
    isSplitViewport,
    splitOpen,
    setSplitOpen,
    splitRatio,
    setSplitRatio,
    splitHydrated,
    setSplitHydrated,
    splitPageIdRef,
    splitShellRef,
    splitActive,
  } = useSplitViewState(workspaceView);
  // スマホ幅のスライドはエディターのツールバーに題名を出さないので、上部バーの題名をその場で直せるようにする（ホワイトボードと同じ部品）。
  const slidesPhone = useMediaQuery(SLIDES_PHONE_QUERY);
  const notes = useNotePages(workspaceView === "pages" || splitActive, { locale });
  const { preloadList } = notes;
  // A split or recently hidden editor may outlive the chat. Do not flush or
  // attach that previous account's open page on behalf of the new account.
  const chatEditor = notes.active?.pageId === identity.previousEditorId ? undefined : notes.active;
  // 絵文字ピッカー本体（+ 選択中の言語キーワード）は初回描画のあとの空き時間に先読みする（省データ回線はスキップ）。
  useEffect(() => scheduleIdleTask(() => {
    void preloadEmojiPicker(locale);
  }, { delayMs: 800, timeoutMs: 5000, fallbackDelayMs: 1800 }), [locale]);
  // ノートエディター先読み後に言語を切り替えた場合も、新しい言語の BlockNote 辞書を先に読んでおく。
  useEffect(() => {
    if (isPageEditorPreloaded("note")) preloadPageEditor("note", locale);
  }, [locale]);
  // タッチ端末（スマホ・タブレット）は行のホバー先読みが走らないため、ワークスペース表示中の空き時間に
  // 実際に持っている種類（ホワイトボード・スライド・ノート）のエディターを 1 つずつ時間差で温める。
  const touchWarmupKey = useMemo(() => {
    if ((workspaceView !== "pages" && !splitActive) || notes.listLoading) return "";
    return planTouchEditorWarmupKinds(notes.pages).join(",");
  }, [workspaceView, splitActive, notes.listLoading, notes.pages]);
  useEffect(() => {
    if (!touchWarmupKey || !isTouchPrimaryDevice()) return;
    const kinds = touchWarmupKey.split(",") as PageKind[];
    return scheduleStaggeredIdleTasks(
      kinds.map((kind) => () => preloadPageEditor(kind, locale)),
      { delayMs: 500, staggerMs: 1200, timeoutMs: 5000, fallbackDelayMs: 1200 },
    );
  }, [touchWarmupKey, locale]);
  // Notes でノートを開いていない間は、ホーム（NotesHome：最近のノートと一覧）を出す。URL に page= が無いことと対応させる。
  const [notesList, setNotesList] = useState(false);
  // ノートの本文が画面に出ているか（Notes のホームやチャットではない）。端末の「戻る」でページへ戻るとき、
  // 出ていなかったなら前のページを読み込み中に見せず、同じページへ戻るときも最新版を照合させる（useNotePages の popstate）。
  const pageShown = splitActive || (workspaceView === "pages" && !notesList);
  const { setPageShown } = notes;
  useEffect(() => { setPageShown(pageShown); }, [pageShown, setPageShown]);

  // ホームを出すのは「Notes・URL に page= が無い」とき。URL が変わる操作のあとにここで合わせ直す。
  function syncNotesList() {
    setNotesList(computeNotesList());
  }
  // 検索の小窓（Ctrl/Cmd+K）。履歴の小窓は、開いた時点のノート ID を持ち、別のノートに移ったら出さない。
  const [searchOpen, setSearchOpen] = useState(false);
  // ページ内検索（PageFindBar）を開いたページ。
  const [findPageId, setFindPageId] = useState<string | null>(null);
  // 聊天の中の検索：開いたときの会話（の messages キー）。別の会話へ移る・チャットから離れると閉じる。
  const [chatFindKey, setChatFindKey] = useState<string | null>(null);
  const chatFindButtonRef = useRef<HTMLButtonElement>(null);
  const [historyNoteId, setHistoryNoteId] = useState<string | null>(null);
  const [shareNoteId, setShareNoteId] = useState<string | null>(null);
  // 「Create page」の窓を開いている会話。
  const [createPageSessionId, setCreatePageSessionId] = useState<string | null>(null);
  // 上部バーの「…」メニューから開く「移動」と「ゴミ箱へ」の確認。
  const [movingNoteId, setMovingNoteId] = useState<string | null>(null);
  const [trashingNoteId, setTrashingNoteId] = useState<string | null>(null);
  useSearchShortcut(() => setSearchOpen(true));
  // 戻る操作で画面が変わるかを見分けて、変わるときだけ動きをつけるために、いまの表示を覚えておく。
  const shownRef = useRef({ view: workspaceView, list: notesList });
  useEffect(() => {
    shownRef.current = { view: workspaceView, list: notesList };
  });

  useEffect(() => {
    function syncWorkspace(animate: boolean) {
      const params = new URL(window.location.href).searchParams;
      const view: WorkspaceView = params.get("view") === "pages" ? "pages" : "chat";
      const list = computeNotesList();
      const apply = () => {
        setWorkspaceView(view);
        setNotesList(list);
      };
      // 端末の「戻る」で画面が変わるときだけ動かす（シートを閉じるだけの戻るや、パソコン幅でのページ切り替えでは動かさない）。
      const isPhone = window.matchMedia(PHONE_MEDIA_QUERY).matches;
      if (animate && view !== shownRef.current.view) runTransition(apply, "fade");
      else if (animate && isPhone && list !== shownRef.current.list) runTransition(apply, "back");
      else runTransition(apply, "back", false);
    }
    // シート・ドロワーの目印を退ける history.back()（後始末・replaceSheetUrl）は「戻る」ではない。戻った先の URL は
    // このあと書き換えられることがある（ゴミ箱に入ったノートの page= を外すなど）ので、ここでは画面を決めない。
    const onPopState = (event: PopStateEvent) => {
      if (isSheetCleanupPopState(event)) return;
      syncWorkspace(true);
    };
    queueMicrotask(() => syncWorkspace(false));
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  function changeWorkspace(view: WorkspaceView) {
    const url = new URL(window.location.href);
    const currentView: WorkspaceView = url.searchParams.get("view") === "pages" ? "pages" : "chat";
    if (view === currentView) {
      if (view === "pages") {
        setSidebarOpen(false);
        if (!notesList || Boolean(notes.openingId) || Boolean(url.searchParams.get("page"))) {
          openNotesList();
        }
      }
      return;
    }
    cancelReveal();
    notes.cancelPending();
    if (view === "pages") {
      updateProjectSurface(null);
      // Notes はいつもホームから始める（前に開いていたノートへ勝手に飛ばない）。
      url.searchParams.delete("chat");
      url.searchParams.set("view", "pages");
      url.searchParams.delete("page");
    }
    else {
      // The previous note is already in the Back entry, not part of a chat link.
      url.searchParams.delete("view");
      url.searchParams.delete("page");
    }
    // ドロワーは切り替えの動きの外で閉じる。動きの中（runTransition の更新）に入れると、直後の別の画面更新で
    // その更新ごと取り消されたとき、透明になったドロワーが開いたまま画面を覆い、次のタップで履歴を戻してしまう。
    setSidebarOpen(false);
    // Chat ⇄ Note は、同じ場所でふわっと入れ替える。
    runTransition(() => {
      setWorkspaceView(view);
      if (view === "pages") setNotesList(true);
    }, "fade");
    // モバイルのドロワーが履歴に積んだ目印がある場合は、その履歴を置き換えて、戻る操作で空振りする履歴を残さない。
    if (window.history.state?.notefableSheet) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
    restoreSheetMarker();
    if (view === "chat" && sameIdentity()) void chatEditor?.flush();
  }

  function openNote(id: string, reveal?: string) {
    if (!sameIdentity()) return;
    cancelReveal();
    const isPhone = window.matchMedia(PHONE_MEDIA_QUERY).matches;
    if (!isPhone) {
      // パソコン・タブレット幅：サイドバーごと揺れる全面スライドは使わず、Notion と同じく右側の内容だけをその場で切り替える。
      // キャッシュ済み（一度開いた・先読み済み）なら即座に切り替え、未キャッシュでも今の画面を保ったまま裏で読んでから差し替える。
      // 表示中のページを選び直したときも select() に通すことで、検索結果の先読み中に変わっていた URL を元のページへ戻す。
      if (notes.hasCached(id)) {
        void notes.select(id, "push").then((opened) => { if (!opened && sameIdentity()) forgetMissingNote(id); });
        setNotesList(false);
        if (reveal) queueReveal({ kind: "note", noteId: id, blockId: reveal });
        return;
      }
      void notes.select(id, "push").then((opened) => {
        if (!sameIdentity()) return;
        // ドロワーを閉じた後始末（history.back）を待って URL を書く場合があるので、書き終わってから合わせる。
        if (opened) afterSheetHistory(() => { if (sameIdentity()) syncNotesList(); });
        else forgetMissingNote(id);
      });
      if (reveal) queueReveal({ kind: "note", noteId: id, blockId: reveal });
      return;
    }
    // スマホ幅：戻るでホームへ戻れるよう page= 付きの履歴を 1 件積んでから表示する。
    // ドロワーや底部シートが積んだ履歴の上なら、新しく積まずその履歴を置き換える（空の戻り先を残さない）。
    const url = new URL(window.location.href);
    if (url.searchParams.get("page") !== id) {
      url.searchParams.set("page", id);
      if (window.history.state?.notefableSheet) window.history.replaceState(null, "", url);
      else window.history.pushState(null, "", url);
      restoreSheetMarker();
    }
    void notes.select(id, "none", { keepCurrent: !notesList }).then((opened) => { if (!opened && sameIdentity()) forgetMissingNote(id); });
    // 一覧からノートへは、右から入ってくる動き。
    if (notesList) runTransition(() => setNotesList(false), "forward");
    if (reveal) queueReveal({ kind: "note", noteId: id, blockId: reveal });
  }

  // 開けなかった（別のタブでゴミ箱に入った・削除された）ノートの指定は URL に残さず、ホームに戻す。
  // ドロワーなどが開いていても「戻る」の目印は消さない（replaceSheetUrl）。書き換えを待つことがあるので、書き終わってから合わせる。
  function forgetMissingNote(id: string) {
    cancelReveal();
    replaceSheetUrl((url) => {
      if (url.searchParams.get("page") !== id) return false;
      url.searchParams.delete("page");
      return true;
    });
    afterSheetHistory(syncNotesList);
  }

  async function deleteNote(id: string) {
    if (!sameIdentity()) return false;
    const removed = await notes.remove(id, () => window.confirm(
      t("Discard the unsaved draft and move this page to Trash? Only the last saved version can be restored."),
    ));
    if (!removed || !sameIdentity()) return false;
    // 参照ノートに選ばれていたノートがゴミ箱へ入ると、プロジェクトの参照ノート数が変わる。
    refreshChatProjects();
    // 開いていたノートを消したら、URL から page= が外れているのでホームに戻る。
    // ドロワーを閉じた後始末（history.back）を待って URL を書く場合があるので、書き終わってから合わせる。
    afterSheetHistory(() => {
      if (!sameIdentity()) return;
      if (window.matchMedia(PHONE_MEDIA_QUERY).matches) runTransition(syncNotesList, "back");
      else syncNotesList();
    });
    return true;
  }

  // 新しいページを作って開く。kind は種類（省略はノート）、parentId はそのページの中（サブページ）、groupId はそのプロジェクトの最上位。
  function createNote(request?: NewPageRequest) {
    if (!sameIdentity()) return;
    cancelReveal();
    if (window.matchMedia(PHONE_MEDIA_QUERY).matches) runTransition(() => setNotesList(false), "forward");
    // ボタンの onClick に直接渡された場合のクリックイベントなど、形の違う値は作り先にしない。
    // 作れなかったとき（URL に page= が付かない）は、ホームに戻す。
    const kind = isPageKind(request?.kind) ? request.kind : "note";
    const parentId = typeof request?.parentId === "string" ? request.parentId : null;
    const groupId = !parentId && typeof request?.groupId === "string" ? request.groupId : null;
    // ドロワーを閉じた後始末を待って URL を書く場合があるので、書き終わってから合わせる。
    void notes.create(false, parentId, kind, groupId).then(() => { if (sameIdentity()) afterSheetHistory(syncNotesList); });
  }

  // プロジェクトがある人には、取り込み先を尋ねてから取り込む（尋ねる前にファイルを確かめ、合わないものは先に断る）。
  const [importingFiles, setImportingFiles] = useState<File[] | null>(null);
  async function importMarkdownFiles(fileList: File[], groupId?: string | null) {
    if (!sameIdentity()) return;
    setSidebarOpen(false);
    if (!fileList.length) return;
    // 一覧（ページ・プロジェクト）が未読み込み・失敗のままだと、プロジェクトがあっても尋ねずに「プロジェクトなし」へ取り込んでしまう。読めるまで取り込まない。
    if (groupId === undefined) {
      if (!notes.ensureListLoaded()) return;
      if (!notes.checkImportFiles(fileList)) return;
      const decision = await resolveImportTargetDecision({
        projectsLoaded: chatProjectsLoadedRef.current,
        projectsCount: chatProjectsRef.current.length,
        ensureProjectsLoaded: ensureChatProjectsLoaded,
      });
      if (!sameIdentity()) return;
      if (decision === "failed") {
        notes.reportActionError(msg("Could not load projects. Refresh to retry."));
        return;
      }
      if (decision === "ask") {
        setImportingFiles(fileList);
        return;
      }
    }
    const created = await notes.importMarkdown(fileList, groupId ?? null);
    if (sameIdentity() && created.length) openNote(created[0].id);
  }

  const { splitSelectionHandledRef, toggleSplitView, onSplitDividerPointerDown, resetSplitView } = useSplitView({
    dir,
    notes,
    splitActive,
    splitOpen,
    setSplitOpen,
    splitRatio,
    setSplitRatio,
    splitHydrated,
    setSplitHydrated,
    splitPageIdRef,
    splitShellRef,
  });

  function openNoteFullView(id: string, blockId?: string) {
    if (!sameIdentity()) return;
    cancelReveal();
    const url = new URL(window.location.href);
    url.searchParams.delete("chat");
    url.searchParams.set("view", "pages");
    url.searchParams.set("page", id);
    // 小窓（検索・ドロワー）が積んだ目印があれば置き換え、無ければ URL が変わるときだけ積む。戻る操作で空振りする履歴を残さない。
    if (window.history.state?.notefableSheet) window.history.replaceState(null, "", url);
    else if (url.href !== window.location.href) window.history.pushState(null, "", url);
    restoreSheetMarker();
    // ドロワーは動きの外で閉じる（changeWorkspace と同じ理由）。
    setSidebarOpen(false);
    const show = () => {
      setWorkspaceView("pages");
      setNotesList(false);
    };
    const isPhone = window.matchMedia(PHONE_MEDIA_QUERY).matches;
    if (workspaceView !== "pages") runTransition(show, "fade");
    else if (notesList && isPhone) runTransition(show, "forward");
    else show();
    // 初回の Notes は、画面が切り替わったあとの一覧取得が URL の page= を見て開く。すでに開いているノートは取り直さない。
    // ホームやチャットから最後に開いていたページへ戻るときも、select に通して裏で最新版を照合する。
    if (notes.activeId !== id || notes.openingId || workspaceView !== "pages" || notesList) {
      void notes.select(id, "none", { keepCurrent: workspaceView === "pages" && !notesList }).then((opened) => { if (!opened && sameIdentity()) forgetMissingNote(id); });
    }
    if (blockId) queueReveal({ kind: "note", noteId: id, blockId });
  }

  function openNoteInSplit(id: string, blockId?: string) {
    if (!sameIdentity()) return;
    cancelReveal();
    splitPageIdRef.current = id;
    setSplitOpen(true);
    // 別のページを読み込み中に元のページを選び直したときも select に通し、後から来る応答で切り替わらないようにする。
    if (notes.activeId !== id || notes.openingId || !splitActive) {
      void notes.select(id, "none", { keepCurrent: splitActive }).then((opened) => {
        if (opened || !sameIdentity()) return;
        splitSelectionHandledRef.current = true;
        forgetMissingNote(id);
      });
    }
    if (blockId) queueReveal({ kind: "note", noteId: id, blockId });
  }

  function createNoteInSplit(parentId?: string) {
    if (!sameIdentity()) return;
    cancelReveal();
    void notes.create(false, typeof parentId === "string" ? parentId : null);
  }

  // 検索結果・プロジェクトの参照元から、Chat と Notes のどちらにいても指定のノートを開く。blockId があればそのブロックまで動かす。
  // 広いデスクトップ画面でチャットを見ているときは、会話を閉じずに右側の分割パネルで開く。
  function openNoteFromLink(id: string, blockId?: string) {
    if (workspaceView === "chat" && isSplitViewport) {
      openNoteInSplit(id, blockId);
      return;
    }
    openNoteFullView(id, blockId);
  }

  // 検索結果・プロジェクトの参照元から会話を開く。messageId があれば、読み込み後にそのメッセージまで動かす。
  async function openChatFromLink(id: string, messageId?: string) {
    if (!sameIdentity()) return;
    if (workspaceView !== "chat") changeWorkspace("chat");
    const loading = loadMessages(id);
    // 末尾へ寄せる処理（会話を開いた直後の固定）が、一致したメッセージへの移動を打ち消さないようにする。
    if (messageId) {
      pinToBottomRef.current = null;
      followBottomRef.current = false;
    }
    await loading;
    if (!sameIdentity() || !messageId || activeSessionIdRef.current !== id) return;
    pinToBottomRef.current = null;
    followBottomRef.current = false;
    queueReveal({ kind: "chat", sessionId: id, messageId });
  }

  function openNotesList() {
    cancelReveal();
    notes.cancelPending();
    const url = new URL(window.location.href);
    // すでに URL がホームを指しているなら、履歴は積まずに表示だけ合わせる。
    if (!url.searchParams.get("page")) { setNotesList(true); return; }
    url.searchParams.delete("page");
    // シートが積んだ目印が一番上にあるときは置き換えて、戻る操作で空振りする履歴を残さない。
    if (window.history.state?.notefableSheet) window.history.replaceState(null, "", url);
    else window.history.pushState(null, "", url);
    restoreSheetMarker();
    // スマホではノートから一覧へ左へ戻る動き。パソコン幅ではサイドバーを揺らさずその場で切り替える。
    if (window.matchMedia(PHONE_MEDIA_QUERY).matches) runTransition(() => setNotesList(true), "back");
    else setNotesList(true);
  }

  const {
    iconSync,
    resetSessions,
    organizationSync,
    sessionsReady,
    setSessionsReady,
    sessionsLoaded,
    sessions,
    setSessions,
    sessionsRef,
    sessionsFromServerRef,
    sessionsCacheTokenRef,
    donePatches,
    loadSessions,
    reorderChat,
    updateSession,
  } = useSessionList(identity);
  // Prioritize the existing, deduplicated Workspace preload only for potentially new users.
  const checkEmptyWorkspace = sessionsLoaded && sessions.length === 0;
  useEffect(() => {
    if (workspaceView === "pages" || splitActive || !identityReady) return;
    if (checkEmptyWorkspace && !onboardingHandled.current && !readOnboardingSeen()) {
      void preloadList();
      return;
    }
    return scheduleIdleTask(() => {
      void preloadList();
    }, { delayMs: 400, timeoutMs: 4000, fallbackDelayMs: 1200 });
  }, [workspaceView, splitActive, identityReady, preloadList, checkEmptyWorkspace]);
  const chatPrefetchRef = useRef<ChatPrefetchCoordinator<Message> | null>(null);
  const ensureChatPrefetch = useCallback(() => {
    if (!chatPrefetchRef.current) {
      chatPrefetchRef.current = createChatPrefetchCoordinator<Message>({
        fetchMessages: fetchSessionMessages,
        getSessions: () => sessionsRef.current,
        getActiveSessionId: () => activeSessionIdRef.current,
        hasCacheEntry: (id) => Object.prototype.hasOwnProperty.call(sessionMessagesRef.current, id),
        isBusy: (id) => Boolean(
          streamingSessionsRef.current[id] ||
          submittingSessionKeysRef.current.has(id) ||
          notePanelTurns.has(id),
        ),
        commitCache: (id, fetched) => {
          sessionMessagesRef.current = {
            ...sessionMessagesRef.current,
            [id]: fetched,
          };
        },
        isMounted: () => mountedRef.current,
      });
    }
    return chatPrefetchRef.current;
  // activeSessionIdRef / sessionMessagesRef は useMessageCache 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const {
    storageLimitHandlerRef,
    uploads,
    uploadsPending,
    files,
    setFiles,
    filesRef,
    pendingPastesRef,
  } = useChatAttachmentsState();
  // 会話の一覧が変わった（送信・名前の変更・削除など）ら、開いているノートのバックリンク（このページを使った会話）を読み直す。
  useEffect(() => { dispatchBacklinksStale(); }, [sessions]);
  const {
    resetChatProjects,
    chatProjects,
    setChatProjects,
    chatProjectsRef,
    chatProjectsLoaded,
    chatProjectsLoadedRef,
    chatProjectsHydrated,
    setChatProjectsHydrated,
    chatProjectsCacheTokenRef,
    knownChatProjectIds,
    knownChatProjectIdsRef,
    chatProjectsLoading,
    chatProjectError,
    loadChatProjects,
    ensureChatProjectsLoaded,
    refreshChatProjects,
    reorderProjects,
    changeChatProject,
    patchChatProject,
    createChatProjectFromEditor,
    saveProject,
  } = useChatProjects({
    identity,
    onProjectDeleted: (id) => {
      if (draftProjectIdRef.current === id) setDraftProjectId(null);
      setSessions((list) => detachSessionsFromProject(list, id, organizationSync.current));
      if (projectSurfaceRef.current?.kind === "hub" && projectSurfaceRef.current.projectId === id) {
        updateProjectSurface({ kind: "overview" });
      }
    },
  });
  const idleChatPrefetchKey = useMemo(
    () => (sessionsLoaded && identityReady ? selectTopChatSessionIds(sessions, IDLE_CHAT_PREFETCH_LIMIT, knownChatProjectIds).join(",") : ""),
    [sessionsLoaded, identityReady, sessions, knownChatProjectIds],
  );
  useEffect(() => {
    if (!idleChatPrefetchKey) return;
    return ensureChatPrefetch().scheduleIdle(sessionsRef.current, knownChatProjectIdsRef.current);
  // knownChatProjectIdsRef は useChatProjects 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idleChatPrefetchKey, ensureChatPrefetch]);
  const [projectSurface, setProjectSurface] = useState<{ kind: "hub"; projectId: string } | { kind: "overview" } | null>(null);
  const projectSurfaceRef = useRef<{ kind: "hub"; projectId: string } | { kind: "overview" } | null>(null);
  function updateProjectSurface(next: { kind: "hub"; projectId: string } | { kind: "overview" } | null) {
    projectSurfaceRef.current = next;
    setProjectSurface(next);
  }
  const activeHubProject = projectSurface?.kind === "hub"
    ? (chatProjects.find((project) => project.id === projectSurface.projectId) as ChatProjectSummary | undefined) ?? null
    : null;
  useChatProjectsInitialLoad(loadChatProjects);
  // 端末に残した会話一覧・プロジェクト一覧（persistent-cache.ts）を、サーバーの応答より先に出す。サーバーの応答が先なら使わない。
  useEffect(() => {
    let cancelled = false;
    void readCached<Session[]>(SESSIONS_CACHE_KEY).then((cached) => {
      if (cancelled || !sameIdentity() || !Array.isArray(cached) || !cached.every(isCachedRow) || sessionsFromServerRef.current || sessionsRef.current.length > 0) return;
      sessionsRef.current = cached;
      setSessions(cached);
      setSessionsReady(true);
    });
    void readCached<ChatProjectSummary[]>(PROJECTS_CACHE_KEY).then((cached) => {
      if (cancelled || !sameIdentity() || !Array.isArray(cached) || !cached.every(isCachedRow) || chatProjectsLoadedRef.current || chatProjectsRef.current.length > 0) return;
      chatProjectsRef.current = cached;
      setChatProjects(cached);
      setChatProjectsHydrated(true);
    });
    return () => { cancelled = true; };
  // chatProjects* の ref / setter は useChatProjects 内の useRef / useState で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // サーバーから読んだ一覧と、その後の手元の変更（作成・名前・削除・並べ替え・ピン留め・完了イベント）を少し待って端末に残す。
  useSessionListCachePersist({
    sessions,
    sessionsLoaded,
    sessionsCacheTokenRef,
  });
  useChatProjectsCachePersist({
    chatProjects,
    chatProjectsLoaded,
    chatProjectsCacheTokenRef,
  });
  // 端末に残したものが別のアカウントのものだった（GET /api/account）・別のタブで識別子が変わった：まだサーバーで確かめていない表示を外す。
  useEffect(() => subscribePersistentCacheWipe(() => {
    setDraftProjectId(null);
    if (!sessionsFromServerRef.current) {
      sessionsRef.current = [];
      setSessions([]);
    }
    if (!chatProjectsLoadedRef.current) {
      chatProjectsRef.current = [];
      setChatProjects([]);
    }
    setChatProjectsHydrated(false);
    const unconfirmed = [...diskMessagesRef.current];
    diskMessagesRef.current.clear();
    if (unconfirmed.length === 0) return;
    const next = { ...sessionMessagesRef.current };
    for (const id of unconfirmed) delete next[id];
    sessionMessagesRef.current = next;
    if (activeSessionIdRef.current && unconfirmed.includes(activeSessionIdRef.current)) setMessages([]);
  // chatProjects* の ref / setter は useChatProjects 内の useRef / useState で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), []);
  useChatProjectsSyncListener(refreshChatProjects);
  const [voiceActive, setVoiceActive] = useState(false);
  // 入力欄のテキスト（とフォーカス）。送信時に trim して API へ渡す。
  // 1 文字ごとにこの画面全体を描き直さないよう state の外に置き、入力欄・送信ボタン・空の会話の絵だけが読む（composer-input.tsx）。
  const [composerText] = useState(createComposerTextStore);
  const setInput = composerText.set;
  // 送信直後の古い入力イベントで本文が戻らないよう、DOM 側も直接空にする。
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // 回答から選んで「NoteFable に聞く」で取り込んだ引用。送るときに本文の先頭へ引用ブロックとして付ける（lib/chat-quote.ts）。
  const [quote, setQuote] = useState<string | null>(null);
  const quoteRef = useRef<string | null>(null);
  // 分割表示のホワイトボード・スライドから「Ask AI」で渡された選区（要素・スライド ID と選区画像キャプチャ）。
  const [splitSelection, setSplitSelection] = useState<{ pageId: string; ids: string[]; captureImage?: () => Promise<Blob | null> } | null>(null);
  // 選区画像のみ失敗して文字だけで送ったときなど、送信を止めない穏やかな知らせ。
  const [sendNotice, setSendNotice] = useState("");
  const selectionPreviewsRef = useRef(new Set<string>());
  useEffect(() => {
    const urls = selectionPreviewsRef.current;
    return () => { for (const url of urls) URL.revokeObjectURL(url); };
  }, []);
  useEffect(() => {
    quoteRef.current = quote;
  }, [quote]);
  const { fileDragActive, setFileDragActive, fileDragDepthRef } = useFileDragState();
  // 保存されなかった送信のエラーを入力欄の近くに出す。
  // エラーは英語か API の原文で保持する。複数の値のある添付校正は、値を分け直さず今の t で描く関数を保持する。
  const [sendError, setSendError] = useState<ErrorText>("");
  // 断られた発言の書き直し（下の rejectedEdit）。ページを離れるときに入力欄が空なら、これを預ける。
  const rejectedEditRef = useRef<{ messageId: string; text: string } | null>(null);
  const preparingInputs = useRef(new Set<{ prefix: string; uploadRefused: boolean }>());
  const {
    guestLimit,
    setGuestLimit,
    upgradeLimit,
    setUpgradeLimit,
    storageLimit,
    setStorageLimit,
    showLimitPrompt,
    guestLimitHitRef,
    forgetRejectedDraft,
    composerMountedRef,
    restoreComposerText,
    saveDraftBeforeLeaving,
  } = useLimitPrompts({
    composerText,
    inputRef,
    quoteRef,
    setQuote,
    rejectedEditRef,
  });
  // 送信を押してから送り出すまで（古い凭证の上げ直し・選区画像の撮影）。入力欄はロックせず、二重送信だけを止める。
  const [sendPreparing, setSendPreparing] = useState(false);
  const sendPreparingRef = useRef(false);
  // 通常チャットではなく画像生成 API へ送るかどうかを表す。
  const [imageGenerationMode, setImageGenerationMode] = useState(false);
  const [attachSheetOpen, setAttachSheetOpen] = useState(false);
  // スマホの「＋」。シートからダイアログを開いたとき、閉じたあとのフォーカスの戻り先にする。
  const attachButtonRef = useRef<HTMLButtonElement>(null);
  // チャットからノートへ移ったとき、開いていた「＋」シートは閉じる（戻ったときに勝手に開き直さない）。
  if (attachSheetOpen && workspaceView !== "chat") setAttachSheetOpen(false);
  // 次の発言に添付する自分のノート（ID とタイトル・アイコン）。本文はサーバーが送信のたびに読み直す。
  const [attachedPages, setAttachedPages] = useState<AttachedPage[]>([]);
  const [pageDialogOpen, setPageDialogOpen] = useState(false);
  // 会話ごとのストリーム開始時刻。複数会話を並行生成できるよう、会話キー別に持つ。
  const [streamingSessions, setStreamingSessions] = useState<Record<string, number>>({});
  const {
    sidebarOpen,
    setSidebarOpen,
    sidebarVisible,
    setSidebarVisible,
    closeSidebar,
    attachDrawer,
    drawerBind,
    drawerRootRef,
    menuToggleRef,
    pageBackRef,
  } = useWorkspaceSidebar(dir);
  const {
    isAtChatBottom,
    setIsAtChatBottom,
    chatScrollRef,
    pinToBottomRef,
    followBottomRef,
    followHoldRef,
    updateChatBottomState,
    onLiveRender,
  } = useChatScrollState();
  // 会話ごとの生成状態。切り替え時にDB履歴で上書きしないために使う。
  const streamingSessionsRef = useRef<Record<string, number>>({});
  // 生成中の回答の届いた分（chat-stream-store.ts）。届くたびに会話の state を書き換えると画面全体が描き直されるので、外に置く。
  // 描き直すのは、生成中の 1 件の発言（ChatMessage の live）だけ。回答が終わったら発言の一覧へ移す（commitLiveReply）。
  const [chatStream, setChatStream] = useState<ChatStreamContextValue>(() => ({
    store: createChatStreamStore(),
    onLiveRender,
  }));
  const mountedRef = useRef(true);
  // state 更新前に連続 submit が入っても、同じ会話へ二重送信しない。
  const submittingSessionKeysRef = useRef<Set<string>>(new Set());
  // 会話ごとの、返答を止めるための AbortController（チャットの返答だけ。画像の作成は止められない）。
  const streamAbortsRef = useRef<Record<string, AbortController>>({});
  // 停止ボタンの状態。ready は止められる、stopping は止めてサーバーの保存を待っている。
  const [stopStates, setStopStates] = useState<Record<string, "ready" | "stopping">>({});
  const stopRequestedRef = useRef<Set<string>>(new Set());
  // AI キャラクターの入力フォーカス・完了・エラーの一時状態（会話ごとに独立したタイマーで管理）。
  const docHidden = useDocumentHidden();
  const { characterOutcomes, flashCharacterOutcome, migrateCharacterOutcome } = useCharacterOutcomes();
  const {
    resetMessages,
    diskMessagesRef,
    activeSessionId,
    setActiveSessionId,
    draftKeysRef,
    createdHere,
    draftKey,
    draftProjectId,
    draftProjectIdRef,
    messages,
    setMessages,
    historyFailedId,
    setHistoryFailedId,
    historyPendingId,
    setHistoryPendingId,
    activeSessionIdRef,
    sessionNavigationIntentRef,
    sessionLoadAbortRef,
    sessionMessagesRef,
    sessionSyncSeqRef,
    pendingPreviewReleasesRef,
    activeMessagesKey,
    draftKeyInUse,
    setDraftProjectId,
    enterDraft,
    replaceCachedMessages,
    bumpSessionSyncSeq,
    applyFetchedMessages,
    updateCachedMessages,
    migrateCachedMessages,
  } = useMessageCache({
    chatStream,
    streamingSessionsRef,
    setStreamingSessions,
    submittingSessionKeysRef,
    streamAbortsRef,
    stopRequestedRef,
    migrateCharacterOutcome,
  });
  // 送ったが断られた発言の書き直し（上限・通信の失敗など）。その発言の編集欄に戻して、書いた文を失わない。
  const [rejectedEdit, setRejectedEdit] = useState<{ messageId: string; text: string; guestLimit: boolean } | null>(null);
  // 「新しいチャットで分岐」の作成中（二重に作らない）。
  const branchingRef = useRef(false);
  // 送信直後にブラウザや IME が送った本文を書き戻したときだけ、その部分を捨てる。
  const submittedInputRestoreGuardRef = useRef<{
    value: string;
    expiresAt: number;
    // 送信の時点で変換（IME）が続いていたか。新しい変換が始まったら false に戻す。
    staleComposition: boolean;
  } | null>(null);
  const isComposingRef = useRef(false);

  const activeSessionKey = getMessagesKey(activeSessionId, draftKey);
  const activeStreamStartedAt = streamingSessions[activeSessionKey] ?? null;
  const isActiveSessionStreaming = activeStreamStartedAt !== null;
  // 表示中の会話で生成中の回答（最後の発言）。届いた分は入れ物にあり、messages には無い。
  const lastMessageEntry = messages.at(-1);
  const liveReplyId = isActiveSessionStreaming && lastMessageEntry?.role === "ASSISTANT" ? lastMessageEntry.id : null;
  // 生成中の回答が何か出し始めたか。届くたびではなく、出し始めたときに 1 回だけ描き直す（AI キャラクターの「考え中」→「返答中」）。
  const subscribeLiveOutput = useCallback(
    (listener: () => void) => (liveReplyId ? chatStream.store.subscribe(liveReplyId, listener) : () => {}),
    [chatStream, liveReplyId],
  );
  const liveReplyStarted = useSyncExternalStore(
    subscribeLiveOutput,
    () => (liveReplyId ? liveReplyHasOutput(chatStream.store.find(liveReplyId)) : false),
    () => false,
  );
  // 送信の途中（アップロード中を含む）か返答中。Create page は最後の回答が保存されるまで待つ。
  const isActiveSessionBusy = isActiveSessionStreaming || sendPreparing;
  // 表示中の会話の返答を止められるか（チャットの返答中だけ）。
  const activeStopState = isActiveSessionStreaming ? stopStates[activeSessionKey] ?? null : null;
  const { model, reasoning, selectedModel, changeModel, changeReasoning } = useModelSelection({
    defaultModel,
    getModelOption,
    modelOptions,
    clearSendError: () => setSendError(""),
  });
  // 送信可能条件。空文字と現在会話のストリーミング中は送信ボタンを無効にする。
  const uploadOptions = {
    supportsImages: imageGenerationMode || selectedModel.supportsImageInput,
    claudeImages: !imageGenerationMode && selectedModel.provider === "anthropic",
  };
  // 狭い画面（スマホ）では、提示文が折り返して切れないよう短くする。
  const isNarrowScreen = useMediaQuery(PHONE_MEDIA_QUERY);
  const inputPlaceholder = imageGenerationMode
    ? t("Describe an image to create...")
    : activeHubProject
      ? t("Ask in “{name}”…", { name: activeHubProject.name })
      : isNarrowScreen
        ? t("Ask anything...")
        : t("Ask anything — NoteFable searches when needed...");

  function startStreamingSession(sessionKey: string, startedAt: number) {
    bumpSessionSyncSeq(sessionKey);
    const nextStreamingSessions = {
      ...streamingSessionsRef.current,
      [sessionKey]: startedAt,
    };
    streamingSessionsRef.current = nextStreamingSessions;
    setStreamingSessions(nextStreamingSessions);
  }

  function finishStreamingSession(sessionKey: string) {
    if (!streamingSessionsRef.current[sessionKey]) return;

    const nextStreamingSessions = { ...streamingSessionsRef.current };
    delete nextStreamingSessions[sessionKey];
    streamingSessionsRef.current = nextStreamingSessions;
    setStreamingSessions(nextStreamingSessions);
  }

  async function refreshSessionMessages(sessionId: string, handoffIds?: readonly string[]) {
    const fetchedMessages = await fetchSessionMessages(sessionId, identity.signal);
    if (!sameIdentity() || !fetchedMessages || fetchedMessages === "missing") return false;
    if (fetchedMessages.length === 0 && (sessionMessagesRef.current[sessionId]?.length ?? 0) > 0) return false;

    applyFetchedMessages(sessionId, fetchedMessages, handoffIds);
    return true;
  }

  // 回答のあとに、一覧と発言をサーバーの状態へ合わせる（2 つを並行して読む）。入力欄はもう使える状態にしてから呼び、待たせない。
  // 読む間にこの会話で次の送信・作り直しが始まった、または別の読み直しが先に反映されたら、古い発言で上書きしない。
  async function syncSessionAfterTurn(sessionId: string, handoffIds?: readonly string[]) {
    const seq = sessionSyncSeqRef.current[sessionId] ?? 0;
    const [, fetchedMessages] = await Promise.all([loadSessions(), fetchSessionMessages(sessionId, identity.signal)]);
    if (!sameIdentity() || !fetchedMessages || fetchedMessages === "missing") return false;
    if (
      (sessionSyncSeqRef.current[sessionId] ?? 0) !== seq ||
      streamingSessionsRef.current[sessionId] ||
      submittingSessionKeysRef.current.has(sessionId)
    ) return false;
    if (fetchedMessages.length === 0 && (sessionMessagesRef.current[sessionId]?.length ?? 0) > 0) return false;
    applyFetchedMessages(sessionId, fetchedMessages, handoffIds);
    return true;
  }

  // 完了イベント（回答の保存）で、手元の発言と回答を保存済みの ID に替え、一覧の題名・アイコン・並びを直す。読み直さない。
  // marks は送信を始めたときの印：それ以降に利用者が変えた題名・アイコンは、完了イベントの値で戻さない。
  // 手元の発言が見つからなければ false（呼び出し側が読み直す）。
  function applyTurnDone(
    sessionKey: string,
    local: { userId: string; assistantId: string },
    done: ChatStreamDone,
    marks: { icon: number; organization: number; cache: CacheToken },
  ) {
    const reconciled = reconcileTurnIds(sessionMessagesRef.current[sessionKey] ?? [], local, done);
    if (!reconciled) return false;
    replaceCachedMessages(sessionKey, reconciled);
    // 保存済みの ID に替わった会話を端末にも残す（仮の発言が残っていれば persistableMessages が断る）。
    persistSessionMessages(sessionKey, reconciled, marks.cache);
    const patched = patchSessionsWithDone(sessionsRef.current, done);
    // 一覧にまだ無い（読み込み前など）ときだけ、一覧は読み直す。
    if (!patched) {
      void loadSessions();
      return true;
    }
    const next = organizationSync.current.reconcile(iconSync.reconcile(patched, marks.icon), marks.organization);
    // 付いた題名は、すでに読みに行っている古い一覧で仮題名に戻らないよう、整理の変更と同じく覚えておく。
    if (done.title && next.find((session) => session.id === done.sessionId)?.title === done.title) {
      organizationSync.current.saved(done.sessionId, { title: done.title });
    }
    donePatches.current.remember(done);
    sessionsRef.current = next;
    setSessions(next);
    return true;
  }

  function registerStop(sessionKey: string, controller: AbortController | null) {
    if (controller) { streamAbortsRef.current[sessionKey] = controller; chatsTurns.add(sessionKey); }
    else { delete streamAbortsRef.current[sessionKey]; chatsTurns.delete(sessionKey); }
    setStopStates((current) => {
      const next = { ...current };
      if (controller) next[sessionKey] = "ready";
      else delete next[sessionKey];
      return next;
    });
  }

  // 返答を止める。サーバーに「停止」を伝えると、応答の側がそこまでの回答を保存してストリームを閉じる（通常の完了と同じ経路で終わる）。
  // 接続を切るだけではサーバーに伝わるとは限らないので、伝えられなかった・閉じてこないときだけ、こちらから切る。
  async function stopGenerating() {
    if (!sameIdentity()) return;
    const sessionKey = activeMessagesKey();
    const controller = streamAbortsRef.current[sessionKey];
    if (!controller || controller.signal.aborted || stopStates[sessionKey] === "stopping") return;
    stopRequestedRef.current.add(sessionKey);
    setStopStates((current) => ({ ...current, [sessionKey]: "stopping" }));
    if (isDraftMessagesKey(sessionKey)) {
      // 新しいチャットの最初の送信で、まだ会話 ID が届いていない。届いたらサーバーに止めてもらう（streamChatInto）。
      // しばらく待っても届かなければ切る。
      window.setTimeout(() => {
        if (streamAbortsRef.current[sessionKey] === controller) controller.abort();
      }, 8000);
      return;
    }
    await requestServerStop(sessionKey, controller);
  }

  // サーバーに「停止」を伝える。伝えられなかったら、こちらから切る。
  async function requestServerStop(sessionId: string, controller: AbortController) {
    if (!sameIdentity()) return;
    let acknowledged = false;
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { method: "POST", signal: AbortSignal.timeout(5000) });
      acknowledged = response.ok;
    } catch {
      acknowledged = false;
    }
    if (!acknowledged) {
      controller.abort();
      return;
    }
    // 応答は 1 秒おきに停止を見に行く。しばらく待っても閉じなければ切る。
    window.setTimeout(() => {
      if (streamAbortsRef.current[sessionId] === controller) controller.abort();
    }, 8000);
  }

  // チャット API へ送り、返ってくる SSE を空のアシスタント枠へ流し込む。終わったら、保存先の会話 ID を返す。
  async function streamChatInto(options: {
    localUserId: string | null;
    body: FormData;
    sessionKey: string;
    sessionId: string | null;
    assistantMessageId: string;
    startedAt: number;
    controller: AbortController;
    // 新規チャットで会話 ID が決まり、表示のキーが変わるときに呼ぶ（発言を会話 ID へ移す直前）。
    onSessionKey?: (sessionKey: string) => void;
  }) {
    const { assistantMessageId, startedAt, controller } = options;
    let { sessionKey } = options;
    registerStop(sessionKey, controller);
    // 初めてのブラウザでは、起動時の一覧の応答（識別子の確立）を待ってから送る（web-identity.ts の閂）。
    const response = await identityFetch("/api/chat", {
      method: "POST",
      body: options.body,
      signal: controller.signal,
    });

    if (!sameIdentity()) {
      void response.body?.cancel().catch(() => {});
      return { sessionId: null, streamFailed: false, done: null };
    }
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw sendErrorFrom(response.status, data, msg("Failed to send message."));
    }

    // 新規チャットの場合、サーバーで作成されたセッション ID がレスポンスヘッダーに入る。
    const nextSessionId = response.headers.get("X-Session-Id");
    const resolvedSessionId = nextSessionId ?? options.sessionId;
    if (nextSessionId && sessionKey !== nextSessionId) {
      options.onSessionKey?.(nextSessionId);
      migrateCachedMessages(sessionKey, nextSessionId);
      registerStop(sessionKey, null);
      registerStop(nextSessionId, controller);
      sessionKey = nextSessionId;
      // 会話 ID が届く前に停止が押されていた：いまサーバーに止めてもらう（届いた分までが回答として保存される）。
      if (stopRequestedRef.current.has(nextSessionId)) {
        setStopStates((current) => ({ ...current, [nextSessionId]: "stopping" }));
        void requestServerStop(nextSessionId, controller);
      }
      void loadSessions();
    }

    // SSE ストリームを最後まで読み、本文差分と途中経過（途中で上流が失敗したときの failure を含む）を反映する。
    // 差分はほぼ 1 フレームに 1 回にまとめて届く（Markdown の描き直しを減らす）。終わったとき・止めたときは残さず届く。
    // 届いた分は会話の state ではなく入れ物（chatStream）に足し、生成中の発言だけを描き直す。
    // 終わり方（完了・失敗・停止）を問わず、呼び出し側が続きを処理する前に発言の一覧へ移す。
    try {
      const { streamFailed, done } = await readChatEventStream(response.body, (chunk, activityEvents, receivedAt, generatingImage) => {
        if (!sameIdentity()) return;
        chatStream.store.update(sessionKey, assistantMessageId, (current) => {
          const base = current
            ?? liveReplyOf((sessionMessagesRef.current[sessionKey] ?? []).find((message) => message.id === assistantMessageId));
          // chunk は AI が追加で生成した本文の差分。既存 content の末尾へ連結する。
          return appendLiveReply(base, chunk, activityEvents, receivedAt - startedAt, generatingImage);
        });
      }, { isCurrent: sameIdentity });
      const image = done?.generatedImage;
      if (sameIdentity() && image && done?.sessionId === resolvedSessionId && done.active && !streamFailed) {
        // Swap the live preview for the saved image in one render, including on reruns.
        const live = chatStream.store.get(sessionKey, assistantMessageId);
        const commit = () => updateCachedMessages(sessionKey, (current) => current.map((message) => {
          if (message.id === options.localUserId) return { ...message, id: done.userMessageId, renderKey: message.renderKey ?? message.id };
          if (message.id !== assistantMessageId) return message;
          return {
            ...message, ...live, id: done.assistantMessageId, renderKey: message.renderKey ?? message.id,
            generatedImages: [image], isImageTurn: true, isGeneratingImage: false,
            thinkingMs: done.thinkingMs ?? live?.thinkingMs ?? message.thinkingMs,
            model: done.model ?? message.model, reasoningEffort: done.reasoningEffort ?? message.reasoningEffort,
          };
        }));
        if (activeMessagesKey() === sessionKey) flushSync(commit);
        else commit();
        chatStream.store.remove(sessionKey, assistantMessageId);
      } else if (sameIdentity() && done?.active && done.sessionId === resolvedSessionId && !streamFailed) {
        // Reruns and turns with files or proposals cannot always merge IDs
        // locally. Show the confirmed model even if history refresh fails.
        updateCachedMessages(sessionKey, current => applyAnswerModel(current, assistantMessageId, done));
      }
      return { sessionId: resolvedSessionId, streamFailed, done };
    } finally {
      if (sameIdentity()) commitLiveReply(sessionKey, assistantMessageId);
    }
  }

  // 生成中の回答の届いた分を、発言の一覧（sessionMessagesRef と表示中の messages）へ移してから、入れ物から消す。
  // 表示中の会話なら、一覧を画面に反映し終えてから消す（先に消すと、届いた分が 1 フレームだけ消えて見える）。
  function commitLiveReply(sessionKey: string, messageId: string) {
    const live = chatStream.store.get(sessionKey, messageId);
    if (!live) return;
    const commit = () => updateCachedMessages(sessionKey, (current) =>
      current.map((message) => (message.id === messageId ? { ...withLiveReply(message, live), isGeneratingImage: false } : message)));
    if (activeMessagesKey() === sessionKey) flushSync(commit);
    else commit();
    chatStream.store.remove(sessionKey, messageId);
  }

  // こちらから接続を切って止めたあとの片付け（サーバーに停止を伝えられなかったときの予備の経路）。
  // 届いた分は残し、空のままの枠は消す。サーバーが回答を保存していれば、それに合わせる。合わせられたら true。
  // 何も届いていないときは、サーバーの状態が分からないので画面は書き換えない（再生成なら、呼び出し側が元の表示に戻す）。
  // knownBefore は、作り直しを始める前に表示していた発言。作り直しでは置き換える回答を画面から外しているので、
  // それを「新しく保存された回答」と取り違えないように渡す。
  async function finishStoppedStream(sessionKey: string, assistantMessageId: string, knownBefore: Message[] = [], handoffIds?: readonly string[]) {
    const partial = (sessionMessagesRef.current[sessionKey] ?? []).find((message) => message.id === assistantMessageId);
    const hasAnswer = !!partial && (partial.content.trim().length > 0 || !!partial.generatedImages?.length
      || !!partial.activity?.some((step) => step.kind === "proposal" || step.kind === "create_proposal"));
    if (!hasAnswer) updateCachedMessages(sessionKey, (current) => current.filter((message) => message.id !== assistantMessageId));
    // 会話 ID が届く前に切った最初の送信でも、サーバーが受け付けていれば一覧に出す。
    void loadSessions();
    if (isDraftMessagesKey(sessionKey)) return false;
    if (!hasAnswer) return false;
    const known = new Set([...(sessionMessagesRef.current[sessionKey] ?? []), ...knownBefore].map((message) => message.id));
    for (const delay of [500, 1000, 2000]) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (!sameIdentity()) return false;
      const fetched = await fetchSessionMessages(sessionKey, identity.signal);
      if (!sameIdentity()) return false;
      if (!fetched || fetched === "missing") continue;
      const last = fetched.at(-1);
      if (!(last?.role === "ASSISTANT" && !known.has(last.id))) continue;
      applyFetchedMessages(sessionKey, fetched, handoffIds);
      return true;
    }
    return false;
  }

  function quoteSelection(text: string) {
    if (!sameIdentity()) return;
    setSplitSelection(null);
    setQuote(text);
    setSendError("");
    setSendNotice("");
    // 続けて質問を打てるよう入力欄へ。iOS ではタップの処理の中で同期してフォーカスしないと画面キーボードが開かない。
    inputRef.current?.focus();
  }

  // 分割表示の右側ページで「Ask AI」を押したとき：選択抜粋を左チャットの引用に入れ、そのページと選区（要素 ID・画像キャプチャ）も渡す。
  function askSplitNoteSelectionInChat(selection: PageSelection) {
    if (!sameIdentity() || !chatEditor) return;
    const id = notes.activeId;
    const summary = id ? notes.pages.find((page) => page.id === id) : undefined;
    const activeSnap = notes.active?.readCurrent();
    const title = activeSnap?.content.title ?? summary?.title ?? "";
    const kind = summary?.kind ?? activeSnap?.page.kind;
    const icon = activeSnap?.content.icon ?? summary?.icon ?? null;
    const ids = [...new Set((selection.ids ?? []).filter(isSelectionId))].slice(0, MAX_SELECTION_IDS);
    const quoteText = normalizeQuote(selection.text)
      || (ids.length ? `${displayPageTitle(title, t, kind)} (${t("Selected items: {count}", { count: ids.length })})` : "");
    if (quoteText) quoteSelection(quoteText);
    else {
      setSplitSelection(null);
      setSendError("");
      setSendNotice("");
      inputRef.current?.focus();
    }
    // 画像の作成はノートを添付できない（送信時に断られる）ので、引用だけ入れる。
    if (imageGenerationMode || !id) return;
    const canAttach = attachedPages.some((item) => item.id === id) || attachedPages.length < MAX_MESSAGE_NOTES;
    if (!canAttach) return;
    setAttachedPages((current) => {
      if (current.some((item) => item.id === id) || current.length >= MAX_MESSAGE_NOTES) return current;
      return [...current, { id, title, icon, kind }];
    });
    if (ids.length || selection.captureImage) {
      setSplitSelection({ pageId: id, ids, captureImage: selection.captureImage });
    }
  }

  async function loadMessages(sessionId: string) {
    if (!sameIdentity()) return;
    cancelReveal();
    updateProjectSurface(null);
    const intent = sessionNavigationIntentRef.current + 1;
    sessionNavigationIntentRef.current = intent;
    sessionLoadAbortRef.current?.abort();
    const controller = new AbortController();
    sessionLoadAbortRef.current = controller;
    activeSessionIdRef.current = sessionId;
    setDraftProjectId(null);
    pinToBottomRef.current = { key: getMessagesKey(sessionId), until: Date.now() + 2000 };
    followBottomRef.current = true;
    setActiveSessionId(sessionId);
    const cachedMessages = sessionMessagesRef.current[sessionId];
    setMessages(cachedMessages ?? []);
    setSidebarOpen(false);
    setSendError("");

    if (streamingSessionsRef.current[sessionId]) {
      // 生成中の会話はDB保存前の差分を持つため、ローカル表示を優先する。
      return;
    }

    if (!cachedMessages) setHistoryPendingId(sessionId);
    chatPrefetchRef.current?.cancelHover(sessionId);
    const adopted = !cachedMessages
      ? chatPrefetchRef.current?.adoptInflight(sessionId, controller.signal) ?? null
      : null;
    let networkSettled = false;
    const network: Promise<Message[] | "missing" | null> = (async () => {
      if (!adopted) return fetchSessionMessages(sessionId, controller.signal);
      const adoptedResult = await adopted;
      if (adoptedResult === null) return null;
      if (adoptedResult.status === "aborted") {
        return controller.signal.aborted ? null : fetchSessionMessages(sessionId, controller.signal);
      }
      return adoptedResult.value;
    })().finally(() => { networkSettled = true; });
    if (!cachedMessages) {
      // 端末に残した発言（persistent-cache.ts）があれば先に出し、サーバーの応答で置き換える。
      // 端末の読み出しが遅い・止まったときはサーバーの応答を待たせない。
      const stored = await Promise.race([
        readCached<Message[]>(messagesCacheKey(sessionId)).catch(() => null),
        network.then(() => null, () => null),
      ]);
      if (
        sameIdentity() && Array.isArray(stored) &&
        stored.every(isCachedRow) &&
        !networkSettled &&
        !controller.signal.aborted &&
        sessionNavigationIntentRef.current === intent &&
        activeSessionIdRef.current === sessionId &&
        !sessionMessagesRef.current[sessionId] &&
        !streamingSessionsRef.current[sessionId]
      ) {
        diskMessagesRef.current.add(sessionId);
        replaceCachedMessages(sessionId, stored);
        setHistoryPendingId((current) => (current === sessionId ? null : current));
      }
    }
    const fetchedMessages = await network;
    if (!sameIdentity()) return;
    // 別の会話へ移っていたら、その会話の読み込みが自分の ID を入れているので触らない。
    setHistoryPendingId((current) => (current === sessionId ? null : current));
    if (
      fetchedMessages === "missing" &&
      !controller.signal.aborted &&
      sessionNavigationIntentRef.current === intent &&
      activeSessionIdRef.current === sessionId
    ) {
      // 開こうとした会話が無い（消えた・他人のもの）：そのまま新しいチャットとして使えるよう、結びつけを外してエラーだけ出す。
      if (diskMessagesRef.current.delete(sessionId)) {
        const next = { ...sessionMessagesRef.current };
        delete next[sessionId];
        sessionMessagesRef.current = next;
      }
      enterDraft();
      setSendError(msg("Failed to load conversation."));
      return;
    }
    if (
      !fetchedMessages ||
      fetchedMessages === "missing" ||
      controller.signal.aborted ||
      sessionNavigationIntentRef.current !== intent ||
      activeSessionIdRef.current !== sessionId ||
      streamingSessionsRef.current[sessionId]
    ) {
      if (
        !controller.signal.aborted &&
        sessionNavigationIntentRef.current === intent &&
        activeSessionIdRef.current === sessionId &&
        !streamingSessionsRef.current[sessionId]
      ) {
        setHistoryFailedId(sessionId);
        setSendError(msg("Failed to load conversation."));
      }
      return;
    }

    setHistoryFailedId(null);
    // 最新の選択に対応する履歴だけを表示へ反映する。
    applyFetchedMessages(sessionId, fetchedMessages);
    if (sessionLoadAbortRef.current === controller) {
      sessionLoadAbortRef.current = null;
    }
  }

  // 「New chat」：入力欄だけの新しいチャット（下書き）を開く。会話は最初の発言を送ったときにサーバーで作られ、そのとき一覧に出る
  // （開いただけ・送らずに離れた・受け付けられる前に断られたときは、一覧に何も残らない）。サーバーへは何も送らない。
  // すでに下書きを開いていて、まだ何も送っていなければ、そのまま使う（入れ先のプロジェクトだけ外す）。
  function createSession() {
    cancelReveal();
    updateProjectSurface(null);
    setSidebarOpen(false);
    if (!activeSessionIdRef.current && !draftKeyInUse(draftKeysRef.current.current)) {
      setDraftProjectId(null);
      return;
    }
    sessionNavigationIntentRef.current += 1;
    sessionLoadAbortRef.current?.abort();
    enterDraft();
    setHistoryPendingId(null);
    setHistoryFailedId(null);
    setSendError("");
  }

  function changeSessionIcon(sessionId: string, icon: string | null) {
    if (!sameIdentity()) return;
    const current = sessions.find((session) => session.id === sessionId)?.icon ?? null;
    const show = (value: string | null) =>
      sameIdentity() && setSessions((list) => list.map((session) => (session.id === sessionId ? { ...session, icon: value } : session)));
    // 画面へ先に反映し、保存は会話ごとに順番に送る。失敗したら最後に保存できた値へ戻す。
    void iconSync.change(sessionId, icon, current, show, () => sameIdentity() && setSendError(msg("Failed to change the chat icon.")));
  }

  function openProjectHub(projectId: string, focusComposer = false) {
    if (!sameIdentity()) return;
    if (workspaceView !== "chat") {
      void chatEditor?.flush();
      changeWorkspace("chat");
    }
    cancelReveal();
    sessionNavigationIntentRef.current += 1;
    sessionLoadAbortRef.current?.abort();
    enterDraft();
    setHistoryPendingId(null);
    setHistoryFailedId(null);
    setSendError("");
    updateProjectSurface({ kind: "hub", projectId });
    setSidebarOpen(false);
    if (focusComposer) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }

  function createPageFromProjectHub(request?: NewPageRequest) {
    if (workspaceView !== "pages") {
      updateProjectSurface(null);
      const url = new URL(window.location.href);
      url.searchParams.delete("chat");
      url.searchParams.set("view", "pages");
      url.searchParams.delete("page");
      if (window.history.state?.notefableSheet) window.history.replaceState(null, "", url);
      else window.history.pushState(null, "", url);
      setWorkspaceView("pages");
      setNotesList(false);
    }
    createNote(request);
  }

  function openProjectsOverview() {
    if (!sameIdentity()) return;
    cancelReveal();
    sessionNavigationIntentRef.current += 1;
    sessionLoadAbortRef.current?.abort();
    enterDraft();
    setHistoryPendingId(null);
    setHistoryFailedId(null);
    setSendError("");
    updateProjectSurface({ kind: "overview" });
    setSidebarOpen(false);
  }

  async function deleteSession(sessionId: string) {
    if (!sameIdentity()) return false;
    if (streamingSessionsRef.current[sessionId] || submittingSessionKeysRef.current.has(sessionId) || notePanelTurns.has(sessionId)) { throw new Error(msg("Wait for the reply to finish before deleting this chat.")); }
    // 削除 API はサーバー側で現在ユーザーの所有セッションか確認する。
    let response: Response;
    try {
      response = await fetch(`/api/sessions/${sessionId}`, { method: "DELETE" });
    } catch {
      throw new Error(msg("Failed to delete conversation. Please try again."));
    }
    if (!response.ok) { const data=await readJsonObject(response); throw new Error(typeof data.error==="string" ? data.error : msg("Failed to delete conversation. Please try again.")); }
    if (!sameIdentity()) return false;
    forgetDeletedSession(sessionId);
    return true;
  }

  function forgetDeletedSession(sessionId: string) {
    organizationSync.current.removed(sessionId);
    flashCharacterOutcome(sessionId, null);
    chatPrefetchRef.current?.cancelSession(sessionId);
    sessionsRef.current = sessionsRef.current.filter((session) => session.id !== sessionId);
    // サイドバーから対象セッションを消す。行がすっと消えて、下の行が詰まる。
    runTransition(() => setSessions((current) => current.filter((session) => session.id !== sessionId)), "list");
    const nextMessagesBySession = { ...sessionMessagesRef.current };
    delete nextMessagesBySession[sessionId];
    sessionMessagesRef.current = nextMessagesBySession;
    diskMessagesRef.current.delete(sessionId);
    void evictCached(messagesCacheKey(sessionId));
    // ページの AI パネルの控えからも消す（ページを開き直したとき、消した会話を一瞬でも見せない）。
    window.dispatchEvent(new CustomEvent(NOTE_CHAT_DELETED_EVENT, { detail: { id: sessionId } }));
    if (activeSessionIdRef.current === sessionId) {
      // 表示中のセッションを削除した場合は、新規チャット状態へ戻す。
      sessionNavigationIntentRef.current += 1;
      sessionLoadAbortRef.current?.abort();
      enterDraft();
    }
  }

  // nativeEvent は入力欄の input イベント。おすすめの質問を選んだときのように、ユーザーが選んだ本文を入れるときは null。
  function changeInput(nextInput: string, element: HTMLTextAreaElement, nativeEvent: Event | null) {
    const guard = submittedInputRestoreGuardRef.current;

    if (guard && nativeEvent) {
      const now = new Date().getTime();
      const inputEvent = nativeEvent as Partial<InputEvent>;
      const isCompositionInput = Boolean(inputEvent.isComposing) || Boolean(inputEvent.inputType?.includes("Composition"));
      if (now > guard.expiresAt) {
        submittedInputRestoreGuardRef.current = null;
      } else if (
        isRestoredSentText(guard.value, {
          previous: composerText.get(),
          next: nextInput,
          inputType: inputEvent.inputType,
          data: inputEvent.data,
          staleComposition: guard.staleComposition && isCompositionInput,
        })
      ) {
        // 送信済み本文がブラウザイベントで復元された場合は、その部分だけ落とす。
        const recoveredInput = nextInput.slice(guard.value.length);
        const nextRecoveredInput =
          recoveredInput === "\n" || recoveredInput === "\r\n" ? "" : recoveredInput;
        element.value = nextRecoveredInput;
        if (!nextRecoveredInput.trim() && !rejectedEditRef.current) forgetRejectedDraft();
        setInput(nextRecoveredInput);
        if (nextRecoveredInput) {
          submittedInputRestoreGuardRef.current = null;
        }
        return;
      }
    }

    submittedInputRestoreGuardRef.current = null;
    if (characterOutcomes[activeSessionKey] === "error") flashCharacterOutcome(activeSessionKey, null);
    if (!nextInput.trim()) {
      for (const waiting of preparingInputs.current) waiting.uploadRefused = false;
      if (!rejectedEditRef.current) forgetRejectedDraft();
    }
    setInput(nextInput);
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault();

    if (voiceActive || !sameIdentity()) return;
    const submittedInputValue = inputRef.current?.value ?? composerText.get();
    const submittedQuote = submittedInputValue.trim() ? quoteRef.current : null;
    const userContent = composeQuotedMessage(submittedQuote, submittedInputValue);
    const submittedPages = attachedPages;
    // A late preparation must release only its own account's locks.
    const submitting = submittingSessionKeysRef.current;
    let requestSessionId = activeSessionIdRef.current;
    let requestSessionKey = getMessagesKey(requestSessionId, draftKeysRef.current.current);
    const initialRequestSessionKey = requestSessionKey;
    // 送信の始めに取った initialRequestSessionKey のロックをまだ持っているか（新規チャットは会話ができた時点で手放す）。
    let holdsInitialKey = true;
    if (
      !userContent ||
      sendPreparingRef.current ||
      streamingSessionsRef.current[requestSessionKey] ||
      submitting.has(requestSessionKey)
    ) {
      return;
    }
    // この会話がノートの AI パネルで回答を待っている間は、ここからは送らない（2 つの発言が同じ枝で重なる）。
    if (requestSessionId && notePanelTurns.has(requestSessionId)) {
      setSendError(msg("Wait for the current reply to finish."));
      return;
    }

    // 送る添付・ページ・選区を確定し、添付の凭证を受け取る（送らずにやめるときは null）。
    const prepareUploadsAndSelection = async () => {
      // 送信を押した時点の添付一覧と進行中の貼り付けだけを確定し、送信後に貼られたファイルは次の下書きへ残す。
      const baseFilesAtSubmit = filesRef.current;
      const pendingAtSubmit = [...pendingPastesRef.current];
      let addedByPending: UploadFile[] = [];
      if (pendingAtSubmit.length) {
        submitting.add(initialRequestSessionKey);
        const pasteNavigationIntent = sessionNavigationIntentRef.current;
        try {
          addedByPending = (await Promise.all(pendingAtSubmit)).flat();
        } finally {
          submitting.delete(initialRequestSessionKey);
        }
        if (
          !mountedRef.current || !sameIdentity() ||
          pasteNavigationIntent !== sessionNavigationIntentRef.current ||
          streamingSessionsRef.current[requestSessionKey] ||
          submitting.has(requestSessionKey)
        ) {
          return null;
        }
      }
      const submittedIds = new Set([...baseFilesAtSubmit, ...addedByPending].map((item) => item.id));
      const submittedFiles = filesRef.current.filter((item) => submittedIds.has(item.id));

      const validationError = getUploadValidationError(submittedFiles.map(({ file }) => file), uploadOptions) || getUploadRequestError(submittedFiles.map(({ file }) => file), userContent) || getSubmissionValidationError({
        imageGenerationMode,
        fileMimeTypes: submittedFiles.map((item) => item.file.type),
      });
      // 画像の作成はノートを読まない（画像 API は文章のプロンプトと参照画像だけを受け取る）。黙って捨てずに知らせる。
      if (imageGenerationMode && submittedPages.length) {
        setSendError(msg("Pages can’t be attached when creating an image. Remove them or turn off image creation."));
        flashCharacterOutcome(requestSessionKey, "error");
        return null;
      }
      // 断られた送信のページを戻したときなどに上限を超えることがある。黙って減らさず、外してもらう。
      if (submittedPages.length > MAX_MESSAGE_NOTES) {
        setSendError(msg("You can attach up to 5 pages to a message."));
        flashCharacterOutcome(requestSessionKey, "error");
        return null;
      }
      if (validationError) {
        const submitted = submittedFiles.map(({ file }) => file);
        setSendError(() => (translate: Translate) => getUploadValidationError(submitted, uploadOptions, translate) || getUploadRequestError(submitted, userContent, translate) || translate(validationError));
        flashCharacterOutcome(requestSessionKey, "error");
        return null;
      }
      // 送信ボタンは上がり終わるまで押せない。Enter で送ろうとしたときも同じ：上げている途中なら何もせず、失敗した添付は直してもらう。
      // ただし貼り付けてすぐ Enter を押した分（送信が貼り付けを待った分）は、上がり終わるのを待って送る。
      const submittedIdList = submittedFiles.map(({ id }) => id);
      const pastedIds = new Set(addedByPending.map(({ id }) => id));
      if (submittedIdList.some((id) => uploads.get(id)?.status === "failed")) {
        // 容量不足で断られた添付は、再試行しても通らない：「失敗」ではなく容量の案内をもう一度出す。
        const storageLimit = failedStorageLimit(submittedIdList.map((id) => uploads.get(id)));
        if (storageLimit) storageLimitHandlerRef.current(storageLimit);
        // アップロードのコードをダウンロードできなかった添付は、再試行しても通らない：再読み込みを勧める。
        else setSendError(failedUploadMessage(submittedIdList.map((id) => uploads.get(id))));
        flashCharacterOutcome(requestSessionKey, "error");
        return null;
      }
      if (!uploads.allReady(submittedIdList.filter((id) => !pastedIds.has(id)))) return null;

      setSendError("");
      setSendNotice("");
      flashCharacterOutcome(requestSessionKey, null);
      stopRequestedRef.current.delete(requestSessionKey);
      submitting.add(requestSessionKey);

      // 保存を待つ間に別の会話へ移ったことも下の確認で分かるよう、待つ前に控える。
      const navigationIntent = sessionNavigationIntentRef.current;
      // 分割表示の右側ノートに未保存の編集があれば、AI が最新の本文を読めるよう先に保存する（失敗しても送信は止めない）。
      // ホワイトボードなどがまだ保存キューへ渡していない変更（描き終わり・文字の確定の直後）も先に渡してもらう。
      const splitPage = splitActive ? chatEditor : undefined;
      if (splitPage) {
        await flushCanvasEditors(splitPage.pageId);
        if (sameIdentity() && splitPage.readCurrent().dirty) await splitPage.flush().catch(() => {});
      }
      if (!sameIdentity()) {
        submitting.delete(initialRequestSessionKey);
        return null;
      }

      const activeSplitSelection = !imageGenerationMode && splitSelection && submittedPages.some((page) => page.id === splitSelection.pageId)
        ? splitSelection
        : null;
      let selectionUpload: UploadFile | null = null;
      const releaseSelectionPreview = () => {
        if (!selectionUpload?.previewUrl) return;
        selectionPreviewsRef.current.delete(selectionUpload.previewUrl);
        URL.revokeObjectURL(selectionUpload.previewUrl);
      };
      const rawSubmittedFiles = submittedFiles.map(({ file }) => file);
      const willCaptureSelection = Boolean(activeSplitSelection?.captureImage && selectedModel.supportsImageInput);
      // 添付はもう上がっている（凭证を渡すだけ）。古くなった凭证だけ、ここで上げ直す（タイルに進み具合が出る）。
      let uploadedTickets: string[] = [];
      // 送信が持っていった凭证。送る前にやめたら入力欄の添付へ戻す（reattach）。
      let detachedUploads: DetachedUploads = new Map();
      let selectionTicket: string | null = null;
      sendPreparingRef.current = true;
      try {
        // 上げ終わるのを待つ・古い凭证を上げ直すあいだは、入力欄の下に「準備中」を出す。
        if (uploads.needsWait(submittedIdList)) setSendPreparing(true);
        const prepared = await uploads.prepareSend(submittedIdList);
        if (!prepared.ok || !sameIdentity()) {
          // 待つ間に失敗した・外された添付があった。本文と残りの添付は入力欄にある。
          // 容量不足（413 storage_limit）は onStorageLimit が案内を出しているので、一般の失敗文を重ねない（Android / iOS と同じ）。
          if (!prepared.ok && prepared.reason === "failed" && sameIdentity() && navigationIntent === sessionNavigationIntentRef.current) {
            if (!failedStorageLimit(submittedIdList.map((id) => uploads.get(id)))) {
              setSendError(failedUploadMessage(submittedIdList.map((id) => uploads.get(id))));
            }
            flashCharacterOutcome(requestSessionKey, "error");
          }
          submitting.delete(initialRequestSessionKey);
          return null;
        }
        // 待ち終わったその場で凭证を受け取る（この間に × で外されても、送る凭证は消されない）。
        detachedUploads = uploads.detach(submittedIdList);
        uploadedTickets = prepared.tickets;
        if (willCaptureSelection && activeSplitSelection?.captureImage) {
          setSendPreparing(true);
          try {
            const blob = await activeSplitSelection.captureImage();
            if (sameIdentity() && blob && blob.size > 0) {
              const imageFile = new File([blob], "selection.png", { type: "image/png" });
              const candidateFiles = [...rawSubmittedFiles, imageFile];
              const selectionProblem = getUploadValidationError(candidateFiles, uploadOptions, t) || getUploadRequestError(candidateFiles, userContent, t);
              if (!selectionProblem) {
                selectionUpload = createUploadFile(imageFile);
                if (selectionUpload.previewUrl) selectionPreviewsRef.current.add(selectionUpload.previewUrl);
              }
            }
          } catch {
            // The screenshot is optional. Report it only if this send proceeds.
          }
          // 選区画像は送信のときに撮るので、ここで上げる。容量が足りない・上げられないときは画像だけあきらめて送る。
          if (selectionUpload && sameIdentity() && navigationIntent === sessionNavigationIntentRef.current) {
            selectionTicket = await uploadOptionalChatFile(selectionUpload.file, rawSubmittedFiles, identity.signal);
            if (!selectionTicket) {
              releaseSelectionPreview();
              selectionUpload = null;
            }
          }
        }
        if (!sameIdentity() || navigationIntent !== sessionNavigationIntentRef.current) {
          releaseSelectionPreview();
          if (selectionTicket) void cleanupClientUploads([selectionTicket]);
          uploads.reattach(detachedUploads, (id) => sameIdentity() && filesRef.current.some((item) => item.id === id));
          submitting.delete(initialRequestSessionKey);
          return null;
        }
        if (selectionTicket) uploadedTickets = [...uploadedTickets, selectionTicket];
        else if (willCaptureSelection) setSendNotice(msg("Could not attach the selection screenshot this time."));
      } finally {
        if (sameIdentity()) {
          sendPreparingRef.current = false;
          setSendPreparing(false);
        }
      }
      return { submittedFiles, submittedIdList, activeSplitSelection, selectionUpload, releaseSelectionPreview, uploadedTickets, detachedUploads, selectionTicket };
    };
    const preparing = { prefix: "", uploadRefused: false };
    preparingInputs.current.add(preparing);
    let prepared: Awaited<ReturnType<typeof prepareUploadsAndSelection>>;
    try { prepared = await prepareUploadsAndSelection(); }
    finally { preparingInputs.current.delete(preparing); }
    if (!prepared) return;
    const { submittedFiles, submittedIdList, activeSplitSelection, selectionUpload, releaseSelectionPreview, uploadedTickets } = prepared;
    if (!sameIdentity()) {
      releaseSelectionPreview();
      submitting.delete(initialRequestSessionKey);
      uploads.release(submittedIdList);
      void cleanupClientUploads(uploadedTickets);
      return;
    }

    // The page panel may have started a reply while uploads were preparing.
    if (requestSessionId && notePanelTurns.has(requestSessionId)) {
      submitting.delete(initialRequestSessionKey);
      releaseSelectionPreview();
      if (prepared.selectionTicket) void cleanupClientUploads([prepared.selectionTicket]);
      uploads.reattach(prepared.detachedUploads, (id) => filesRef.current.some((item) => item.id === id));
      setSendError(msg("Wait for the current reply to finish."));
      return;
    }

    // 送り先の会話を決める（新しいチャットなら、会話 ID が届いたときに移す手順も用意する）。
    const ensureSession = () => {
      // 新しいチャット（下書き）の最初の送信。会話はここでは作らない：サーバーが最初の発言と一緒に作り、受け付けたら会話 ID が届く
      // （/api/chat の X-Session-Id、/api/images の sessionId）。受け付けられる前に断られた送信は何も残さない（一覧に空の会話が出ない）。
      // ID が届くまでは下書きのキー（requestSessionKey）で表示・停止・裏での続行を扱い、届いたら会話 ID へ移す（adoptSessionKey）。
      // プロジェクトのページから送ったとき・プロジェクトの下書きなら、そのプロジェクトの中に作ってもらう。
      let newChatProjectId: string | null = null;
      if (!requestSessionId) {
        const hubProjectId = projectSurfaceRef.current?.kind === "hub" ? projectSurfaceRef.current.projectId : null;
        newChatProjectId = hubProjectId ?? draftProjectIdRef.current;
        if (hubProjectId) {
          // プロジェクトのページを閉じ、この下書きの会話を表示する（入れ先のプロジェクトは上の帯に出る）。
          updateProjectSurface(null);
          setDraftProjectId(hubProjectId);
        }
      }
      // 最初の送信が受け付けられ、会話 ID が届いた：一覧に会話を出し、送信のロックを会話 ID へ移す
      // （下書きのキーは手放し、裏で返答を待つ間も新しいチャットから送れるようにする）。発言を会話 ID へ移す直前に呼ぶ。
      const adoptSessionKey = (sessionId: string) => {
        if (isDraftMessagesKey(requestSessionKey)) {
          const accepted = acceptedDraftSession(sessionId, userContent, newChatProjectId);
          setSessions((current) => (current.some((item) => item.id === sessionId) ? current : [accepted, ...current]));
          submitting.add(sessionId);
          submitting.delete(initialRequestSessionKey);
          holdsInitialKey = false;
        }
        requestSessionId = sessionId;
        requestSessionKey = sessionId;
      };
      return { newChatProjectId, adoptSessionKey };
    };
    const { newChatProjectId, adoptSessionKey } = ensureSession();

    // 送った発言と空の回答枠を先に出し、入力欄から送った分を外す。
    const appendOptimisticTurn = () => {
      // 送信後すぐにユーザー発言と空のアシスタント枠を追加する。
      // API の応答を待ってから描画すると体感が遅くなるため、先に表示してストリーム差分で埋めていく。
      // 入力欄の値はここで確定する。以降は state を空にしてもこの変数を API 送信用に使う。
      // 送信時点の添付を固定する。setFiles([]) 後もこの配列を使って FormData とプレビュー解放を行う。
      // API 応答を待たずに画面へ出すユーザー発言。添付には送信前プレビュー URL も含める。
      const allSubmittedFiles = selectionUpload ? [...submittedFiles, selectionUpload] : submittedFiles;
      const localUserMessage: Message = {
        id: crypto.randomUUID(),
        role: "USER",
        content: userContent,
        model,
        reasoningEffort: selectedModel.provider === "auto" ? null : reasoning.toUpperCase(),
        attachments: allSubmittedFiles.map(({ id, file, previewUrl }) => ({
          id,
          filename: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          previewUrl,
        })),
        ...(submittedPages.length ? { pages: submittedPages } : {}),
      };
      // ストリームで本文や画像を流し込む対象の、空のアシスタントメッセージ ID。
      const assistantMessageId = crypto.randomUUID();

      // 送った発言と回答の出だしが見えるよう、表示中の会話なら最下部へ寄せて、以後の回答に付いていく。
      if (activeMessagesKey() === requestSessionKey) followBottomRef.current = true;
      updateCachedMessages(requestSessionKey, (current) => [
        ...current,
        localUserMessage,
        {
          id: assistantMessageId,
          role: "ASSISTANT",
          content: "",
          model: imageGenerationMode ? null : model,
          reasoningEffort: selectedModel.provider === "auto" ? null : reasoning.toUpperCase(),
          isGeneratingImage: imageGenerationMode,
          isImageTurn: imageGenerationMode,
        },
      ]);
      const liveInputValue = inputRef.current?.value ?? composerText.get();
      // Check the final text and files. A returned question can be erased and
      // restored with Undo while the paste is still being prepared.
      const prefix = liveInputValue.startsWith(preparing.prefix) ? preparing.prefix : "";
      const remainingInput = remainingComposerText(liveInputValue, submittedInputValue, prefix);
      // The user can remove a failed file while keeping the question, or
      // erase the question while leaving the file. Only the text is backed up.
      if (remainingInput.trim() && (prefix || preparing.uploadRefused)) guestLimitHitRef.current = true;
      else if (!rejectedEditRef.current) forgetRejectedDraft();
      // 送った本文が入力欄に残っているときだけ外す。別の下書きに書き換わっていたら触らない
      // （値を入れ直すとカーソルや変換中の文字が崩れ、復元ガードが同じ文字の入力を消してしまう）。
      if (remainingInput !== liveInputValue) {
        submittedInputRestoreGuardRef.current = {
          value: submittedInputValue,
          expiresAt: new Date().getTime() + INPUT_RESTORE_GUARD_MS,
          staleComposition: isComposingRef.current,
        };
        setInput(remainingInput);
        if (inputRef.current) {
          inputRef.current.value = remainingInput;
        }
      }
      // 送信の準備中や、別の会話へ移った先で足した添付・ページ・引用・選区は残し、
      // 送った分だけを外す（入力欄は会話をまたいで同じもの）。
      setFiles((current) => withoutSent(current, submittedFiles, (item) => item.id));
      setAttachedPages((current) => withoutSent(current, submittedPages, (page) => page.id));
      if (submittedQuote) setQuote((current) => (current === submittedQuote ? null : current));
      if (splitSelection) setSplitSelection((current) => (current === splitSelection ? null : current));

      const streamStartedAt = new Date().getTime();
      startStreamingSession(requestSessionKey, streamStartedAt);
      return { allSubmittedFiles, localUserMessage, assistantMessageId, streamStartedAt };
    };
    const { allSubmittedFiles, localUserMessage, assistantMessageId, streamStartedAt } = appendOptimisticTurn();

    // 本文・モデル設定・署名付き添付参照だけを送る。画像/ファイルのバイナリは Blob 直送済み。
    const body = new FormData();
    body.append("restoreOnFailure", "1");
    body.append("message", userContent);
    body.append("model", model);
    if (selectedModel.provider !== "auto") body.append("reasoning", reasoning);
    appendChatTarget(body, { sessionId: requestSessionId, projectId: newChatProjectId });
    body.append("uploads", JSON.stringify(uploadedTickets));
    if (submittedPages.length) body.append("pages", JSON.stringify(submittedPages.map((page) => page.id)));
    if (activeSplitSelection?.ids.length) {
      body.append("selectionPageId", activeSplitSelection.pageId);
      body.append("selectionIds", JSON.stringify(activeSplitSelection.ids));
    }

    // 送信完了後にサーバー履歴へ差し替えられた時だけ、楽観表示用 previewUrl を解放する。
    let shouldCleanupSubmittedPreviews = false;
    // 回答のあとに裏で読み直す会話（入力欄を使えるようにしてから読む）。完了イベントで合わせられた普通の送信では読まない。
    let postTurnSync: { sessionId: string; handoffIds: string[] } | null = null;
    // チャットの返答を止めるためのもの（画像の作成では使わない）。
    let chatController: AbortController | null = null;
    let pendingOutcome: CharacterTurnOutcome | null = null;

    // 画像の作成を送り、完成した画像を回答枠へ入れる（裏で読み直す会話を返す）。
    const sendImageTurn = async () => {
      // 画像生成はテキストチャットとは別 API に送る。
      // UI では完成前の部分画像を出さず、固定の生成中プレビューから完成画像へ一度だけ差し替える。
      // 参照画像を一緒に送れるよう、画像生成 API へも multipart/form-data で渡す。
      const imageBody = new FormData();
      imageBody.append("restoreOnFailure", "1");
      imageBody.append("prompt", userContent);
      imageBody.append("model", model);
      if (selectedModel.provider !== "auto") imageBody.append("reasoning", reasoning);
      appendChatTarget(imageBody, { sessionId: requestSessionId, projectId: newChatProjectId });
      imageBody.append("uploads", JSON.stringify(uploadedTickets));
      // 画像生成 API は完成画像だけを JSON で返す。
      const response = await identityFetch("/api/images", {
        method: "POST",
        body: imageBody,
        signal: identity.signal,
      });

      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw sendErrorFrom(response.status, data, msg("Failed to generate image."));
      }

      const event = (await response.json()) as ImageGenerationResult;
      if (!sameIdentity()) return null;
      let completedSessionId = requestSessionId;

      if (event.error) {
        throw new Error(event.error);
      }

      if (!event.image?.dataUrl) {
        throw new Error(msg("Failed to generate image."));
      }

      if (event.sessionId) {
        completedSessionId = event.sessionId;
        if (requestSessionKey !== event.sessionId) {
          // 新規チャットから画像生成した場合、完成時のセッション ID へローカル表示を移す（このとき一覧にも出る）。
          const draftKey = requestSessionKey;
          adoptSessionKey(event.sessionId);
          migrateCachedMessages(draftKey, event.sessionId);
        }
      }

      // Commit the inline image before a fast history refresh can replace the message.
      // The mounted card owns those bytes while the message cache keeps only the saved URL.
      const image = {
        id: event.image.id ?? crypto.randomUUID(),
        dataUrl: event.image.dataUrl,
        modelLabel: event.image.modelLabel,
        mimeType: event.image.mimeType ?? "image/png",
      };
      const commit = () => updateCachedMessages(requestSessionKey, (current) =>
        current.map((message) =>
          message.id === assistantMessageId
            ? {
                ...message,
                content: "",
                isGeneratingImage: false,
                generatedImages: [image],
              }
            : message,
        ),
      );
      if (activeMessagesKey() === requestSessionKey) flushSync(commit);
      else commit();

      // 保存された画像の URL と発言の ID は、入力欄を使えるようにしてから裏で読み直す。
      if (completedSessionId) return { sessionId: completedSessionId, handoffIds: [localUserMessage.id, assistantMessageId] };
      void loadSessions();
      return null;
    };

    // 上限などで断られた送信を取り消し、送った本文・添付・ページ・選区を入力欄へ戻す。
    const rollbackRejectedSend = (error: unknown, detail: string) => {
      guestLimitHitRef.current = true;
      setSendError(detail);
      updateCachedMessages(requestSessionKey, (current) => current.filter((item) => item.id !== localUserMessage.id && item.id !== assistantMessageId));
      if (error instanceof RejectedSendError && error.sessionGone && requestSessionId) forgetDeletedSession(requestSessionId);
      releaseSelectionPreview();
      // 待っている間に書き足した本文や添付があれば消さず、断られた分を前に足す。
      submittedInputRestoreGuardRef.current = null;
      const typedMeanwhile = inputRef.current?.value ?? composerText.get();
      // 引用を付けて送った本文は、引用を入力欄の上へ戻し、質問だけを入力欄に戻す。引用が無ければ打ったままの原文を戻す。
      // 待つ間に別の引用・選区が選ばれていたらそちらを優先し、古い選区メタデータで上書きしない。
      const hadNewerQuote = Boolean(quoteRef.current);
      const rejectedText = submittedQuote ? userContent : submittedInputValue;
      const rejectedBody = submittedQuote ? restoreComposerText(userContent) : submittedInputValue;
      const restored = typedMeanwhile.trim() ? [rejectedBody.trimEnd(), typedMeanwhile].join("\n\n") : rejectedBody;
      for (const waiting of preparingInputs.current) {
        const previous = typedMeanwhile.startsWith(waiting.prefix) ? waiting.prefix : "";
        waiting.prefix = typedMeanwhile.trim() ? rejectedBody.trimEnd() + "\n\n" + previous : restored;
      }
      // 待つ間に別の画面へ移っていたら、入力欄の代わりに預けておく。
      if (!composerMountedRef.current) keepRejectedDraft("chat", rejectedText);
      setInput(restored);
      if (inputRef.current) inputRef.current.value = restored;
      // 戻した添付の凭证はもう使えない（サーバーが受け取って消した）。入力欄に戻ったら上げ直す（sync）。
      uploads.release(submittedIdList);
      if (submittedFiles.length) setFiles((current) => [...submittedFiles, ...current.filter((item) => !submittedFiles.some((sent) => sent.id === item.id))]);
      // 合わせて上限を超えても切り捨てない（送る前に知らせて、利用者に外してもらう）。
      if (submittedPages.length) setAttachedPages((current) => [...submittedPages, ...current.filter((item) => !submittedPages.some((sent) => sent.id === item.id))]);
      if (activeSplitSelection && !hadNewerQuote) {
        setSplitSelection((current) => current ?? activeSplitSelection);
      }
    };

    // 送信の後片付け（止める手段と送信ロックを外し、要るときは裏で会話を読み直す）。
    const finishSendTurn = () => {
      const sessionKeyAtEnd = requestSessionKey;
      // DB から再取得した添付情報に置き換わったので、送信前 previewUrl は不要になる。
      const releaseSubmittedPreviews = () => {
        revokeUploadPreviews(submittedFiles);
        releaseSelectionPreview();
        if (!sameIdentity()) return;
        updateCachedMessages(sessionKeyAtEnd, (current) =>
          current.map(stripAttachmentPreviewUrls),
        );
      };
      if (!sameIdentity()) {
        releaseSubmittedPreviews();
        uploads.release(submittedIdList);
        return;
      }
      if (shouldCleanupSubmittedPreviews) releaseSubmittedPreviews();
      stopRequestedRef.current.delete(requestSessionKey);
      registerStop(requestSessionKey, null);
      finishStreamingSession(requestSessionKey);
      if (pendingOutcome) flashCharacterOutcome(requestSessionKey, pendingOutcome);
      // 送信ロックはコントロールが使えるようになった時点で外す。cleanup（最大 10 秒）の完了を待つと、
      // その間 Send を押しても無言で弾かれてしまう。
      // 手放した新規チャットのロックは、その後に新規チャットから始めた別の送信のものなので触らない。
      if (holdsInitialKey) submitting.delete(initialRequestSessionKey);
      submitting.delete(requestSessionKey);
      // 読み直しは入力欄を使えるようにしたあとで、待たずに裏で行う（一覧と発言を並行して読む）。
      if (postTurnSync) {
        const { sessionId: syncSessionId, handoffIds } = postTurnSync;
        // プレビューは、この会話にサーバーの発言を反映したとき（この読み直しが捨てられたら、次の読み直しや開き直し）に片付ける。
        if (submittedFiles.length > 0 || selectionUpload) {
          (pendingPreviewReleasesRef.current[syncSessionId] ??= []).push(releaseSubmittedPreviews);
        }
        void syncSessionAfterTurn(syncSessionId, handoffIds);
      }
      uploads.release(submittedIdList);
    };

    try {
      if (imageGenerationMode) {
        postTurnSync = await sendImageTurn();
        pendingOutcome = "completed";
        return;
      }

      // 通常チャットは SSE のストリームを受け取り、到着した chunk を本文末尾に追記する。
      // 普通の送信は、最後の完了イベントで発言の ID と一覧を合わせる（読み直さない）。添付・別の版・提案・失敗・停止があるときは、
      // DB 側で採番された添付 ID や保存画像 URL、版の数字を、入力欄を使えるようにしてから裏で読み直す。
      chatController = new AbortController();
      const doneMarks = { icon: iconSync.mark(), organization: organizationSync.current.mark(), cache: cacheToken() };
      const { sessionId: resolvedSessionId, streamFailed, done } = await streamChatInto({
        localUserId: localUserMessage.id,
        body,
        sessionKey: requestSessionKey,
        sessionId: requestSessionId,
        assistantMessageId,
        startedAt: streamStartedAt,
        controller: chatController,
        onSessionKey: adoptSessionKey,
      });

      if (!sameIdentity()) return;
      const stopped = stopRequestedRef.current.has(requestSessionKey);
      const reconciled = Boolean(
        done && !streamFailed && !stopped && done.sessionId === resolvedSessionId &&
        canReconcileTurnLocally(done, { uploads: allSubmittedFiles.length > 0 }) &&
        applyTurnDone(requestSessionKey, { userId: localUserMessage.id, assistantId: assistantMessageId }, done, doneMarks),
      );
      if (!reconciled) {
        if (resolvedSessionId) postTurnSync = { sessionId: resolvedSessionId, handoffIds: [localUserMessage.id, assistantMessageId] };
        else void loadSessions();
      }
      if (streamFailed) {
        pendingOutcome = "error";
      } else if (!stopped) {
        pendingOutcome = "completed";
      }
    } catch (error) {
      if (!sameIdentity()) return;
      if (chatController?.signal.aborted) {
        // 利用者が止めた。失敗ではないので、届いた分をそのまま残す。
        shouldCleanupSubmittedPreviews = await finishStoppedStream(requestSessionKey, assistantMessageId, [], [localUserMessage.id, assistantMessageId]);
        return;
      }
      pendingOutcome = "error";
      // ネットワークや上流 API の失敗も、空のアシスタント枠へエラー文として表示する。
      // 原文を保持し、明示した失敗・上限の文だけを表示時に訳す。
      const detail = error instanceof Error ? error.message : msg("Unknown error.");
      const storageRefused = error instanceof StorageLimitError;
      if (storageRefused) showLimitPrompt({ storage: error });
      else if (error instanceof UsageLimitError) {
        if (error.tier === "guest") showLimitPrompt({ guest: error.kind });
        else if (error.tier === "member") showLimitPrompt({ upgrade: error.kind });
      }
      if (isDraftMessagesKey(requestSessionKey)) void loadSessions();
      if (shouldRestoreSend(error)) {
        rollbackRejectedSend(error, detail);
        return;
      }
      // 保存済み・保存状態不明（ネットワーク切断など）なら、失敗した吹き出しを残す。
      updateCachedMessages(requestSessionKey, (current) => current.map((message) => message.id === assistantMessageId
        ? { ...message, content: message.content ? `${message.content}\n\n${failureText(detail)}` : failureText(detail), failed: true, isGeneratingImage: false,
          activity: applyActivityEvent(message.activity ?? [], { type: "failure", id: "request-failure", offset: message.content ? message.content.length + 2 : 0, detail }) }
        : message));
    } finally {
      finishSendTurn();
      await cleanupClientUploads(uploadedTickets);
    }
  }

  // 回答の再生成と、自分の発言の編集。どちらも元の版はサーバーに残り、「‹ 2/3 ›」で戻せる。
  // いま選んでいるモデルと推論強度で作り直す（別のモデルで試すときは、先にモデルを選び直す）。
  async function rerunTurn(kind: "regenerate" | "edit", messageId: string, text = "") {
    if (!sameIdentity()) return;
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || sendPreparingRef.current || streamingSessionsRef.current[sessionId] || submittingSessionKeysRef.current.has(sessionId)) return;
    if (notePanelTurns.has(sessionId)) { setSendError(msg("Wait for the current reply to finish.")); return; }
    const before = sessionMessagesRef.current[sessionId] ?? [];
    const index = before.findIndex((message) => message.id === messageId);
    const target = before[index];
    const content = text.trim();
    if (!target || target.role !== (kind === "edit" ? "USER" : "ASSISTANT") || (kind === "edit" && !content)) return;

    setSendError("");
    if (rejectedEditRef.current && !composerText.get().trim()) forgetRejectedDraft();
    setRejectedEdit(null);
    flashCharacterOutcome(sessionId, null);
    stopRequestedRef.current.delete(sessionId);
    cancelReveal();
    submittingSessionKeysRef.current.add(sessionId);
    // 対象から先を画面から外し、新しい版が入る枠を置く。サーバー側では消えず、隠れるだけ。
    const editedUserMessageId = kind === "edit" ? crypto.randomUUID() : null;
    const assistantMessageId = crypto.randomUUID();
    const rerunHandoffIds = editedUserMessageId ? [editedUserMessageId, assistantMessageId] : [assistantMessageId];
    followBottomRef.current = true;
    replaceCachedMessages(sessionId, [
      ...before.slice(0, index),
      ...(editedUserMessageId ? [{ ...target, id: editedUserMessageId, content, versions: undefined }] : []),
      { id: assistantMessageId, role: "ASSISTANT", content: "", model, reasoningEffort: selectedModel.provider === "auto" ? null : reasoning.toUpperCase() },
    ]);
    const startedAt = Date.now();
    const controller = new AbortController();
    startStreamingSession(sessionId, startedAt);

    const body = new FormData();
    body.append("sessionId", sessionId);
    body.append("model", model);
    if (selectedModel.provider !== "auto") body.append("reasoning", reasoning);
    body.append(kind, messageId);
    if (kind === "edit") body.append("message", content);

    let pendingRerunOutcome: CharacterTurnOutcome | null = null;
    // 作り直しでは版の数字（‹ 2/3 ›）が変わるので、終わったら必ず読み直す。入力欄を使えるようにしてから裏で読む。
    let syncAfterRerun = false;
    try {
      const { streamFailed } = await streamChatInto({ localUserId: editedUserMessageId, body, sessionKey: sessionId, sessionId, assistantMessageId, startedAt, controller });
      syncAfterRerun = true;
      if (streamFailed) {
        pendingRerunOutcome = "error";
      } else if (!stopRequestedRef.current.has(sessionId)) {
        pendingRerunOutcome = "completed";
      }
    } catch (error) {
      if (!sameIdentity()) return;
      if (controller.signal.aborted) {
        const synced = await finishStoppedStream(sessionId, assistantMessageId, before, rerunHandoffIds);
        if (!sameIdentity()) return;
        // 何も届く前に切った再生成は、サーバーでは元の回答が表示のまま残っている。画面も元に戻す。
        if (!synced && kind === "regenerate" && !(sessionMessagesRef.current[sessionId] ?? []).some((message) => message.id === assistantMessageId)) {
          replaceCachedMessages(sessionId, before);
        }
        return;
      }
      pendingRerunOutcome = "error";
      const detail = error instanceof Error ? error.message : msg("Unknown error.");
      if (error instanceof UsageLimitError && error.tier !== "pro") {
        // 入力欄に書きかけの文があれば、ログインや申し込みから戻ってきても残るようにする（通常の送信と同じ）。
        guestLimitHitRef.current = true;
        if (error.tier === "guest") showLimitPrompt({ guest: error.kind });
        else showLimitPrompt({ upgrade: error.kind });
      }
      const partial = (sessionMessagesRef.current[sessionId] ?? []).find((message) => message.id === assistantMessageId);
      if (partial?.content) {
        // 途中まで届いていた回答は消さず、その後ろに失敗の文を足す（通常の送信と同じ）。
        updateCachedMessages(sessionId, (current) => current.map((message) => message.id === assistantMessageId
          ? { ...message, content: `${message.content}\n\n${failureText(detail)}`, failed: true, isGeneratingImage: false,
            activity: applyActivityEvent(message.activity ?? [], { type: "failure", id: "request-failure", offset: message.content.length + 2, detail }) }
          : message));
      } else {
        // 何も届く前に断られた（上限・通信の失敗など）。サーバーの状態に合わせ直し、読めなければ元の表示に戻す。
        const refreshed = await refreshSessionMessages(sessionId);
        if (!sameIdentity()) return;
        if (!refreshed) replaceCachedMessages(sessionId, before);
        setSendError(detail);
        // 書き直した文は捨てない：その発言がまだ表示されていれば、編集欄に戻す。
        if (kind === "edit" && (sessionMessagesRef.current[sessionId] ?? []).some((message) => message.id === messageId)) {
          guestLimitHitRef.current = true;
          setRejectedEdit({ messageId, text: content, guestLimit: error instanceof UsageLimitError && error.tier === "guest" });
        }
      }
    } finally {
      if (sameIdentity()) {
        stopRequestedRef.current.delete(sessionId);
        registerStop(sessionId, null);
        finishStreamingSession(sessionId);
        if (pendingRerunOutcome) flashCharacterOutcome(sessionId, pendingRerunOutcome);
        submittingSessionKeysRef.current.delete(sessionId);
        if (syncAfterRerun) void syncSessionAfterTurn(sessionId, rerunHandoffIds);
      }
    }
  }

  // 別の版（編集前の発言・前の回答）を表示する。その版から先の会話も一緒に切り替わる。
  async function showVersion(messageId: string) {
    if (!sameIdentity()) return;
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || streamingSessionsRef.current[sessionId] || submittingSessionKeysRef.current.has(sessionId)) return;
    if (notePanelTurns.has(sessionId)) { setSendError(msg("Wait for the current reply to finish.")); return; }
    submittingSessionKeysRef.current.add(sessionId);
    setSendError("");
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/versions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId }),
      });
      if (!response.ok) throw new Error(readErrorMessage(await readJsonObject(response), msg("Could not switch versions. Try again.")));
      if (!sameIdentity()) return;
      // 表示中の版が替わると、このページを添付した発言（active）も替わる。
      dispatchBacklinksStale();
      cancelReveal();
      if (!await refreshSessionMessages(sessionId)) throw new Error(msg("Failed to load conversation."));
    } catch (error) {
      if (sameIdentity()) setSendError(error instanceof Error && error.message ? error.message : msg("Could not switch versions. Try again."));
    } finally {
      if (sameIdentity()) submittingSessionKeysRef.current.delete(sessionId);
    }
  }

  // ここまでの会話を新しいチャットに複製して開く。元の会話は変わらない。
  async function branchChat(messageId: string) {
    if (!sameIdentity()) return;
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || branchingRef.current) return;
    branchingRef.current = true;
    // 作っている間に別の会話へ移ったら、できた会話は一覧に足すだけにして、そこへ引き戻さない。
    const navigationIntent = sessionNavigationIntentRef.current;
    setSendError("");
    try {
      const sourceTitle = sessions.find((session) => session.id === sessionId)?.title ?? t("New chat");
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/branch`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId, title: t("Branch · {title}", { title: sourceTitle }) }),
      });
      const data = await readJsonObject(response);
      if (!sameIdentity()) return;
      const session = data.session as Session | undefined;
      if (!response.ok || !session?.id) throw new Error(readErrorMessage(data, msg("Could not branch this chat. Try again.")));
      setSessions((current) => (current.some((item) => item.id === session.id) ? current : [session, ...current]));
      void loadSessions();
      if (navigationIntent === sessionNavigationIntentRef.current) await loadMessages(session.id);
    } catch (error) {
      if (sameIdentity() && navigationIntent === sessionNavigationIntentRef.current) {
        setSendError(error instanceof Error && error.message ? error.message : msg("Could not branch this chat. Try again."));
      }
    } finally {
      if (sameIdentity()) branchingRef.current = false;
    }
  }

  // 「画成図」：保存済みの回答を、いま選んでいるモデルで図にする（モデルは押した時点のもの。メッセージを描き直さないよう ref 経由で読む）。
  const drawDiagram = (sessionId: string, messageId: string) => drawAnswerDiagram(sessionId, messageId, model);
  // メッセージへ渡す操作。メッセージは memo 化しているので、同じオブジェクトのまま最新の関数を呼ぶ。
  const turnHandlersRef = useRef({ rerunTurn, showVersion, branchChat, drawDiagram });
  useEffect(() => {
    turnHandlersRef.current = { rerunTurn, showVersion, branchChat, drawDiagram };
  });
  const turnActions = useMemo<TurnActions>(() => ({
    regenerate: (messageId) => void turnHandlersRef.current.rerunTurn("regenerate", messageId),
    edit: (messageId, text) => void turnHandlersRef.current.rerunTurn("edit", messageId, text),
    showVersion: (messageId) => void turnHandlersRef.current.showVersion(messageId),
    branch: (messageId) => void turnHandlersRef.current.branchChat(messageId),
    drawDiagram: (sessionId, messageId) => turnHandlersRef.current.drawDiagram(sessionId, messageId),
    dismissEditDraft: () => {
      if (rejectedEditRef.current && !composerText.get().trim()) forgetRejectedDraft();
      setRejectedEdit(null);
    },
  }), [composerText, forgetRejectedDraft]);
  useEffect(() => {
    rejectedEditRef.current = rejectedEdit;
  }, [rejectedEdit]);

  usePendingDraftRestore({
    composerText,
    inputRef,
    guestLimitHitRef,
    restoreComposerText,
  });

  useSessionListInitialLoad(loadSessions);

  useActiveSessionIdSync(activeSessionIdRef, activeSessionId);

  useEffect(() => {
    // 外部からのリンクは useWorkspaceEvents が一度だけ消費する。自分で追加した chat だけを入れ替える。
    replaceSheetUrl((url) => {
      if (!sameIdentity() || activeSessionIdRef.current !== activeSessionId) return false;
      const target = workspaceView === "chat" && activeSessionId && createdHere.current.has(activeSessionId) ? activeSessionId : null;
      return updateDraftChatUrl(url, target, createdHere.current);
    });
  // activeSessionIdRef / createdHere は useMessageCache 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId, workspaceView, sameIdentity]);

  const {
    uploadError,
    fileDropHandlers,
    addUploadFiles,
    addUploadFilesRef,
    handlePasteFiles,
    handleFileSelect,
    removeUploadFile,
  } = useChatAttachments({
    uploads,
    identity,
    storageLimitHandlerRef,
    files,
    setFiles,
    filesRef,
    pendingPastesRef,
    setFileDragActive,
    fileDragDepthRef,
    uploadOptions,
    setSendError,
    onStorageLimit: (error) => {
      if (error.tier !== "pro") {
        guestLimitHitRef.current = true;
        const hasQuestion = Boolean((inputRef.current?.value ?? composerText.get()).trim());
        for (const waiting of preparingInputs.current) waiting.uploadRefused = hasQuestion;
      }
      showLimitPrompt({ storage: error });
    },
    inputRef,
    mountedRef,
    t,
  });
  // 本文があるか（送信ボタンで ComposerDraft が読む）を除いた送信可能条件。
  const sendReady = !isActiveSessionStreaming && !uploadError && !uploadsPending && !sendPreparing;

  useEffect(() => {
    mountedRef.current = true;
    // files は state のためクリーンアップ関数内だと古い値になりやすい。
    // ref に最新値を持たせ、ページ破棄時に未送信ファイルの previewUrl をまとめて解放する。
    return () => {
      mountedRef.current = false;
      sessionLoadAbortRef.current?.abort();
      chatPrefetchRef.current?.cancelAll();
      revokeUploadPreviews(filesRef.current);
    };
  // filesRef は useChatAttachmentsState 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { scrollChatToBottom, fitComposer } = useChatScrollEffects({
    chatScrollRef,
    pinToBottomRef,
    followBottomRef,
    followHoldRef,
    setIsAtChatBottom,
    updateChatBottomState,
    messages,
    activeSessionKey,
    isActiveSessionStreaming,
    isNarrowScreen,
    workspaceView,
    inputRef,
  });

  const { cancelReveal, queueReveal } = useRevealQueue({
    workspaceView,
    splitActive,
    activeSessionId,
    notesList,
    notes,
    chatScrollRef,
  });

  // Keep the local text draft. Files, references, dialogs, session targets and
  // every pending turn belong to the old account, even while hidden in Notes.
  const resetChat = useEffectEvent(() => {
    identity.abort();
    setIdentity(createChatIdentity());
    chatPrefetchRef.current?.cancelAll();
    cancelReveal();
    resetSplitView();
    setNotesList(workspaceView === "pages");
    setFindPageId(null);
    setHistoryNoteId(null);
    setShareNoteId(null);
    setMovingNoteId(null);
    setTrashingNoteId(null);
    setImportingFiles(null);
    resetSessions();
    resetChatProjects();
    updateProjectSurface(null);
    const oldChats = createdHere.current;
    replaceSheetUrl((url) => updateDraftChatUrl(url, null, oldChats));
    resetMessages();
    for (const [key, controller] of Object.entries(streamAbortsRef.current)) {
      chatsTurns.delete(key);
      controller.abort();
    }
    streamAbortsRef.current = {};
    stopRequestedRef.current.clear();
    setStopStates({});
    streamingSessionsRef.current = {};
    setStreamingSessions({});
    setChatStream({ store: createChatStreamStore(), onLiveRender });
    submittingSessionKeysRef.current = new Set();
    preparingInputs.current.clear();
    sendPreparingRef.current = false;
    setSendPreparing(false);
    branchingRef.current = false;
    submittedInputRestoreGuardRef.current = null;
    // Signing in from another tab removes the guest message and its inline
    // editor. Preserve the refused rewrite without carrying over the quote.
    if (rejectedEdit?.guestLimit) {
      const { body } = splitQuotedMessage(rejectedEdit.text);
      const current = inputRef.current?.value ?? composerText.get();
      const restored = current.trim() && current !== body ? `${body}\n\n${current}` : body;
      setInput(restored);
      if (inputRef.current) inputRef.current.value = restored;
    }
    // A refused draft can outlive both the login and a subsequent reload.
    // The normal leave handler removes its backup when the composer is empty.
    guestLimitHitRef.current = Boolean(rejectedEdit?.guestLimit || (guestLimitHitRef.current && (inputRef.current?.value ?? composerText.get()).trim()));
    rejectedEditRef.current = null;
    setRejectedEdit(null);
    setSendError("");
    setSendNotice("");
    showLimitPrompt({});
    setImageGenerationMode(false);
    setSearchOpen(false);
    setChatFindKey(null);
    setCreatePageSessionId(null);
    resetDiagramJobs();
    resetSlidesWizard();
    resetAiGenerate();
    resetPptxImport();
    setPageDialogOpen(false);
    setAttachSheetOpen(false);
    setSidebarOpen(false);
    setFileDragActive(false);
    fileDragDepthRef.current = 0;
    uploads.dispose();
    pendingPastesRef.current.clear();
    revokeUploadPreviews(filesRef.current);
    filesRef.current = [];
    setFiles([]);
    for (const url of selectionPreviewsRef.current) URL.revokeObjectURL(url);
    selectionPreviewsRef.current.clear();
    setAttachedPages([]);
    setSplitSelection(null);
    quoteRef.current = null;
    setQuote(null);
  });

  // Remove old controls before the new account can interact with them.
  useEffect(() => subscribeCrossTabIdentityChange(() => flushSync(() => resetChat())), []);

  // プロジェクトの参照ノートのチップなどが投げる "notefable:open-note" / "notefable:open-chat" を、検索結果と同じ開き方に流す。
  // ノートの AI パネルで会話が増えた・進んだとき。一覧を読み直し、その会話をここでも開いていたら（読み込み済みなら）発言も読み直す。
  // 読み直している間にここから送り始めたら、古い一覧で送信中の表示を上書きしない。
  // done は、ページの AI パネルの回答が保存されたときの完了イベント。2 回目以降の発言で一覧にその会話があれば、更新日時（並び）だけ直して
  // 一覧は読み直さない。題名・アイコンが付く最初の発言は読み直す（パネルの送信中にここで変えた題名・アイコンを、古い題名で戻さないため）。
  async function refreshAfterNoteChat(sessionId?: string, done?: ChatStreamDone) {
    if (!sameIdentity()) return;
    const patched = done && done.sessionId === sessionId && !done.title && !done.icon ? patchSessionsWithDone(sessionsRef.current, done) : null;
    if (patched && done) {
      donePatches.current.remember(done);
      sessionsRef.current = patched;
      setSessions(patched);
    } else {
      void loadSessions();
    }
    // Chats で開いたことのある会話だけ、手元の発言にこの回答を足すために読み直す。
    if (!sessionId || !sessionMessagesRef.current[sessionId]) return;
    const busy = () => Boolean(streamingSessionsRef.current[sessionId] || submittingSessionKeysRef.current.has(sessionId) || streamAbortsRef.current[sessionId]);
    if (busy()) return;
    const fetched = await fetchSessionMessages(sessionId, identity.signal);
    if (!sameIdentity() || !fetched || fetched === "missing" || busy()) return;
    applyFetchedMessages(sessionId, fetched);
  }

  useWorkspaceEvents({
    openNoteFromLink,
    openChatFromLink,
    refreshChatProjects,
    refreshAfterNoteChat,
    syncNotesList,
    setWorkspaceView,
    setNotesList,
    updateProjectSurface,
    setSendError,
  });

  useSyncAddUploadFilesRef(addUploadFilesRef, addUploadFiles);

  // インストールした PWA がシステムの「共有」から受け取った内容（?share=<id>、public/sw.js が預かったもの）を、新しいチャットの入力欄へ入れる。
  // 送信はしない。Android PWA は同じタブを遷移させるので、離れる前の下書きを退避し、共有で戻ったときだけ引き継いで後ろへ足す。
  useEffect(() => {
    // 共有を預かった後の送り先（入口）を URL で渡す（ワークスペースのホストは /、それ以外は /app。src/lib/hosts.ts）。
    if ("serviceWorker" in navigator) void navigator.serviceWorker.register(serviceWorkerUrl(), { scope: "/" }).catch(() => {});
    void pruneExpiredWebShares().catch(() => {});
    // 上限後のログイン復帰で下書きがすでに預けられる場合は重複保存しない。
    const onPageHide = () => {
      if (!guestLimitHitRef.current) saveShareDraft(composerText.get());
    };
    window.addEventListener("pagehide", onPageHide);
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const url = new URL(window.location.href);
      const shareId = url.searchParams.get("share");
      // 共有以外の通常の読み込みでは、前回退避した下書きは破棄する。
      const savedDraft = takeShareDraft();
      if (!shareId) return;
      url.searchParams.delete("share");
      if (url.searchParams.get("view") === "pages") {
        url.searchParams.delete("view");
        url.searchParams.delete("page");
      }
      window.history.replaceState(window.history.state, "", url);
      setWorkspaceView("chat");
      setNotesList(false);
      updateProjectSurface(null);
      // 何も開いていない新しいチャットから始める。読み込み中にユーザーが別の会話へ移ったら、そちらへは入れない。
      const shareIntent = sessionNavigationIntentRef.current + 1;
      sessionNavigationIntentRef.current = shareIntent;
      sessionLoadAbortRef.current?.abort();
      enterDraft();
      setSendError("");
      setSendNotice("");
      quoteRef.current = null;
      setQuote(null);
      setSplitSelection(null);
      void consumeWebShare(shareId).then((shared) => {
        if (cancelled || !sameIdentity() || !shared || sessionNavigationIntentRef.current !== shareIntent || activeSessionIdRef.current !== null) return;
        const combined = mergeDraftWithShare(savedDraft, shared.text);
        if (combined) composerText.set((current) => mergeDraftWithShare(current, combined));
        if (shared.files.length) addUploadFilesRef.current(shared.files);
        inputRef.current?.focus();
      });
    });
    return () => {
      cancelled = true;
      window.removeEventListener("pagehide", onPageHide);
    };
  // addUploadFilesRef は useChatAttachments 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerText]);

  // ヘッダーに表示するタイトル。未選択または新規チャット中は固定文言にする。
  const activeSession = sessions.find((session) => session.id === activeSessionId);
  const activeTitle = activeSession?.title ?? t("New chat");
  // ワークスペースの統合「AI で生成」（ノート・ホワイトボード・スライド）。作り先・種別・入力済みプロンプトを引き継ぐ。
  const generatePage = (opts?: { kind?: PageKind; groupId?: string; parentId?: string; prompt?: string; autoStart?: boolean }) =>
    openAiGenerate({ ...opts, model });
  const importPptx = (placement?: { groupId?: string; parentId?: string }) => openPptxImport(placement);
  // サーバーは保存済みのノートを読むので、材料に開いているページがあれば、要求の前に入力中の内容を保存する。
  const flushSlidesSource = async (pageIds: string[]) => {
    if (!sameIdentity()) return false;
    const queue = notes.active;
    if (!queue || !pageIds.includes(queue.pageId)) return true;
    await flushCanvasEditors(pageIds);
    if (!sameIdentity()) return false;
    return queue.flush();
  };

  // デスクトップとモバイルで同じ会話履歴を使い、表示方法だけ切り替える。
  const sidebar = workspaceView === "pages" ? (
    <NotesSidebar key={identity.revision} pages={notes.pages} activeId={notes.openingId ?? (notesList ? null : notes.activeId)} busy={notes.busy}
      onCreate={(request) => { setSidebarOpen(false); createNote(request); }}
      onGenerate={(opts) => { setSidebarOpen(false); generatePage(opts); }}
      onImportPptx={() => { setSidebarOpen(false); importPptx(); }} onSearch={() => setSearchOpen(true)} onSelect={(id) => { setSidebarOpen(false); openNote(id); }}
      onPrefetch={notes.prefetch} onCancelPrefetch={notes.cancelPrefetch}
      onDelete={deleteNote} deleteError={notes.trashError} onClose={closeSidebar} onWorkspaceChange={changeWorkspace}
      projects={chatProjects} projectsLoaded={chatProjectsLoaded || chatProjectsHydrated} projectsLoading={chatProjectsLoading && !chatProjectsHydrated}
      projectError={chatProjectError} listLoaded={notes.listLoaded} listLoading={notes.listLoading} listError={notes.error}
      onRetryWorkspace={() => {
        if (!notes.listLoaded || notes.error) void notes.load();
        if (!chatProjectsLoadedRef.current || chatProjectError) void loadChatProjects();
      }}
      groupError={notes.groupError}
      onReorder={notes.reorder} onReorderProject={reorderProjects} onMoveNote={notes.moveNote} onChangeIcon={notes.changeIcon} onRenamePage={notes.renamePage}
      onCreateProject={createChatProjectFromEditor} onUpdateProject={patchChatProject}
      onDeleteProject={async (projectId) => Boolean(await changeChatProject("DELETE", undefined, projectId))}
      onOpenProject={(projectId) => openProjectHub(projectId)}
      onMoveToPage={notes.moveToPage} onFavorite={notes.setFavorite} />
  ) : (
    <ChatSidebar
      key={identity.revision}
      sessions={sessions}
      activeSessionId={activeSessionId}
      activeProjectId={activeHubProject?.id ?? null}
      projectsOverviewActive={projectSurface?.kind === "overview"}
      onCreate={() => createSession()}
      onSearch={() => setSearchOpen(true)}
      onOpenProject={(projectId) => openProjectHub(projectId)}
      onOpenProjectsOverview={openProjectsOverview}
      onCreateInProject={(projectId) => openProjectHub(projectId, true)}
      onLoad={loadMessages}
      onPrefetch={(sessionId, immediate) => ensureChatPrefetch().prefetchOnIntent(sessionId, immediate)}
      onCancelPrefetch={(sessionId) => chatPrefetchRef.current?.cancelHover(sessionId)}
      onDelete={deleteSession}
      onUpdate={updateSession}
      onReorder={reorderChat}
      onReorderProject={reorderProjects}
      projects={chatProjects}
      projectError={t(chatProjectError)}
      onProject={changeChatProject}
      onProjectPatch={patchChatProject}
      onProjectSaved={saveProject}
      onChangeIcon={changeSessionIcon}
      onClose={closeSidebar}
      onWorkspaceChange={changeWorkspace}
    />
  );

  // 開いているノートの一覧の 1 件（お気に入り・表示設定・親）と、パンくずに出す祖先。
  const activeSummary = workspaceView === "pages" && notes.activeId ? notes.pages.find((page) => page.id === notes.activeId) : undefined;
  const activePageKind = activeSummary?.kind ?? notes.active?.kind;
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
  const activeAncestors = activeSummary ? ancestorsOf(notes.pages, activeSummary.id) : [];
  const movingNote = movingNoteId ? notes.pages.find((page) => page.id === movingNoteId) : undefined;
  const trashingNote = trashingNoteId ? notes.pages.find((page) => page.id === trashingNoteId) : undefined;

  // 履歴の小窓は、開いたノートが今も表示中のときだけ出す。復元は、このノートの保存キュー（版を持つ）を通して行う。
  const historyQueue = (workspaceView === "pages" || splitActive) && historyNoteId === notes.activeId ? notes.active : undefined;

  const onProjectsOverview = workspaceView === "chat" && projectSurface?.kind === "overview";
  const onProjectHub = workspaceView === "chat" && Boolean(activeHubProject);
  const onProjectSurface = onProjectsOverview || onProjectHub;
  // 下書き（まだ会話 ID が無い）は、入れ先のプロジェクトを出す。
  const activeProjectId = activeSession ? activeSession.projectId : activeSessionId === null ? draftProjectId : null;
  const activeSessionProject = !projectSurface && activeProjectId
    ? (chatProjects.find((project) => project.id === activeProjectId) as ChatProjectSummary | undefined) ?? null
    : null;
  // メッセージがない時は中央を空け、入力フォームを下部に大きく見せる。
  const emptyState = messages.length === 0 && !onProjectSurface;

  // Read the composer and overlays at decision time, including after a slow dialog download.
  const onboardingAction = useEffectEvent(() => {
    // listLoaded also admits disk-only rows. The picker snapshot is published after server confirmation.
    const alreadySeen = readOnboardingSeen();
    const pages = !alreadySeen && notes.listLoaded ? getCachedWorkspacePages() : null;
    return resolveOnboardingAutoAction({
      alreadySeen,
      sessionsLoaded,
      sessionsError: sessionsReady && !sessionsLoaded,
      sessionCount: sessions.length,
      notesLoaded: pages !== null,
      notesError: Boolean(notes.error),
      noteCount: Math.max(notes.pages.length, pages?.length ?? 0),
      hasActiveSession: Boolean(activeSessionId || draftProjectId || !emptyState || sendPreparing),
      hasActivePage: Boolean(workspaceView === "pages" || notes.activeId || notes.openingId || splitActive),
      hasDraft: Boolean(composerText.isFocused() || composerText.get() || inputRef.current?.value || quote || files.length || attachedPages.length || imageGenerationMode),
      hasOpenOverlay: Boolean(sidebarOpen || searchOpen || attachSheetOpen || pageDialogOpen || fileDragActive ||
        window.history.state?.notefableSheet || document.querySelector('dialog[open], [aria-modal="true"]')),
      hasInitialUrlTarget: initialUrlTarget.current,
    });
  });
  useEffect(() => {
    if (onboardingHandled.current || !sessionsLoaded) return;
    // A confirmed chat alone establishes an existing user, even when idle preloading is disabled.
    if (sessions.length > 0) {
      onboardingHandled.current = true;
      if (!readOnboardingSeen()) writeOnboardingSeen();
      return;
    }
    const action = onboardingAction();
    if (action === "wait") return;
    onboardingHandled.current = true;
    if (action === "mark_seen") writeOnboardingSeen();
    if (action === "show") {
      void loadOnboarding().then(() => {
        if (mountedRef.current && onboardingAction() === "show") setOnboardingOpen(true);
      }).catch(() => { /* An optional guide must not block chat when offline. */ });
    }
  }, [sessionsLoaded, sessions.length, notes.listLoaded, notes.pages, notes.error]);

  // チャットの「＋」：Create page と同じく、発言がある会話のときだけ。
  const generateSlidesFromChat = !emptyState && activeSession
    ? () => openSlidesWizard({ entry: { type: "chat", sessionId: activeSession.id, title: activeSession.title }, model })
    : undefined;
  // 空の会話の絵と書き出しの候補は、履歴を読んでいるあいだは出さない。
  const historyPending = historyPendingId !== null && historyPendingId === activeSessionId;
  const historyReady = !historyPending && (!activeSessionId || activeSessionId !== historyFailedId);
  const recentNoteCards = workspaceView === "chat" && emptyState && historyReady && sessionsReady && (
    <ChatRecentNotes selected={attachedPages} disabled={false} lastEditor={chatEditor}
      onToggle={(page) => {
        if (!sameIdentity()) return;
        setAttachedPages((list) => toggleAttachedPage(list, page));
        setSendError("");
        inputRef.current?.focus();
      }}
      onOpen={openNoteFromLink} onViewAll={() => changeWorkspace("pages")} />
  );
  const activeOutcome = characterOutcomes[activeSessionKey] ?? null;
  const lastMessage = lastMessageEntry;
  const hasActiveTurnOutput = liveReplyStarted || Boolean(
    lastMessage?.role === "ASSISTANT" && (
      lastMessage.content.length > 0 ||
      lastMessage.isGeneratingImage ||
      lastMessage.generatedImages?.length ||
      lastMessage.proposals?.length ||
      lastMessage.activity?.some((step) => step.kind === "proposal" || step.kind === "create_proposal")
    ),
  );
  const chatHidden = docHidden || workspaceView !== "chat";
  // 空の会話の AI キャラクター。入力中（フォーカス・本文あり）かは入力欄の入れ物から読む（ComposerDraft）。
  const heroCharacterState = (isTyping: boolean) => deriveTurnCharacterState({
    isBusy: isActiveSessionBusy,
    isStopping: activeStopState === "stopping",
    hasOutput: hasActiveTurnOutput,
    outcome: activeOutcome,
    isTyping,
    hidden: chatHidden,
  });
  const activeReplyCharacterState = deriveTurnCharacterState({
    isBusy: isActiveSessionStreaming,
    isStopping: activeStopState === "stopping",
    hasOutput: hasActiveTurnOutput,
    outcome: activeOutcome,
    hidden: chatHidden,
  });
  // スマホでは、ホーム画面（空の会話・ノート未選択）では見出しを本文側に出すので、上部バーの標題は会話中・ノート編集中だけ出す。
  const showPhoneTitle = workspaceView === "chat" ? !emptyState : Boolean(notes.active) && !notesList;
  // スマホ幅でページを開いている間は、上のバーの左は「<」だけにする（サイドバーと検索は一覧に戻ってから。CSS は .phone-page-hidden）。
  // ページ内検索の欄は、開いたときのページを見ている間だけ出す（別のページ・一覧・チャットへ移ったら消える）。
  const findOpen = workspaceView === "pages" && !notesList && !splitActive && findPageId !== null && findPageId === notes.activeId;
  // 離れたら閉じたことにする（同じページへ戻ったときに、空の欄がひとりでに出ないように）。
  if (findPageId !== null && !findOpen) setFindPageId(null);
  // チャットの上部バーの虫眼鏡は、発言がある会話を開いている間は「この会話の中を探す」。空の会話・プロジェクトの画面では全体の検索のまま。
  const canFindInChat = workspaceView === "chat" && !emptyState && !onProjectSurface;
  const chatFindOpen = canFindInChat && chatFindKey !== null && chatFindKey === activeSessionKey;
  if (chatFindKey !== null && !chatFindOpen) setChatFindKey(null);
  // 聊天の中の検索を開いたら、会話を開いた直後の最下部への固定と回答への追従を止める（一致へ動かした位置を奪い返さない。生成中も一致に留まる）。
  // 閉じたら止めるのをやめ、最下部にいれば付いていく。
  useEffect(() => {
    followHoldRef.current = chatFindOpen;
    if (chatFindOpen) {
      pinToBottomRef.current = null;
      followBottomRef.current = false;
      return;
    }
    const scroller = chatScrollRef.current;
    if (scroller && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2) followBottomRef.current = true;
  }, [chatFindOpen, chatScrollRef, followBottomRef, followHoldRef, pinToBottomRef]);
  // 一致へ動かすたび（「最下部へ」ボタンで付いていく状態に戻したあとでも）、最下部への固定と追従を止める。
  const holdChatScrollForFind = () => {
    pinToBottomRef.current = null;
    followBottomRef.current = false;
  };
  // 開いている途中（openingId）も同じ並びにして、読み込みが終わった瞬間にボタンが入れ替わらないようにする。
  const phonePageOpen = workspaceView === "pages" && !notesList && Boolean(notes.active || notes.openingId);
  const phonePageHidden = phonePageOpen ? " phone-page-hidden" : "";
  // 入力欄の上の「最下部へ」。見えていないとき（空の会話・プロジェクト画面・最下部にいるとき）は Tab・読み上げの対象から外す（inert）。
  const showScrollBottom = !emptyState && !onProjectSurface && !isAtChatBottom;

  return (
    <main className="notion-workspace flex h-dvh">
      {/* 表示言語をアカウントに合わせる（ワークスペースに 1 つだけ）。 */}
      <AccountLocaleSync />
      {/* 設定の「アイコン」をアカウントと同期する（ログイン中だけ）。 */}
      <AccountAppIconSync />
      {sidebarVisible && <div className="motion-desktop-sidebar hidden lg:block">{sidebar}</div>}

      {sidebarOpen && (
        <div ref={drawerRootRef} className="fixed inset-0 z-40 lg:hidden">
          <button
            className="motion-fade-in absolute inset-0 bg-black/25 backdrop-blur-[2px]"
            onClick={() => setSidebarOpen(false)}
            aria-label={t("Close sidebar overlay")}
          />
          <div ref={attachDrawer} {...drawerBind} className="motion-sidebar-panel swipe-x relative h-full w-[17.5rem] max-w-[85vw]">{sidebar}</div>
        </div>
      )}

      <div ref={splitShellRef} className={`workspace-split-shell${sidebarVisible ? " has-sidebar" : ""}`} style={splitActive ? ({ "--split-ratio": String(splitRatio) } as React.CSSProperties) : undefined}>
      <section className="notion-page workspace-split-chat" inert={sidebarOpen} {...(workspaceView === "chat" ? fileDropHandlers : {})}>
        {fileDragActive && workspaceView === "chat" && (
          <div className="chat-drop-overlay" aria-hidden="true">
            <div><Paperclip size={22} /><span>{t("Drop files to attach")}</span></div>
          </div>
        )}
        <header className="notion-topbar">
          <div className="flex min-w-0 items-center gap-2.5">
            <button
              ref={menuToggleRef}
              className={`notion-icon-button mobile-sidebar-toggle${phonePageHidden}`}
              onClick={() => setSidebarOpen(true)}
              aria-label={t("Open sidebar")}
            >
              <Menu size={20} />
            </button>
            {phonePageOpen && (
              <button ref={pageBackRef} type="button" className="notion-icon-button grid sm:hidden" onClick={openNotesList}
                aria-label={t("All pages")} title={t("All pages")}>
                <ChevronLeft size={22} className="rtl-mirror" />
              </button>
            )}
            {!sidebarVisible && (
              <button
                type="button"
                className="notion-icon-button desktop-sidebar-toggle"
                onClick={() => setSidebarVisible(true)}
                aria-label={t("Open sidebar")}
                title={t("Toggle sidebar (Ctrl+B)")}
              >
                <PanelLeft size={19} strokeWidth={1.8} />
              </button>
            )}
            <div className={`min-w-0 sm:block ${showPhoneTitle ? "" : "hidden"}`}>
              <div className="topbar-crumbs flex items-center gap-1.5 text-[13.5px] text-[var(--notion-muted)]">
                {/* パンくず（Notion と同じく祖先のページを左から）。スマホは幅がないので今のページだけ。 */}
                {workspaceView === "pages" && !notesList && (
                  <span className="notes-breadcrumb hidden min-w-0 items-center gap-1 sm:flex">
                    <button type="button" className="notes-breadcrumb-link" onClick={openNotesList} title={t("Workspace")}>
                      <LayoutGrid size={14} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">{t("Workspace")}</span>
                    </button>
                    <ChevronRight size={13} aria-hidden="true" className="rtl-mirror shrink-0 text-[var(--notion-faint)]" />
                  </span>
                )}
                {workspaceView === "pages" && !notesList && activeAncestors.map((page) => <span key={page.id} className="notes-breadcrumb hidden min-w-0 items-center gap-1 sm:flex">
                  <button type="button" className="notes-breadcrumb-link" onClick={() => openNote(page.id)}
                    onPointerEnter={(event) => { if (event.pointerType !== "touch") notes.prefetch(page.id, false); }}
                    onPointerLeave={() => notes.cancelPrefetch(page.id)}
                    onPointerDown={(event) => { if (event.pointerType !== "touch" && event.button === 0) notes.prefetch(page.id, true); }}
                    onFocus={() => notes.prefetch(page.id, true)} title={displayPageTitle(page.title, t, page.kind)}>
                    {page.icon && <span className="shrink-0 text-[14px] leading-none"><NoteIcon icon={page.icon} /></span>}<span className={pageTitleClassName("truncate", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                  </button>
                  <ChevronRight size={13} aria-hidden="true" className="rtl-mirror shrink-0 text-[var(--notion-faint)]" />
                </span>)}
                {workspaceView === "pages" && !notesList && notes.active && (activePageKind === "whiteboard" || (activePageKind === "slides" && slidesPhone)) ? (
                  <SubscribedTopbarPageTitle
                    key={notes.active.pageId}
                    queue={notes.active}
                    kind={activePageKind}
                    busy={notes.busy}
                    lockedOverride={activeSummary ? pageSettingsOf(activeSummary).locked : undefined}
                    ariaLabel={activePageKind === "slides" ? t("Title") : undefined}
                  />
                ) : (
                  <>
                    {workspaceView === "pages" && (notesList
                      ? <LayoutGrid size={15} className="shrink-0 text-[var(--notion-muted)]" aria-hidden="true" />
                      : notes.active
                        ? <SubscribedPageTopbarIcon key={notes.active.pageId} queue={notes.active} kind={activeSummary?.kind}
                          busy={notes.busy} lockedOverride={activeSummary ? pageSettingsOf(activeSummary).locked : undefined}
                          onChange={(icon) => void notes.changeIcon(notes.active!.pageId, icon)} />
                        : <PageKindIcon kind={activeSummary?.kind} size={15} className="shrink-0 topbar-kind-icon" />)}
                    {workspaceView === "chat" && onProjectHub && activeHubProject && (
                      <>
                        <span className="notes-breadcrumb hidden min-w-0 items-center gap-1 sm:flex">
                          <button type="button" className="notes-breadcrumb-link" onClick={openProjectsOverview}>
                            <span className="truncate">{t("Projects")}</span>
                          </button>
                          <ChevronRight size={13} aria-hidden="true" className="rtl-mirror shrink-0 text-[var(--notion-faint)]" />
                        </span>
                        <ProjectBadge icon={activeHubProject.icon} color={activeHubProject.color} size="sm" />
                      </>
                    )}
                    {workspaceView === "chat" && activeSessionProject && (
                      <span className="notes-breadcrumb hidden min-w-0 items-center gap-1 sm:flex">
                        <button type="button" className="notes-breadcrumb-link" onClick={() => openProjectHub(activeSessionProject.id)} title={activeSessionProject.name}>
                          <ProjectBadge icon={activeSessionProject.icon} color={activeSessionProject.color} size="sm" />
                          <span className="truncate">{activeSessionProject.name}</span>
                        </button>
                        <ChevronRight size={13} aria-hidden="true" className="rtl-mirror shrink-0 text-[var(--notion-faint)]" />
                      </span>
                    )}
                    {workspaceView === "chat" && !onProjectSurface && activeSession && (
                      <ChatTopbarIcon key={activeSession.id} icon={activeSession.icon} onChange={(icon) => changeSessionIcon(activeSession.id, icon)} />
                    )}
                    <span className="topbar-current-title truncate">
                      {workspaceView === "pages"
                        ? (!notesList && notes.active
                          ? <SubscribedPageTitleText queue={notes.active} kind={activePageKind} />
                          : t("Workspace"))
                        : onProjectsOverview
                          ? t("Projects")
                          : activeHubProject
                            ? activeHubProject.name
                            : activeTitle}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {/* サイドバーの Search 行が見えているパソコン幅では出さない（サイドバーを畳んだとき・タブレット・スマホ用）。ページ編集時はページ内検索を代わりに出す。 */}
            {/* 発言がある会話では、ここの虫眼鏡はこの会話の中を探す（全体の検索はサイドバーの Search 行と Ctrl+K）。 */}
            {canFindInChat ? (
              <button ref={chatFindButtonRef} type="button" className={`notion-icon-button grid${chatFindOpen ? " is-active" : ""}`} {...FIND_BARS_INTENT_HANDLERS}
                onClick={() => {
                  if (!chatFindOpen) {
                    pinToBottomRef.current = null;
                    followBottomRef.current = false;
                    followHoldRef.current = true;
                    requestChatHistory();
                  }
                  setChatFindKey(chatFindOpen ? null : activeSessionKey);
                }}
                aria-label={t("Find in chat")} title={t("Find in chat")} aria-pressed={chatFindOpen}>
                <Search size={18} />
              </button>
            ) : !(workspaceView === "pages" && !notesList) && (
              <button type="button" className={`notion-icon-button grid${sidebarVisible ? " lg:hidden" : ""}${phonePageHidden}`} onClick={() => setSearchOpen(true)}
                aria-label={t("Search chats and pages")} title={t("Search (Ctrl+K)")} aria-haspopup="dialog">
                <Search size={18} />
              </button>
            )}
            {workspaceView === "chat" && isSplitViewport && (
              <button type="button" className={`notion-icon-button grid${splitOpen ? " is-active" : ""}`} onClick={toggleSplitView} data-split-view-toggle=""
                aria-pressed={splitOpen} aria-label={splitOpen ? t("Close split view") : t("Split view")} title={splitOpen ? t("Close split view") : t("Split view")}>
                {splitOpen ? <PanelRightClose size={18} className="rtl-mirror" /> : <PanelRight size={18} className="rtl-mirror" />}
              </button>
            )}
            {workspaceView === "chat" && !emptyState && (
              <button type="button" className="notion-icon-button grid lg:hidden" onClick={() => createSession()}
                aria-label={t("New chat")} title={t("New chat")}>
                <Plus size={19} />
              </button>
            )}
            {workspaceView === "pages" && !notesList && activeSummary && pageSettingsOf(activeSummary).locked && (
              <button type="button" className="notes-locked-button" disabled={notes.busy} onClick={() => void notes.updateSettings(activeSummary.id, { locked: false })}
                aria-label={t("Unlock page")} title={t("Unlock page")}>
                <Lock size={13.5} /><span className="hidden sm:inline">{t("Locked")}</span>
              </button>
            )}
            {workspaceView === "pages" && !notesList && activeSummary && (
              <button type="button" className="notion-icon-button grid" {...FIND_BARS_INTENT_HANDLERS} onClick={() => setFindPageId(activeSummary.id)} data-page-find-trigger=""
                aria-label={t("Find in page")} title={t("Find in page")}>
                <Search size={18} />
              </button>
            )}
            {workspaceView === "pages" && !notesList && notes.active ? (
              <NoteSaveStatusBadge queue={notes.active} />
            ) : null}
            {workspaceView === "pages" && !notesList && activeSummary && (
              <NotePageMenu page={activeSummary} busy={notes.busy} error={notes.groupError}
                onSettings={(settings) => void notes.updateSettings(activeSummary.id, settings)}
                onPresent={() => dispatchSlidesCommand({ action: "present" })}
                onExportSlides={(format) => dispatchSlidesCommand({ action: "export", format })}
                slidesReady={activeSlidesReady}
                onShare={pageKindFeatures(pageKindOf(activeSummary)).publicShare ? () => setShareNoteId(activeSummary.id) : undefined}
                onHistory={notes.active && notes.activeId ? () => setHistoryNoteId(notes.activeId) : undefined}
                onFavorite={(favorite) => void notes.setFavorite(activeSummary.id, favorite)}
                onDuplicate={() => void notes.duplicate(activeSummary.id)}
                onAddSubpage={() => createNote({ parentId: activeSummary.id })}
                // サーバーは保存済みのノートを読むので、入力中の内容を先に保存してから始める。
                onDrawDiagram={() => void drawNoteDiagram(activeSummary.id, model, () => (notes.active?.pageId === activeSummary.id ? notes.active.flush() : Promise.resolve(true)))}
                onGenerateSlides={() => openSlidesWizard({ entry: { type: "note", pageId: activeSummary.id, title: activeSummary.title, icon: activeSummary.icon }, model })}
                onImportPptx={() => importPptx(activeSummary.groupId ? { groupId: activeSummary.groupId } : undefined)}
                onMove={() => setMovingNoteId(activeSummary.id)}
                onCopyMarkdown={() => notes.copyPageMarkdown(activeSummary.id)}
                onExport={() => void notes.exportPage(activeSummary.id)}
                onTrash={() => { notes.clearTrashError(); setTrashingNoteId(activeSummary.id); }} />
            )}
          </div>
          {findOpen && notes.activeId && <PageFindBar key={notes.activeId} pageId={notes.activeId} onClose={() => setFindPageId(null)} />}
        </header>

        <div className={workspaceView === "pages" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          {/* 分割表示の間は右側のペインが同じノートを開く。隠れたこちらにも編集画面を作ると、同じブロックが 2 つでき、検索結果の強調が見えない方に当たる。 */}
          {!splitActive && <NotesWorkspace key={identity.revision} workspaceHidden={workspaceView !== "pages"} notes={notes} projects={chatProjects} projectsLoaded={chatProjectsLoaded || chatProjectsHydrated} projectsLoading={chatProjectsLoading && !chatProjectsHydrated} projectError={chatProjectError} onRetryProjects={() => void loadChatProjects()} onCreateProject={createChatProjectFromEditor} onOpenProject={(projectId) => openProjectHub(projectId)} listMode={notesList} model={model} reasoning={reasoning} onModelChange={changeModel} onReasoningChange={changeReasoning} onOpen={openNote}
            onOpenChat={(id, messageId) => void openChatFromLink(id, messageId)} onCreate={(request) => createNote(request)} onGenerate={(opts) => generatePage(opts)} onImportPptx={() => importPptx()} onImport={(files) => void importMarkdownFiles(files)} onWorkspaceChange={changeWorkspace} />}
        </div>

        <div className={workspaceView === "chat" ? `notion-chat-workspace${emptyState ? " is-empty" : ""}` : "hidden"}
        >
        <QuoteSelectionButton key={identity.revision} container={chatScrollRef} disabled={workspaceView !== "chat"} onQuote={quoteSelection} />
        <div ref={chatScrollRef} className="notion-chat-scroll relative z-0 flex-1 overflow-y-auto">
          <div
            className="notion-page-column flex min-h-full flex-col px-6 pb-12 sm:px-12"
          >
            {onProjectsOverview ? (
              <LazyProjectsOverview
                projects={chatProjects as ChatProjectSummary[]}
                sessions={sessions}
                onOpenProject={(projectId) => openProjectHub(projectId)}
                onQuickChatInProject={(projectId) => openProjectHub(projectId, true)}
                onCreateProject={createChatProjectFromEditor}
                loaded={chatProjectsLoaded || chatProjectsHydrated}
                loadError={chatProjectError}
                onRetry={() => void loadChatProjects()}
              />
            ) : activeHubProject ? (
              <LazyProjectHub
                key={activeHubProject.id}
                project={activeHubProject}
                sessions={sessions}
                onOpenChat={(sessionId) => void loadMessages(sessionId)}
                onOpenNote={(noteId) => openNoteFromLink(noteId)}
                onCreatePage={createPageFromProjectHub}
                onGeneratePage={(opts) => generatePage(opts)}
                onProjectSaved={saveProject}
                onUpdateProject={patchChatProject}
                onDeleteProject={async (projectId) => Boolean(await changeChatProject("DELETE", undefined, projectId))}
                onOpenOverview={openProjectsOverview}
              />
            ) : emptyState ? (
              <>
                <ComposerDraft store={composerText}>
                  {({ hasDraft, focused }) => (
                    <EmptyConversation
                      title={activeTitle}
                      hasDraft={hasDraft}
                      characterState={heroCharacterState(focused || hasDraft)}
                      loading={historyPending}
                      onWorkspaceChange={changeWorkspace}
                    />
                  )}
                </ComposerDraft>
                {isNarrowScreen && recentNoteCards}
              </>
            ) : (
              <>
                <header className="pb-10 pt-12 motion-page-enter max-sm:hidden">
                  <h1 aria-labelledby="chat-heading-text" className="break-words text-[2rem] font-[750] leading-tight tracking-[-0.04em] text-[var(--nf-ink)]">
                    {activeSession && <ChatTitleIcon key={activeSession.id} icon={activeSession.icon ?? null} onChange={(icon) => changeSessionIcon(activeSession.id, icon)} />}
                    <span id="chat-heading-text">{activeTitle}</span>
                  </h1>
                </header>
                <WorkspaceMessageList
                  messages={messages}
                  isActiveSessionStreaming={isActiveSessionStreaming}
                  activeStreamStartedAt={activeStreamStartedAt ?? undefined}
                  liveReplyId={liveReplyId}
                  activeSessionId={activeSessionId}
                  activeTitle={activeTitle}
                  turnActions={turnActions}
                  rejectedEdit={rejectedEdit}
                  activeReplyCharacterState={activeReplyCharacterState}
                  isActiveSessionBusy={isActiveSessionBusy}
                  chatStream={chatStream}
                />
              </>
            )}
          </div>
        </div>

        {!onProjectsOverview && <div className="notion-composer-wrap">
          <div
            className={`notion-scroll-bottom mx-auto mb-2 flex max-w-4xl justify-center transition-[opacity,transform] duration-150 ease-out ${
              showScrollBottom
                ? "scale-100 opacity-100"
                : "pointer-events-none scale-95 opacity-0"
            }`}
            inert={!showScrollBottom}
          >
            <button
              type="button"
              onClick={(event) => {
                scrollChatToBottom();
                // キーボードで押すと（detail 0）ボタンはその場で消えて押せなくなる。フォーカスを body に落とさず、すぐ下の入力欄（聊天の中を検索中はその欄）へ渡す。
                if (event.detail !== 0) return;
                const next = chatFindOpen ? event.currentTarget.closest(".notion-composer-wrap")?.querySelector<HTMLElement>(".chat-find-input") : inputRef.current;
                next?.focus({ preventScroll: true });
              }}
              className="notion-icon-button grid bg-[var(--notion-surface)] shadow-[var(--notion-shadow)]"
              aria-label={t("Scroll to bottom")}
              title={t("Scroll to bottom")}
            >
              <ArrowDown size={20} strokeWidth={2.1} />
            </button>
          </div>
          <BillingReturnNotice />
          {upgradeLimit && (
            <UpgradePrompt kind={upgradeLimit} onClose={() => setUpgradeLimit(null)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
              onBeforeUpgrade={() => saveDraftBeforeLeaving(rejectedEdit?.text)} />
          )}
          {storageLimit && (
            <StorageLimitPrompt limit={storageLimit} onClose={() => setStorageLimit(null)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
              onBeforeSignIn={() => saveDraftBeforeLeaving(rejectedEdit?.text)}
              onBeforeUpgrade={() => saveDraftBeforeLeaving(rejectedEdit?.text)} />
          )}
          {guestLimit && (
            <GuestLimitPrompt kind={guestLimit} onClose={() => setGuestLimit(null)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
              // 入力欄が空で、断られた書き直しがあるときは、その文を預ける（ログイン後に入力欄へ戻る）。
              onBeforeSignIn={() => saveDraftBeforeLeaving(rejectedEdit?.text)} />
          )}
          {(uploadError || sendError) && (
            <div
              className="notion-error notion-page-column mb-3"
              role="alert"
            >
              {uploadError || (typeof sendError === "function" ? sendError(t) : localizeSystemText(sendError, t))}
            </div>
          )}
          {sendNotice && !(uploadError || sendError) && (
            <p className="notion-page-column mb-2 text-xs text-[var(--notion-muted)]" role="status">
              {t(sendNotice)}
            </p>
          )}
          {/* 聊天の中の検索は入力欄の場所に出す（入力欄は消さずに隠すだけ。下書き・添付・引用はそのまま残る）。 */}
          {chatFindOpen && (
            <ChatFindBar key={activeSessionKey} sessionId={activeSessionKey} contentKey={messages} onReveal={holdChatScrollForFind}
              root={() => chatScrollRef.current?.querySelector<HTMLElement>(".chat-message-list") ?? null}
              onClose={() => {
                setChatFindKey(null);
                chatFindButtonRef.current?.focus({ preventScroll: true });
              }} />
          )}
          {/* 入力欄はボタンの文字や添付のチップが状態でよく差し替わる。ページ翻訳や拡張がここの文字を書き換えると React の更新が失敗して画面が落ちるので、翻訳の対象から外す。 */}
          <form onSubmit={sendMessage} className="notion-page-column" translate="no" hidden={chatFindOpen}>
            {quote && (
              // 回答から取り込んだ引用。送ると発言の先頭に引用として付く。× で外す。
              <div className="chat-quote mb-3" role="group" aria-label={t("Quote")}>
                <span className="chat-quote-text">{quote}</span>
                <button type="button" className="chat-quote-remove" onClick={() => { setQuote(null); setSplitSelection(null); }}
                  aria-label={t("Remove quote")} title={t("Remove quote")}>
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            )}
            {!!attachedPages.length && (
              // 添付したノート。押すと外れる（ファイルのチップと同じ）。
              // 文字の大きさは ul に付ける。base.css の button { font: inherit } はレイヤー外で、button に付けた text-xs より強い。
              <ul className="mb-3 flex flex-wrap gap-2 text-xs" aria-label={t("Attached pages")}>
                {attachedPages.map((page) => (
                  <li key={page.id} className="min-w-0 max-w-full">
                    <button
                      type="button"
                      onClick={() => {
                        setSendError("");
                        setAttachedPages((current) => current.filter((item) => item.id !== page.id));
                        setSplitSelection((current) => (current?.pageId === page.id ? null : current));
                      }}
                      aria-label={t("Remove {title}", { title: displayPageTitle(page.title, t, page.kind) })}
                      className="motion-menu inline-flex max-w-full items-center gap-2 rounded border border-[var(--notion-border)] bg-[var(--notion-sidebar)] px-2.5 py-1.5 text-[var(--notion-muted)] hover:bg-[var(--notion-hover)]"
                    >
                      {page.icon ? <span aria-hidden="true"><NoteIcon icon={page.icon} /></span> : <PageKindIcon kind={page.kind} size={13} aria-hidden="true" />}
                      <span className={pageTitleClassName("truncate", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                      <X size={13} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {!!files.length && (
              // 文字の大きさはページのチップと同じ理由で親に付ける。
              <div className="mb-3 flex flex-wrap items-start gap-2 text-xs">
                {files.map(({ id, file, previewUrl }) =>
                  previewUrl ? (
                    <div key={id} className="group motion-menu relative h-24 w-24 overflow-hidden rounded-[10px] border border-[var(--notion-border)]">
                      <Image
                        src={previewUrl}
                        alt={file.name}
                        width={112}
                        height={112}
                        unoptimized
                        className="h-full w-full object-cover"
                      />
                      {/* 裏で上げている間は進み具合の輪、失敗したら再試行。× はその上に出て、いつでも外せる。 */}
                      <SubscribedUploadTileStatus uploads={uploads} fileId={id} filename={file.name} onRetry={() => { setSendError(""); uploads.retry(id); }} />
                      <button
                        type="button"
                        onClick={() => removeUploadFile(id)}
                        className="absolute end-1.5 top-1.5 z-[2] grid h-[22px] w-[22px] place-items-center rounded-full bg-black/55 text-white opacity-0 transition-opacity hover:bg-black/70 focus-visible:opacity-100 group-hover:opacity-100 [@media(hover:none)]:opacity-100"
                        aria-label={t("Remove image")}
                      >
                        <X size={13} strokeWidth={2.2} />
                      </button>
                    </div>
                  ) : (
                    <SubscribedComposerFileCard
                      key={id}
                      uploads={uploads}
                      fileId={id}
                      filename={file.name}
                      mimeType={file.type}
                      size={file.size}
                      onRemove={() => removeUploadFile(id)}
                      onRetry={() => { setSendError(""); uploads.retry(id); }}
                    />
                  ),
                )}
              </div>
            )}

            <div className="notion-composer grid grid-cols-[auto_minmax(0,1fr)_auto] gap-x-1.5 gap-y-1 p-2.5">
              {isNarrowScreen ? (
                <button
                  ref={attachButtonRef}
                  type="button"
                  className="notion-icon-button composer-plus col-start-1 row-start-2 grid"
                  onClick={() => {
                    (document.activeElement as HTMLElement | null)?.blur();
                    setAttachSheetOpen(true);
                  }}
                  aria-haspopup="dialog"
                  aria-label={t("Add")}
                >
                  <Plus size={18} strokeWidth={1.8} />
                </button>
              ) : (
                <AttachMenu
                  key={identity.revision}
                  disabled={false}
                  onFilesChange={handleFileSelect}
                  imageMode={imageGenerationMode}
                  onToggleImageMode={() => {
                    setImageGenerationMode((current) => !current);
                    // 続けて絵の説明を打てるよう、入力欄へフォーカスを移す。
                    inputRef.current?.focus();
                  }}
                  onCreatePage={!emptyState && activeSession ? () => setCreatePageSessionId(activeSession.id) : undefined}
                  createPageDisabled={isActiveSessionBusy}
                  onGenerateSlides={generateSlidesFromChat}
                />
              )}
              <div className="col-span-3 row-start-1 min-w-0">
                {imageGenerationMode && (
                  <button
                    type="button"
                    className="image-mode-chip"
                    onClick={() => setImageGenerationMode(false)}
                    aria-label={t("Turn off image creation")}
                  >
                    <ImagePlus size={16} />
                    <span>{t("Create an image")}</span>
                    <X size={14} />
                  </button>
                )}
                <div className="flex items-center">
                <ComposerTextarea
                  store={composerText}
                  readOnly={voiceActive}
                  onLayout={fitComposer}
                  ref={inputRef}
                  onFocus={() => composerText.setFocused(true)}
                  onBlur={() => composerText.setFocused(false)}
                  onChange={(event) => changeInput(event.target.value, event.currentTarget, event.nativeEvent)}
                  onCompositionStart={() => {
                    isComposingRef.current = true;
                    if (submittedInputRestoreGuardRef.current) {
                      submittedInputRestoreGuardRef.current.staleComposition = false;
                    }
                  }}
                  onCompositionEnd={() => {
                    isComposingRef.current = false;
                  }}
                  onPaste={(event) => {
                    const pastedFiles = getClipboardFiles(event.clipboardData.items, event.clipboardData.files);
                    if (!pastedFiles.length) {
                      if (event.clipboardData.getData("text/plain")) {
                        submittedInputRestoreGuardRef.current = null;
                      }
                      return;
                    }

                    // 添付ファイルがある時だけ既定の貼り付けを止め、既存の添付フローへ渡す。
                    // クリップボード由来の File は貼り付け直後にメモリへ複製し、送信時の読み取り失敗を防ぐ。
                    event.preventDefault();
                    handlePasteFiles(pastedFiles);
                  }}
                  onKeyDown={(event) => {
                    // IMEの確定Enter（keyCode 229）は送信せず、通常のEnterだけ送信する。
                    // 画面キーボード（スマホ・タブレット）には Shift+Enter が無いので、Enter は改行にして送信はボタンで行う。
                    if (
                      event.key === "Enter" &&
                      !event.shiftKey &&
                      // そうした端末につないだキーボードからは Ctrl/Cmd+Enter で送れる。
                      (event.ctrlKey || event.metaKey || !window.matchMedia("(hover: none) and (pointer: coarse)").matches) &&
                      !event.nativeEvent.isComposing &&
                      event.nativeEvent.keyCode !== 229
                    ) {
                      event.preventDefault();
                      if (event.currentTarget.value.trim()) {
                        event.currentTarget.form?.requestSubmit();
                      }
                    }
                  }}
                  rows={1}
                  placeholder={inputPlaceholder}
                  className="max-h-40 min-h-10 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-1 text-[15px] leading-6 text-[var(--notion-text)] outline-none placeholder:text-[var(--notion-faint)]"
                />
              </div>
              </div>
              <div className="composer-model-area col-start-2 row-start-2 flex min-w-0 items-center gap-0.5 overflow-visible">
                <ModelSelect
                  key={identity.revision}
                  value={model}
                  reasoning={reasoning}
                  onModelChange={changeModel}
                  onReasoningChange={changeReasoning}
                />
                {/* 画像作成の切替は「＋」メニューにある。ノートの添付はパソコンではここに出し、スマホでは「＋」シートの行から開く。 */}
                <button
                  type="button"
                  onClick={() => setPageDialogOpen(true)}
                  className={`notion-composer-control composer-page-button shrink-0 ${attachedPages.length ? "is-active" : ""}`}
                  aria-haspopup="dialog"
                >
                  <FileText size={15} />
                  <span>{t("Attach pages")}</span>
                  {!!attachedPages.length && <span>{attachedPages.length}</span>}
                </button>
              </div>
              <VoiceComposerActions
                key={JSON.stringify([workspaceView, activeSessionKey, activeProjectId, projectSurface, chatFindOpen, searchOpen, sidebarOpen, isActiveSessionBusy])}
                inputRef={inputRef}
                onText={(text, input) => changeInput(text, input, null)}
                onActiveChange={setVoiceActive}
                phone={isNarrowScreen}
                disabled={sendPreparing || historyPending}
                hidden={isActiveSessionStreaming || Boolean(activeStopState)}
              >
                {activeStopState ? (
                  // 返答中は送信の代わりに停止を出す。止めると、そこまでの回答が残る。
                  <button
                    type="button"
                    onClick={() => void stopGenerating()}
                    disabled={activeStopState === "stopping"}
                    className="notion-send"
                    aria-label={t("Stop generating")}
                    title={t("Stop generating")}
                  >
                    <Square size={16} strokeWidth={0} fill="currentColor" />
                  </button>
                ) : (
                  <ComposerDraft store={composerText}>
                    {({ hasDraft }) => (
                      <button
                        type="submit"
                        disabled={!(hasDraft && sendReady)}
                        className="notion-send"
                        aria-label={t("Send message")}
                      >
                        <ArrowUp size={24} strokeWidth={2.1} />
                      </button>
                    )}
                  </ComposerDraft>
                )}
              </VoiceComposerActions>
            </div>
            {/* 選区画像を撮って上げている間だけ（ふつうの添付はタイルに進み具合が出る）。 */}
            {sendPreparing && <div role="status" className="mt-2 px-1 text-xs text-[var(--notion-muted)]">{t("Preparing attachments…")}</div>}
          </form>
          {emptyState && (
            <ComposerDraft store={composerText}>
              {({ hasDraft }) => (
                <StarterPrompts
                  hidden={voiceActive || hasDraft || imageGenerationMode || historyPending || sendPreparing}
                  onPick={(text) => {
                    const element = inputRef.current;
                    if (!element) return;
                    changeInput(text, element, null);
                    element.focus();
                  }}
                />
              )}
            </ComposerDraft>
          )}
          {!isNarrowScreen && recentNoteCards}
          <AttachSheet
            open={attachSheetOpen && isNarrowScreen && workspaceView === "chat"}
            onClose={() => setAttachSheetOpen(false)}
            onFilesChange={handleFileSelect}
            imageMode={imageGenerationMode}
            onToggleImageMode={() => setImageGenerationMode((current) => !current)}
            onAttachPages={() => setPageDialogOpen(true)}
            onCreatePage={!emptyState && activeSession ? () => setCreatePageSessionId(activeSession.id) : undefined}
            createPageDisabled={isActiveSessionBusy}
            onGenerateSlides={generateSlidesFromChat}
            returnFocusRef={attachButtonRef}
          />
          {pageDialogOpen && (
            <LazyAttachPageDialog initial={attachedPages} onClose={() => setPageDialogOpen(false)} onLazyDismiss={() => setPageDialogOpen(false)}
              onAttach={(pages) => {
                if (!sameIdentity()) return;
                setSendError("");
                setAttachedPages(pages);
              }} />
          )}
        </div>}
        </div>
      </section>
      {splitActive && (
        <>
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t("Resize split view")}
            aria-valuemin={30}
            aria-valuemax={65}
            aria-valuenow={Math.round(splitRatio * 100)}
            className="workspace-split-divider"
            onPointerDown={onSplitDividerPointerDown}
            onDoubleClick={() => setSplitRatio(DEFAULT_SPLIT_RATIO)}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const delta = (event.key === "ArrowLeft" ? 0.03 : -0.03) * (dir === "rtl" ? -1 : 1);
              setSplitRatio((current) => clampSplitRatio(current + delta));
            }}
          />
          <SplitNotePane
            key={identity.revision}
            notes={notes}
            model={model}
            reasoning={reasoning}
            onSelectNote={(id, reveal) => openNoteInSplit(id, reveal)}
            onOpenChat={(id, messageId) => void openChatFromLink(id, messageId)}
            onCreateNote={createNoteInSplit}
            onOpenFullView={(id) => openNoteFullView(id)}
            onOpenHistory={(id) => setHistoryNoteId(id)}
            onShareNote={(id) => setShareNoteId(id)}
            onMoveNote={(id) => setMovingNoteId(id)}
            onCopyMarkdownNote={(id) => notes.copyPageMarkdown(id)}
            onExportNote={(id) => void notes.exportPage(id)}
            onTrashNote={(id) => { notes.clearTrashError(); setTrashingNoteId(id); }}
            onAskSelectionInChat={askSplitNoteSelectionInChat}
            onClose={() => { void notes.active?.flush(); setSplitOpen(false); }}
          />
        </>
      )}
      </div>

      {onboardingOpen && <OnboardingDialog onClose={closeGuide} />}
      <WorkspaceDialogs
        searchOpen={searchOpen}
        setSearchOpen={setSearchOpen}
        workspaceView={workspaceView}
        openChatFromLink={openChatFromLink}
        openNoteFromLink={openNoteFromLink}
        chatProjects={chatProjects}
        activeSession={activeSession}
        activeHubProject={activeHubProject}
        activeSummary={activeSummary}
        createPageSessionId={createPageSessionId}
        setCreatePageSessionId={setCreatePageSessionId}
        model={model}
        isActiveSessionBusy={isActiveSessionBusy}
        flushSlidesSource={flushSlidesSource}
        importingFiles={importingFiles}
        setImportingFiles={setImportingFiles}
        importMarkdownFiles={importMarkdownFiles}
        movingNote={movingNote}
        setMovingNoteId={setMovingNoteId}
        createChatProjectFromEditor={createChatProjectFromEditor}
        trashingNote={trashingNote}
        setTrashingNoteId={setTrashingNoteId}
        deleteNote={deleteNote}
        historyQueue={historyQueue}
        historyNoteId={historyNoteId}
        setHistoryNoteId={setHistoryNoteId}
        shareNoteId={shareNoteId}
        setShareNoteId={setShareNoteId}
        notes={notes}
        t={t}
      />
    </main>
  );
}
