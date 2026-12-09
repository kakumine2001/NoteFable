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
import Image from "next/image";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent } from "react";
import { flushSync } from "react-dom";
import type { ChatProject } from "@/components/chat-actions";
import { ChatSidebar } from "@/components/chat-sidebar";
import { ProjectBadge } from "@/components/project-badge";
import type { ProjectEditorPayload } from "@/components/project-editor-dialog";
import { ProjectHub } from "@/components/project-hub";
import { ProjectsOverview } from "@/components/projects-overview";
import { ChatTitleIcon, ChatTopbarIcon } from "@/components/chat-icon";
import { TopbarPageTitle } from "@/components/topbar-page-title";
import { ChatMessage } from "@/components/chat-message";
import { ComposerFileCard, UploadTileStatus } from "@/components/file-attachment";
import { QuoteSelectionButton } from "@/components/quote-selection";
import { composeQuotedMessage, normalizeQuote, splitQuotedMessage } from "@/lib/chat-quote";
import { remainingComposerText, withoutSent } from "@/lib/composer-after-send";
import { dispatchBacklinksStale } from "@/lib/note-backlinks";
import { serviceWorkerUrl } from "@/lib/hosts";
import { ANSWER_RESIZED_EVENT } from "@/components/assistant-markdown";
import { TurnBusyContext, type TurnActions } from "@/components/turn-actions";
import { AccountAppIconSync, AccountLocaleSync } from "@/components/account-button";
import { preloadEmojiPicker } from "@/components/emoji-picker";
import { CreatePageDialog } from "@/components/create-page-dialog";
import { DrawDiagramHost } from "@/components/draw-diagram-dialog";
import { SlidesWizardHost } from "@/components/slides-wizard";
import { AiGenerateHost } from "@/components/ai-generate-panel";
import { PptxImportHost } from "@/components/pptx-import-dialog";
import { drawAnswerDiagram, drawNoteDiagram } from "@/lib/draw-diagram-jobs";
import { openSlidesWizard } from "@/lib/slides-wizard-jobs";
import { openAiGenerate } from "@/lib/ai-generate-jobs";
import { openPptxImport } from "@/lib/pptx-import-jobs";
import { EmptyConversation, StarterPrompts } from "@/components/empty-conversation";
import { BillingReturnNotice, GuestLimitPrompt, StorageLimitPrompt, UpgradePrompt } from "@/components/guest-limit-prompt";
import { AttachMenu, AttachSheet } from "@/components/attach-sheet";
import { ChatRecentNotes } from "@/components/chat-recent-notes";
import { AttachPageDialog } from "@/components/attach-page-dialog";
import { ModelSelect } from "@/components/model-controls";
import { NoteHistoryDialog } from "@/components/note-history-dialog";
import { NoteShareDialog } from "@/components/note-share-dialog";
import { ConfirmDialog, ImportTargetDialog, MoveNoteDialog } from "@/components/note-group-dialogs";
import { NotePageMenu } from "@/components/note-page-menu";
import { PageFindBar } from "@/components/page-find-bar";
import { ancestorsOf, descendantIdsOf } from "@/lib/note-tree";
import { pageSettingsOf, TRASH_RETENTION_DAYS } from "@/types/notes";
import { NotesSidebar } from "@/components/notes-sidebar";
import { SearchDialog, useSearchShortcut } from "@/components/search-dialog";
import type { WorkspaceView } from "@/components/workspace-nav";
import { NOTE_CHAT_SAVED_EVENT } from "@/components/page-assistant";
import { PAGES_TRASHED_EVENT } from "@/lib/proposal-sync";
import { dispatchProjectsChanged, invalidateCachedProjectDetail, PROJECTS_CHANGED_EVENT, type ProjectsChangedDetail } from "@/lib/dialog-cache";
import { NotesWorkspace } from "@/components/notes-workspace";
import { SplitNotePane } from "@/components/split-note-pane";
import { recentPages } from "@/lib/notes-home-text";
import { clampSplitRatio, DEFAULT_SPLIT_RATIO, loadSplitPreference, saveSplitPreference, SPLIT_VIEW_MEDIA_QUERY } from "@/lib/split-view";
import { chatsTurns, notePanelTurns } from "@/lib/session-turns";
import { useNotePages } from "@/lib/use-note-pages";
import { isTouchPrimaryDevice, planTouchEditorWarmupKinds, scheduleIdleTask, scheduleStaggeredIdleTasks } from "@/lib/idle-preload";
import {
  createChatPrefetchCoordinator,
  IDLE_CHAT_PREFETCH_LIMIT,
  pruneCachedMessagesOnIdentityChange,
  selectTopChatSessionIds,
  type ChatPrefetchCoordinator,
} from "@/lib/chat-prefetch";
import { isPageEditorPreloaded, preloadPageEditor } from "@/lib/preload-editor";
import { getIdentityRevision, hasEstablishedIdentity, identityFetch, markIdentityEstablished, subscribeCrossTabIdentityChange, subscribeIdentityReady } from "@/lib/web-identity";
import {
  cacheToken,
  evictCached,
  messagesCacheKey,
  persistableMessages,
  PROJECTS_CACHE_KEY,
  pruneCachedMessages,
  isCachedRow,
  readCached,
  SESSIONS_CACHE_KEY,
  subscribePersistentCacheWipe,
  writeCached,
  type CacheToken,
} from "@/lib/persistent-cache";
import { applyActivityEvent } from "@/lib/chat-activity";
import { appendLiveReply, createChatStreamStore, liveReplyHasOutput, liveReplyOf, withLiveReply } from "@/lib/chat-stream-store";
import { ChatStreamContext, type ChatStreamContextValue } from "@/components/chat-stream-context";
import { ComposerDraft, ComposerTextarea } from "@/components/composer-input";
import { createComposerTextStore } from "@/lib/composer-text-store";
import { createUploadFile, getClipboardFiles, getUploadRequestError, getUploadSelectionError, getUploadValidationError, revokeUploadPreviews, snapshotClipboardFiles } from "@/lib/client-files";
import { cleanupClientUploads, uploadChatFile, uploadOptionalChatFile } from "@/lib/client-chat-upload";
import { EagerUploads, failedStorageLimit, hasPendingUploads, type DetachedUploads } from "@/lib/eager-uploads";
import { isSelectionId, MAX_SELECTION_IDS, type PageSelection } from "@/lib/page-ai/types";
import type { ReorderRequest } from "@/lib/list-order";
import { ChatProjectSync, detachSessionsFromProject, SessionOrganizationSync, sortProjects } from "@/lib/session-organization-sync";
import { SessionIconSync } from "@/lib/session-icon-sync";
import { readChatEventStream } from "@/lib/chat-stream";
import { reconcileFetchedMessages } from "@/lib/chat-message-sync";
import { canReconcileTurnLocally, parseChatStreamDone, patchSessionsWithDone, reconcileTurnIds, SessionDonePatches, type ChatStreamDone } from "@/lib/chat-turn-done";
import { createSessionOutcomeStore, deriveTurnCharacterState, type CharacterTurnOutcome } from "@/lib/characters";
import { useDocumentHidden } from "@/lib/use-document-hidden";
import { useSwipeDismiss } from "@/lib/use-swipe-dismiss";
import { runTransition } from "@/lib/view-transition";
import { useModels } from "@/components/models-provider";
import { cancelCanvasReveal, revealChatMessage, revealNoteBlock } from "@/lib/search-reveal";
import { cancelWhiteboardReveal, requestWhiteboardReveal } from "@/lib/whiteboard/reveal";
import { flushCanvasEditors } from "@/lib/canvas-flush";
import { getSubmissionValidationError } from "@/lib/submission-validation";
import { afterSheetHistory, isSheetCleanupPopState, replaceSheetUrl, restoreSheetMarker, useBackToClose } from "@/lib/use-back-to-close";
import { useMediaQuery } from "@/lib/use-media-query";
import { StorageLimitError, UsageLimitError, storageLimitErrorFrom, usageLimitErrorFrom, type UsageKind } from "@/lib/usage-plans";
import { readModelPreference, resolveModelPreference, saveModelPreference } from "@/lib/model-preference";
import { keepRejectedDraft, savePendingDraft, takePendingDraft, useKeepDraftOnLeave } from "@/lib/pending-draft";
import { consumeWebShare, mergeDraftWithShare, pruneExpiredWebShares, saveShareDraft, takeShareDraft } from "@/lib/share-target";
import { MAX_MESSAGE_NOTES, toggleAttachedPage, type AttachedPage, type ChatProjectSummary, type ImageGenerationResult, type Message, type Session, type UploadFile } from "@/types/chat";
import { useI18n } from "@/components/i18n-provider";
import { localizeSystemText, msg, type Translate } from "@/lib/i18n/translate";
import { failureText } from "@/lib/failure-text";
import { NoteIcon, PageTopbarIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { creatablePageKinds, isPageKind, pageKindFeatures, pageKindOf, type PageKind } from "@/lib/page-kinds";
import { dispatchSlidesCommand } from "@/lib/native-bridge";
import { isSlidesCommandHostReady, subscribeSlidesCommandHost } from "@/lib/slides/ai-context";
import { resolveImportTargetDecision, type NewPageRequest } from "@/lib/workspace-sections";

const INPUT_RESTORE_GUARD_MS = 5000;
const NEW_SESSION_MESSAGES_KEY = "__new_session__";
// 検索結果などから開いたあと、その場所まで動かすための予約。開き終わる前に別の操作をされたら捨てる。
const REVEAL_TTL_MS = 10000;
// 会話・メッセージへのリンク（?chat= / &message=）の ID の形。DB の ID は英数字だけ。
const LINK_ID = /^[\w-]{1,64}$/;
type ErrorText = string | ((t: Translate) => string);
type RevealTarget =
  | { kind: "chat"; sessionId: string; messageId: string }
  | { kind: "note"; noteId: string; blockId: string };
type RevealRequest = RevealTarget & { expires: number };

function getMessagesKey(sessionId: string | null) {
  return sessionId ?? NEW_SESSION_MESSAGES_KEY;
}


function stripAttachmentPreviewUrls(message: Message): Message {
  // previewUrl は送信直後の楽観表示だけで使うローカル URL。
  // サーバーから再取得した履歴には API 経由の dataUrl が入るため、古い previewUrl を残さない。
  if (!message.attachments?.some((attachment) => attachment.previewUrl)) {
    return message;
  }

  return {
    ...message,
    attachments: message.attachments.map(({ previewUrl: _previewUrl, ...attachment }) => {
      void _previewUrl;
      return attachment;
    }),
  };
}

async function saveSessionIcon(sessionId: string, icon: string | null) {
  try {
    const response = await fetch(`/api/sessions/${sessionId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ icon }),
    });
    // 一覧のアイコンは保存の前に替わるので、保存できた後にもう一度、開いているノートのバックリンクを読み直させる。
    if (response.ok) dispatchBacklinksStale();
    return response.ok;
  } catch {
    return false;
  }
}

// 会話アイコンの保存と一覧の再取得を突き合わせる。画面の状態を持たないので、ページ全体で 1 つを使う。
const iconSync = new SessionIconSync(saveSessionIcon);

async function readJsonObject(response: Response) {
  // API 側が落ちた時に空 body や HTML が返っても、画面全体を unhandled rejection で壊さない。
  const text = await response.text();
  if (!text) return {};

  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function readErrorMessage(data: Record<string, unknown>, fallback: string) {
  return typeof data.error === "string" && data.error ? data.error : fallback;
}

// 会話の発言を端末に残す（persistent-cache.ts）。手元だけの仮の発言・生成中のものが混じっていれば残さない。
function persistSessionMessages(sessionId: string, messages: readonly Message[], token: CacheToken) {
  if (!sessionId || sessionId === NEW_SESSION_MESSAGES_KEY) return;
  const clean = persistableMessages(messages);
  if (clean) void writeCached(messagesCacheKey(sessionId), clean, token);
}

async function fetchSessionMessages(sessionId: string, signal?: AbortSignal) {
  // 取得を始める前の世代。取得中に識別子が変わったら、この応答は端末に残さない。
  const token = cacheToken();
  try {
    // 冷たい ?chat= のリンクでも、識別子の確立前に別の匿名 ID を発行させない（identityFetch）。
    const response = await identityFetch(`/api/sessions/${sessionId}/messages`, {
      cache: "no-store",
      signal,
    });

    // 存在しない・他人の会話（404）は、一時的な失敗と区別する。呼び出し側が、消えた会話に入力欄を結びつけたままにしないため。
    if (response.status === 404) {
      void evictCached(messagesCacheKey(sessionId));
      return "missing" as const;
    }
    if (!response.ok) return null;

    const data = await readJsonObject(response);
    const messages = Array.isArray(data.messages) ? (data.messages as Message[]) : [];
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
  const [identityReady, setIdentityReady] = useState(false);
  useEffect(() => {
    const sync = () => setIdentityReady(hasEstablishedIdentity());
    queueMicrotask(sync);
    return subscribeIdentityReady(sync);
  }, []);
  const { defaultModel, getModelOption, options: modelOptions } = useModels();
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>("chat");
  // デスクトップ幅（1100px 以上）でのチャット＋ノート分割表示。初期値は静的描画とずれないよう描画後に localStorage から復元する。
  const isSplitViewport = useMediaQuery(SPLIT_VIEW_MEDIA_QUERY);
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitRatio, setSplitRatio] = useState(DEFAULT_SPLIT_RATIO);
  const [splitHydrated, setSplitHydrated] = useState(false);
  const splitPageIdRef = useRef<string | null>(null);
  const splitShellRef = useRef<HTMLDivElement>(null);
  const splitActive = workspaceView === "chat" && isSplitViewport && splitOpen;
  const notes = useNotePages(workspaceView === "pages" || splitActive, { locale });
  const { preloadList } = notes;
  // チャット表示のまま最初の API 応答で識別子が確立した後の空き時間に、ワークスペースのページ一覧を裏で先読みする（省データ回線はスキップ）。
  useEffect(() => {
    if (workspaceView === "pages" || splitActive || !identityReady) return;
    return scheduleIdleTask(() => {
      void preloadList();
    }, { delayMs: 400, timeoutMs: 4000, fallbackDelayMs: 1200 });
  }, [workspaceView, splitActive, identityReady, preloadList]);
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
  const [historyNoteId, setHistoryNoteId] = useState<string | null>(null);
  const [shareNoteId, setShareNoteId] = useState<string | null>(null);
  // 「Create page」の窓を開いている会話。
  const [createPageSessionId, setCreatePageSessionId] = useState<string | null>(null);
  // 上部バーの「…」メニューから開く「移動」と「ゴミ箱へ」の確認。
  const [movingNoteId, setMovingNoteId] = useState<string | null>(null);
  const [trashingNoteId, setTrashingNoteId] = useState<string | null>(null);
  useSearchShortcut(() => setSearchOpen(true));
  // 検索結果から開いたブロック・メッセージまで動かす予約と、待っている動かす処理の中止用。
  const revealRef = useRef<RevealRequest | null>(null);
  const revealAbortRef = useRef<AbortController | null>(null);
  const [revealTick, setRevealTick] = useState(0);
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
      const isPhone = window.matchMedia("(max-width: 639px)").matches;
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
      url.searchParams.set("view", "pages");
      url.searchParams.delete("page");
    }
    else url.searchParams.delete("view");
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
    if (view === "chat") void notes.active?.flush();
  }

  function openNote(id: string, reveal?: string) {
    cancelReveal();
    const isPhone = window.matchMedia("(max-width: 639px)").matches;
    if (!isPhone) {
      // パソコン・タブレット幅：サイドバーごと揺れる全面スライドは使わず、Notion と同じく右側の内容だけをその場で切り替える。
      // キャッシュ済み（一度開いた・先読み済み）なら即座に切り替え、未キャッシュでも今の画面を保ったまま裏で読んでから差し替える。
      // 表示中のページを選び直したときも select() に通すことで、検索結果の先読み中に変わっていた URL を元のページへ戻す。
      if (notes.hasCached(id)) {
        void notes.select(id, "push").then((opened) => { if (!opened) forgetMissingNote(id); });
        setNotesList(false);
        if (reveal) queueReveal({ kind: "note", noteId: id, blockId: reveal });
        return;
      }
      void notes.select(id, "push").then((opened) => {
        // ドロワーを閉じた後始末（history.back）を待って URL を書く場合があるので、書き終わってから合わせる。
        if (opened) afterSheetHistory(syncNotesList);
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
    void notes.select(id, "none", { keepCurrent: !notesList }).then((opened) => { if (!opened) forgetMissingNote(id); });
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
    const removed = await notes.remove(id);
    if (!removed) return false;
    // 参照ノートに選ばれていたノートがゴミ箱へ入ると、プロジェクトの参照ノート数が変わる。
    refreshChatProjects();
    // 開いていたノートを消したら、URL から page= が外れているのでホームに戻る。
    // ドロワーを閉じた後始末（history.back）を待って URL を書く場合があるので、書き終わってから合わせる。
    afterSheetHistory(() => {
      if (window.matchMedia("(max-width: 639px)").matches) runTransition(syncNotesList, "back");
      else syncNotesList();
    });
    return true;
  }

  // 新しいページを作って開く。kind は種類（省略はノート）、parentId はそのページの中（サブページ）、groupId はそのプロジェクトの最上位。
  function createNote(request?: NewPageRequest) {
    cancelReveal();
    if (window.matchMedia("(max-width: 639px)").matches) runTransition(() => setNotesList(false), "forward");
    // ボタンの onClick に直接渡された場合のクリックイベントなど、形の違う値は作り先にしない。
    // 作れなかったとき（URL に page= が付かない）は、ホームに戻す。
    const kind = isPageKind(request?.kind) ? request.kind : "note";
    const parentId = typeof request?.parentId === "string" ? request.parentId : null;
    const groupId = !parentId && typeof request?.groupId === "string" ? request.groupId : null;
    // ドロワーを閉じた後始末を待って URL を書く場合があるので、書き終わってから合わせる。
    void notes.create(false, parentId, kind, groupId).then(() => afterSheetHistory(syncNotesList));
  }

  // プロジェクトがある人には、取り込み先を尋ねてから取り込む（尋ねる前にファイルを確かめ、合わないものは先に断る）。
  const [importingFiles, setImportingFiles] = useState<File[] | null>(null);
  async function importMarkdownFiles(fileList: File[], groupId?: string | null) {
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
    if (created.length) openNote(created[0].id);
  }

  // 動かす予約を取り消す。別の会話・ノートを開いたときに、前の予約が後から効かないようにする。
  function cancelReveal() {
    revealRef.current = null;
    revealAbortRef.current?.abort();
    revealAbortRef.current = null;
    // ホワイトボード・スライドがまだ受け取っていない予約（エディターの読み込み待ち）も消す。
    cancelWhiteboardReveal();
    cancelCanvasReveal();
  }

  function queueReveal(target: RevealTarget) {
    revealRef.current = { ...target, expires: Date.now() + REVEAL_TTL_MS };
    setRevealTick((value) => value + 1);
  }

  useEffect(() => {
    const pref = loadSplitPreference();
    splitPageIdRef.current = pref.pageId;
    queueMicrotask(() => {
      setSplitOpen(pref.open);
      setSplitRatio(pref.ratio);
      setSplitHydrated(true);
    });
  }, []);

  useEffect(() => {
    if (!splitHydrated) return;
    const remembered = notes.activeId ?? splitPageIdRef.current;
    if (notes.activeId) splitPageIdRef.current = notes.activeId;
    saveSplitPreference({ open: splitOpen, pageId: remembered, ratio: splitRatio });
  }, [splitHydrated, splitOpen, splitRatio, notes.activeId]);

  // 分割表示を開いた直後、まだノートが選ばれていなければ前回開いていたノート（無ければ最近編集したノート）を開く。
  // 同じノートを開こうとするのは 1 回だけ。読み込みに失敗しても loading が戻るたびに取り直し続けない（分割表示を開き直すとまた試す）。
  const splitAutoOpenedRef = useRef<string | null>(null);
  // 分割表示で明示的に開いたページが無かった（ゴミ箱に入った・削除された）：別のページを勝手に開いて「見つからない」を消さない。
  // 分割表示を閉じるか、別のページが開くまで続く。
  const splitOpenFailedRef = useRef(false);
  const selectNote = notes.select;
  useEffect(() => {
    if (!splitActive) { splitAutoOpenedRef.current = null; splitOpenFailedRef.current = false; return; }
    if (notes.activeId) { splitOpenFailedRef.current = false; return; }
    if (splitOpenFailedRef.current || notes.loading || !notes.pages.length) return;
    const preferred = splitPageIdRef.current && notes.pages.some((page) => page.id === splitPageIdRef.current)
      ? splitPageIdRef.current
      : recentPages(notes.pages, 1)[0]?.id;
    if (preferred && splitAutoOpenedRef.current !== preferred) {
      splitAutoOpenedRef.current = preferred;
      splitPageIdRef.current = preferred;
      void selectNote(preferred, "none");
    }
  }, [splitActive, notes.activeId, notes.loading, notes.pages, selectNote]);

  function openNoteFullView(id: string, blockId?: string) {
    cancelReveal();
    const url = new URL(window.location.href);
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
    const isPhone = window.matchMedia("(max-width: 639px)").matches;
    if (workspaceView !== "pages") runTransition(show, "fade");
    else if (notesList && isPhone) runTransition(show, "forward");
    else show();
    // 初回の Notes は、画面が切り替わったあとの一覧取得が URL の page= を見て開く。すでに開いているノートは取り直さない。
    // ホームやチャットから最後に開いていたページへ戻るときも、select に通して裏で最新版を照合する。
    if (notes.activeId !== id || notes.openingId || workspaceView !== "pages" || notesList) {
      void notes.select(id, "none", { keepCurrent: workspaceView === "pages" && !notesList }).then((opened) => { if (!opened) forgetMissingNote(id); });
    }
    if (blockId) queueReveal({ kind: "note", noteId: id, blockId });
  }

  function openNoteInSplit(id: string, blockId?: string) {
    cancelReveal();
    splitPageIdRef.current = id;
    setSplitOpen(true);
    // 別のページを読み込み中に元のページを選び直したときも select に通し、後から来る応答で切り替わらないようにする。
    if (notes.activeId !== id || notes.openingId || !splitActive) {
      void notes.select(id, "none", { keepCurrent: splitActive }).then((opened) => {
        if (opened) return;
        splitOpenFailedRef.current = true;
        forgetMissingNote(id);
      });
    }
    if (blockId) queueReveal({ kind: "note", noteId: id, blockId });
  }

  function toggleSplitView() {
    if (splitOpen) {
      void notes.active?.flush();
      setSplitOpen(false);
      return;
    }
    setSplitOpen(true);
    // チャットにいる間に別のタブ・端末で変わっているかもしれない。開いていたページを出すときも裏で最新版を照合する。
    if (notes.activeId && !notes.openingId) void notes.select(notes.activeId, "none");
  }

  function createNoteInSplit(parentId?: string) {
    cancelReveal();
    void notes.create(false, typeof parentId === "string" ? parentId : null);
  }

  // 分割表示の仕切りをドラッグして幅の比率を変える。RTL では左右の方向を反転する。
  function onSplitDividerPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !splitShellRef.current) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const shell = splitShellRef.current;
    const onMove = (moveEvent: PointerEvent) => {
      const rect = shell.getBoundingClientRect();
      if (rect.width <= 0) return;
      const fromEnd = dir === "rtl" ? moveEvent.clientX - rect.left : rect.right - moveEvent.clientX;
      setSplitRatio(clampSplitRatio(fromEnd / rect.width));
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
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
    if (workspaceView !== "chat") changeWorkspace("chat");
    const loading = loadMessages(id);
    // 末尾へ寄せる処理（会話を開いた直後の固定）が、一致したメッセージへの移動を打ち消さないようにする。
    if (messageId) {
      pinToBottomRef.current = null;
      followBottomRef.current = false;
    }
    await loading;
    if (!messageId || activeSessionIdRef.current !== id) return;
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
    if (window.matchMedia("(max-width: 639px)").matches) runTransition(() => setNotesList(true), "back");
    else setNotesList(true);
  }

  // 左サイドバーに表示するチャットセッション一覧。
  const organizationSync = useRef(new SessionOrganizationSync());
  const projectSync = useRef(new ChatProjectSync());
  const [sessionsReady, setSessionsReady] = useState(false);
  const [sessionsLoaded, setSessionsLoaded] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]);
  const sessionsRef = useRef<Session[]>([]);
  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  // サーバーから一覧を読めたか（端末に残した一覧を出している間は false）と、その取得を始めたときの世代（persistent-cache.ts）。
  const sessionsFromServerRef = useRef(false);
  const sessionsCacheTokenRef = useRef<CacheToken | null>(null);
  // 端末に残した発言を出していて、まだサーバーで確かめていない会話。
  const diskMessagesRef = useRef(new Set<string>());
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
  }, []);
  // 添付は選んだ（貼った・落とした・共有で受け取った）時点で裏で上げ始める（eager-uploads.ts）。送信は上がった凭证を渡すだけ。
  const storageLimitHandlerRef = useRef<(error: StorageLimitError) => void>(() => {});
  const [uploads] = useState(() => new EagerUploads({
    upload: (file, options) => uploadChatFile(file, options),
    cleanup: (tickets) => { void cleanupClientUploads(tickets); },
    onStorageLimit: (error) => storageLimitHandlerRef.current(error),
  }));
  const uploadStates = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot, EagerUploads.emptySnapshot);
  // 別のタブでログイン・ログアウトしたとき、上げ直すきっかけ（凭证は前の身元のもの）。
  const [uploadsEpoch, setUploadsEpoch] = useState(0);
  useEffect(() => subscribeCrossTabIdentityChange(() => {
    chatPrefetchRef.current?.cancelAll();
    // 入力欄で上げ終わった添付は前の身元の凭证なので、片付けて新しい身元で上げ直す。
    uploads.dispose();
    uploads.activate();
    setUploadsEpoch((current) => current + 1);
    sessionMessagesRef.current = pruneCachedMessagesOnIdentityChange(sessionMessagesRef.current, {
      activeSessionKey: getMessagesKey(activeSessionIdRef.current),
      isBusy: (key) => Boolean(
        streamingSessionsRef.current[key] ||
        submittingSessionKeysRef.current.has(key) ||
        notePanelTurns.has(key),
      ),
    });
  }), [uploads]);
  // 会話の一覧が変わった（送信・名前の変更・削除など）ら、開いているノートのバックリンク（このページを使った会話）を読み直す。
  useEffect(() => { dispatchBacklinksStale(); }, [sessions]);
  const [chatProjects, setChatProjects] = useState<ChatProjectSummary[]>([]);
  const chatProjectsRef = useRef<ChatProjectSummary[]>([]);
  useEffect(() => { chatProjectsRef.current = chatProjects; }, [chatProjects]);
  const [chatProjectsLoaded, setChatProjectsLoaded] = useState(false);
  const chatProjectsLoadedRef = useRef(false);
  // 端末に残したプロジェクト一覧を出している（サーバーから読むまで）。表示だけに使い、処理の判断は chatProjectsLoaded で行う。
  const [chatProjectsHydrated, setChatProjectsHydrated] = useState(false);
  const chatProjectsCacheTokenRef = useRef<CacheToken | null>(null);
  const knownChatProjectIds = useMemo(
    () => (chatProjectsLoaded ? new Set(chatProjects.map((project) => project.id)) : null),
    [chatProjectsLoaded, chatProjects],
  );
  const knownChatProjectIdsRef = useRef<ReadonlySet<string> | null>(null);
  useEffect(() => { knownChatProjectIdsRef.current = knownChatProjectIds; }, [knownChatProjectIds]);
  const idleChatPrefetchKey = useMemo(
    () => (sessionsLoaded && identityReady ? selectTopChatSessionIds(sessions, IDLE_CHAT_PREFETCH_LIMIT, knownChatProjectIds).join(",") : ""),
    [sessionsLoaded, identityReady, sessions, knownChatProjectIds],
  );
  useEffect(() => {
    if (!idleChatPrefetchKey) return;
    return ensureChatPrefetch().scheduleIdle(sessionsRef.current, knownChatProjectIdsRef.current);
  }, [idleChatPrefetchKey, ensureChatPrefetch]);
  const [chatProjectsLoading, setChatProjectsLoading] = useState(true);
  const chatProjectsInflightRef = useRef<Promise<ChatProjectSummary[] | null> | null>(null);
  const reorderProjectBusy = useRef(false);
  const [chatProjectError, setChatProjectError] = useState("");
  const [projectSurface, setProjectSurface] = useState<{ kind: "hub"; projectId: string } | { kind: "overview" } | null>(null);
  const projectSurfaceRef = useRef<{ kind: "hub"; projectId: string } | { kind: "overview" } | null>(null);
  function updateProjectSurface(next: { kind: "hub"; projectId: string } | { kind: "overview" } | null) {
    projectSurfaceRef.current = next;
    setProjectSurface(next);
  }
  const activeHubProject = projectSurface?.kind === "hub"
    ? (chatProjects.find((project) => project.id === projectSurface.projectId) as ChatProjectSummary | undefined) ?? null
    : null;
  const loadChatProjects = useCallback((options?: { background?: boolean; signal?: AbortSignal; initial?: boolean }): Promise<ChatProjectSummary[] | null> => {
    const background = Boolean(options?.background);
    const ticket = projectSync.current.beginRefresh();
    if (!background && !options?.initial) {
      setChatProjectError("");
      setChatProjectsLoading(true);
    }
    const token = cacheToken();
    const request = identityFetch("/api/chat-projects", { signal: options?.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data.projects)) throw new Error();
        const reconciled = projectSync.current.applyRefresh(data.projects, ticket) as ChatProjectSummary[] | null;
        if (!reconciled) return null;
        chatProjectsCacheTokenRef.current = token;
        chatProjectsRef.current = reconciled;
        chatProjectsLoadedRef.current = true;
        setChatProjects(reconciled);
        setChatProjectsLoaded(true);
        setChatProjectsLoading(false);
        setChatProjectError("");
        return reconciled;
      })
      .catch(() => {
        if (options?.signal?.aborted) return null;
        if (!projectSync.current.isLatestRefresh(ticket.seq)) return null;
        setChatProjectsLoading(false);
        if (!background || !chatProjectsLoadedRef.current) {
          setChatProjectError(msg("Could not load projects. Refresh to retry."));
        }
        return null;
      })
      .finally(() => {
        if (chatProjectsInflightRef.current === request) {
          chatProjectsInflightRef.current = null;
        }
      });
    chatProjectsInflightRef.current = request;
    return request;
  }, []);
  async function ensureChatProjectsLoaded(): Promise<ChatProjectSummary[] | null> {
    if (chatProjectsLoadedRef.current) return chatProjectsRef.current;
    const inflight = chatProjectsInflightRef.current;
    if (inflight) {
      const result = await inflight;
      if (result) return result;
      if (chatProjectsLoadedRef.current) return chatProjectsRef.current;
      if (chatProjectsInflightRef.current && chatProjectsInflightRef.current !== inflight) {
        return ensureChatProjectsLoaded();
      }
      return null;
    }
    const fresh = await loadChatProjects();
    if (fresh) return fresh;
    if (chatProjectsLoadedRef.current) return chatProjectsRef.current;
    if (chatProjectsInflightRef.current) return ensureChatProjectsLoaded();
    return null;
  }
  useEffect(() => {
    const controller = new AbortController();
    void loadChatProjects({ signal: controller.signal, initial: true });
    return () => controller.abort();
  }, [loadChatProjects]);
  // 端末に残した会話一覧・プロジェクト一覧（persistent-cache.ts）を、サーバーの応答より先に出す。サーバーの応答が先なら使わない。
  useEffect(() => {
    let cancelled = false;
    void readCached<Session[]>(SESSIONS_CACHE_KEY).then((cached) => {
      if (cancelled || !Array.isArray(cached) || !cached.every(isCachedRow) || sessionsFromServerRef.current || sessionsRef.current.length > 0) return;
      sessionsRef.current = cached;
      setSessions(cached);
      setSessionsReady(true);
    });
    void readCached<ChatProjectSummary[]>(PROJECTS_CACHE_KEY).then((cached) => {
      if (cancelled || !Array.isArray(cached) || !cached.every(isCachedRow) || chatProjectsLoadedRef.current || chatProjectsRef.current.length > 0) return;
      chatProjectsRef.current = cached;
      setChatProjects(cached);
      setChatProjectsHydrated(true);
    });
    return () => { cancelled = true; };
  }, []);
  // サーバーから読んだ一覧と、その後の手元の変更（作成・名前・削除・並べ替え・ピン留め・完了イベント）を少し待って端末に残す。
  useEffect(() => {
    const token = sessionsCacheTokenRef.current;
    if (!sessionsLoaded || !token) return;
    const timer = setTimeout(() => { void writeCached(SESSIONS_CACHE_KEY, sessions, token); }, 300);
    return () => clearTimeout(timer);
  }, [sessions, sessionsLoaded]);
  useEffect(() => {
    const token = chatProjectsCacheTokenRef.current;
    if (!chatProjectsLoaded || !token) return;
    const timer = setTimeout(() => { void writeCached(PROJECTS_CACHE_KEY, chatProjects, token); }, 300);
    return () => clearTimeout(timer);
  }, [chatProjects, chatProjectsLoaded]);
  // 端末に残したものが別のアカウントのものだった（GET /api/account）・別のタブで識別子が変わった：まだサーバーで確かめていない表示を外す。
  useEffect(() => subscribePersistentCacheWipe(() => {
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
  }), []);
  // 一覧の件数だけを取り直す（ノートをゴミ箱へ入れた・戻した・移動したあと用）。最新リクエストのみ反映し、既に読み込み済みなら失敗しても今の表示は変えない。
  const refreshChatProjects = useCallback(() => {
    void loadChatProjects({ background: true });
  }, [loadChatProjects]);
  useEffect(() => {
    // ワークスペース側でページ移動・作成・複製などが行われたとき、プロジェクト一覧のページ数・知識数をすぐ揃える。
    function onProjectsChanged(event: Event) {
      const detail = (event as CustomEvent<ProjectsChangedDetail | undefined>).detail;
      if (!detail || detail.source !== "workspace") return;
      refreshChatProjects();
    }
    window.addEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    return () => window.removeEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
  }, [refreshChatProjects]);
  // 現在表示しているセッション ID。未保存の新規チャットでは null になる。
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  // 画面中央に表示する会話メッセージ。送信直後の楽観表示もここに入る。
  const [messages, setMessages] = useState<Message[]>([]);
  // 履歴をまだ読んでいる会話の ID。そのあいだは空の会話の絵と書き出しの候補を出さない（読み終わると消えて、ちらつくため）。
  const [historyFailedId, setHistoryFailedId] = useState<string | null>(null);
  const [historyPendingId, setHistoryPendingId] = useState<string | null>(null);
  // 入力欄のテキスト（とフォーカス）。送信時に trim して API へ渡す。
  // 1 文字ごとにこの画面全体を描き直さないよう state の外に置き、入力欄・送信ボタン・空の会話の絵だけが読む（composer-input.tsx）。
  const [composerText] = useState(createComposerTextStore);
  const setInput = composerText.set;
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
  // 会話へファイルをドラッグしている間（受け皿を出す）。子要素の出入りで dragenter / dragleave が続くので深さで数える。
  const [fileDragActive, setFileDragActive] = useState(false);
  const fileDragDepthRef = useRef(0);
  useEffect(() => {
    // 受け皿の外（サイドバーや上のバー）でファイルを離しても、ブラウザがそのファイルを開いてページを離れないようにする。
    const keepPage = (event: DragEvent) => {
      if (event.dataTransfer && Array.from(event.dataTransfer.types).includes("Files")) event.preventDefault();
    };
    // 画面の外へ出たときや、受け皿の外で離したときは受け皿を消す。
    const reset = () => {
      fileDragDepthRef.current = 0;
      setFileDragActive(false);
    };
    window.addEventListener("dragover", keepPage);
    window.addEventListener("drop", keepPage);
    window.addEventListener("drop", reset);
    window.addEventListener("dragend", reset);
    return () => {
      window.removeEventListener("dragover", keepPage);
      window.removeEventListener("drop", keepPage);
      window.removeEventListener("drop", reset);
      window.removeEventListener("dragend", reset);
    };
  }, []);
  // 送信前のセッション作成など、会話に紐づかない失敗を入力欄の近くに出す。
  // エラーは英語か API の原文で保持する。複数の値のある添付校正は、値を分け直さず今の t で描く関数を保持する。
  const [sendError, setSendError] = useState<ErrorText>("");
  // 未ログインで上限に達したとき、入力欄の上に閉じられるログイン案内を出す。
  const [guestLimit, setGuestLimit] = useState<UsageKind | null>(null);
  // 無料の利用者が上限に達したときの有料プランの案内。
  const [upgradeLimit, setUpgradeLimit] = useState<UsageKind | null>(null);
  // ファイル置き場の容量が足りずに断られたとき（添付・画像の生成）。理由と、ログイン・アップグレードの案内を出す。
  const [storageLimit, setStorageLimit] = useState<StorageLimitError | null>(null);
  // 上限の案内は一度に 1 つだけ出す（Android / iOS と同じく、新しく断られた理由に置き換える）。
  const showLimitPrompt = (next: { guest?: UsageKind; upgrade?: UsageKind; storage?: StorageLimitError }) => {
    setGuestLimit(next.guest ?? null);
    setUpgradeLimit(next.upgrade ?? null);
    setStorageLimit(next.storage ?? null);
  };
  // 一度でも未ログインの上限に達したら、以後ページを離れるとき（サイドバーからのログインも含む）入力欄の本文を預ける。
  const guestLimitHitRef = useRef(false);
  // 断られた発言の書き直し（下の rejectedEdit）。ページを離れるときに入力欄が空なら、これを預ける。
  const rejectedEditRef = useRef<{ messageId: string; text: string } | null>(null);
  const composerMountedRef = useKeepDraftOnLeave("chat", () => (guestLimitHitRef.current
    ? withComposerQuote(inputRef.current?.value ?? composerText.get()) || rejectedEditRef.current?.text || ""
    : null));
  // 送信を押してから送り出すまで（古い凭证の上げ直し・選区画像の撮影）。入力欄はロックせず、二重送信だけを止める。
  const [sendPreparing, setSendPreparing] = useState(false);
  const sendPreparingRef = useRef(false);
  // 現在選択中のモデル ID。API へそのまま渡し、サーバー側で再検証する。
  const [model, setModel] = useState(defaultModel);
  // 推論強度の UI 選択値。モデルごとに選べる値が違うため、changeModel で補正する。
  const [reasoning, setReasoning] = useState<string>(() => getModelOption(defaultModel).defaultReasoning);
  // 通常チャットではなく画像生成 API へ送るかどうかを表す。
  const [imageGenerationMode, setImageGenerationMode] = useState(false);
  const [attachSheetOpen, setAttachSheetOpen] = useState(false);
  // チャットからノートへ移ったとき、開いていた「＋」シートは閉じる（戻ったときに勝手に開き直さない）。
  if (attachSheetOpen && workspaceView !== "chat") setAttachSheetOpen(false);
  // 送信前に選択されている添付ファイル。画像の場合は previewUrl も持つ。
  const [files, setFiles] = useState<UploadFile[]>([]);
  // 次の発言に添付する自分のノート（ID とタイトル・アイコン）。本文はサーバーが送信のたびに読み直す。
  const [attachedPages, setAttachedPages] = useState<AttachedPage[]>([]);
  const [pageDialogOpen, setPageDialogOpen] = useState(false);
  // 会話ごとのストリーム開始時刻。複数会話を並行生成できるよう、会話キー別に持つ。
  const [streamingSessions, setStreamingSessions] = useState<Record<string, number>>({});
  // モバイル表示でサイドバーのオーバーレイを開いているかどうか。
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // モバイルのドロワーを開いている間は履歴を 1 件積み、端末の「戻る」でアプリを閉じずにドロワーだけ閉じる。
  // ドロワーの上にアイコン選択などが重なっているときは、先にそちらが閉じる（共通のフックが一番上だけを閉じる）。
  useBackToClose(sidebarOpen, () => setSidebarOpen(false));
  // ドロワーは、開始端（LTR は左、RTL は右）へ指で引いて閉じられる。
  const { attach: attachDrawer, bind: drawerBind } = useSwipeDismiss<HTMLDivElement>({ axis: "x", direction: dir === "rtl" ? 1 : -1, onDismiss: () => setSidebarOpen(false) });
  useEffect(() => {
    if (!sidebarOpen) return;
    // 画面を広げてデスクトップ表示になったら、見えなくなったドロワーの履歴が残らないよう閉じる。
    const desktop = window.matchMedia("(min-width: 1024px)");
    function onResize() {
      if (desktop.matches) setSidebarOpen(false);
    }
    desktop.addEventListener("change", onResize);
    return () => desktop.removeEventListener("change", onResize);
  }, [sidebarOpen]);
  // ドロワーを開いている間は、フォーカスをドロワーへ移す。後ろの画面は描画で inert にする（Tab で隠れたボタンへ行かない。
  // 描画で外すので、閉じる同じ更新の中で入力欄などへ移すフォーカスも効く）。閉じたらメニューのボタンへ戻す。
  // 戻す先は document.activeElement ではなくボタンそのもの（iOS はボタンをタップしてもフォーカスしないので、
  // 開く前の入力欄が「開いた要素」に見え、閉じたときにキーボードが出てしまう）。ほかの場所へ移ったフォーカスは奪わない。
  const drawerRootRef = useRef<HTMLDivElement>(null);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  const pageBackRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const drawer = drawerRootRef.current;
    if (!sidebarOpen || !drawer || getComputedStyle(drawer).display === "none") return;
    drawer.querySelector<HTMLElement>('.motion-sidebar-panel :is(button, a[href], input, textarea, [tabindex]):not([disabled], [tabindex="-1"])')
      ?.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement;
      if (focused && focused !== document.body && !drawer.contains(focused)) return;
      // スマホ幅でページを開いている間はメニューのボタンが隠れている（.phone-page-hidden）ので、見えている「<」へ戻す。
      // 閉じた時点のボタンを見る（「<」は引き出しからページを選んだあとに現れる）。
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const toggle = menuToggleRef.current;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const target = toggle?.isConnected && toggle.offsetParent ? toggle : pageBackRef.current;
      target?.focus({ preventScroll: true });
    };
  }, [sidebarOpen]);
  // デスクトップ表示でサイドバー自体を表示するかどうか。
  const [sidebarVisible, setSidebarVisible] = useState(true);
  // 最下部にいる時は手動スクロールボタンを隠す。
  const [isAtChatBottom, setIsAtChatBottom] = useState(true);
  // 会話本文のスクロール領域。手動で最下部へ移動するボタンだけで使う。
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  // 会話を開いた直後は、履歴の高さが落ち着くまで最下部に固定する（読み込み・画像・Markdown の描画で高さが変わるため）。
  const pinToBottomRef = useRef<{ key: string; until: number } | null>(null);
  // 最下部を見ている間は、届いた回答に合わせて最下部へ付いていく。上へ読み戻したら（スクロールしたら）付いていくのをやめる。
  const followBottomRef = useRef(true);
  // ストリーム処理中の古いクロージャを避けるため、現在のセッション ID を ref にも保持する。
  const activeSessionIdRef = useRef<string | null>(null);
  // 会話切り替えの順序を追跡し、遅れて返った古いレスポンスを無視する。
  const sessionNavigationIntentRef = useRef(0);
  // 新しい会話を選んだ時に、直前の履歴取得を中断する。
  const sessionLoadAbortRef = useRef<AbortController | null>(null);
  // 会話ごとの表示中メッセージ。ストリーミング中に別会話へ移動しても一時表示を失わない。
  const sessionMessagesRef = useRef<Record<string, Message[]>>({});
  // 会話ごとの生成状態。切り替え時にDB履歴で上書きしないために使う。
  const streamingSessionsRef = useRef<Record<string, number>>({});
  // 生成中の回答の届いた分（chat-stream-store.ts）。届くたびに会話の state を書き換えると画面全体が描き直されるので、外に置く。
  // 描き直すのは、生成中の 1 件の発言（ChatMessage の live）だけ。回答が終わったら発言の一覧へ移す（commitLiveReply）。
  const [chatStream] = useState<ChatStreamContextValue>(() => {
    let bottomCheckFrame: number | null = null;
    return {
      store: createChatStreamStore(),
      onLiveRender: () => {
        // 回答が届いている間、最下部を見ているなら最下部に付いていく。描画の前に寄せるので、伸びた分が一瞬はみ出して見えることもない。
        const scroller = chatScrollRef.current;
        if (scroller && followBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
        // 「最下部へ」ボタンの出し入れは、次のフレームでまとめて測り直す。
        if (bottomCheckFrame !== null) return;
        bottomCheckFrame = window.requestAnimationFrame(() => {
          bottomCheckFrame = null;
          updateChatBottomState();
        });
      },
    };
  });
  // 会話ごとの通し番号。送信・作り直しを始めたとき、サーバーの発言を反映したときに進める。回答のあとに裏で読んだ発言は、
  // 読み始めてから番号が進んでいたら（次の送信が始まった・もっと新しい読み直しが反映された）古いので使わない。
  const sessionSyncSeqRef = useRef<Record<string, number>>({});
  // 送ったファイルのプレビュー（object URL）の片付け。回答のあとの読み直しが捨てられても、その会話にサーバーの発言を
  // 反映したとき（次の読み直し・開き直し）に片付ける。
  const pendingPreviewReleasesRef = useRef<Record<string, Array<() => void>>>({});
  // 完了イベントで直した一覧の行。直す前に読み始めた一覧が後から届いても、その行（題名・アイコン・並び）を戻さない。
  const donePatches = useRef(new SessionDonePatches());
  // アンマウント時のクリーンアップで最新の添付一覧を参照するための ref。
  const filesRef = useRef<UploadFile[]>([]);
  const mountedRef = useRef(true);
  // 貼り付け直後の非同期メモリ複製が終わる前に送信された場合、送信時点のタスクだけ完了を待ってから添付一覧を確定する。
  const pendingPastesRef = useRef<Set<Promise<UploadFile[]>>>(new Set());
  // 送信直後の古い入力イベントで本文が戻らないよう、DOM 側も直接空にする。
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  // state 更新前に連続 submit が入っても、同じ会話へ二重送信しない。
  const submittingSessionKeysRef = useRef<Set<string>>(new Set());
  // 会話ごとの、返答を止めるための AbortController（チャットの返答だけ。画像の作成は止められない）。
  const streamAbortsRef = useRef<Record<string, AbortController>>({});
  // 停止ボタンの状態。ready は止められる、stopping は止めてサーバーの保存を待っている。
  const [stopStates, setStopStates] = useState<Record<string, "ready" | "stopping">>({});
  const stopRequestedRef = useRef<Set<string>>(new Set());
  // AI キャラクターの入力フォーカス・完了・エラーの一時状態（会話ごとに独立したタイマーで管理）。
  const docHidden = useDocumentHidden();
  const [characterOutcomes, setCharacterOutcomes] = useState<Record<string, CharacterTurnOutcome>>({});
  const outcomeStoreRef = useRef<ReturnType<typeof createSessionOutcomeStore> | null>(null);
  function flashCharacterOutcome(sessionKey: string, kind: CharacterTurnOutcome | null) {
    if (!outcomeStoreRef.current) {
      outcomeStoreRef.current = createSessionOutcomeStore({ onChange: setCharacterOutcomes });
    }
    outcomeStoreRef.current.flash(sessionKey, kind);
  }
  useEffect(() => () => outcomeStoreRef.current?.dispose(), []);
  // 送ったが断られた発言の書き直し（上限・通信の失敗など）。その発言の編集欄に戻して、書いた文を失わない。
  const [rejectedEdit, setRejectedEdit] = useState<{ messageId: string; text: string } | null>(null);
  // 「新しいチャットで分岐」の作成中（二重に作らない）。
  const branchingRef = useRef(false);
  // 送信直後に遅れて届いた古い input/change イベントだけを捨てる。
  const submittedInputRestoreGuardRef = useRef<{
    value: string;
    expiresAt: number;
  } | null>(null);

  const activeSessionKey = getMessagesKey(activeSessionId);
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
  const selectedModel = getModelOption(model);
  // 送信可能条件。空文字と現在会話のストリーミング中は送信ボタンを無効にする。
  const uploadOptions = {
    supportsImages: imageGenerationMode || selectedModel.supportsImageInput,
    claudeImages: !imageGenerationMode && selectedModel.provider === "anthropic",
  };
  const uploadError = getUploadValidationError(files.map(({ file }) => file), uploadOptions, t);
  // 上げている途中・失敗した添付があるあいだは送れない（タイルで進み具合を見せ、失敗はタイルの再試行か × で直す）。
  const uploadsPending = hasPendingUploads(uploadStates, files.map(({ id }) => id));
  // 本文があるか（送信ボタンで ComposerDraft が読む）を除いた送信可能条件。
  const sendReady = !isActiveSessionStreaming && !uploadError && !uploadsPending && !sendPreparing;
  // 狭い画面（スマホ）では、提示文が折り返して切れないよう短くする。
  const isNarrowScreen = useMediaQuery("(max-width: 639px)");
  const inputPlaceholder = imageGenerationMode
    ? t("Describe an image to create...")
    : activeHubProject
      ? t("Ask in “{name}”…", { name: activeHubProject.name })
      : isNarrowScreen
        ? t("Ask anything...")
        : t("Ask anything — NoteFable searches when needed...");

  function replaceCachedMessages(sessionKey: string, nextMessages: Message[]) {
    sessionMessagesRef.current = {
      ...sessionMessagesRef.current,
      [sessionKey]: nextMessages,
    };

    if (getMessagesKey(activeSessionIdRef.current) === sessionKey) {
      setMessages(nextMessages);
    }
  }

  function bumpSessionSyncSeq(sessionKey: string) {
    sessionSyncSeqRef.current[sessionKey] = (sessionSyncSeqRef.current[sessionKey] ?? 0) + 1;
  }

  function applyFetchedMessages(sessionKey: string, fetchedMessages: Message[], handoffIds?: readonly string[]) {
    bumpSessionSyncSeq(sessionKey);
    diskMessagesRef.current.delete(sessionKey);
    replaceCachedMessages(
      sessionKey,
      reconcileFetchedMessages(sessionMessagesRef.current[sessionKey] ?? [], fetchedMessages, handoffIds),
    );
    // 手元のプレビューを出していた発言はサーバーの発言に替わったので、待っていたプレビューを片付ける。
    const releases = pendingPreviewReleasesRef.current[sessionKey];
    if (releases) {
      delete pendingPreviewReleasesRef.current[sessionKey];
      for (const release of releases) release();
    }
  }

  function updateCachedMessages(
    sessionKey: string,
    updater: (current: Message[]) => Message[],
  ) {
    replaceCachedMessages(
      sessionKey,
      updater(sessionMessagesRef.current[sessionKey] ?? []),
    );
  }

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

  function migrateCachedMessages(fromKey: string, toSessionId: string) {
    if (fromKey === toSessionId) return;

    const cachedMessages = sessionMessagesRef.current[fromKey];
    if (!cachedMessages) return;
    chatStream.store.migrate(fromKey, toSessionId);

    const nextMessagesBySession = {
      ...sessionMessagesRef.current,
      [toSessionId]: cachedMessages,
    };
    delete nextMessagesBySession[fromKey];
    sessionMessagesRef.current = nextMessagesBySession;

    const streamingStartedAt = streamingSessionsRef.current[fromKey];
    if (streamingStartedAt) {
      const nextStreamingSessions = {
        ...streamingSessionsRef.current,
        [toSessionId]: streamingStartedAt,
      };
      delete nextStreamingSessions[fromKey];
      streamingSessionsRef.current = nextStreamingSessions;
      setStreamingSessions(nextStreamingSessions);
    }

    if (stopRequestedRef.current.has(fromKey)) {
      stopRequestedRef.current.delete(fromKey);
      stopRequestedRef.current.add(toSessionId);
    }
    outcomeStoreRef.current?.migrate(fromKey, toSessionId);

    if (getMessagesKey(activeSessionIdRef.current) === fromKey) {
      activeSessionIdRef.current = toSessionId;
      setActiveSessionId(toSessionId);
      setMessages(cachedMessages);
    }
  }

  async function refreshSessionMessages(sessionId: string, handoffIds?: readonly string[]) {
    const fetchedMessages = await fetchSessionMessages(sessionId);
    if (!fetchedMessages || fetchedMessages === "missing") return false;
    if (fetchedMessages.length === 0 && (sessionMessagesRef.current[sessionId]?.length ?? 0) > 0) return false;

    applyFetchedMessages(sessionId, fetchedMessages, handoffIds);
    return true;
  }

  // 回答のあとに、一覧と発言をサーバーの状態へ合わせる（2 つを並行して読む）。入力欄はもう使える状態にしてから呼び、待たせない。
  // 読む間にこの会話で次の送信・作り直しが始まった、または別の読み直しが先に反映されたら、古い発言で上書きしない。
  async function syncSessionAfterTurn(sessionId: string, handoffIds?: readonly string[]) {
    const seq = sessionSyncSeqRef.current[sessionId] ?? 0;
    const [, fetchedMessages] = await Promise.all([loadSessions(), fetchSessionMessages(sessionId)]);
    if (!fetchedMessages || fetchedMessages === "missing") return false;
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
    const sessionKey = getMessagesKey(activeSessionIdRef.current);
    const controller = streamAbortsRef.current[sessionKey];
    if (!controller || controller.signal.aborted || stopStates[sessionKey] === "stopping") return;
    stopRequestedRef.current.add(sessionKey);
    setStopStates((current) => ({ ...current, [sessionKey]: "stopping" }));
    let acknowledged = false;
    if (sessionKey !== NEW_SESSION_MESSAGES_KEY) {
      try {
        const response = await fetch(`/api/sessions/${encodeURIComponent(sessionKey)}/stop`, { method: "POST", signal: AbortSignal.timeout(5000) });
        acknowledged = response.ok;
      } catch {
        acknowledged = false;
      }
    }
    if (!acknowledged) {
      controller.abort();
      return;
    }
    // 応答は 1 秒おきに停止を見に行く。しばらく待っても閉じなければ切る。
    window.setTimeout(() => {
      if (streamAbortsRef.current[sessionKey] === controller) controller.abort();
    }, 8000);
  }

  // チャット API へ送り、返ってくる SSE を空のアシスタント枠へ流し込む。終わったら、保存先の会話 ID を返す。
  async function streamChatInto(options: {
    body: FormData;
    sessionKey: string;
    sessionId: string | null;
    assistantMessageId: string;
    startedAt: number;
    controller: AbortController;
    // 新規チャットで会話 ID が決まり、表示のキーが変わったときに呼ぶ。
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

    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw usageLimitErrorFrom(response.status, data) ?? storageLimitErrorFrom(response.status, data) ?? new Error(data.error ?? msg("Failed to send message."));
    }

    // 新規チャットの場合、サーバーで作成されたセッション ID がレスポンスヘッダーに入る。
    const nextSessionId = response.headers.get("X-Session-Id");
    const resolvedSessionId = nextSessionId ?? options.sessionId;
    if (nextSessionId && sessionKey !== nextSessionId) {
      migrateCachedMessages(sessionKey, nextSessionId);
      registerStop(sessionKey, null);
      registerStop(nextSessionId, controller);
      sessionKey = nextSessionId;
      options.onSessionKey?.(nextSessionId);
      void loadSessions();
    }

    // SSE ストリームを最後まで読み、本文差分と途中経過（途中で上流が失敗したときの failure を含む）を反映する。
    // 差分はほぼ 1 フレームに 1 回にまとめて届く（Markdown の描き直しを減らす）。終わったとき・止めたときは残さず届く。
    // 届いた分は会話の state ではなく入れ物（chatStream）に足し、生成中の発言だけを描き直す。
    // 終わり方（完了・失敗・停止）を問わず、呼び出し側が続きを処理する前に発言の一覧へ移す。
    try {
      const { streamFailed, done } = await readChatEventStream(response.body, (chunk, activityEvents, receivedAt) => {
        chatStream.store.update(sessionKey, assistantMessageId, (current) => {
          const base = current
            ?? liveReplyOf((sessionMessagesRef.current[sessionKey] ?? []).find((message) => message.id === assistantMessageId));
          // chunk は AI が追加で生成した本文の差分。既存 content の末尾へ連結する。
          return appendLiveReply(base, chunk, activityEvents, receivedAt - startedAt);
        });
      });
      return { sessionId: resolvedSessionId, streamFailed, done };
    } finally {
      commitLiveReply(sessionKey, assistantMessageId);
    }
  }

  // 生成中の回答の届いた分を、発言の一覧（sessionMessagesRef と表示中の messages）へ移してから、入れ物から消す。
  // 表示中の会話なら、一覧を画面に反映し終えてから消す（先に消すと、届いた分が 1 フレームだけ消えて見える）。
  function commitLiveReply(sessionKey: string, messageId: string) {
    const live = chatStream.store.get(sessionKey, messageId);
    if (!live) return;
    const commit = () => updateCachedMessages(sessionKey, (current) =>
      current.map((message) => (message.id === messageId ? withLiveReply(message, live) : message)));
    if (getMessagesKey(activeSessionIdRef.current) === sessionKey) flushSync(commit);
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
    const hasAnswer = !!partial && (partial.content.trim().length > 0
      || !!partial.activity?.some((step) => step.kind === "proposal" || step.kind === "create_proposal"));
    if (!hasAnswer) updateCachedMessages(sessionKey, (current) => current.filter((message) => message.id !== assistantMessageId));
    if (sessionKey === NEW_SESSION_MESSAGES_KEY) return false;
    void loadSessions();
    if (!hasAnswer) return false;
    const known = new Set([...(sessionMessagesRef.current[sessionKey] ?? []), ...knownBefore].map((message) => message.id));
    for (const delay of [500, 1000, 2000]) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      const fetched = await fetchSessionMessages(sessionKey);
      if (!fetched || fetched === "missing") continue;
      const last = fetched.at(-1);
      if (!(last?.role === "ASSISTANT" && !known.has(last.id))) continue;
      applyFetchedMessages(sessionKey, fetched, handoffIds);
      return true;
    }
    return false;
  }

  // 預ける下書きには、入力欄の上の引用も付ける（本文が空なら何も預けない）。
  function withComposerQuote(text: string) {
    return text.trim() ? composeQuotedMessage(quoteRef.current, text) : text;
  }

  // 預けた・断られた下書きを入力欄へ戻す。先頭の引用は入力欄の上の引用に戻す。
  // ただし待つ間に別の引用を選んでいたら、それを残し、戻す下書きは引用ブロックごと入力欄へ入れる（Android も同じ）。
  function restoreComposerText(text: string) {
    if (quoteRef.current) return text;
    const { quote: restoredQuote, body } = splitQuotedMessage(text);
    if (restoredQuote) {
      quoteRef.current = restoredQuote;
      setQuote(restoredQuote);
    }
    return body;
  }

  function quoteSelection(text: string) {
    setSplitSelection(null);
    setQuote(text);
    setSendError("");
    setSendNotice("");
    // 続けて質問を打てるよう入力欄へ。iOS ではタップの処理の中で同期してフォーカスしないと画面キーボードが開かない。
    inputRef.current?.focus();
  }

  // 分割表示の右側ページで「Ask AI」を押したとき：選択抜粋を左チャットの引用に入れ、そのページと選区（要素 ID・画像キャプチャ）も渡す。
  function askSplitNoteSelectionInChat(selection: PageSelection) {
    const id = notes.activeId;
    const summary = id ? notes.pages.find((page) => page.id === id) : undefined;
    const title = notes.active?.content.title.trim() || summary?.title || t("Untitled");
    const icon = notes.active?.content.icon ?? summary?.icon ?? null;
    const ids = [...new Set((selection.ids ?? []).filter(isSelectionId))].slice(0, MAX_SELECTION_IDS);
    const quoteText = normalizeQuote(selection.text)
      || (ids.length ? `${title} (${t("Selected items: {count}", { count: ids.length })})` : "");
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
      return [...current, { id, title, icon, kind: summary?.kind ?? notes.active?.page.kind }];
    });
    if (ids.length || selection.captureImage) {
      setSplitSelection({ pageId: id, ids, captureImage: selection.captureImage });
    }
  }

  function hasDraggedFiles(event: React.DragEvent) {
    return Array.from(event.dataTransfer.types).includes("Files");
  }

  // パソコンで会話へファイルを落としたら、「＋」から選んだのと同じ添付の流れへ渡す。
  const fileDropHandlers = {
    onDragEnter: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      fileDragDepthRef.current += 1;
      setFileDragActive(true);
    },
    onDragOver: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      fileDragDepthRef.current = Math.max(0, fileDragDepthRef.current - 1);
      if (!fileDragDepthRef.current) setFileDragActive(false);
    },
    onDrop: (event: React.DragEvent) => {
      if (!hasDraggedFiles(event)) return;
      event.preventDefault();
      fileDragDepthRef.current = 0;
      setFileDragActive(false);
      addUploadFiles(Array.from(event.dataTransfer.files));
      inputRef.current?.focus();
    },
  };

  function addUploadFiles(incoming: File[]): UploadFile[] {
    if (!incoming.length) return [];
    const current = filesRef.current;
    const fileList = current.map(({ file }) => file);
    const error = getUploadSelectionError(fileList, incoming, uploadOptions);
    setSendError(error ? () => (translate: Translate) => getUploadSelectionError(fileList, incoming, uploadOptions, translate) : "");
    if (error) return [];
    // Validate before allocating preview URLs.
    const added = incoming.map(createUploadFile);
    const next = [...current, ...added];
    filesRef.current = next;
    setFiles(next);
    // 送信を待たずに、その場で上げ始める。
    for (const item of added) uploads.start(item.id, item.file);
    return added;
  }

  function handlePasteFiles(pastedFiles: File[]) {
    if (!pastedFiles.length) return;
    // メモリへ複製する前に枚数・容量・形式の上限を確認し、拒否される大きな貼り付けを読み込まない。
    const fileList = filesRef.current.map(({ file }) => file);
    const error = getUploadSelectionError(fileList, pastedFiles, uploadOptions);
    setSendError(error ? () => (translate: Translate) => getUploadSelectionError(fileList, pastedFiles, uploadOptions, translate) : "");
    if (error) return;
    const task: Promise<UploadFile[]> = snapshotClipboardFiles(pastedFiles)
      .then((ready) => (mountedRef.current ? addUploadFilesRef.current(ready) : []))
      .finally(() => {
        pendingPastesRef.current.delete(task);
      });
    pendingPastesRef.current.add(task);
  }

  function handleFileSelect(event: React.ChangeEvent<HTMLInputElement>) {
    addUploadFiles(Array.from(event.target.files ?? []));
    event.target.value = "";
  }

  function changeModel(nextModel: string) {
    // Keep attachments when switching models; show a recoverable error instead of silently deleting them.
    const option = getModelOption(nextModel);
    const nextReasoning = option.reasoningEfforts.includes(reasoning as never) ? reasoning : option.defaultReasoning;
    setModel(option.id);
    setSendError("");
    setReasoning(nextReasoning);
    saveModelPreference({ model: option.id, reasoning: nextReasoning });
  }

  function changeReasoning(nextReasoning: string) {
    setReasoning(nextReasoning);
    saveModelPreference({ model, reasoning: nextReasoning });
  }

  // 前回選んだモデルと推論強度から始める。ページは静的に配信されるので、表示後にこのブラウザの保存値を読む。
  // いまサーバーが出していないモデル・強度は使わず、標準のままにする。
  const modelOptionsRef = useRef(modelOptions);
  useEffect(() => {
    const restored = resolveModelPreference(readModelPreference(), modelOptionsRef.current);
    if (!restored) return;
    queueMicrotask(() => {
      setModel(restored.model);
      setReasoning(restored.reasoning);
    });
  }, []);

  async function loadSessions() {
    // cache: no-store にして、直前に作成・更新されたセッション一覧を常に取りに行く。
    try {
      const startedAt = iconSync.mark();
      const organizationMark = organizationSync.current.mark();
      const doneMark = donePatches.current.mark();
      const identityRev = getIdentityRevision();
      const token = cacheToken();
      // 最初の 1 回は /app の HTML が先に始めた取得（early-workspace.ts）を受け取る。識別子を確立する 1 本目でもある。
      const response = await identityFetch("/api/sessions", { cache: "no-store" });
      if (!response.ok) return false;
      markIdentityEstablished(identityRev);

      const data = await readJsonObject(response);
      if (!Array.isArray(data.sessions)) return false;

      // 取得中に変えたアイコンが古い一覧で巻き戻らないよう、動いたものを重ねる。
      // 取得中に完了イベントで直した行（AI のアイコン・並び）も重ねる。
      const fetched = donePatches.current.reconcile(data.sessions as Session[], doneMark);
      const reconciled = organizationSync.current.reconcile(iconSync.reconcile(fetched, startedAt), organizationMark);
      sessionsRef.current = reconciled;
      sessionsFromServerRef.current = true;
      sessionsCacheTokenRef.current = token;
      setSessions(reconciled);
      setSessionsLoaded(true);
      // 一覧から消えた会話（別の端末で削除など）の発言は端末からも外す。
      void pruneCachedMessages(reconciled.map((session) => session.id), token);
      return true;
    } catch {
      // 一時的な同期失敗では、現在表示している一覧を消さない。
      return false;
    } finally {
      setSessionsReady(true);
    }
  }

  async function createEmptySession(projectId: string | null = null) {
    try {
      // プロジェクトがあるときだけ本文に入れる（無ければ本文なしの従来の呼び出し）。
      const response = await identityFetch("/api/sessions", {
        method: "POST",
        ...(projectId ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ projectId }) } : {}),
      });
      const data = await readJsonObject(response);
      if (!response.ok) {
        return {
          error: readErrorMessage(data, msg("Database is unavailable. Start local PostgreSQL and try again.")),
          session: null,
        };
      }

      return {
        error: "",
        session: (data.session as Session | undefined) ?? null,
      };
    } catch {
      return {
        error: msg("Database is unavailable. Start local PostgreSQL and try again."),
        session: null,
      };
    }
  }

  async function loadMessages(sessionId: string) {
    cancelReveal();
    updateProjectSurface(null);
    const intent = sessionNavigationIntentRef.current + 1;
    sessionNavigationIntentRef.current = intent;
    sessionLoadAbortRef.current?.abort();
    const controller = new AbortController();
    sessionLoadAbortRef.current = controller;
    activeSessionIdRef.current = sessionId;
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
        Array.isArray(stored) &&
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
      activeSessionIdRef.current = null;
      setActiveSessionId(null);
      setMessages([]);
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

  // projectId を渡すと、そのプロジェクトの中に新しいチャットを作る（プロジェクト行の「＋」）。
  async function createSession(projectId: string | null = null) {
    cancelReveal();
    updateProjectSurface(null);
    // 空の新規チャットがすでに表示されている場合は、DB 上に同じ空セッションを増やさない。
    // 実際にユーザーが送信した時点で、その会話にタイトルが付き履歴として意味を持つ。
    const activeSession = sessions.find((session) => session.id === activeSessionId);
    if ((!activeSessionId || activeSession?.title === "New chat") && messages.length === 0) {
      // 同じプロジェクト（または両方なし）の空チャットなら、そのまま使う。
      if ((activeSession?.projectId ?? null) === projectId) {
        setSidebarOpen(false);
        return;
      }
      // 別のプロジェクトにある空チャットは、増やさずに目的の場所へ移す（ピン留め中のものは動かさず、新しく作る）。
      if (activeSession && !activeSession.pinned) {
        try {
          await updateSession(activeSession.id, { projectId });
          setSendError("");
        } catch (error) {
          setSendError(error instanceof Error ? error.message : msg("Could not save the chat. Please try again."));
        }
        setSidebarOpen(false);
        return;
      }
    }

    const intent = sessionNavigationIntentRef.current + 1;
    sessionNavigationIntentRef.current = intent;
    sessionLoadAbortRef.current?.abort();
    const { error, session } = await createEmptySession(projectId);
    if (!session) {
      setSendError(error || msg("Database is unavailable. Start local PostgreSQL and try again."));
      return;
    }
    setSendError("");
    setSessions((current) => [session, ...current]);
    replaceCachedMessages(session.id, []);
    if (sessionNavigationIntentRef.current !== intent) return;

    activeSessionIdRef.current = session.id;
    setActiveSessionId(session.id);
    setMessages([]);
    setSidebarOpen(false);
  }

  function changeSessionIcon(sessionId: string, icon: string | null) {
    const current = sessions.find((session) => session.id === sessionId)?.icon ?? null;
    const show = (value: string | null) =>
      setSessions((list) => list.map((session) => (session.id === sessionId ? { ...session, icon: value } : session)));
    // 画面へ先に反映し、保存は会話ごとに順番に送る。失敗したら最後に保存できた値へ戻す。
    void iconSync.change(sessionId, icon, current, show, () => setSendError(msg("Failed to change the chat icon.")));
  }

  const reorderChatBusy=useRef(false);
  async function reorderChat(move: ReorderRequest) {
    if(reorderChatBusy.current) throw new Error(msg("Wait for the previous move to finish."));
    reorderChatBusy.current=true;
    try {
      const response=await fetch("/api/sessions/reorder",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(move)});
      const data=await readJsonObject(response);
      if(!response.ok) throw new Error(typeof data.error==="string" ? data.error : msg("Could not move the chat."));
      const updates=data.items as Array<{id:string;position:number;pinned?:boolean;projectId?:string|null}>;
      for(const {id,...changes} of updates) organizationSync.current.saved(id,changes);
      setSessions(list=>list.map(session=>({...session,...updates.find(update=>update.id===session.id)})));
      return true;
    } finally {reorderChatBusy.current=false;}
  }

  function openProjectHub(projectId: string, focusComposer = false) {
    if (workspaceView !== "chat") {
      void notes.active?.flush();
      changeWorkspace("chat");
    }
    cancelReveal();
    sessionNavigationIntentRef.current += 1;
    sessionLoadAbortRef.current?.abort();
    activeSessionIdRef.current = null;
    setActiveSessionId(null);
    setMessages([]);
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
      url.searchParams.set("view", "pages");
      url.searchParams.delete("page");
      if (window.history.state?.notefableSheet) window.history.replaceState(null, "", url);
      else window.history.pushState(null, "", url);
      setWorkspaceView("pages");
      setNotesList(false);
    }
    createNote(request);
  }

  async function reorderProjects(move: ReorderRequest): Promise<boolean> {
    if (reorderProjectBusy.current) throw new Error(msg("Wait for the previous move to finish."));
    reorderProjectBusy.current = true;
    try {
      const response = await fetch("/api/chat-projects/reorder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(move),
      });
      const data = await readJsonObject(response);
      if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not move the item. Please try again."));
      const items = Array.isArray(data.items)
        ? (data.items as Array<{ id: string; position: number; pinned?: boolean }>)
        : [];
      projectSync.current.reordered(items);
      const byId = new Map(items.map((item) => [item.id, item]));
      runTransition(() => {
        setChatProjects((list) =>
          sortProjects(
            list.map((project) => {
              const updated = byId.get(project.id);
              if (!updated) return project;
              return {
                ...project,
                position: updated.position,
                ...(updated.pinned !== undefined ? { pinned: updated.pinned } : {}),
              };
            }),
          ),
        );
      }, "list");
      return true;
    } finally {
      reorderProjectBusy.current = false;
    }
  }

  function openProjectsOverview() {
    cancelReveal();
    sessionNavigationIntentRef.current += 1;
    sessionLoadAbortRef.current?.abort();
    activeSessionIdRef.current = null;
    setActiveSessionId(null);
    setMessages([]);
    setHistoryPendingId(null);
    setHistoryFailedId(null);
    setSendError("");
    updateProjectSurface({ kind: "overview" });
    setSidebarOpen(false);
  }

  async function changeChatProject(
    method: "POST" | "PATCH" | "DELETE",
    name?: string,
    id?: string,
    extra?: Partial<ProjectEditorPayload>,
  ) {
    try {
      const bodyPayload: Record<string, unknown> = {};
      if (name !== undefined) bodyPayload.name = name;
      if (extra) {
        if (extra.name !== undefined) bodyPayload.name = extra.name;
        if (extra.description !== undefined) bodyPayload.description = extra.description;
        if (extra.icon !== undefined) bodyPayload.icon = extra.icon;
        if (extra.color !== undefined) bodyPayload.color = extra.color;
        if (extra.pinned !== undefined) bodyPayload.pinned = extra.pinned;
      }
      const response = await fetch(id ? `/api/chat-projects/${id}` : "/api/chat-projects", {
        method,
        headers: { "Content-Type": "application/json" },
        ...(method === "DELETE" ? {} : { body: JSON.stringify(bodyPayload) }),
      });
      if (!response.ok) {
        const data = await readJsonObject(response);
        throw new Error(typeof data.error === "string" ? data.error : msg("Could not save the project. Please try again."));
      }
      const data = await response.json();
      if (method === "DELETE") {
        invalidateCachedProjectDetail(id!);
        projectSync.current.removed(id!);
        setChatProjects((list) => list.filter((project) => project.id !== id));
        setSessions((list) => detachSessionsFromProject(list, id!, organizationSync.current));
        if (projectSurfaceRef.current?.kind === "hub" && projectSurfaceRef.current.projectId === id) {
          updateProjectSurface({ kind: "overview" });
        }
        dispatchProjectsChanged({ source: "chat", action: "deleted", projectId: id! });
        return true;
      }
      const saved = data.project as ChatProjectSummary;
      projectSync.current.saved(saved);
      setChatProjects((list) => sortProjects(method === "POST" ? [...list, saved] : list.map((project) => (project.id === id ? saved : project))));
      dispatchProjectsChanged({
        source: "chat",
        action: method === "POST" ? "created" : "updated",
        projectId: saved.id,
        name: saved.name,
        position: saved.position,
        pinnedChanged: method === "POST" ? Boolean(saved.pinned) : extra?.pinned !== undefined,
      });
      return saved;
    } catch (error) {
      throw error instanceof Error ? error : new Error(msg("Could not save the project. Please try again."));
    }
  }

  async function patchChatProject(id: string, patch: Partial<ProjectEditorPayload>): Promise<ChatProjectSummary | null> {
    const result = await changeChatProject("PATCH", patch.name, id, patch);
    return result && typeof result === "object" ? (result as ChatProjectSummary) : null;
  }

  async function createChatProjectFromEditor(payload: ProjectEditorPayload): Promise<ChatProjectSummary | null> {
    const result = await changeChatProject("POST", payload.name, undefined, payload);
    return result && typeof result === "object" ? (result as ChatProjectSummary) : null;
  }

  // プロジェクトの設定画面で保存した内容（共通指示の有無・参照ノート数）を一覧へ反映する。
  function saveProject(project: ChatProject) {
    projectSync.current.saved(project);
    setChatProjects((list) => sortProjects(list.map((item) => (item.id === project.id ? { ...item, ...project } : item))));
  }

  async function updateSession(sessionId: string, changes: Partial<Pick<Session, "title" | "pinned" | "projectId">>) {
    try {
      const response = await fetch(`/api/sessions/${sessionId}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(changes) });
      if (!response.ok) {const data=await readJsonObject(response);throw new Error(typeof data.error==="string" ? data.error : msg("Could not save the chat. Please try again."));}
      organizationSync.current.saved(sessionId,changes);
      setSessions(list => list.map(session => session.id === sessionId ? { ...session, ...changes } : session));
      return true;
    } catch (error) { throw error instanceof Error ? error : new Error(msg("Could not save the chat. Please try again.")); }
  }

  async function deleteSession(sessionId: string) {
    if (streamingSessionsRef.current[sessionId] || submittingSessionKeysRef.current.has(sessionId) || notePanelTurns.has(sessionId)) { throw new Error(msg("Wait for the reply to finish before deleting this chat.")); }
    // 削除 API はサーバー側で現在ユーザーの所有セッションか確認する。
    let response: Response;
    try {
      response = await fetch(`/api/sessions/${sessionId}`, { method: "DELETE" });
    } catch {
      throw new Error(msg("Failed to delete conversation. Please try again."));
    }
    if (!response.ok) { const data=await readJsonObject(response); throw new Error(typeof data.error==="string" ? data.error : msg("Failed to delete conversation. Please try again.")); }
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
    if (activeSessionIdRef.current === sessionId) {
      // 表示中のセッションを削除した場合は、新規チャット状態へ戻す。
      sessionNavigationIntentRef.current += 1;
      sessionLoadAbortRef.current?.abort();
      activeSessionIdRef.current = null;
      setActiveSessionId(null);
      setMessages([]);
    }
    return true;
  }

  function removeUploadFile(fileId: string) {
    // 送信が凭证を持っていった添付は、送る中身が決まっているので外さない（プレビューの URL も発言で使う）。
    if (uploads.isSending(fileId)) return;
    setSendError("");
    // 上げている途中なら止め、上がっていれば一時ファイルを裏で消す。
    uploads.remove(fileId);
    const current = filesRef.current;
    revokeUploadPreviews(current.filter((item) => item.id === fileId));
    const next = current.filter((item) => item.id !== fileId);
    filesRef.current = next;
    setFiles(next);
  }

  function scrollChatToBottom() {
    const scroller = chatScrollRef.current;
    if (!scroller) return;

    // 回答が届いている途中は、動きをつけると伸びていく末尾に追いつけないので、すぐ最下部へ移して付いていく。
    followBottomRef.current = true;
    const scrollBehavior = isActiveSessionStreaming || window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "auto"
      : "smooth";
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: scrollBehavior,
    });
    setIsAtChatBottom(true);
    window.requestAnimationFrame(() => {
      scroller.scrollTo({
        top: scroller.scrollHeight,
        behavior: scrollBehavior,
      });
      setIsAtChatBottom(true);
    });
  }

  function updateChatBottomState() {
    const scroller = chatScrollRef.current;
    if (!scroller) return;

    const distanceToBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    setIsAtChatBottom(distanceToBottom <= 8);
  }

  function changeInput(nextInput: string, element: HTMLTextAreaElement) {
    const guard = submittedInputRestoreGuardRef.current;

    if (guard) {
      if (new Date().getTime() > guard.expiresAt) {
        submittedInputRestoreGuardRef.current = null;
      } else if (nextInput.startsWith(guard.value)) {
        // 送信済み本文がブラウザイベントで復元された場合は、その部分だけ落とす。
        const recoveredInput = nextInput.slice(guard.value.length);
        const nextRecoveredInput =
          recoveredInput === "\n" || recoveredInput === "\r\n" ? "" : recoveredInput;
        element.value = nextRecoveredInput;
        setInput(nextRecoveredInput);
        if (nextRecoveredInput) {
          submittedInputRestoreGuardRef.current = null;
        }
        return;
      }
    }

    submittedInputRestoreGuardRef.current = null;
    if (characterOutcomes[activeSessionKey] === "error") flashCharacterOutcome(activeSessionKey, null);
    setInput(nextInput);
  }

  async function sendMessage(event: FormEvent) {
    event.preventDefault();

    const submittedInputValue = inputRef.current?.value ?? composerText.get();
    const submittedQuote = submittedInputValue.trim() ? quoteRef.current : null;
    const userContent = composeQuotedMessage(submittedQuote, submittedInputValue);
    const submittedPages = attachedPages;
    let requestSessionId = activeSessionIdRef.current;
    let requestSessionKey = getMessagesKey(requestSessionId);
    const initialRequestSessionKey = requestSessionKey;
    // 送信の始めに取った initialRequestSessionKey のロックをまだ持っているか（新規チャットは会話ができた時点で手放す）。
    let holdsInitialKey = true;
    if (
      !userContent ||
      sendPreparingRef.current ||
      streamingSessionsRef.current[requestSessionKey] ||
      submittingSessionKeysRef.current.has(requestSessionKey)
    ) {
      return;
    }
    // この会話がノートの AI パネルで回答を待っている間は、ここからは送らない（2 つの発言が同じ枝で重なる）。
    if (requestSessionId && notePanelTurns.has(requestSessionId)) {
      setSendError(msg("Wait for the current reply to finish."));
      return;
    }
    // 送信を押した時点の添付一覧と進行中の貼り付けだけを確定し、送信後に貼られたファイルは次の下書きへ残す。
    const baseFilesAtSubmit = filesRef.current;
    const pendingAtSubmit = [...pendingPastesRef.current];
    let addedByPending: UploadFile[] = [];
    if (pendingAtSubmit.length) {
      submittingSessionKeysRef.current.add(initialRequestSessionKey);
      const pasteNavigationIntent = sessionNavigationIntentRef.current;
      try {
        addedByPending = (await Promise.all(pendingAtSubmit)).flat();
      } finally {
        submittingSessionKeysRef.current.delete(initialRequestSessionKey);
      }
      if (
        !mountedRef.current ||
        pasteNavigationIntent !== sessionNavigationIntentRef.current ||
        streamingSessionsRef.current[requestSessionKey] ||
        submittingSessionKeysRef.current.has(requestSessionKey)
      ) {
        return;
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
      return;
    }
    // 断られた送信のページを戻したときなどに上限を超えることがある。黙って減らさず、外してもらう。
    if (submittedPages.length > MAX_MESSAGE_NOTES) {
      setSendError(msg("You can attach up to 5 pages to a message."));
      flashCharacterOutcome(requestSessionKey, "error");
      return;
    }
    if (validationError) {
      const submitted = submittedFiles.map(({ file }) => file);
      setSendError(() => (translate: Translate) => getUploadValidationError(submitted, uploadOptions, translate) || getUploadRequestError(submitted, userContent, translate) || translate(validationError));
      flashCharacterOutcome(requestSessionKey, "error");
      return;
    }
    // 送信ボタンは上がり終わるまで押せない。Enter で送ろうとしたときも同じ：上げている途中なら何もせず、失敗した添付は直してもらう。
    // ただし貼り付けてすぐ Enter を押した分（送信が貼り付けを待った分）は、上がり終わるのを待って送る。
    const submittedIdList = submittedFiles.map(({ id }) => id);
    const pastedIds = new Set(addedByPending.map(({ id }) => id));
    if (submittedIdList.some((id) => uploads.get(id)?.status === "failed")) {
      // 容量不足で断られた添付は、再試行しても通らない：「失敗」ではなく容量の案内をもう一度出す。
      const storageLimit = failedStorageLimit(submittedIdList.map((id) => uploads.get(id)));
      if (storageLimit) storageLimitHandlerRef.current(storageLimit);
      else setSendError(msg("Attachment upload failed. Please try again."));
      flashCharacterOutcome(requestSessionKey, "error");
      return;
    }
    if (!uploads.allReady(submittedIdList.filter((id) => !pastedIds.has(id)))) return;

    setSendError("");
    setSendNotice("");
    flashCharacterOutcome(requestSessionKey, null);
    stopRequestedRef.current.delete(requestSessionKey);
    submittingSessionKeysRef.current.add(requestSessionKey);

    // 保存を待つ間に別の会話へ移ったことも下の確認で分かるよう、待つ前に控える。
    const navigationIntent = sessionNavigationIntentRef.current;
    // 分割表示の右側ノートに未保存の編集があれば、AI が最新の本文を読めるよう先に保存する（失敗しても送信は止めない）。
    // ホワイトボードなどがまだ保存キューへ渡していない変更（描き終わり・文字の確定の直後）も先に渡してもらう。
    const splitPage = splitActive ? notes.active : undefined;
    if (splitPage) {
      await flushCanvasEditors(splitPage.page.id);
      if (splitPage.dirty) await splitPage.flush().catch(() => {});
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
      if (!prepared.ok) {
        // 待つ間に失敗した・外された添付があった。本文と残りの添付は入力欄にある。
        // 容量不足（413 storage_limit）は onStorageLimit が案内を出しているので、一般の失敗文を重ねない（Android / iOS と同じ）。
        if (prepared.reason === "failed" && navigationIntent === sessionNavigationIntentRef.current) {
          if (!failedStorageLimit(submittedIdList.map((id) => uploads.get(id)))) {
            setSendError(msg("Attachment upload failed. Please try again."));
          }
          flashCharacterOutcome(requestSessionKey, "error");
        }
        submittingSessionKeysRef.current.delete(initialRequestSessionKey);
        return;
      }
      // 待ち終わったその場で凭证を受け取る（この間に × で外されても、送る凭证は消されない）。
      detachedUploads = uploads.detach(submittedIdList);
      uploadedTickets = prepared.tickets;
      if (willCaptureSelection && activeSplitSelection?.captureImage) {
        setSendPreparing(true);
        try {
          const blob = await activeSplitSelection.captureImage();
          if (blob && blob.size > 0) {
            const imageFile = new File([blob], "selection.png", { type: "image/png" });
            const candidateFiles = [...rawSubmittedFiles, imageFile];
            const selectionProblem = getUploadValidationError(candidateFiles, uploadOptions, t) || getUploadRequestError(candidateFiles, userContent, t);
            if (!selectionProblem) {
              selectionUpload = createUploadFile(imageFile);
              if (selectionUpload.previewUrl) selectionPreviewsRef.current.add(selectionUpload.previewUrl);
            } else {
              setSendNotice(msg("Could not attach the selection screenshot this time."));
            }
          } else {
            setSendNotice(msg("Could not attach the selection screenshot this time."));
          }
        } catch {
          setSendNotice(msg("Could not attach the selection screenshot this time."));
        }
        // 選区画像は送信のときに撮るので、ここで上げる。容量が足りない・上げられないときは画像だけあきらめて送る。
        if (selectionUpload) {
          selectionTicket = await uploadOptionalChatFile(selectionUpload.file, rawSubmittedFiles);
          if (!selectionTicket) {
            releaseSelectionPreview();
            selectionUpload = null;
            setSendNotice(msg("Could not attach the selection screenshot this time."));
          }
        }
      }
      if (navigationIntent !== sessionNavigationIntentRef.current) {
        releaseSelectionPreview();
        if (selectionTicket) void cleanupClientUploads([selectionTicket]);
        uploads.reattach(detachedUploads, (id) => filesRef.current.some((item) => item.id === id));
        submittingSessionKeysRef.current.delete(initialRequestSessionKey);
        return;
      }
      if (selectionTicket) uploadedTickets = [...uploadedTickets, selectionTicket];
    } finally {
      sendPreparingRef.current = false;
      setSendPreparing(false);
    }

    // 会話を作るのを待つ間に、利用者が別の会話へ移ったか。移っていたら、送信は裏で続けるが（返答中の会話から移ったときと同じ）、
    // 移った先から作った会話へ引き戻さず、入力欄からは送った分だけを外す（移った先で書き始めた本文や添付は消さない）。
    let navigatedAway = false;
    if (!requestSessionId) {
      // 未保存の新規チャットは送信開始前に実セッション化する。
      // 画像生成も完了待ちにならず、他セッションと同じ単位で並行管理できる。
      const hubProjectId = projectSurfaceRef.current?.kind === "hub" ? projectSurfaceRef.current.projectId : null;
      const { error, session } = await createEmptySession(hubProjectId);
      navigatedAway = navigationIntent !== sessionNavigationIntentRef.current;
      if (!session) {
        releaseSelectionPreview();
        // 何も送っていないので、上がった凭证は入力欄に残っている添付へ戻す（外された分と選区画像は片付ける）。
        if (selectionTicket) void cleanupClientUploads([selectionTicket]);
        uploads.reattach(detachedUploads, (id) => filesRef.current.some((item) => item.id === id));
        // 何も送っていないので、本文と添付は入力欄に残っている。別の会話を見ているなら、そこへ失敗を出さない。
        if (!navigatedAway) {
          setSendError(error || msg("Database is unavailable. Start local PostgreSQL and try again."));
          flashCharacterOutcome(requestSessionKey, "error");
        }
        submittingSessionKeysRef.current.delete(initialRequestSessionKey);
        return;
      }

      requestSessionId = session.id;
      requestSessionKey = session.id;
      submittingSessionKeysRef.current.add(requestSessionKey);
      // 送信は作った会話のものになった。未保存の新規チャットのロックは外し、裏で返答を待つ間も新しいチャットから送れるようにする。
      submittingSessionKeysRef.current.delete(initialRequestSessionKey);
      holdsInitialKey = false;
      setSessions((current) =>
        current.some((item) => item.id === session.id) ? current : [session, ...current],
      );
      // 別の会話へ移っていたら、作った会話は一覧に足すだけで開かない（返答は裏で届き、一覧から開ける）。
      if (!navigatedAway) {
        updateProjectSurface(null);
        activeSessionIdRef.current = session.id;
        setActiveSessionId(session.id);
      }
    }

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
      reasoningEffort: reasoning.toUpperCase(),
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
    if (getMessagesKey(activeSessionIdRef.current) === requestSessionKey) followBottomRef.current = true;
    updateCachedMessages(requestSessionKey, (current) => [
      ...current,
      localUserMessage,
      {
        id: assistantMessageId,
        role: "ASSISTANT",
        content: "",
        model: imageGenerationMode ? null : model,
        reasoningEffort: reasoning.toUpperCase(),
        isGeneratingImage: imageGenerationMode,
        isImageTurn: imageGenerationMode,
      },
    ]);
    const liveInputValue = inputRef.current?.value ?? composerText.get();
    const remainingInput = remainingComposerText(liveInputValue, submittedInputValue);
    // 送った本文が入力欄に残っているときだけ外す。別の下書きに書き換わっていたら触らない
    // （値を入れ直すとカーソルや変換中の文字が崩れ、復元ガードが同じ文字の入力を消してしまう）。
    if (remainingInput !== liveInputValue) {
      submittedInputRestoreGuardRef.current = {
        value: submittedInputValue,
        expiresAt: new Date().getTime() + INPUT_RESTORE_GUARD_MS,
      };
      setInput(remainingInput);
      if (inputRef.current) {
        inputRef.current.value = remainingInput;
      }
    }
    // 会話を作るのを待つ間（アップロードの表示はもう消えている）や、別の会話へ移った先で足した添付・ページ・引用・選区は残し、
    // 送った分だけを外す（入力欄は会話をまたいで同じもの）。
    setFiles((current) => withoutSent(current, submittedFiles, (item) => item.id));
    setAttachedPages((current) => withoutSent(current, submittedPages, (page) => page.id));
    if (submittedQuote) setQuote((current) => (current === submittedQuote ? null : current));
    if (splitSelection) setSplitSelection((current) => (current === splitSelection ? null : current));

    const streamStartedAt = new Date().getTime();
    startStreamingSession(requestSessionKey, streamStartedAt);

    // 本文・モデル設定・署名付き添付参照だけを送る。画像/ファイルのバイナリは Blob 直送済み。
    const body = new FormData();
    body.append("message", userContent);
    body.append("model", model);
    body.append("reasoning", reasoning);
    if (requestSessionId) body.append("sessionId", requestSessionId);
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

    try {
      if (imageGenerationMode) {
        // 画像生成はテキストチャットとは別 API に送る。
        // UI では完成前の部分画像を出さず、固定の生成中プレビューから完成画像へ一度だけ差し替える。
        const generatedImageId = crypto.randomUUID();
        // 参照画像を一緒に送れるよう、画像生成 API へも multipart/form-data で渡す。
        const imageBody = new FormData();
        imageBody.append("prompt", userContent);
        imageBody.append("model", model);
        imageBody.append("reasoning", reasoning);
        if (requestSessionId) imageBody.append("sessionId", requestSessionId);
        imageBody.append("uploads", JSON.stringify(uploadedTickets));
        // 画像生成 API は完成画像だけを JSON で返す。
        const response = await fetch("/api/images", {
          method: "POST",
          body: imageBody,
        });

        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw usageLimitErrorFrom(response.status, data) ?? storageLimitErrorFrom(response.status, data) ?? new Error(data.error ?? msg("Failed to generate image."));
        }

        const event = (await response.json()) as ImageGenerationResult;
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
            // 新規チャットから画像生成した場合、完成時のセッション ID へローカル表示を移す。
            migrateCachedMessages(requestSessionKey, event.sessionId);
            requestSessionKey = event.sessionId;
          }
        }

        updateCachedMessages(requestSessionKey, (current) =>
          current.map((message) =>
            message.id === assistantMessageId
              ? {
                  ...message,
                  content: "",
                  isGeneratingImage: false,
                  generatedImages: [
                    {
                      id: generatedImageId,
                      dataUrl: event.image?.dataUrl ?? "",
                      mimeType: event.image?.mimeType ?? "image/png",
                    },
                  ],
                }
              : message,
          ),
        );

        // 保存された画像の URL と発言の ID は、入力欄を使えるようにしてから裏で読み直す。
        if (completedSessionId) postTurnSync = { sessionId: completedSessionId, handoffIds: [localUserMessage.id, assistantMessageId] };
        else void loadSessions();
        pendingOutcome = "completed";
        return;
      }

      // 通常チャットは SSE のストリームを受け取り、到着した chunk を本文末尾に追記する。
      // 普通の送信は、最後の完了イベントで発言の ID と一覧を合わせる（読み直さない）。添付・別の版・提案・失敗・停止があるときは、
      // DB 側で採番された添付 ID や保存画像 URL、版の数字を、入力欄を使えるようにしてから裏で読み直す。
      chatController = new AbortController();
      const doneMarks = { icon: iconSync.mark(), organization: organizationSync.current.mark(), cache: cacheToken() };
      const { sessionId: resolvedSessionId, streamFailed, done } = await streamChatInto({
        body,
        sessionKey: requestSessionKey,
        sessionId: requestSessionId,
        assistantMessageId,
        startedAt: streamStartedAt,
        controller: chatController,
        onSessionKey: (sessionKey) => { requestSessionKey = sessionKey; },
      });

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
      const limited = error instanceof UsageLimitError || storageRefused;
      if (limited) {
        if (storageRefused) {
          if (error.tier !== "pro") guestLimitHitRef.current = true;
          showLimitPrompt({ storage: error });
        } else if (error.tier === "guest") {
          guestLimitHitRef.current = true;
          showLimitPrompt({ guest: error.kind });
        } else if (error.tier === "member") {
          guestLimitHitRef.current = true;
          showLimitPrompt({ upgrade: error.kind });
        }
        // 上限で断られた送信はどこにも保存されていない。本文と添付を入力欄に戻す。
        // 待っている間に書き足した本文や添付があれば消さず、断られた分を前に足す。
        // 添付のプレビューは入力欄側が持ち続けるので、画面上の送信済み発言からは外す。
        submittedInputRestoreGuardRef.current = null;
        const typedMeanwhile = inputRef.current?.value ?? "";
        // 引用を付けて送った本文は、引用を入力欄の上へ戻し、質問だけを入力欄に戻す。引用が無ければ打ったままの原文を戻す。
        // 待つ間に別の引用・選区が選ばれていたらそちらを優先し、古い選区メタデータで上書きしない。
        const hadNewerQuote = Boolean(quoteRef.current);
        const rejectedText = submittedQuote ? userContent : submittedInputValue;
        const rejectedBody = submittedQuote ? restoreComposerText(userContent) : submittedInputValue;
        const restored = typedMeanwhile.trim() ? [rejectedBody.trimEnd(), typedMeanwhile].join("\n\n") : rejectedBody;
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
      }
      // 上限で断られた送信はどこにも保存されていないので、選区画像は発言から外して片付ける（次の送信で撮り直す）。
      // それ以外の失敗では、ほかの添付と同じく発言に残す（サーバーが保存済みのこともあり、プレビューも表示中）。
      const droppedSelectionId = limited ? selectionUpload?.id : undefined;
      if (droppedSelectionId) releaseSelectionPreview();
      updateCachedMessages(requestSessionKey, (current) =>
        current.map((message) =>
          message.id === localUserMessage.id && (limited || droppedSelectionId)
            ? (() => {
              const filtered = droppedSelectionId
                ? { ...message, attachments: message.attachments?.filter((attachment) => attachment.id !== droppedSelectionId) }
                : message;
              return limited ? stripAttachmentPreviewUrls(filtered) : filtered;
            })()
            : message.id === assistantMessageId
            // 途中まで届いていた回答は消さず、その後ろに失敗の文を足す。
            ? { ...message, content: limited ? detail : message.content ? `${message.content}\n\n${failureText(detail)}` : failureText(detail), failed: true, isGeneratingImage: false,
              usageLimit: error instanceof UsageLimitError ? error.kind : undefined, storageLimit: storageRefused || undefined,
              activity: limited ? message.activity : applyActivityEvent(message.activity ?? [], { type: "failure", id: "request-failure", offset: message.content ? message.content.length + 2 : 0, detail }) }
            : message,
        ),
      );
    } finally {
      const sessionKeyAtEnd = requestSessionKey;
      // DB から再取得した添付情報に置き換わったので、送信前 previewUrl は不要になる。
      const releaseSubmittedPreviews = () => {
        revokeUploadPreviews(submittedFiles);
        releaseSelectionPreview();
        updateCachedMessages(sessionKeyAtEnd, (current) =>
          current.map(stripAttachmentPreviewUrls),
        );
      };
      if (shouldCleanupSubmittedPreviews) releaseSubmittedPreviews();
      stopRequestedRef.current.delete(requestSessionKey);
      registerStop(requestSessionKey, null);
      finishStreamingSession(requestSessionKey);
      if (pendingOutcome) flashCharacterOutcome(requestSessionKey, pendingOutcome);
      // 送信ロックはコントロールが使えるようになった時点で外す。cleanup（最大 10 秒）の完了を待つと、
      // その間 Send を押しても無言で弾かれてしまう。
      // 手放した新規チャットのロックは、その後に新規チャットから始めた別の送信のものなので触らない。
      if (holdsInitialKey) submittingSessionKeysRef.current.delete(initialRequestSessionKey);
      submittingSessionKeysRef.current.delete(requestSessionKey);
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
      await cleanupClientUploads(uploadedTickets);
    }
  }

  // 回答の再生成と、自分の発言の編集。どちらも元の版はサーバーに残り、「‹ 2/3 ›」で戻せる。
  // いま選んでいるモデルと推論強度で作り直す（別のモデルで試すときは、先にモデルを選び直す）。
  async function rerunTurn(kind: "regenerate" | "edit", messageId: string, text = "") {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || sendPreparingRef.current || streamingSessionsRef.current[sessionId] || submittingSessionKeysRef.current.has(sessionId)) return;
    if (notePanelTurns.has(sessionId)) { setSendError(msg("Wait for the current reply to finish.")); return; }
    const before = sessionMessagesRef.current[sessionId] ?? [];
    const index = before.findIndex((message) => message.id === messageId);
    const target = before[index];
    const content = text.trim();
    if (!target || target.role !== (kind === "edit" ? "USER" : "ASSISTANT") || (kind === "edit" && !content)) return;

    setSendError("");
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
      { id: assistantMessageId, role: "ASSISTANT", content: "", model, reasoningEffort: reasoning.toUpperCase() },
    ]);
    const startedAt = Date.now();
    const controller = new AbortController();
    startStreamingSession(sessionId, startedAt);

    const body = new FormData();
    body.append("sessionId", sessionId);
    body.append("model", model);
    body.append("reasoning", reasoning);
    body.append(kind, messageId);
    if (kind === "edit") body.append("message", content);

    let pendingRerunOutcome: CharacterTurnOutcome | null = null;
    // 作り直しでは版の数字（‹ 2/3 ›）が変わるので、終わったら必ず読み直す。入力欄を使えるようにしてから裏で読む。
    let syncAfterRerun = false;
    try {
      const { streamFailed } = await streamChatInto({ body, sessionKey: sessionId, sessionId, assistantMessageId, startedAt, controller });
      syncAfterRerun = true;
      if (streamFailed) {
        pendingRerunOutcome = "error";
      } else if (!stopRequestedRef.current.has(sessionId)) {
        pendingRerunOutcome = "completed";
      }
    } catch (error) {
      if (controller.signal.aborted) {
        const synced = await finishStoppedStream(sessionId, assistantMessageId, before, rerunHandoffIds);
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
          ? { ...message, content: `${message.content}\n\n${failureText(detail)}`, failed: true,
            activity: applyActivityEvent(message.activity ?? [], { type: "failure", id: "request-failure", offset: message.content.length + 2, detail }) }
          : message));
      } else {
        // 何も届く前に断られた（上限・通信の失敗など）。サーバーの状態に合わせ直し、読めなければ元の表示に戻す。
        if (!await refreshSessionMessages(sessionId)) replaceCachedMessages(sessionId, before);
        setSendError(detail);
        // 書き直した文は捨てない：その発言がまだ表示されていれば、編集欄に戻す。
        if (kind === "edit" && (sessionMessagesRef.current[sessionId] ?? []).some((message) => message.id === messageId)) {
          setRejectedEdit({ messageId, text: content });
        }
      }
    } finally {
      stopRequestedRef.current.delete(sessionId);
      registerStop(sessionId, null);
      finishStreamingSession(sessionId);
      if (pendingRerunOutcome) flashCharacterOutcome(sessionId, pendingRerunOutcome);
      submittingSessionKeysRef.current.delete(sessionId);
      if (syncAfterRerun) void syncSessionAfterTurn(sessionId, rerunHandoffIds);
    }
  }

  // 別の版（編集前の発言・前の回答）を表示する。その版から先の会話も一緒に切り替わる。
  async function showVersion(messageId: string) {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId || streamingSessionsRef.current[sessionId] || submittingSessionKeysRef.current.has(sessionId)) return;
    submittingSessionKeysRef.current.add(sessionId);
    setSendError("");
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/versions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messageId }),
      });
      if (!response.ok) throw new Error(readErrorMessage(await readJsonObject(response), msg("Could not switch versions. Try again.")));
      // 表示中の版が替わると、このページを添付した発言（active）も替わる。
      dispatchBacklinksStale();
      cancelReveal();
      if (!await refreshSessionMessages(sessionId)) throw new Error(msg("Failed to load conversation."));
    } catch (error) {
      setSendError(error instanceof Error && error.message ? error.message : msg("Could not switch versions. Try again."));
    } finally {
      submittingSessionKeysRef.current.delete(sessionId);
    }
  }

  // ここまでの会話を新しいチャットに複製して開く。元の会話は変わらない。
  async function branchChat(messageId: string) {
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
      const session = data.session as Session | undefined;
      if (!response.ok || !session?.id) throw new Error(readErrorMessage(data, msg("Could not branch this chat. Try again.")));
      setSessions((current) => (current.some((item) => item.id === session.id) ? current : [session, ...current]));
      void loadSessions();
      if (navigationIntent === sessionNavigationIntentRef.current) await loadMessages(session.id);
    } catch (error) {
      if (navigationIntent === sessionNavigationIntentRef.current) {
        setSendError(error instanceof Error && error.message ? error.message : msg("Could not branch this chat. Try again."));
      }
    } finally {
      branchingRef.current = false;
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
    dismissEditDraft: () => setRejectedEdit(null),
  }), []);
  useEffect(() => {
    rejectedEditRef.current = rejectedEdit;
  }, [rejectedEdit]);

  useEffect(() => {
    // 上限の案内からログインして戻ってきたら、送れなかった本文を入力欄へ戻す。
    const pending = takePendingDraft("chat");
    if (!pending) return;
    // 戻した本文は、送るか消すまで次にページを離れるときも預け続ける。
    guestLimitHitRef.current = true;
    // 引用を付けた本文なら、引用は入力欄の上へ戻す。
    queueMicrotask(() => {
      if (inputRef.current?.value) return;
      composerText.set(restoreComposerText(pending));
    });
  }, [composerText]);

  useEffect(() => {
    // 初回表示時は会話本文を読み込まず、サイドバーのセッション一覧だけ取得する。
    // 本文はユーザーがセッションを選んだ時に遅延取得する。
    queueMicrotask(() => {
      void loadSessions();
    });
  }, []);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  useEffect(() => {
    filesRef.current = files;
  }, [files]);

  // 画面を離れる・ページを閉じる（ログイン・ログアウトの再読み込みを含む）ときは、上げている途中のものを止め、上がった一時ファイルを消す。
  // bfcache に入るだけのとき（persisted）は残す（戻ってきたら、古くなった凭证は送る前に上げ直す）。
  useEffect(() => {
    uploads.activate();
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) uploads.dispose();
    };
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      uploads.dispose();
    };
  }, [uploads]);

  // 入力欄の添付と上げる処理を合わせる：外れた添付は片付け、まだ上げていない添付は上げ始める（断られて戻ってきた添付、
  // 別タブのログインで上げ直す添付も）。今のモデルで読めない画像は上げず、読めるモデル・画像の作成へ切り替えたら上げる。
  const uploadsSupportImages = uploadOptions.supportsImages;
  useEffect(() => {
    uploads.sync(files, (file) => !getUploadValidationError([file], { supportsImages: uploadsSupportImages, claudeImages: false }));
  }, [uploads, files, uploadsSupportImages, uploadsEpoch]);

  // 上げる途中で容量が足りないと分かったら、送ったときと同じ案内を出す（タイルは失敗の表示になる）。
  useEffect(() => {
    storageLimitHandlerRef.current = (error) => {
      if (error.tier !== "pro") guestLimitHitRef.current = true;
      showLimitPrompt({ storage: error });
    };
  });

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
  }, []);

  useEffect(() => {
    const scroller = chatScrollRef.current;
    if (!scroller) return;

    updateChatBottomState();
    // 利用者のスクロールで、回答に付いていくかどうかを決め直す（内容が伸びただけではスクロールは起きないので変わらない）。
    // 上へ動かそうとした時点（ホイール・指のドラッグ）で付いていくのをやめる。少しずつ動かしても、届いた回答に引き戻されないように。
    // 最下部まで戻ったら、また付いていく。
    const distance = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    const onChatScroll = () => {
      const current = distance();
      if (current <= 2) followBottomRef.current = true;
      else if (current > 48) followBottomRef.current = false;
      updateChatBottomState();
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) followBottomRef.current = false;
    };
    const onTouchMove = () => {
      followBottomRef.current = false;
    };
    const onTouchEnd = () => {
      if (distance() <= 2) followBottomRef.current = true;
    };
    scroller.addEventListener("scroll", onChatScroll, { passive: true });
    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("touchend", onTouchEnd, { passive: true });

    return () => {
      scroller.removeEventListener("scroll", onChatScroll);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
    };
  }, [messages.length]);

  useEffect(() => {
    window.requestAnimationFrame(updateChatBottomState);
  }, [messages]);

  // 既存の会話を開いた時は、いちばん新しいやり取りが見える最下部から始める。
  // 履歴は先にキャッシュ、続けて取得結果で置き換わり、画像などで高さも後から変わるので、短時間は何度か最下部へ寄せる。
  useLayoutEffect(() => {
    const pin = pinToBottomRef.current;
    const scroller = chatScrollRef.current;
    if (!pin || !scroller || pin.key !== activeSessionKey || Date.now() > pin.until || !messages.length) return;
    const jump = () => {
      const current = pinToBottomRef.current;
      if (!current || current.key !== activeSessionKey || Date.now() > current.until) return;
      scroller.scrollTop = scroller.scrollHeight;
      updateChatBottomState();
    };
    jump();
    const frame = window.requestAnimationFrame(jump);
    const timers = [120, 400, 1000].map((delay) => window.setTimeout(jump, delay));
    return () => {
      window.cancelAnimationFrame(frame);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [messages, activeSessionKey]);

  // 回答が届いている間、最下部を見ているなら最下部に付いていく。描画の前に寄せるので、伸びた分が一瞬はみ出して見えることもない。
  // 生成が終わった直後の描画（回答の操作の行が足される）までを含める。
  const wasStreamingRef = useRef(false);
  useLayoutEffect(() => {
    const scroller = chatScrollRef.current;
    const streaming = isActiveSessionStreaming || wasStreamingRef.current;
    wasStreamingRef.current = isActiveSessionStreaming;
    if (!scroller || !streaming || !followBottomRef.current) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [messages, isActiveSessionStreaming]);

  // 回答の高さが後から変わったとき（数式の表示が読み込まれて描き直されたとき）も、最下部を見ているなら最下部に付いていく。
  useEffect(() => {
    const onResized = () => {
      const scroller = chatScrollRef.current;
      if (scroller && followBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
    };
    window.addEventListener(ANSWER_RESIZED_EVENT, onResized);
    return () => window.removeEventListener(ANSWER_RESIZED_EVENT, onResized);
  }, []);

  // 入力欄は本文の行数に合わせて伸ばす（上限は CSS の max-height。超えたら欄の中でスクロールする）。
  // 測るために一度縮めると会話の表示域が広がってスクロール位置がずれるので、測ったあとで元の位置（最下部を見ていたなら最下部）へ戻す。
  function fitComposerHeight() {
    const element = inputRef.current;
    if (!element) return;
    const scroller = chatScrollRef.current;
    const top = scroller?.scrollTop ?? 0;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
    if (scroller) scroller.scrollTop = followBottomRef.current ? scroller.scrollHeight : top;
  }
  const fitComposerHeightRef = useRef(fitComposerHeight);
  // 本文が変わったときは入力欄（ComposerTextarea）が呼ぶ。ここでは幅や画面が変わったときに合わせ直す。
  const fitComposer = useCallback(() => fitComposerHeightRef.current(), []);
  useLayoutEffect(() => {
    fitComposerHeightRef.current = fitComposerHeight;
    fitComposerHeight();
  }, [isNarrowScreen, workspaceView]);

  useEffect(() => {
    const element = inputRef.current;
    const scroller = chatScrollRef.current;
    if (!element || !scroller) return;
    // 幅が変わると（サイドバーの開閉・画面の回転）折り返しが変わるので、入力欄の高さを合わせ直す。
    let width = element.clientWidth;
    const composerObserver = new ResizeObserver(() => {
      if (element.clientWidth === width) return;
      width = element.clientWidth;
      fitComposerHeightRef.current();
    });
    composerObserver.observe(element);
    // 入力欄が伸びて会話の表示域が縮んだとき、最下部を見ていたなら最後の行が隠れないよう最下部を保つ。
    const scrollerObserver = new ResizeObserver(() => {
      if (followBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
      updateChatBottomState();
    });
    scrollerObserver.observe(scroller);
    return () => {
      composerObserver.disconnect();
      scrollerObserver.disconnect();
    };
  }, []);

  useEffect(() => {
    function toggleSidebarShortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "b") {
        return;
      }

      // 編集中の Ctrl+B は区画編集器の太字ショートカットに渡す。
      if (event.target instanceof HTMLElement && event.target.closest('[contenteditable="true"], input, textarea')) return;
      // 検索などのモーダルを開いている間は切り替えない（後ろでドロワーが開き、フォーカスがモーダルの外へ移ってしまう）。
      if (document.querySelector('dialog:modal, [role="dialog"][aria-modal="true"]')) return;

      event.preventDefault();
      if (window.matchMedia("(min-width: 1024px)").matches) {
        setSidebarVisible((current) => !current);
      } else {
        setSidebarOpen((current) => !current);
      }
    }

    window.addEventListener("keydown", toggleSidebarShortcut);
    return () => window.removeEventListener("keydown", toggleSidebarShortcut);
  }, []);

  // 検索結果から開いた会話・ノートが画面に出そろったら、一致した場所まで動かして目立たせる（予約は 1 回だけ使う）。
  useEffect(() => {
    const request = revealRef.current;
    if (!request) return;
    if (Date.now() > request.expires) {
      revealRef.current = null;
      return;
    }
    if (request.kind === "chat") {
      if (workspaceView !== "chat" || activeSessionId !== request.sessionId) return;
    } else if ((!splitActive && (workspaceView !== "pages" || notesList)) || notes.loading || !notes.active || notes.activeId !== request.noteId) return;
    revealRef.current = null;
    revealAbortRef.current?.abort();
    const controller = new AbortController();
    revealAbortRef.current = controller;
    if (request.kind === "note") {
      // ホワイトボードは一致した要素まで動かす（エディターは動的に読み込むので、用意できた時に受け取る）。
      if (pageKindOf(notes.active?.page) === "whiteboard") requestWhiteboardReveal(request.noteId, request.blockId);
      else void revealNoteBlock(request.blockId, { signal: controller.signal });
      return;
    }
    void revealChatMessage(request.messageId, { signal: controller.signal }).then((found) => {
      // 一致したメッセージが見つからなければ（削除済みなど）、会話をいつもどおり最下部から見せる。
      const scroller = chatScrollRef.current;
      if (!found && !controller.signal.aborted && scroller) scroller.scrollTop = scroller.scrollHeight;
    });
  }, [revealTick, workspaceView, splitActive, activeSessionId, notesList, notes.loading, notes.active, notes.activeId]);

  // プロジェクトの参照ノートのチップなどが投げる "notefable:open-note" / "notefable:open-chat" を、検索結果と同じ開き方に流す。
  // ノートの AI パネルで会話が増えた・進んだとき。一覧を読み直し、その会話をここでも開いていたら（読み込み済みなら）発言も読み直す。
  // 読み直している間にここから送り始めたら、古い一覧で送信中の表示を上書きしない。
  // done は、ページの AI パネルの回答が保存されたときの完了イベント。2 回目以降の発言で一覧にその会話があれば、更新日時（並び）だけ直して
  // 一覧は読み直さない。題名・アイコンが付く最初の発言は読み直す（パネルの送信中にここで変えた題名・アイコンを、古い題名で戻さないため）。
  async function refreshAfterNoteChat(sessionId?: string, done?: ChatStreamDone) {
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
    const fetched = await fetchSessionMessages(sessionId);
    if (!fetched || fetched === "missing" || busy()) return;
    applyFetchedMessages(sessionId, fetched);
  }

  const linkOpenersRef = useRef({ note: openNoteFromLink, chat: openChatFromLink, projects: refreshChatProjects, sessions: (id?: string, done?: ChatStreamDone) => void refreshAfterNoteChat(id, done), notesList: syncNotesList });
  useEffect(() => {
    linkOpenersRef.current = { note: openNoteFromLink, chat: openChatFromLink, projects: refreshChatProjects, sessions: (id?: string, done?: ChatStreamDone) => void refreshAfterNoteChat(id, done), notesList: syncNotesList };
  });
  useEffect(() => {
    function detailOf(event: Event) {
      const detail = (event as CustomEvent<Record<string, unknown> | null>).detail;
      return typeof detail?.id === "string" && detail.id ? detail : null;
    }
    function onOpenNote(event: Event) {
      const detail = detailOf(event);
      if (detail) linkOpenersRef.current.note(detail.id as string, typeof detail.blockId === "string" ? detail.blockId : undefined);
    }
    function onOpenChat(event: Event) {
      const detail = detailOf(event);
      if (detail) void linkOpenersRef.current.chat(detail.id as string, typeof detail.messageId === "string" ? detail.messageId : undefined);
    }
    // ゴミ箱から戻したノートが参照ノートに入っていたプロジェクトの件数を合わせる。
    function onPageCreated() {
      linkOpenersRef.current.projects();
    }
    // AI の提案で作ったページを「元に戻す」でゴミ箱へ移した：参照ノートの件数を合わせ、開いていたページが消えたら一覧に戻す。
    // 一覧と URL は use-note-pages.ts が先に直す（URL はシートの目印を退けてから書き換えることがある）ので、書き終わってから一覧の表示を決め直す。
    function onPagesTrashed() {
      linkOpenersRef.current.projects();
      queueMicrotask(() => afterSheetHistory(() => linkOpenersRef.current.notesList()));
    }
    function onNoteChatSaved(event: Event) {
      const detail = detailOf(event);
      const id = detail?.id;
      const done = detail?.done ? parseChatStreamDone(detail.done) ?? undefined : undefined;
      linkOpenersRef.current.sessions(typeof id === "string" ? id : undefined, done);
    }
    window.addEventListener("notefable:open-note", onOpenNote);
    window.addEventListener("notefable:open-chat", onOpenChat);
    window.addEventListener("notefable:page-created", onPageCreated);
    window.addEventListener(PAGES_TRASHED_EVENT, onPagesTrashed);
    // ノートの AI パネルで会話が増えた・進んだら、Chats の一覧にもすぐ出す。
    window.addEventListener(NOTE_CHAT_SAVED_EVENT, onNoteChatSaved);
    return () => {
      window.removeEventListener(NOTE_CHAT_SAVED_EVENT, onNoteChatSaved);
      window.removeEventListener("notefable:open-note", onOpenNote);
      window.removeEventListener("notefable:open-chat", onOpenChat);
      window.removeEventListener("notefable:page-created", onPageCreated);
      window.removeEventListener(PAGES_TRASHED_EVENT, onPagesTrashed);
      revealAbortRef.current?.abort();
    };
  }, []);

  // 保存したノートやダウンロードしたファイルに書いた会話へのリンク（/?chat=<会話>&message=<メッセージ>）で開いたとき、その会話を開く。
  // 先にこの指定を URL から外す（再読み込みや戻る操作でもう一度開かない）。他の指定は残すが、Notes を開く指定が一緒にあれば会話を優先して外す。
  // 開発時の StrictMode が付ける「一度外して付け直す」動作で、開きかけの読み込みが中断されないよう、microtask に回して取り消せるようにする。
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const url = new URL(window.location.href);
      const chatId = url.searchParams.get("chat");
      if (!chatId) return;
      const rawMessageId = url.searchParams.get("message") ?? "";
      url.searchParams.delete("chat");
      url.searchParams.delete("message");
      if (url.searchParams.get("view") === "pages") {
        url.searchParams.delete("view");
        url.searchParams.delete("page");
      }
      window.history.replaceState(window.history.state, "", url);
      setWorkspaceView("chat");
      setNotesList(false);
      updateProjectSurface(null);
      // ID は URL から来る値なので、API のパスに入れる前に形を確かめる。形が違えば、存在しない会話と同じ扱いにする。
      if (!LINK_ID.test(chatId)) {
        setSendError(msg("Failed to load conversation."));
        return;
      }
      void linkOpenersRef.current.chat(chatId, LINK_ID.test(rawMessageId) ? rawMessageId : undefined);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // 預かった中身を入れるときに、その時点で最新の添付の判定（選んだモデルなど）を使う。
  const addUploadFilesRef = useRef(addUploadFiles);
  useEffect(() => {
    addUploadFilesRef.current = addUploadFiles;
  });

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
      activeSessionIdRef.current = null;
      setActiveSessionId(null);
      setMessages([]);
      setSendError("");
      setSendNotice("");
      quoteRef.current = null;
      setQuote(null);
      setSplitSelection(null);
      void consumeWebShare(shareId).then((shared) => {
        if (cancelled || !shared || sessionNavigationIntentRef.current !== shareIntent || activeSessionIdRef.current !== null) return;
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
    const queue = notes.active;
    if (!queue || !pageIds.includes(queue.page.id)) return true;
    await flushCanvasEditors(pageIds);
    return queue.flush();
  };

  // デスクトップとモバイルで同じ会話履歴を使い、表示方法だけ切り替える。
  const closeSidebar = () => {
    if (window.matchMedia("(min-width: 1024px)").matches) setSidebarVisible(false);
    else setSidebarOpen(false);
  };
  const sidebar = workspaceView === "pages" ? (
    <NotesSidebar pages={notes.pages} activeId={notes.openingId ?? (notesList ? null : notes.activeId)} busy={notes.busy}
      onCreate={(request) => { setSidebarOpen(false); createNote(request); }}
      onGenerate={(opts) => { setSidebarOpen(false); generatePage(opts); }}
      onImportPptx={(placement) => { setSidebarOpen(false); importPptx(placement); }} onSearch={() => setSearchOpen(true)} onSelect={(id) => { setSidebarOpen(false); openNote(id); }}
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
      sessions={sessions}
      activeSessionId={activeSessionId}
      activeProjectId={activeHubProject?.id ?? null}
      projectsOverviewActive={projectSurface?.kind === "overview"}
      onCreate={() => void createSession()}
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
  const activeSlidesId = activeSummary && pageKindOf(activeSummary) === "slides" ? activeSummary.id : null;
  const slidesEditorReady = useSyncExternalStore(
    subscribeSlidesCommandHost,
    () => isSlidesCommandHostReady(activeSlidesId),
    () => false,
  );
  const activeSlidesReady = Boolean(
    activeSummary &&
    notes.active?.page.id === activeSummary.id &&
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
  const activeSessionProject = !projectSurface && activeSession?.projectId
    ? (chatProjects.find((project) => project.id === activeSession.projectId) as ChatProjectSummary | undefined) ?? null
    : null;
  // メッセージがない時は中央を空け、入力フォームを下部に大きく見せる。
  const emptyState = messages.length === 0 && !onProjectSurface;
  // チャットの「＋」：Create page と同じく、発言がある会話のときだけ。
  const generateSlidesFromChat = !emptyState && activeSession
    ? () => openSlidesWizard({ entry: { type: "chat", sessionId: activeSession.id, title: activeSession.title }, model })
    : undefined;
  // 空の会話の絵と書き出しの候補は、履歴を読んでいるあいだは出さない。
  const historyPending = historyPendingId !== null && historyPendingId === activeSessionId;
  const historyReady = !historyPending && (!activeSessionId || activeSessionId !== historyFailedId);
  const recentNoteCards = workspaceView === "chat" && emptyState && historyReady && sessionsReady && (
    <ChatRecentNotes selected={attachedPages} disabled={false} lastEditor={notes.active}
      onToggle={(page) => {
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
  // 開いている途中（openingId）も同じ並びにして、読み込みが終わった瞬間にボタンが入れ替わらないようにする。
  const phonePageOpen = workspaceView === "pages" && !notesList && Boolean(notes.active || notes.openingId);
  const phonePageHidden = phonePageOpen ? " phone-page-hidden" : "";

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
                    onFocus={() => notes.prefetch(page.id, true)} title={page.title}>
                    {page.icon && <span className="shrink-0 text-[14px] leading-none"><NoteIcon icon={page.icon} /></span>}<span className="truncate">{page.title}</span>
                  </button>
                  <ChevronRight size={13} aria-hidden="true" className="rtl-mirror shrink-0 text-[var(--notion-faint)]" />
                </span>)}
                {workspaceView === "pages" && !notesList && notes.active && pageKindOf(activeSummary?.kind ? activeSummary : notes.active.page) === "whiteboard" ? (
                  <TopbarPageTitle
                    key={notes.active.page.id}
                    kind="whiteboard"
                    title={notes.active.content.title}
                    icon={notes.active.content.icon}
                    editable={!notes.busy && !(activeSummary ? pageSettingsOf(activeSummary).locked : Boolean(notes.active.page.locked))}
                    onTitleChange={(title) => { if (notes.active && title !== notes.active.content.title) notes.active.edit({ ...notes.active.content, title }); }}
                    onIconChange={(icon) => { if (notes.active && icon !== notes.active.content.icon) notes.active.edit({ ...notes.active.content, icon }); }}
                  />
                ) : (
                  <>
                    {workspaceView === "pages" && (notesList
                      ? <LayoutGrid size={15} className="shrink-0 text-[var(--notion-muted)]" aria-hidden="true" />
                      : notes.active
                        ? <PageTopbarIcon key={notes.active.page.id} icon={notes.active.content.icon} kind={activeSummary?.kind}
                          disabled={notes.busy || (activeSummary ? pageSettingsOf(activeSummary).locked : Boolean(notes.active.page.locked))}
                          onChange={(icon) => void notes.changeIcon(notes.active!.page.id, icon)} />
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
                        ? (!notesList && notes.active?.content.title) || t("Workspace")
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
            {!(workspaceView === "pages" && !notesList) && (
              <button type="button" className={`notion-icon-button grid${sidebarVisible ? " lg:hidden" : ""}${phonePageHidden}`} onClick={() => setSearchOpen(true)}
                aria-label={t("Search chats and pages")} title={t("Search (Ctrl+K)")} aria-haspopup="dialog">
                <Search size={18} />
              </button>
            )}
            {workspaceView === "chat" && isSplitViewport && (
              <button type="button" className={`notion-icon-button grid${splitOpen ? " is-active" : ""}`} onClick={toggleSplitView}
                aria-pressed={splitOpen} aria-label={splitOpen ? t("Close split view") : t("Split view")} title={splitOpen ? t("Close split view") : t("Split view")}>
                {splitOpen ? <PanelRightClose size={18} className="rtl-mirror" /> : <PanelRight size={18} className="rtl-mirror" />}
              </button>
            )}
            {workspaceView === "chat" && !emptyState && (
              <button type="button" className="notion-icon-button grid lg:hidden" onClick={() => void createSession()}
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
              <button type="button" className="notion-icon-button grid" onClick={() => setFindPageId(activeSummary.id)}
                aria-label={t("Find in page")} title={t("Find in page")}>
                <Search size={18} />
              </button>
            )}
            {workspaceView === "pages" && !notesList && notes.active ? (
              <span role="status" data-status={notes.active.status} className={`notes-save-status ${notes.active.status === "error" || notes.active.status === "conflict" ? "has-error" : ""}`}>
                <span className="notes-save-dot" aria-hidden="true" />
                <span>{({ saved: t("Saved"), pending: t("Saving…"), saving: t("Saving…"), error: t("Not saved"), conflict: t("Conflict") })[notes.active.status]}</span>
              </span>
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
                onDrawDiagram={() => void drawNoteDiagram(activeSummary.id, model, () => (notes.active?.page.id === activeSummary.id ? notes.active.flush() : Promise.resolve(true)))}
                onGenerateSlides={() => openSlidesWizard({ entry: { type: "note", pageId: activeSummary.id, title: activeSummary.title, icon: activeSummary.icon }, model })}
                onImportPptx={() => importPptx(activeSummary.groupId ? { groupId: activeSummary.groupId } : undefined)}
                onMove={() => setMovingNoteId(activeSummary.id)}
                onExport={() => void notes.exportPage(activeSummary.id)}
                onTrash={() => { notes.clearTrashError(); setTrashingNoteId(activeSummary.id); }} />
            )}
          </div>
          {findOpen && notes.activeId && <PageFindBar key={notes.activeId} pageId={notes.activeId} onClose={() => setFindPageId(null)} />}
        </header>

        <div className={workspaceView === "pages" ? "flex min-h-0 flex-1 flex-col" : "hidden"}>
          {/* 分割表示の間は右側のペインが同じノートを開く。隠れたこちらにも編集画面を作ると、同じブロックが 2 つでき、検索結果の強調が見えない方に当たる。 */}
          {!splitActive && <NotesWorkspace notes={notes} projects={chatProjects} projectsLoaded={chatProjectsLoaded || chatProjectsHydrated} projectsLoading={chatProjectsLoading && !chatProjectsHydrated} projectError={chatProjectError} onRetryProjects={() => void loadChatProjects()} onCreateProject={createChatProjectFromEditor} onOpenProject={(projectId) => openProjectHub(projectId)} listMode={notesList} model={model} reasoning={reasoning} onModelChange={changeModel} onReasoningChange={changeReasoning} onOpen={openNote}
            onOpenChat={(id, messageId) => void openChatFromLink(id, messageId)} onCreate={(request) => createNote(request)} onGenerate={(opts) => generatePage(opts)} onImportPptx={() => importPptx()} onImport={(files) => void importMarkdownFiles(files)} onWorkspaceChange={changeWorkspace} />}
        </div>

        <div className={workspaceView === "chat" ? `notion-chat-workspace${emptyState ? " is-empty" : ""}` : "hidden"}
        >
        <QuoteSelectionButton container={chatScrollRef} disabled={workspaceView !== "chat"} onQuote={quoteSelection} />
        <div ref={chatScrollRef} className="notion-chat-scroll relative z-0 flex-1 overflow-y-auto">
          <div
            className="notion-page-column flex min-h-full flex-col px-6 pb-12 sm:px-12"
          >
            {onProjectsOverview ? (
              <ProjectsOverview
                projects={chatProjects as ChatProjectSummary[]}
                sessions={sessions}
                onOpenProject={(projectId) => openProjectHub(projectId)}
                onQuickChatInProject={(projectId) => openProjectHub(projectId, true)}
                onCreateProject={createChatProjectFromEditor}
              />
            ) : activeHubProject ? (
              <ProjectHub
                key={activeHubProject.id}
                project={activeHubProject}
                sessions={sessions}
                onOpenChat={(sessionId) => void loadMessages(sessionId)}
                onOpenNote={(noteId) => openNoteFromLink(noteId)}
                onCreatePage={createPageFromProjectHub}
                onGeneratePage={(opts) => generatePage(opts)}
                onImportPptx={(placement) => importPptx(placement)}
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
                <TurnBusyContext.Provider value={isActiveSessionBusy}>
                <ChatStreamContext.Provider value={chatStream}>
                <div className="space-y-9">
                  {messages.map((message, index) => {
                    const isWaitingAssistant =
                      message.role === "ASSISTANT" &&
                      !message.content &&
                      !message.generatedImages?.length &&
                      index === messages.length - 1;
                    // 画像を作った発言は書き直させない（書き直すと、文章の回答として作り直されるため）。
                    const reply = messages[index + 1];
                    const canEdit = message.role === "USER"
                      && !(reply?.role === "ASSISTANT" && (!!reply.generatedImages?.length || !!reply.isGeneratingImage || !!reply.isImageTurn));

                    return (
                      <ChatMessage
                        key={message.renderKey ?? message.id}
                        message={message}
                        isStreaming={isActiveSessionStreaming && isWaitingAssistant}
                        thinkingSeconds={0}
                        thinkingStartedAt={isActiveSessionStreaming && isWaitingAssistant ? activeStreamStartedAt : undefined}
                        live={message.id === liveReplyId}
                        isGenerating={isActiveSessionStreaming && index === messages.length - 1}
                        sessionId={activeSessionId}
                        conversationTitle={activeTitle}
                        actions={turnActions}
                        canEdit={canEdit}
                        editDraft={rejectedEdit?.messageId === message.id ? rejectedEdit.text : undefined}
                        characterState={index === messages.length - 1 && message.role === "ASSISTANT" ? activeReplyCharacterState : undefined}
                      />
                    );
                  })}
                </div>
                </ChatStreamContext.Provider>
                </TurnBusyContext.Provider>
              </>
            )}
          </div>
        </div>

        {!onProjectsOverview && <div className="notion-composer-wrap">
          <div
            className={`notion-scroll-bottom mx-auto mb-2 flex max-w-4xl justify-center transition-[opacity,transform] duration-150 ease-out ${
              !emptyState && !onProjectSurface && !isAtChatBottom
                ? "scale-100 opacity-100"
                : "pointer-events-none scale-95 opacity-0"
            }`}
          >
            <button
              type="button"
              onClick={scrollChatToBottom}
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
              onBeforeUpgrade={() => savePendingDraft("chat", withComposerQuote(inputRef.current?.value ?? composerText.get()) || rejectedEdit?.text || "")} />
          )}
          {storageLimit && (
            <StorageLimitPrompt limit={storageLimit} onClose={() => setStorageLimit(null)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
              onBeforeSignIn={() => savePendingDraft("chat", withComposerQuote(inputRef.current?.value ?? composerText.get()) || rejectedEdit?.text || "")}
              onBeforeUpgrade={() => savePendingDraft("chat", withComposerQuote(inputRef.current?.value ?? composerText.get()) || rejectedEdit?.text || "")} />
          )}
          {guestLimit && (
            <GuestLimitPrompt kind={guestLimit} onClose={() => setGuestLimit(null)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
              // 入力欄が空で、断られた書き直しがあるときは、その文を預ける（ログイン後に入力欄へ戻る）。
              onBeforeSignIn={() => savePendingDraft("chat", withComposerQuote(inputRef.current?.value ?? composerText.get()) || rejectedEdit?.text || "")} />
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
          {/* 入力欄はボタンの文字や添付のチップが状態でよく差し替わる。ページ翻訳や拡張がここの文字を書き換えると React の更新が失敗して画面が落ちるので、翻訳の対象から外す。 */}
          <form onSubmit={sendMessage} className="notion-page-column" translate="no">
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
              // 文字の大きさは ul に付ける。globals.css の button { font: inherit } はレイヤー外で、button に付けた text-xs より強い。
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
                      aria-label={t("Remove {title}", { title: page.title || t("Untitled") })}
                      className="motion-menu inline-flex max-w-full items-center gap-2 rounded border border-[var(--notion-border)] bg-[var(--notion-sidebar)] px-2.5 py-1.5 text-[var(--notion-muted)] hover:bg-[var(--notion-hover)]"
                    >
                      {page.icon ? <span aria-hidden="true"><NoteIcon icon={page.icon} /></span> : <PageKindIcon kind={page.kind} size={13} aria-hidden="true" />}
                      <span className="truncate">{page.title || t("Untitled")}</span>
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
                      <UploadTileStatus upload={uploadStates.get(id)} filename={file.name} onRetry={() => { setSendError(""); uploads.retry(id); }} />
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
                    <ComposerFileCard
                      key={id}
                      filename={file.name}
                      mimeType={file.type}
                      size={file.size}
                      upload={uploadStates.get(id)}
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
                  type="button"
                  className="notion-icon-button col-start-1 row-start-2 grid"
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
                  onLayout={fitComposer}
                  ref={inputRef}
                  onFocus={() => composerText.setFocused(true)}
                  onBlur={() => composerText.setFocused(false)}
                  onChange={(event) => changeInput(event.target.value, event.currentTarget)}
                  onPaste={(event) => {
                    const pastedFiles = getClipboardFiles(event.clipboardData.items, event.clipboardData.files);
                    if (!pastedFiles.length) return;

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
              <div className="col-start-2 row-start-2 flex min-w-0 items-center gap-0.5 overflow-visible">
                <ModelSelect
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
              {activeStopState ? (
                // 返答中は送信の代わりに停止を出す。止めると、そこまでの回答が残る。
                <button
                  type="button"
                  onClick={() => void stopGenerating()}
                  disabled={activeStopState === "stopping"}
                  className="notion-send col-start-3 row-start-2"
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
                      className="notion-send col-start-3 row-start-2"
                      aria-label={t("Send message")}
                    >
                      <ArrowUp size={24} strokeWidth={2.1} />
                    </button>
                  )}
                </ComposerDraft>
              )}
            </div>
            {/* 選区画像を撮って上げている間だけ（ふつうの添付はタイルに進み具合が出る）。 */}
            {sendPreparing && <div role="status" className="mt-2 px-1 text-xs text-[var(--notion-muted)]">{t("Preparing attachments…")}</div>}
          </form>
          {emptyState && (
            <ComposerDraft store={composerText}>
              {({ hasDraft }) => (
                <StarterPrompts
                  hidden={hasDraft || imageGenerationMode || historyPending || sendPreparing}
                  onPick={(text) => {
                    const element = inputRef.current;
                    if (!element) return;
                    changeInput(text, element);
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
          />
          {pageDialogOpen && (
            <AttachPageDialog initial={attachedPages} onClose={() => setPageDialogOpen(false)}
              onAttach={(pages) => { setSendError(""); setAttachedPages(pages); }} />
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
            onExportNote={(id) => void notes.exportPage(id)}
            onTrashNote={(id) => { notes.clearTrashError(); setTrashingNoteId(id); }}
            onAskSelectionInChat={askSplitNoteSelectionInChat}
            onClose={() => { void notes.active?.flush(); setSplitOpen(false); }}
          />
        </>
      )}
      </div>

      <SearchDialog open={searchOpen} onClose={() => setSearchOpen(false)} view={workspaceView}
        onOpenChat={(id, messageId) => void openChatFromLink(id, messageId)} onOpenNote={openNoteFromLink}
        projects={chatProjects} currentProjectId={activeSession?.projectId ?? activeHubProject?.id ?? activeSummary?.projectId ?? activeSummary?.groupId ?? null} />
      {createPageSessionId && (
        <CreatePageDialog key={createPageSessionId} sessionId={createPageSessionId} model={model}
          busy={createPageSessionId === activeSession?.id && isActiveSessionBusy} onClose={() => setCreatePageSessionId(null)} />
      )}
      {/* 「画成図」の窓（回答・ノートの「…」・ノートの AI パネルのどこから始めても、ここに出す）。 */}
      <DrawDiagramHost />
      {/* AI のスライド生成の窓（チャットの「＋」・ノートの「…」と AI パネルから開く）。 */}
      <SlidesWizardHost flush={flushSlidesSource} />
      {/* ワークスペースの統合「AI で生成」スタジオ（ノート・ホワイトボード・スライド）。 */}
      <AiGenerateHost flush={flushSlidesSource} kinds={creatablePageKinds()} />
      {/* PowerPoint（.pptx）取り込みの窓（新規作成・サイドバー・ホーム・スライドのメニューから開く）。 */}
      <PptxImportHost projects={chatProjects} />
      {importingFiles && <ImportTargetDialog projects={chatProjects} onClose={() => setImportingFiles(null)}
        onChoose={(groupId) => { const files = importingFiles; setImportingFiles(null); void importMarkdownFiles(files, groupId); }} />}
      {movingNote && <MoveNoteDialog page={movingNote} projects={chatProjects} error={notes.groupError} pages={notes.pages}
        onMove={notes.moveNote} onMoveToPage={notes.moveToPage}
        onCreateProject={(name) => createChatProjectFromEditor({ name, description: null, icon: "folder", color: "blue" })}
        onClose={() => setMovingNoteId(null)} />}
      {trashingNote && <ConfirmDialog title={t("Move page to Trash?")} confirmLabel={t("Move to Trash")} error={notes.trashError} onClose={() => setTrashingNoteId(null)}
        body={`${t("“{title}” will be moved to Trash. You can restore it for {count} days.", { title: trashingNote.title, count: TRASH_RETENTION_DAYS })}${descendantIdsOf(notes.pages, trashingNote.id).size ? ` ${t("Its sub-pages move to Trash with it.")}` : ""}`}
        onConfirm={() => deleteNote(trashingNote.id)} />}
      {historyQueue && historyNoteId && (
        <NoteHistoryDialog key={historyNoteId} noteId={historyNoteId} getVersion={() => historyQueue.version} flush={async () => { if (!(await flushCanvasEditors(historyNoteId))) return false; return historyQueue.flush(); }}
          onRestored={() => setHistoryNoteId(null)} onClose={() => setHistoryNoteId(null)} />
      )}
      {shareNoteId && (
        <NoteShareDialog key={shareNoteId} pageId={shareNoteId} kind={pageKindOf(notes.pages.find((page) => page.id === shareNoteId))}
          beforePublish={(includeSubpages) => notes.flushSubtree(shareNoteId, includeSubpages)}
          onUpdated={notes.applyShareMeta} onClose={() => setShareNoteId(null)} />
      )}
    </main>
  );
}
