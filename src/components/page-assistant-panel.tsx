"use client";

import { ArrowUp, History, Image as ImageIcon, RotateCw, SquarePen, X } from "lucide-react";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type KeyboardEvent, type UIEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { VoiceComposerActions } from "@/components/voice-input-bar";
import { AppIcon } from "@/components/app-icon";
import { ANSWER_RESIZED_EVENT } from "@/components/assistant-markdown";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { useAssistantMarkdownStatus } from "@/lib/assistant-markdown-loader";
import { AttachMenu } from "@/components/attach-sheet";
import { ChatMessage } from "@/components/chat-message";
import { ChatStreamContext, type ChatStreamContextValue } from "@/components/chat-stream-context";
import { appendLiveReply, createChatStreamStore, liveReplyHasOutput, liveReplyOf, withLiveReply } from "@/lib/chat-stream-store";
import { FileTypeBadge, UploadProgressRing } from "@/components/file-attachment";
import { getFileBadgeInfo } from "@/lib/file-badge";
import { ModelSelect } from "@/components/model-controls";
import { useModels } from "@/components/models-provider";
import { composeQuotedMessage, splitQuotedMessage } from "@/lib/chat-quote";
import { cleanupClientUploads, uploadOptionalChatFile } from "@/lib/client-chat-upload";
import { useChatAttachmentsState } from "@/lib/workspace-page/use-chat-attachments";
import { EagerUploads, failedStorageLimit, failedUploadMessage } from "@/lib/eager-uploads";
import { getIdentityRevision, identityFetch, isIdentityCurrent, subscribeCrossTabIdentityChange } from "@/lib/web-identity";
import { createUploadFile, getClipboardFiles, getUploadRequestError, getUploadSelectionError, getUploadValidationError, revokeUploadPreviews, snapshotClipboardFiles } from "@/lib/client-files";
import { GuestLimitPrompt, StorageLimitPrompt, UpgradePrompt } from "@/components/guest-limit-prompt";
import { savePendingDraft, takePendingDraft, takePendingDraftSelection, takeReloadDraft, useKeepDraftOnLeave, useKeepDraftOnReload } from "@/lib/pending-draft";
import { applyActivityEvent, type ActivityEvent } from "@/lib/chat-activity";
import { readChatEventStream } from "@/lib/chat-stream";
import { markWorkspacePageListMutated } from "@/lib/workspace-page-list";
import { applyAnswerModel, reconcileTurnIds, upsertChatRowWithDone, type ChatStreamDone } from "@/lib/chat-turn-done";
import {
  characterOutcomeDurationMs, deriveRunningCharacterActivity, deriveTurnCharacterState,
  type CharacterActivityState, type CharacterState,
} from "@/lib/characters";
import { useDocumentHidden } from "@/lib/use-document-hidden";
import { useSwipeDismiss } from "@/lib/use-swipe-dismiss";
import { MAX_MESSAGE_NOTES, type AttachedPage, type Message, type UploadFile } from "@/types/chat";
import { useI18n } from "@/components/i18n-provider";
import { msg } from "@/lib/i18n/translate";
import { isChunkLoadFailedMessage, reloadPage } from "@/lib/chunk-load-error";
import { failureText } from "@/lib/failure-text";
import { relativeTime } from "@/lib/notes-home-text";
import { chatsTurns, notePanelTurns } from "@/lib/session-turns";
import { StorageLimitError, UsageLimitError } from "@/lib/usage-plans";
import { RejectedSendError, sendErrorFrom, shouldRestoreSend } from "@/lib/rejected-send";
import { ensureNativeAiConsent, nativeCanOpenPage, nativeCanShowSlidesWizard, nativeCanShowStorageLimit, nativeCanShowUsageLimit, postToNative } from "@/lib/native-bridge";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { ProposalHostContext, type ProposalHost } from "@/components/page-proposal";
import { PAGE_KIND_FEATURES, type PageKind } from "@/lib/page-kinds";
import { isSelectionId, MAX_SELECTION_IDS, type PageSelection } from "@/lib/page-ai/types";
import { loadAutoApply, saveAutoApply } from "@/lib/ai-auto-apply";
import { drawNoteDiagram } from "@/lib/draw-diagram-jobs";
import { openSlidesWizard } from "@/lib/slides-wizard-jobs";
import { AI_CREATION_INTENT_HANDLERS, LazyAttachPageDialog } from "@/lib/lazy-dialogs";
import { NOTE_CHAT_DELETED_EVENT, NOTE_CHAT_SAVED_EVENT } from "@/lib/page-assistant-events";
import { isTouchPrimaryDevice } from "@/lib/idle-preload";
import {
  fetchNoteChats,
  fetchSessionMessages,
  getCachedNoteChats,
  getCachedSessionMessages,
  getPageAssistantGeneration,
  subscribePageAssistantReset,
  invalidatePageAssistantCache,
  PAGE_ASSISTANT_HOVER_PREFETCH_DELAY_MS,
  prefetchSessionMessages,
  type NoteChat,
} from "@/lib/page-assistant-cache";
import { heldSendAction, type HeldSend } from "@/lib/page-assistant-target";

// 先読み（殻の page-assistant.tsx がエディターを開いて手が空いたとき、本体の先読みのあとに呼ぶ）。
export { prefetchPageAssistant } from "@/lib/page-assistant-cache";

export type QuickAction = { label: string; prompt: string };

// よく使う頼み事。押すとそのまま送る。
const QUICK_ACTIONS = [
  { label: msg("Improve writing"), prompt: "Improve the writing of this note: make it clearer and smoother, keep the meaning, the structure and the language." },
  { label: msg("Fix spelling & grammar"), prompt: "Fix spelling and grammar mistakes in this note. Do not change the wording otherwise." },
  { label: msg("Summarize"), prompt: "Add a short summary of this note at the very top, in the note's own language." },
  { label: msg("Make it shorter"), prompt: "Make this note shorter without losing the key points." },
  { label: msg("Continue writing"), prompt: "Continue writing this note from where it ends, in the same style and language." },
] as const;

// ノート内の選択テキストに対する定型操作。選択中の抜粋だけに絞って依頼する。
const SELECTION_ACTIONS = [
  { label: msg("Improve writing"), prompt: "Improve the writing of the quoted excerpt: make it clearer and smoother while keeping the meaning and language." },
  { label: msg("Fix spelling & grammar"), prompt: "Fix spelling and grammar mistakes in the quoted excerpt. Do not change the wording otherwise." },
  { label: msg("Make it shorter"), prompt: "Make the quoted excerpt shorter without losing the key points." },
  { label: msg("Explain"), prompt: "Explain the quoted excerpt clearly in the same language. Do not edit the note unless asked." },
  { label: msg("Translate"), prompt: "Translate the quoted excerpt naturally into English (or into the note's main language if it is already English). Do not edit the note unless asked." },
] as const;

// ホワイトボードの頼み事（#153：編集ツール対応。整理・整列は propose_whiteboard_edit で提案する）。
const WHITEBOARD_ACTIONS = [
  { label: msg("Summarize"), prompt: "Summarize this whiteboard in a few bullet points, in its own language. Do not change it." },
  { label: msg("Group & organize"), prompt: "Group and organize the elements on this whiteboard into clear clusters or frames using propose_whiteboard_edit, keeping all content in its own language." },
  { label: msg("Find gaps"), prompt: "Point out what is missing or unclear on this whiteboard, in its own language. Do not change it." },
  { label: msg("Suggest next steps"), prompt: "Suggest concrete next steps based on this whiteboard, in its own language. Do not change it." },
] as const;
const SLIDES_ACTIONS = [
  { label: msg("Restyle deck"), prompt: "Restyle this entire slide deck by choosing a better built-in theme, light or dark mode, and per-slide layouts using propose_slides_edit (restyle_deck). Do not change any slide text or speaker notes." },
  { label: msg("Summarize"), prompt: "Summarize this slide deck in a few bullet points, in its own language. Do not change it." },
  { label: msg("Suggest improvements"), prompt: "Suggest how to improve this slide deck (structure, clarity and wording), in its own language. Do not change it." },
] as const;
// ホワイトボード・スライドで選んだ要素・スライドについての頼み事（編集系アクションはそれぞれの propose_*_edit を使う）。
const WHITEBOARD_SELECTION_ACTIONS = [
  { label: msg("Summarize"), prompt: "Summarize the selected items in their own language. Do not change the page unless asked." },
  { label: msg("Explain"), prompt: "Explain the selected items clearly in their own language. Do not change the page unless asked." },
  { label: msg("Group & organize"), prompt: "Group and organize the selected items cleanly into a neat layout or named frame(s) using propose_whiteboard_edit, keeping their own language." },
  { label: msg("Find gaps"), prompt: "Point out what is missing or unclear in the selected items, in their own language. Do not change the page unless asked." },
  { label: msg("Suggest next steps"), prompt: "Suggest concrete next steps based on the selected items, in their own language. Do not change the page unless asked." },
] as const;
// 旧プロンプト（履歴の短いラベル復元用）。
const LEGACY_WHITEBOARD_PROMPTS: readonly QuickAction[] = [
  { label: msg("Group & organize"), prompt: "Suggest how to group and organize the selected items, in their own language. Do not change the page unless asked." },
];
const SLIDES_ELEMENT_SELECTION_ACTIONS = [
  { label: msg("Rewrite"), prompt: "Rewrite only the selected slide element(s) to be clearer and more engaging using propose_slides_edit (update_element), keeping the same language and leaving other elements untouched." },
  { label: msg("Make it shorter"), prompt: "Make only the selected slide element(s) shorter and punchier without losing the key points using propose_slides_edit (update_element), keeping the same language and leaving other elements untouched." },
  { label: msg("Expand"), prompt: "Expand only the selected slide element(s) with clearer detail and supporting points using propose_slides_edit (update_element), keeping the same language and leaving other elements untouched." },
  { label: msg("Change tone"), prompt: "Adjust the tone of only the selected slide element(s) to be more polished and clear for a presentation using propose_slides_edit (update_element), keeping the same language and leaving other elements untouched." },
] as const;
const SLIDES_SINGLE_SELECTION_ACTIONS = [
  { label: msg("Rewrite"), prompt: "Rewrite the selected slide to be clearer and more engaging using propose_slides_edit, keeping the same language." },
  { label: msg("Make it shorter"), prompt: "Make the selected slide shorter and punchier without losing the key points using propose_slides_edit, keeping the same language." },
  { label: msg("Expand"), prompt: "Expand the selected slide with clearer detail and supporting points using propose_slides_edit, keeping the same language." },
  { label: msg("Change tone"), prompt: "Adjust the tone of the selected slide to be more polished and clear for a presentation using propose_slides_edit, keeping the same language." },
  { label: msg("Write speaker notes"), prompt: "Write clear, natural speaker notes for the selected slide using propose_slides_edit, keeping the same language." },
  { label: msg("Split into two slides"), prompt: "Split the selected slide into two focused, well-balanced slides using propose_slides_edit (split_slide), keeping the same language." },
] as const;
const SLIDES_MULTI_SELECTION_ACTIONS = [
  { label: msg("Rewrite"), prompt: "Rewrite the selected slides to be clearer and more engaging using propose_slides_edit, keeping the same language." },
  { label: msg("Make it shorter"), prompt: "Make the selected slides shorter and punchier without losing the key points using propose_slides_edit, keeping the same language." },
  { label: msg("Expand"), prompt: "Expand the selected slides with clearer detail and supporting points using propose_slides_edit, keeping the same language." },
  { label: msg("Change tone"), prompt: "Adjust the tone of the selected slides to be more polished and clear for a presentation using propose_slides_edit, keeping the same language." },
  { label: msg("Write speaker notes"), prompt: "Write clear, natural speaker notes for the selected slides using propose_slides_edit, keeping the same language." },
  { label: msg("Merge slides"), prompt: "Merge the selected slides into one concise, well-structured slide using propose_slides_edit (merge_slides), keeping the same language." },
] as const;
const LEGACY_SLIDES_PROMPTS: readonly QuickAction[] = [
  { label: msg("Rewrite"), prompt: "Rewrite the selected slide or elements to be clearer and more engaging using propose_slides_edit, keeping the same language." },
  { label: msg("Make it shorter"), prompt: "Make the selected slide or elements shorter and punchier without losing the key points using propose_slides_edit, keeping the same language." },
  { label: msg("Expand"), prompt: "Expand the selected slide or elements with clearer detail and supporting points using propose_slides_edit, keeping the same language." },
  { label: msg("Change tone"), prompt: "Adjust the tone of the selected slide or elements to be more polished and clear for a presentation using propose_slides_edit, keeping the same language." },
  { label: msg("Write speaker notes"), prompt: "Write clear, natural speaker notes for the selected slide(s) using propose_slides_edit, keeping the same language." },
];
const SLIDES_SELECTION_ACTIONS = SLIDES_SINGLE_SELECTION_ACTIONS;

const ACTION_LABEL_BY_PROMPT = new Map<string, string>(
  [
    ...QUICK_ACTIONS,
    ...SELECTION_ACTIONS,
    ...WHITEBOARD_ACTIONS,
    ...SLIDES_ACTIONS,
    ...WHITEBOARD_SELECTION_ACTIONS,
    ...LEGACY_WHITEBOARD_PROMPTS,
    ...SLIDES_ELEMENT_SELECTION_ACTIONS,
    ...SLIDES_SINGLE_SELECTION_ACTIONS,
    ...SLIDES_MULTI_SELECTION_ACTIONS,
    ...LEGACY_SLIDES_PROMPTS,
  ].map((action) => [action.prompt, action.label]),
);

// 種類ごとの既定の頼み事（エディターが quickActions を渡せば、そちらを使う）。
const DEFAULT_ACTIONS: Record<PageKind, { quick: readonly QuickAction[]; selection: readonly QuickAction[] }> = {
  note: { quick: QUICK_ACTIONS, selection: SELECTION_ACTIONS },
  whiteboard: { quick: WHITEBOARD_ACTIONS, selection: WHITEBOARD_SELECTION_ACTIONS },
  slides: { quick: SLIDES_ACTIONS, selection: SLIDES_SELECTION_ACTIONS },
};

// 種類ごとの文言。
// パネルの見出し（丸いボタンの名前と同じ）は殻（page-assistant.tsx）が持ち、panelTitle で渡す。
const KIND_TEXT: Record<PageKind, { placeholder: string; history: string; readOnly: string }> = {
  note: { placeholder: msg("Ask AI to edit this note…"), history: msg("Chats in this note"), readOnly: "" },
  whiteboard: {
    placeholder: msg("Ask AI to edit this whiteboard…"), history: msg("Chats on this page"),
    readOnly: msg("Ask the AI about this whiteboard. It can read the text on it but can't change it yet."),
  },
  slides: {
    placeholder: msg("Ask AI to edit this slide deck…"), history: msg("Chats on this page"),
    readOnly: msg("Ask the AI about this slide deck. It can read the text on it but can't change it yet."),
  },
};

// 保存された会話を読み直すとき、定型ボタンで送った長い指示文は、送ったときと同じ短い名前に戻して見せる。
// 選んだ範囲に対するボタンは「引用 + 指示文」で保存されるので、引用は残して指示文だけ戻す。
// extra はエディターが渡した頼み事のボタン（既定の表に無いもの）。
export function restoreNoteChatMessages(messages: Message[], t: (key: string) => string, extra: readonly QuickAction[] = []): Message[] {
  const labels = extra.length ? new Map([...ACTION_LABEL_BY_PROMPT, ...extra.map((action) => [action.prompt, action.label] as const)]) : ACTION_LABEL_BY_PROMPT;
  return messages.map((message) => {
    if (message.role !== "USER") return message;
    const { quote, body } = splitQuotedMessage(message.content);
    const label = labels.get(body.trim());
    return label ? { ...message, content: composeQuotedMessage(quote, t(label)) } : message;
  });
}

// パネルの会話は 1 つずつなので、入れ物の会話のキーは固定でよい。
// A page may unmount while its request is still alive. Only share in-flight
// work within the same document and identity. Saved history remains authoritative.
function startPanelTurn(sessionId: string, assistantId: string, stream: ChatStreamContextValue, current: () => boolean) {
  let ready!: () => void;
  const prepared = new Promise<void>((resolve) => { ready = resolve; });
  let identify!: (id: string) => void;
  const identified = new Promise<string>((resolve) => { identify = resolve; });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  return { sessionId, assistantId, stream, current, prepared, ready, identified, identify, finished, finish, failed: false, rejectedText: "", previews: new Map<string, File>(), messages: [] as Message[] };
}
const panelTurns = new Map<string, ReturnType<typeof startPanelTurn>>();

const PANEL_STREAM_KEY = "panel";

export function hasAssistantMessageOutput(message: Message | undefined): boolean {
  return Boolean(
    message && (
      message.content.length > 0 ||
      message.proposals?.length ||
      message.activity?.some((step) => step.kind === "proposal" || step.kind === "create_proposal")
    ),
  );
}

// 今回の送信（activeTurnAssistantId）だけから出力有無を判定し、保存・アップロード待ち中に前回の回答で responding に誤遷移させない。
export function deriveNoteAssistantCharacterStates(input: {
  messages: readonly Message[];
  activeTurnAssistantId: string | null;
  // 生成中の回答が、入れ物（chat-stream-store.ts）の中で何か出し始めたか（messages にはまだ無い）。
  liveOutput?: boolean;
  runningActivity?: CharacterActivityState | null;
  busy: boolean;
  streaming: boolean;
  outcome: "completed" | "error" | null;
  isTyping: boolean;
  hidden: boolean;
}) {
  const currentTurnAssistant = input.activeTurnAssistantId
    ? input.messages.find((message) => message.id === input.activeTurnAssistantId)
    : undefined;
  const hasTurnOutput = Boolean(input.liveOutput) || hasAssistantMessageOutput(currentTurnAssistant);
  return {
    hasTurnOutput,
    noteCharacterState: deriveTurnCharacterState({
      isBusy: input.busy,
      activityState: input.runningActivity,
      hasOutput: hasTurnOutput,
      outcome: input.outcome,
      isTyping: input.isTyping,
      hidden: input.hidden,
    }),
    replyCharacterState: deriveTurnCharacterState({
      isBusy: input.streaming,
      activityState: input.runningActivity,
      hasOutput: hasTurnOutput,
      outcome: input.outcome,
      hidden: input.hidden,
    }),
  };
}

// /api/chat に送り、届いた本文の差分と途中経過を順に渡す（ほぼ 1 フレームに 1 回にまとめる）。セッション ID はレスポンスヘッダーから受け取る。
// done は回答を保存できたときの完了イベント（保存済みの ID・題名・更新日時）。
async function streamChat(
  body: FormData,
  onSession: (id: string) => void,
  onChunk: (chunk: string, activity: ActivityEvent[], elapsedMs: number) => void,
  options: { signal: AbortSignal; isCurrent: () => boolean },
): Promise<{ streamFailed: boolean; done: ChatStreamDone | null }> {
  const startedAt = Date.now();
  const canAutoApply = body.get("autoApply") === "1";
  try {
    const response = await identityFetch("/api/chat", { method: "POST", body, signal: options.signal });
    if (!options.isCurrent()) {
      void response.body?.cancel().catch(() => undefined);
      return { streamFailed: false, done: null };
    }
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw sendErrorFrom(response.status, data, msg("Failed to send the request."));
    }
    const id = response.headers.get("X-Session-Id");
    if (id && options.isCurrent()) onSession(id);

    return await readChatEventStream(response.body, (chunk, activity, receivedAt) => {
      if (!options.isCurrent()) return;
      onChunk(chunk, activity, receivedAt - startedAt);
    }, { isCurrent: options.isCurrent });
  } finally {
    if (canAutoApply && options.isCurrent()) markWorkspacePageListMutated();
  }
}

// ページ（ノート・ホワイトボード・スライド）の AI パネルの本体（AI 操控底座。docs/architecture/notes-flow.md）。
// 丸いボタン・開閉・端末の「戻る」・アプリへの開閉の知らせは殻（page-assistant.tsx の PageAssistant）が持ち、
// この本体は初めて開くとき（または先読み）に読み込む。一度載ったらこのページの間は載ったままで、閉じている間は何も描かない。
// 頼んだ内容は「編集案」として出る。ページは、編集案の Apply を押すまで変わらない（チャットと同じ仕組み）。「自動適用」を入れると、編集案はすぐ適用され、カードから元に戻せる。
// 入力欄はチャットと同じ機能を持つ：「＋」メニュー（ファイル・写真、ノートの添付）とモデル選択。画像の作成だけは置かない（ページの編集には使わない）。
// ホワイトボード・スライドのエディターは、選んだ要素・スライドを selection（文字と ID）で渡す。
export type PageAssistantPanelProps = {
  pageId: string;
  pageKind?: PageKind;
  pageTitle: string;
  pageLocked?: boolean;
  model: string;
  reasoning: string;
  // モデルと推論強度を変える（チャットの選択と共通）。渡されないとき（Android アプリの /note-embed）は選択欄を出さない。
  onModelChange?: (model: string) => void;
  onReasoningChange?: (reasoning: string) => void;
  // 頼む前に、入力中の内容を保存する（AI が最新の版を読めるように）。保存できなければ false。
  flush: () => Promise<boolean>;
  // Android アプリの /note-embed。アプリ内ではウェブの決済（Stripe）に誘導しない（Google Play のルール）。
  embedded?: boolean;
  // エディターで選んだ範囲（ノートの書式ツールバー「Ask AI」の文字、ホワイトボード・スライドの要素・スライド）。
  selection?: PageSelection | null;
  onClearSelection?: (sent?: PageSelection | null) => void;
  // 増えるたびに履歴の一覧を閉じて入力欄へフォーカスする（パネルを開くのは殻）。
  openSignal?: number;
  // 分割表示（チャットと並べて表示）のとき。何も描かない（状態はそのまま）。
  hidden?: boolean;
  // エディターごとの頼み事のボタン（省略すると種類ごとの既定）。
  quickActions?: readonly QuickAction[];
  selectionActions?: readonly QuickAction[];
  // 「＋」メニューからページの画像生成ダイアログを開く（編集できるときだけ渡す）。
  onGenerateImage?: () => void;
  // ここから下は殻が渡す分。
  open: boolean;
  onClose: () => void;
  phone: boolean;
  // PC でボタンを動かしたとき、そのそばに開く位置（動かしていなければ CSS の既定位置）。
  panelStyle: CSSProperties | undefined;
  // パネルの見出し（丸いボタンの名前と同じ）。
  panelTitle: string;
  // 丸いボタン（Chats から戻ってボタンが見えたとき、会話を合わせ直す）。分割表示から戻ると別の要素になるので、そのときの要素を渡す。
  fabElement: HTMLButtonElement | null;
  // 読み込み中の枠から差し替えたとき。出てくる動きを繰り返さない。
  skipEnterMotion?: boolean;
  // 選んだ範囲（整えた文字と、サーバーが受け付ける形の ID。ID は上限で断られた下書きから戻した分を含む）。丸いボタンのバッジと共通なので殻が計算する。
  selectionText: string;
  selectionIds: string[];
  hasSelection: boolean;
  setRestoredSelectionIds: (ids: string[]) => void;
  // 丸いボタンの AI キャラクターの様子を殻へ知らせる。
  onCharacterStateChange: (state: CharacterState) => void;
};

export function PageAssistantPanel({ pageId: noteId, pageKind = "note", pageTitle: noteTitle, pageLocked = false, model, reasoning, onModelChange, onReasoningChange, flush, embedded = false, selection = null, onClearSelection, openSignal = 0, hidden = false, quickActions, selectionActions, onGenerateImage,
  open, onClose, phone, panelStyle, panelTitle, fabElement, skipEnterMotion = false, selectionText, selectionIds, hasSelection, setRestoredSelectionIds, onCharacterStateChange }: PageAssistantPanelProps) {
  const { t, tag } = useI18n();
  // 提案カードに、このパネルのページを伝える（そのページへの「開く」は出さない）。
  // アプリ（/note-embed）の中のカードの「開く」は、アプリにページを開いてもらう。開けない古いアプリでは出さない（ブラウザに飛ばさない）。
  const proposalHost = useMemo<ProposalHost>(() => embedded
    ? (nativeCanOpenPage() ? { currentPageId: noteId, openPage: (id) => postToNative({ type: "openPage", id }) } : { currentPageId: noteId, noOpen: true })
    : { currentPageId: noteId }, [noteId, embedded]);
  const kindText = KIND_TEXT[pageKind];
  const actions = quickActions ?? DEFAULT_ACTIONS[pageKind].quick;
  const pickedActions = selectionActions ?? (
    pageKind === "slides"
      ? (selection?.kind === "elements"
        ? SLIDES_ELEMENT_SELECTION_ACTIONS
        : selection?.kind === "slides"
          ? SLIDES_MULTI_SELECTION_ACTIONS
          : SLIDES_SINGLE_SELECTION_ACTIONS)
      : DEFAULT_ACTIONS[pageKind].selection
  );
  // AI がこの種類のページを変えられるか（読むだけの種類やロック中のページには「自動適用」を出さない）。
  const editable = PAGE_KIND_FEATURES[pageKind].aiEdit;
  const canAutoApply = editable && !pageLocked;
  // 「自動適用」はこのブラウザに種類ごとに覚える。既定は「提案 → 確認」。
  const [autoApply, setAutoApply] = useState(false);
  useEffect(() => { queueMicrotask(() => setAutoApply(loadAutoApply(pageKind))); }, [pageKind]);
  const autoApplyOn = canAutoApply && autoApply;
  const [messages, setMessages] = useState<Message[]>([]);
  // 開けなかった会話から、開く前の会話へ戻すときに読む写し。
  const messagesRef = useRef<Message[]>(messages);
  useLayoutEffect(() => { messagesRef.current = messages; }, [messages]);
  // このノートで始めた会話の一覧（新しい順）と、いま開いている会話。会話はサーバーに保存され、Chats の一覧にも出る。
  const [chats, setChats] = useState<NoteChat[] | null>(null);
  // 送信の終わり（非同期の続き）から今の一覧を読むための写し。setChats と一緒に更新する。
  const chatsRef = useRef<NoteChat[] | null>(null);
  // 完了イベントで一覧を直した回数。直す前に読み始めた一覧が後から届いても、直した一覧を古いもので戻さない。
  const chatsPatchRef = useRef(0);
  const [chatId, setChatId] = useState("");
  const [historySignal, setHistorySignal] = useState<number | null>(null);
  const historyOpen = historySignal === openSignal;
  const setHistoryOpen = (show: boolean) => setHistorySignal(show ? openSignal : null);
  const [historyOpenedAt, setHistoryOpenedAt] = useState(0);
  const [loadingChat, setLoadingChat] = useState(false);
  // 送信の可否は ref で見る（読み込み開始の直後、描き直す前の送信も止める）。
  const loadingRef = useRef(false);
  const [chatsFailed, setChatsFailed] = useState(false);
  // 会話の読み込みの通し番号。読み込み中に別の会話や新しい会話へ移ったら、遅れて届いた結果は捨てる。
  const loadSeq = useRef(0);
  const restored = useRef(false);
  // 画面の会話（送り先、sessionId）をサーバーが確かめたか。控えから先に見せている間は false で、送信は預かる
  // （page-assistant-target.ts）。送るのは、確かめた会話か新しい会話だけ。
  const confirmedRef = useRef(true);
  // 描く側の同じ値。確かめるまでは常用ボタン（押した頼み事は入力欄に残らない）を、読み込み中と同じく止める。
  const [confirmedView, setConfirmedView] = useState(true);
  // 確かめ終わるまで預かっている送信（1 件だけ。押し直したら新しい方）。預かっている間は送信ボタンを止める。
  // 入力欄からの送信は、確かめたときの入力欄の中身を送る（待つ間に直した文はそのまま、消したら送らない）。
  const heldRef = useRef<HeldSend | null>(null);
  const [held, setHeld] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  const [input, setInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  // 保存待ちから返答の終わりまで true。チャットのボタンを無効にするのに使う。
  const [busy, setBusy] = useState(false);
  // 今回の送信に対応するアシスタント回答の ID（保存・アップロード待ちの間に前回の回答を出力済みと誤認しないため）。
  const [activeTurnAssistantId, setActiveTurnAssistantId] = useState<string | null>(null);
  const [error, setError] = useState("");
  // 選区画像のキャプチャに失敗して文字だけ送ったときなど、送信を止めない穏やかな知らせ。
  const [notice, setNotice] = useState("");
  const [inputFocused, setInputFocused] = useState(false);
  const [outcome, setOutcome] = useState<"completed" | "error" | null>(null);
  const outcomeTimer = useRef(0);
  const docHidden = useDocumentHidden();
  const flashOutcome = (kind: "completed" | "error" | null) => {
    window.clearTimeout(outcomeTimer.current);
    setOutcome(kind);
    if (kind) {
      outcomeTimer.current = window.setTimeout(() => setOutcome(null), characterOutcomeDurationMs(kind));
    }
  };
  useEffect(() => () => window.clearTimeout(outcomeTimer.current), []);
  const [guestLimit, setGuestLimit] = useState(false);
  const [upgradeLimit, setUpgradeLimit] = useState(false);
  // 添付の容量が足りずに断られたとき。アプリに埋め込んだ画面では、案内を出せるアプリならアプリの画面に任せる。
  const [storageLimit, setStorageLimit] = useState<StorageLimitError | null>(null);
  // 次の発言に添付するファイルとノート。送信が受け付けられたら空にする。
  const { files, setFiles, filesRef, pendingPastesRef, uploads, uploadsPending, storageLimitHandlerRef } = useChatAttachmentsState();
  useEffect(() => { filesRef.current = files; }, [files, filesRef]);
  const [attachedPages, setAttachedPages] = useState<AttachedPage[]>([]);
  const [pageDialogOpen, setPageDialogOpen] = useState(false);
  // 送信のときに選区画像を撮って上げている間（ふつうの添付は選んだ時点で上げ始め、タイルに進み具合が出る）。
  const [uploadProgress, setUploadProgress] = useState<{ key: string; vars?: Record<string, string | number> } | null>(null);
  const { getModelOption } = useModels();
  const modelOption = getModelOption(model);
  const uploadOptions = { supportsImages: modelOption.supportsImageInput, claudeImages: modelOption.provider === "anthropic" };
  // モデルを変えたあとに、添付済みのファイルが使えなくなったときの知らせ。
  const uploadError = getUploadValidationError(files.map(({ file }) => file), uploadOptions, t);
  // 添付は選んだ・貼った時点で裏で上げる（eager-uploads.ts、チャットの入力欄と同じ）。送信は上がった凭证を渡すだけ。
  const uploadStates = useSyncExternalStore(uploads.subscribe, uploads.getSnapshot, EagerUploads.emptySnapshot);
  const uploadsSupportImages = modelOption.supportsImageInput;
  const uploadEligible = useCallback(
    (file: File) => !getUploadValidationError([file], { supportsImages: uploadsSupportImages, claudeImages: false }),
    [uploadsSupportImages],
  );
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
  // 外れた添付は片付け、まだ上げていない添付は上げる（読めないモデルのときに付けた画像は、読めるモデルに戻したら上げる）。
  useEffect(() => {
    uploads.sync(files, uploadEligible);
  }, [uploads, files, uploadEligible]);
  // 作ったプレビュー用の URL（発言の中のサムネイルもこの URL を使う）。外したファイルの分はその場で、残りはノートを離れるときに解放する。
  // File そのものは持たない（外したファイルの中身をメモリに残さない）。
  const previewUrlsRef = useRef(new Set<string>());
  useEffect(() => {
    const urls = previewUrlsRef.current;
    return () => { for (const url of urls) URL.revokeObjectURL(url); };
  }, []);
  // A rejected question stays recoverable until it is sent or erased.
  const guestLimitHitRef = useRef(false);
  const inputValueRef = useRef("");
  const restoredPrefix = useRef("");
  const keepTextOnly = useRef(false);
  // 選んだ範囲はこの画面の状態で、再読み込みやノートの切り替えで消える。預けるときは引用として本文に入れ、
  // 戻したあと「これを書き直して」がノート全体に向かないようにする。文字のない図形・矢印向けに選区 ID も一緒に預ける。
  const selectionRef = useRef(selectionText);
  const selectionIdsRef = useRef(selectionIds);
  useLayoutEffect(() => {
    inputValueRef.current = input;
    selectionRef.current = selectionText;
    selectionIdsRef.current = selectionIds;
  }, [input, selectionText, selectionIds]);
  const draftToKeep = (text: string) => (text.trim() ? composeQuotedMessage(keepTextOnly.current ? null : selectionRef.current, text) : "");
  const draftPrefix = (selection = selectionRef.current, value = inputValueRef.current) => {
    if (keepTextOnly.current) return "";
    const quote = composeQuotedMessage(selection, "");
    const previous = value.startsWith(restoredPrefix.current) ? restoredPrefix.current : "";
    return (quote ? quote + "\n\n" : "") + previous;
  };
  const draftSelection = () => keepTextOnly.current ? [] : selectionIdsRef.current;
  const saveQuestion = () => {
    const text = draftToKeep(inputValueRef.current);
    guestLimitHitRef.current = Boolean(text.trim());
    savePendingDraft(`note:${noteId}`, text, { persistent: embedded, selectionIds: draftSelection(), quotePrefix: draftPrefix() });
  };
  const editQuestion = (text: string) => {
    if (!text.startsWith(restoredPrefix.current)) restoredPrefix.current = "";
    if (!text.trim() && guestLimitHitRef.current) {
      guestLimitHitRef.current = false;
      keepTextOnly.current = false;
      savePendingDraft(`note:${noteId}`, "", { persistent: embedded });
    }
    setInput(text);
    if (outcome === "error") flashOutcome(null);
  };
  const composerMountedRef = useKeepDraftOnLeave(
    `note:${noteId}`,
    () => (guestLimitHitRef.current ? draftToKeep(inputValueRef.current) : null),
    { persistent: embedded, getSelectionIds: draftSelection, getQuotePrefix: draftPrefix },
  );
  // 上限の案内は一度に 1 つだけ出す（Android / iOS と同じく、新しく断られた理由に置き換える）。
  const showLimitPrompt = (next: { guest?: boolean; upgrade?: boolean; storage?: StorageLimitError }) => {
    setGuestLimit(next.guest ?? false);
    setUpgradeLimit(next.upgrade ?? false);
    setStorageLimit(next.storage ?? null);
  };
  // inline: 発言の吹き出しに理由が出ない断り（添付のアップロード）。アプリが案内を出すときも、パネルの中に理由を残す
  // （案内はパネルの外、エディターの上に出る）。送信が断られたときは吹き出しに理由が出るので、重ねて出さない。
  const showStorageLimit = (error: StorageLimitError, { inline = false } = {}) => {
    if (error.tier !== "pro") guestLimitHitRef.current = true;
    if (embedded && error.tier !== "pro" && inputValueRef.current.trim()) {
      saveQuestion();
    }
    if (embedded && composerMountedRef.current && nativeCanShowStorageLimit() && postToNative({ type: "storageLimit", tier: error.tier, used: error.used, limit: error.limit })) {
      showLimitPrompt({});
      if (inline) setError(error.message);
      return;
    }
    showLimitPrompt({ storage: error });
  };
  // 上げる途中で容量が足りないと分かったら、送ったときと同じ案内を出す（タイルは失敗の表示になる）。
  useEffect(() => {
    storageLimitHandlerRef.current = (error) => {
      if (!embedded && !isIdentityCurrent(getIdentityRevision())) return;
      showStorageLimit(error, { inline: true });
    };
  });
  const showUsageLimit = (limitError: UsageLimitError) => {
    if (limitError.tier !== "pro") guestLimitHitRef.current = true;
    if (embedded) {
      if (composerMountedRef.current && nativeCanShowUsageLimit()) {
        postToNative({ type: "usageLimit", tier: limitError.tier, kind: limitError.kind, pageId: noteId });
      }
      // WebView 内ではウェブのログイン・Stripe 画面を開かず、新アプリはネイティブ案内、旧アプリは吹き出しの理由だけを出す。
      showLimitPrompt({});
      return;
    }
    if (limitError.tier === "guest") showLimitPrompt({ guest: true });
    else if (limitError.tier === "member") showLimitPrompt({ upgrade: true });
    else showLimitPrompt({});
  };
  // コードのダウンロードに失敗して再読み込みを勧めたあとは、その再読み込みの間だけ本文を預ける（添付は預からない）。
  // アプリの WebView では上の預かりと同じく localStorage に置く。
  useKeepDraftOnReload(`note:${noteId}`, () => draftToKeep(inputValueRef.current), { persistent: embedded });
  // アプリの WebView はログイン成功時に破棄・再作成される（pagehide が走らないこともある）ため、
  // 上限到達後は下書きと選区 ID の変化をその都度 localStorage に反映しておく。
  const selectionIdsKey = selectionIds.join(",");
  // A cancelled redirect can leave this panel alive. A new selection on the
  // same page belongs to the next question, not the identity that was reset.
  useLayoutEffect(() => { keepTextOnly.current = false; }, [selectionText, selectionIdsKey]);
  const syncPendingQuestion = useEffectEvent(saveQuestion);
  useEffect(() => {
    if (embedded && guestLimitHitRef.current) syncPendingQuestion();
  }, [embedded, noteId, input, selectionIdsKey]);
  const lastOpenSignalRef = useRef(openSignal);
  const [seconds, setSeconds] = useState(0);
  const sessionId = useRef("");
  const identityAbortRef = useRef(new AbortController());
  const resetGenerationRef = useRef(0);
  const activeTurnsRef = useRef(new Set<string>());
  // 保存の完了待ちも含めて、送信中は次の送信を受け付けない（連打で会話が 2 つできないように）。
  const sending = useRef(false);
  // 一番下まで読んでいる間だけ、新しい文字に合わせて下へ追従する（上へ戻って読めるように）。
  const stick = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // 生成中の回答の届いた分（chat-stream-store.ts）。届くたびにパネル全体を描き直さないよう、state の外に置く。
  // 描き直すのは生成中の 1 件の発言だけ。終わったら発言の一覧へ移す（commitLiveReply）。
  const onLiveRender = useCallback(() => {
    const list = listRef.current;
    if (list && stick.current) list.scrollTop = list.scrollHeight;
  }, []);
  const [chatStream, setChatStream] = useState<ChatStreamContextValue>(() => ({
    store: createChatStreamStore(),
    onLiveRender,
  }));
  // 生成中の回答が何か出し始めたか。届くたびではなく、出し始めたときに 1 回だけ描き直す（AI キャラクターの「考え中」→「返答中」）。
  const liveReplyId = streaming ? activeTurnAssistantId : null;
  const subscribeLiveOutput = useCallback(
    (listener: () => void) => (liveReplyId ? chatStream.store.subscribe(liveReplyId, listener) : () => {}),
    [chatStream, liveReplyId],
  );
  const runningActivity = useSyncExternalStore(
    subscribeLiveOutput,
    () => liveReplyId ? deriveRunningCharacterActivity(chatStream.store.find(liveReplyId)?.activity) : null,
    () => null,
  );
  const liveReplyStarted = useSyncExternalStore(
    subscribeLiveOutput,
    () => (liveReplyId ? liveReplyHasOutput(chatStream.store.find(liveReplyId)) : false),
    () => false,
  );
  // 回答の本文が届き始めたか。届いた後は待機の秒数を出さない（考えていた時間を出す）ので、秒数の更新を止める。
  const liveReplyWriting = useSyncExternalStore(
    subscribeLiveOutput,
    () => (liveReplyId ? Boolean(chatStream.store.find(liveReplyId)?.content) : false),
    () => false,
  );
  // スマホでは、持ち手を下へ引いて閉じられる。
  const { attach, bind } = useSwipeDismiss<HTMLDivElement>({ axis: "y", direction: 1, onDismiss: onClose });

  // 「Ask AI」で範囲が渡されたら（パネルを開くのは殻）、履歴の一覧を閉じて入力欄へ。
  // この本体が初めて載るのと同じときは、下の「新しく開いたとき」のフォーカスが同じことをする。
  useEffect(() => {
    if (openSignal !== lastOpenSignalRef.current) {
      lastOpenSignalRef.current = openSignal;
      if (openSignal > 0 && !hidden) {
        if (!phone) queueMicrotask(() => inputRef.current?.focus());
      }
    }
  }, [openSignal, hidden, phone]);

  // パネルを新しく開いたときだけ入力欄へフォーカスする。すでに開いた状態でキャンバス上の選択が変わったときはフォーカスを奪わない（Delete キーなどの操作を妨げないため）。
  useEffect(() => {
    if (open && !phone) inputRef.current?.focus();
  }, [open, phone]);

  // 履歴を先に開いたあと、本文や代替表示が届いて高さが変わっても、読み返し中は動かさない。
  const markdownStatus = useAssistantMarkdownStatus(false);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list && stick.current) list.scrollTop = list.scrollHeight;
  }, [messages, open, historyOpen, markdownStatus]);

  // 回答の高さが後から変わったとき（数式の表示が読み込まれて描き直されたとき）も、最下部を見ているなら付いていく。
  useEffect(() => {
    const onResized = () => {
      const list = listRef.current;
      if (list && stick.current) list.scrollTop = list.scrollHeight;
    };
    window.addEventListener(ANSWER_RESIZED_EVENT, onResized);
    return () => window.removeEventListener(ANSWER_RESIZED_EVENT, onResized);
  }, []);

  function onListScroll(event: UIEvent<HTMLDivElement>) {
    const list = event.currentTarget;
    stick.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48;
  }

  // 待っている間の秒数表示。
  useEffect(() => {
    // 上限の案内からログインして戻ってきたら、このノートで送れなかった本文を入力欄へ戻す。
    // 分割表示で隠れている間は取り出さない（見えない入力欄に入れると、預けた本文が失われる）。
    if (hidden) return;
    const pending = takePendingDraft(`note:${noteId}`, (prefix) => {
      if (!inputValueRef.current) restoredPrefix.current = prefix;
    });
    const pendingSelectionIds = takePendingDraftSelection(`note:${noteId}`).filter(isSelectionId).slice(0, MAX_SELECTION_IDS);
    // コードのダウンロードに失敗して勧めた再読み込みのあとなら、そのとき入力欄にあった本文を戻す（同じ URL の再読み込みだけ）。
    const reloaded = takeReloadDraft(`note:${noteId}`);
    const restored = pending || reloaded;
    if (!restored) {
      queueMicrotask(() => setRestoredSelectionIds([]));
      return;
    }
    // ログインの往復で戻した本文は、送るか消すまで次に離れるときも預け続ける（再読み込みで戻した本文は預け続けない）。
    if (pending) guestLimitHitRef.current = true;
    // 預けた本文に引用として入っている範囲が画面にも残っていたら（パネルを閉じて開き直したとき）、二重に送らないよう画面の方を外す。
    const kept = selectionRef.current?.trim();
    if (kept && restored.startsWith(composeQuotedMessage(kept, ""))) onClearSelection?.();
    queueMicrotask(() => {
      setInput((current) => current || restored);
      setRestoredSelectionIds(pending ? pendingSelectionIds : []);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- ノートが変わったとき（と、隠れていたパネルが出たとき）に 1 回だけ取り出す。
  }, [noteId, hidden]);

  useEffect(() => {
    if (!streaming || liveReplyWriting) return;
    const started = Date.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 500);
    return () => window.clearInterval(timer);
  }, [streaming, liveReplyWriting]);

  async function loadChats() {
    const patchMark = chatsPatchRef.current;
    const generation = getPageAssistantGeneration();
    const identityRev = getIdentityRevision();
    const resetGen = resetGenerationRef.current;
    const result = await fetchNoteChats(noteId);
    if (generation !== getPageAssistantGeneration() || resetGen !== resetGenerationRef.current || (!embedded && !isIdentityCurrent(identityRev))) return null;
    if (chatsPatchRef.current !== patchMark && chatsRef.current) return chatsRef.current;
    if (result.status !== "ok") { setChatsFailed(true); return null; }
    const list = result.chats;
    chatsRef.current = list;
    setChats(list);
    setChatsFailed(false);
    return list;
  }

  // サーバーの発言を画面の形にする（定型ボタンの長い指示文を短い名前に戻す）。
  function restoreRaw(raw: Message[]) {
    return restoreNoteChatMessages(raw, t, [...actions, ...pickedActions]);
  }

  // 保存された会話の発言。消えた会話（404）は一時的な失敗（null）と区別する。
  async function fetchChat(id: string) {
    const result = await fetchSessionMessages(id);
    if (result.status === "missing") return "missing" as const;
    return result.status === "ok" ? restoreRaw(result.messages) : null;
  }

  function setLoading(value: boolean) {
    loadingRef.current = value;
    setLoadingChat(value);
  }

  // 預かった送信を、今の画面の会話と照らして送る・捨てる（page-assistant-target.ts）。
  // 送るときは最新の send を使う（選んだ範囲・添付・モデルは今の画面のもの）。パネルが外れていたら送らない。
  const sendRef = useRef<(text: string, display?: string) => Promise<void>>(async () => {});
  function settleHeld() {
    const pending = heldRef.current;
    if (!pending) return;
    const action = heldSendAction(pending, { target: sessionId.current, confirmed: confirmedRef.current });
    if (action === "wait") return;
    heldRef.current = null;
    setHeld(false);
    if (action !== "send" || !composerMountedRef.current) return;
    if (pending.display !== undefined) void sendRef.current(pending.text, pending.display);
    else if (inputValueRef.current.trim()) void sendRef.current(inputValueRef.current);
  }

  function dropHeld() {
    heldRef.current = null;
    setHeld(false);
  }

  // 画面の会話（送り先）を替える。送り先が替わったら、預かった送信は送らない（本文は入力欄に残る）。
  // confirmed: サーバーが確かめた会話（または新しい会話）か。控えから先に見せるときは false。
  function showChat(id: string, next: Message[], confirmed: boolean) {
    sessionId.current = id;
    setChatId(id);
    setActiveTurnAssistantId(null);
    stick.current = true;
    messagesRef.current = next;
    setMessages(next);
    confirmedRef.current = confirmed;
    setConfirmedView(confirmed);
    settleHeld();
  }

  // 見せている会話を、サーバーが確かめた発言に置き換える（送り先は同じ。読み返している位置は動かさない）。
  function confirmChat(next: Message[]) {
    messagesRef.current = next;
    setMessages(next);
    confirmedRef.current = true;
    setConfirmedView(true);
    settleHeld();
  }

  // 会話を持たない新しい状態にする（これまでの会話は保存されたまま）。預かった送信は送らない（「新しいチャット」を押しただけで送らない）。
  function resetChat() {
    loadSeq.current += 1;
    setLoading(false);
    setNotice("");
    dropHeld();
    showChat("", [], true);
  }

  // 保存された会話を開く。送信中は切り替えない（届いている回答の行き先が変わらないように）。
  // 控え（先読みや前に開いたときの分）があれば先に見せ、サーバーが確かめるまで送信は預かる。
  // 開けなかったら（消えた・通信の失敗）、開く前の会話に戻す（今までどおり、その会話には送らない）。
  async function openChat(id: string) {
    if (sending.current) return;
    const seq = ++loadSeq.current;
    setError("");
    setNotice("");
    const cached = getCachedSessionMessages(id);
    const before = { id: sessionId.current, messages: messagesRef.current, confirmed: confirmedRef.current };
    if (cached) {
      setLoading(false);
      showChat(id, restoreRaw(cached), false);
      setHistoryOpen(false);
    } else {
      setLoading(true);
    }
    const loaded = await fetchChat(id);
    if (seq !== loadSeq.current || sending.current) return;
    setLoading(false);
    if (!loaded || loaded === "missing") {
      setError(msg("Failed to load conversation."));
      if (loaded === "missing") void loadChats();
      // 預かった送信は送らない（開けなかった会話にも、確かめられなかった開く前の会話にも）。
      dropHeld();
      // 開く前の会話がまだ確かめられていなければ（最初に開いたときの確認を、これを開いて止めた）、新しい会話にする。
      // 確かめ済みなら、控えから見せていた会話を取り消して開く前の会話に戻す（控えが無ければ画面はそのまま）。
      if (!before.confirmed) showChat("", [], true);
      else if (cached) showChat(before.id, before.messages, true);
      return;
    }
    if (cached) confirmChat(loaded);
    else showChat(id, loaded, true);
    setHistoryOpen(false);
  }

  // 新しい会話を始める。これまでの会話は保存されたまま、履歴から開き直せる。
  function newChat() {
    if (sending.current) return;
    resetChat();
    setError("");
    setHistoryOpen(false);
    setRestoredSelectionIds([]);
    onClearSelection?.();
    if (!phone) inputRef.current?.focus();
  }

  // 開いている会話を、サーバーの今の状態に合わせ直す。このパネルは Chats を見ている間も残るので、
  // その間に Chats で続けた・編集した・消した会話を、古いまま見せたり続けたりしないようにする。
  // 送り先は替えない（消えていたら新しい会話にするだけ）。確かめている途中（控えから見せている間）は、そちらが新しい内容を出す。
  async function syncChat() {
    if (!restored.current || sending.current || loadingRef.current || !confirmedRef.current) return;
    const listRequest = loadChats();
    const id = sessionId.current;
    if (!id) return;
    const seq = ++loadSeq.current;
    confirmedRef.current = false;
    setConfirmedView(false);
    const loaded = await fetchChat(id);
    if (seq !== loadSeq.current || sending.current || sessionId.current !== id) return;
    if (loaded === "missing") { resetChat(); return; }
    // 発言が先に届いても、一覧から消えていれば既に削除済み。両方が揃うまで送信は預かる。
    if (loaded) { messagesRef.current = loaded; setMessages(loaded); }
    const list = await listRequest;
    if (seq !== loadSeq.current || sending.current || sessionId.current !== id) return;
    if (list && !list.some((chat) => chat.id === id)) { resetChat(); return; }
    if (!list || !loaded) {
      dropHeld();
      setError(msg("Failed to load conversation."));
      // 通信に失敗した場合、前に確認済みの会話は残す。送信にはもう一度操作が必要。
      confirmedRef.current = true;
      setConfirmedView(true);
      return;
    }
    confirmChat(loaded);
  }
  const syncChatRef = useRef(syncChat);
  useEffect(() => { syncChatRef.current = syncChat; });

  // 初めてパネルを開いたとき、このノートの直近の会話を続きから出す（前はページを開き直すたびに消えていた）。
  // 控え（先読み・前に開いた分）があれば、その一覧と直近の会話をすぐ見せ、裏で一覧と発言を取り直す。
  // 送信は、サーバーの一覧の直近の会話（無ければ新しい会話）を確かめ終わるまで預かる。控えの直近と違えば、送る前に画面をそちらへ替える。
  // 一覧が届いて直近の会話を開き終えるまでは送らせない（届く前に送ると、続きではなく別の新しい会話になる）。
  // その間に「新しいチャット」や履歴から選んだら（loadSeq が進む）、そちらを優先して自動では開かない。
  async function firstOpen() {
    const seq = ++loadSeq.current;
    const running = panelTurns.get(noteId);
    if (running?.current()) {
      sending.current = true;
      setBusy(true);
      if (!running.messages.length) {
        setLoading(true);
        await running.prepared;
        if (seq !== loadSeq.current || !composerMountedRef.current || !running.current()) return;
      }
      setLoading(false);
      // The previous panel revoked its own object URLs on unmount.
      const previews = new Map<string, string>();
      for (const [id, file] of running.previews) {
        const url = URL.createObjectURL(file);
        previewUrlsRef.current.add(url);
        previews.set(id, url);
      }
      const reconnectedMessages = () => running.messages.map(message => message.attachments?.length ? {
        ...message, attachments: message.attachments.map(file => file.previewUrl ? { ...file, previewUrl: previews.get(file.id) } : file),
      } : message);
      showChat(running.sessionId, reconnectedMessages(), false);
      setChatStream({ store: running.stream.store, onLiveRender });
      setActiveTurnAssistantId(running.assistantId);
      setStreaming(true);
      void loadChats();
      if (!running.sessionId) void running.identified.then((id) => {
        if (!id || !running.current() || !composerMountedRef.current || seq !== loadSeq.current || !sending.current) return;
        sessionId.current = id;
        setChatId(id);
        void loadChats();
      });
      await running.finished;
      if (!composerMountedRef.current || !running.current()) return;
      sending.current = false;
      setStreaming(false);
      setBusy(false);
      setActiveTurnAssistantId(null);
      setChatStream({ store: createChatStreamStore(), onLiveRender });
      if (running.rejectedText) {
        const text = takePendingDraft(`note:${noteId}`, prefix => { restoredPrefix.current = prefix; }) || running.rejectedText;
        const ids = takePendingDraftSelection(`note:${noteId}`).filter(isSelectionId).slice(0, MAX_SELECTION_IDS);
        guestLimitHitRef.current = true;
        setRestoredSelectionIds(ids);
        if (selectionRef.current && text.startsWith(composeQuotedMessage(selectionRef.current, ""))) onClearSelection?.();
        setInput(current => current.trim() ? [text, current].join("\n\n") : text);
      }
      if (running.failed) setError(msg("Failed to send the request."));
      if (seq !== loadSeq.current) return;
      if (!running.sessionId) {
        showChat("", [], true);
        return;
      }
      if (running.messages.length) {
        showChat(running.sessionId, reconnectedMessages(), true);
        await syncChat();
        return;
      }
    }
    const cachedChats = getCachedNoteChats(noteId);
    const cachedLatest = cachedChats?.[0]?.id ?? "";
    const cachedRaw = cachedLatest ? getCachedSessionMessages(cachedLatest) : null;
    // 直近の会話の発言は、一覧と並べて取りに行く（一覧の直近が同じなら、その応答で確かめる）。
    const latestRequest = cachedLatest ? fetchChat(cachedLatest) : null;
    const shownFromCache = cachedChats !== null && (!cachedLatest || cachedRaw !== null);
    if (cachedChats) {
      chatsRef.current = cachedChats;
      setChats(cachedChats);
    }
    if (shownFromCache) {
      setLoading(false);
      showChat(cachedLatest, cachedRaw ? restoreRaw(cachedRaw) : [], false);
    } else {
      setLoading(true);
    }
    const list = await loadChats();
    if (seq !== loadSeq.current) return;
    if (!list) {
      // 一覧を読めなかった：控えは捨てて、今までの「読めなかった」状態にする（預かった送信は送らない。本文は入力欄に残る）。
      // 控えから会話を見せていたら、それが消える理由を知らせる。
      if (cachedChats) {
        chatsRef.current = null;
        setChats(null);
      }
      dropHeld();
      setLoading(false);
      if (shownFromCache) {
        showChat("", [], true);
        if (cachedLatest) setError(msg("Failed to load conversation."));
      }
      return;
    }
    const latest = list[0]?.id ?? "";
    if (!latest) {
      setLoading(false);
      showChat("", [], true);
      return;
    }
    if (sending.current) { setLoading(false); return; }
    const request = latest === cachedLatest && latestRequest ? latestRequest : fetchChat(latest);
    // 見せていた会話が直近ではなかった：送る前に、直近の会話（控えがあればその発言、無ければ読み込み中）へ替える。
    if (latest !== sessionId.current || !shownFromCache) {
      const raw = latest === cachedLatest ? cachedRaw : getCachedSessionMessages(latest);
      if (raw) {
        setLoading(false);
        showChat(latest, restoreRaw(raw), false);
      } else {
        setLoading(true);
        showChat("", [], false);
      }
      setHistoryOpen(false);
    }
    const loaded = await request;
    if (seq !== loadSeq.current || sending.current) return;
    setLoading(false);
    if (!loaded || loaded === "missing") {
      // 直近の会話を読めなかった：今までどおり、会話を持たない状態で知らせる（預かった送信は送らない）。
      dropHeld();
      showChat("", [], true);
      setError(msg("Failed to load conversation."));
      if (loaded === "missing") void loadChats();
      return;
    }
    if (sessionId.current === latest) confirmChat(loaded);
    else showChat(latest, loaded, true);
  }
  const firstOpenRef = useRef(firstOpen);
  useEffect(() => { firstOpenRef.current = firstOpen; });

  useEffect(() => {
    if (!open) return;
    if (restored.current) { void syncChatRef.current(); return; }
    restored.current = true;
    void firstOpenRef.current();
    // 開いたときだけ読む。
  }, [open]);

  // Chats から戻ってきてノートがまた表示されたとき（丸いボタンが見えるようになったとき）も合わせ直す。
  // 分割表示から戻ると丸いボタンは別の要素になるので、そのときの要素を見張る。前の要素で一度見えていれば、
  // 新しい要素が見えたときも「戻ってきた」として合わせ直す。
  const fabSeenRef = useRef(false);
  useEffect(() => {
    if (!fabElement || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.some((entry) => entry.isIntersecting);
      if (visible && fabSeenRef.current) void syncChatRef.current();
      if (visible) fabSeenRef.current = true;
    });
    observer.observe(fabElement);
    return () => observer.disconnect();
  }, [fabElement]);

  // PC の履歴一覧で会話にポインターを乗せた（少し待って）・キーボードで選んだとき、その会話の発言を先読みする。
  // タッチ主体の端末とアプリの中では先読みしない（押せばすぐ開く）。今の会話・送信中は読まない。
  const historyWarmTimer = useRef(0);
  useEffect(() => () => window.clearTimeout(historyWarmTimer.current), []);

  const resetForIdentityChange = () => {
    window.clearTimeout(historyWarmTimer.current);
    resetGenerationRef.current += 1;
    identityAbortRef.current.abort();
    identityAbortRef.current = new AbortController();
    for (const id of activeTurnsRef.current) notePanelTurns.delete(id);
    activeTurnsRef.current.clear();
    // 前の身元の添付ファイル・貼り付け待ち・アップロードをすべて破棄し、新しい身元へ再アップロードしない。
    pendingPastesRef.current.clear();
    const oldFiles = filesRef.current;
    for (const { previewUrl } of oldFiles) if (previewUrl) previewUrlsRef.current.delete(previewUrl);
    revokeUploadPreviews(oldFiles);
    filesRef.current = [];
    setFiles([]);
    uploads.dispose();
    uploads.activate();
    setAttachedPages([]);
    setPageDialogOpen(false);
    // The workspace may unmount immediately after this reset. Keep only the
    // author's rejected text, scoped to the old page, without a selection.
    if (guestLimitHitRef.current) {
      const prefix = restoredPrefix.current;
      if (prefix && inputValueRef.current.startsWith(prefix)) {
        inputValueRef.current = inputValueRef.current.slice(prefix.length);
        setInput(inputValueRef.current);
      }
      restoredPrefix.current = "";
      keepTextOnly.current = true;
      saveQuestion();
    }
    showLimitPrompt({});
    setUploadProgress(null);
    setNotice("");
    flashOutcome(null);
    setRestoredSelectionIds([]);
    onClearSelection?.();
    sending.current = false;
    setStreaming(false);
    setBusy(false);
    setActiveTurnAssistantId(null);
    setChatStream({ store: createChatStreamStore(), onLiveRender });
    chatsRef.current = null;
    setChats(null);
    setChatsFailed(false);
    setHistoryOpen(false);
    setError("");
    resetChat();
    restored.current = false;
    if (!open) return;
    setLoading(true);
    const seq = loadSeq.current;
    queueMicrotask(() => {
      if (!composerMountedRef.current || loadSeq.current !== seq) return;
      restored.current = true;
      void firstOpenRef.current();
    });
  };
  const resetForIdentityChangeRef = useRef(resetForIdentityChange);
  useEffect(() => { resetForIdentityChangeRef.current = resetForIdentityChange; });

  // 控えを捨てるだけでは、開いたままのパネルに前の利用者の会話・添付・進行中送信・送信予約が残る。
  // 新しい会話どうしはどちらも ID が空なので、送り先の一致だけでは区別できない。
  useEffect(() => {
    const onIdentityReset = () => resetForIdentityChangeRef.current();
    const unsubscribeReset = subscribePageAssistantReset(onIdentityReset);
    const unsubscribeCrossTab = embedded ? () => {} : subscribeCrossTabIdentityChange(onIdentityReset);
    function onDeleted(event: Event) {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id;
      if (!id) return;
      if (chatsRef.current?.some((chat) => chat.id === id)) {
        chatsRef.current = chatsRef.current.filter((chat) => chat.id !== id);
        setChats(chatsRef.current);
      }
      if (sessionId.current === id) resetChat();
    }
    window.addEventListener(NOTE_CHAT_DELETED_EVENT, onDeleted);
    return () => {
      unsubscribeReset();
      unsubscribeCrossTab();
      window.removeEventListener(NOTE_CHAT_DELETED_EVENT, onDeleted);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- resetChat は ref と状態の setter だけを使う。
  }, [embedded]);
  function warmHistoryChat(id: string, delay: number) {
    window.clearTimeout(historyWarmTimer.current);
    if (embedded || isTouchPrimaryDevice() || sending.current || id === sessionId.current) return;
    if (delay <= 0) prefetchSessionMessages(id);
    else historyWarmTimer.current = window.setTimeout(() => prefetchSessionMessages(id), delay);
  }

  function addFiles(incoming: File[]): UploadFile[] {
    if (busy || !incoming.length || (!embedded && !isIdentityCurrent(getIdentityRevision()))) return [];
    const current = filesRef.current.map(({ file }) => file);
    const problem = getUploadSelectionError(current, incoming, uploadOptions, t);
    setError(problem);
    if (problem) return [];
    // 検証を通ってからプレビュー用の URL を作る。
    const added = incoming.map(createUploadFile);
    for (const { previewUrl } of added) if (previewUrl) previewUrlsRef.current.add(previewUrl);
    const next = [...filesRef.current, ...added];
    filesRef.current = next;
    setFiles(next);
    // 送信を待たずに、その場で上げ始める。
    for (const item of added) uploads.start(item.id, item.file);
    return added;
  }
  const addFilesRef = useRef(addFiles);
  useEffect(() => { addFilesRef.current = addFiles; });

  function handlePasteFiles(pasted: File[]) {
    if (busy || !pasted.length || (!embedded && !isIdentityCurrent(getIdentityRevision()))) return;
    // メモリへ複製する前に枚数・容量・形式の上限を確認し、拒否される大きな貼り付けを読み込まない。
    const current = filesRef.current.map(({ file }) => file);
    const problem = getUploadSelectionError(current, pasted, uploadOptions, t);
    setError(problem);
    if (problem) return;
    const generation = getPageAssistantGeneration();
    const identityRev = getIdentityRevision();
    const resetGen = resetGenerationRef.current;
    const task: Promise<UploadFile[]> = snapshotClipboardFiles(pasted)
      .then((ready) => (
        composerMountedRef.current
        && generation === getPageAssistantGeneration()
        && resetGen === resetGenerationRef.current
        && (embedded || isIdentityCurrent(identityRev))
          ? addFilesRef.current(ready)
          : []
      ))
      .finally(() => {
        pendingPastesRef.current.delete(task);
      });
    pendingPastesRef.current.add(task);
  }

  function removeFile(id: string) {
    if (busy) return;
    setError("");
    // 上げている途中なら止め、上がっていれば一時ファイルを裏で消す。
    uploads.remove(id);
    const current = filesRef.current;
    const removed = current.filter((item) => item.id === id);
    for (const { previewUrl } of removed) if (previewUrl) previewUrlsRef.current.delete(previewUrl);
    revokeUploadPreviews(removed);
    const next = current.filter((item) => item.id !== id);
    filesRef.current = next;
    setFiles(next);
  }

  // 生成中の回答の届いた分を発言の一覧へ移し、画面に反映し終えてから入れ物から消す（先に消すと 1 フレームだけ消えて見える）。
  // 終わり方（完了・失敗・停止）を問わず、続きの処理（保存済みの ID への置き換え・失敗の文）の前に呼ぶ。
  function commitLiveReply(assistantId: string) {
    const live = chatStream.store.get(PANEL_STREAM_KEY, assistantId);
    if (!live) return;
    flushSync(() => setMessages((current) => current.map((message) => (message.id === assistantId ? withLiveReply(message, live) : message))));
    chatStream.store.remove(PANEL_STREAM_KEY, assistantId);
  }

  // display は画面に出す発言（ボタンの短い名前など）。AI へは text をそのまま送る。添付は入力欄から送ったときだけ付ける。
  async function send(text: string, display?: string) {
    const content = text.trim();
    if (voiceActive || !content || sending.current || loadingRef.current) return;
    // 送り先は、押したときに画面に出ている会話（"" は新しい会話）。ここで決めて、あとで読み直さない。
    const target = sessionId.current;
    const generation = getPageAssistantGeneration();
    const identityRevision = getIdentityRevision();
    const turnResetGen = resetGenerationRef.current;
    const identitySignal = identityAbortRef.current.signal;
    const sameIdentity = () => (
      !identitySignal.aborted
      && generation === getPageAssistantGeneration()
      && turnResetGen === resetGenerationRef.current
      && (embedded || isIdentityCurrent(identityRevision))
    );
    const sameTarget = () => sameIdentity() && sessionId.current === target && confirmedRef.current;
    if (!sameIdentity()) return;
    // 控えから先に見せている会話は、サーバーが確かめるまで送らずに預かる（確かめた会話が同じなら、そのとき送る）。
    if (!confirmedRef.current) {
      heldRef.current = { text, display, target };
      setHeld(true);
      return;
    }
    const baseFilesAtSubmit = display === undefined ? filesRef.current : [];
    const pendingAtSubmit = display === undefined ? [...pendingPastesRef.current] : [];
    let addedByPending: UploadFile[] = [];
    if (pendingAtSubmit.length) {
      sending.current = true;
      try {
        addedByPending = (await Promise.all(pendingAtSubmit)).flat();
      } finally {
        if (sameIdentity()) sending.current = false;
      }
      if (!composerMountedRef.current || sending.current || loadingRef.current || !sameTarget()) return;
    }
    // 選んだ範囲があれば、引用として発言の先頭に付けて送る。要素・スライドの ID は別の欄で送る。
    const submittedSelection = selection;
    const activeSelection = selectionText;
    const activeIds = selectionIds;
    const activeCapture = selection?.captureImage;
    const payloadText = activeSelection ? composeQuotedMessage(activeSelection, content) : content;
    const displayText = activeSelection ? composeQuotedMessage(activeSelection, display ?? content) : (display ?? content);
    const sentIds = new Set([...baseFilesAtSubmit, ...addedByPending].map((item) => item.id));
    const sentFiles = display === undefined ? filesRef.current.filter((item) => sentIds.has(item.id)) : [];
    const sentPages = display === undefined ? attachedPages : [];
    const rawFiles = sentFiles.map(({ file }) => file);
    const problem = getUploadValidationError(rawFiles, uploadOptions, t) || getUploadRequestError(rawFiles, payloadText, t)
      || (sentPages.length > MAX_MESSAGE_NOTES ? t("You can attach up to 5 pages to a message.") : "");
    if (problem) { setError(problem); flashOutcome("error"); return; }
    // 添付が上がり終わるまで送らない（送信ボタンも止まっている）。失敗した添付はタイルの再試行か × で直してもらう。
    // ただし貼り付けてすぐ Enter を押した分（送信が貼り付けを待った分）は、上がり終わるのを待って送る。
    const sentIdList = sentFiles.map(({ id }) => id);
    const pastedIds = new Set(addedByPending.map(({ id }) => id));
    if (sentIdList.some((id) => uploads.get(id)?.status === "failed")) {
      // 容量不足で断られた添付は、再試行しても通らない：「失敗」ではなく容量の案内をもう一度出す。
      const storageLimit = failedStorageLimit(sentIdList.map((id) => uploads.get(id)));
      if (storageLimit) showStorageLimit(storageLimit, { inline: true });
      // アップロードのコードをダウンロードできなかった添付は、再試行しても通らない：再読み込みを勧める。
      else setError(failedUploadMessage(sentIdList.map((id) => uploads.get(id))));
      flashOutcome("error");
      return;
    }
    if (!uploads.allReady(sentIdList.filter((id) => !pastedIds.has(id)))) return;
    // この会話が Chats で回答を待っている間は、ここからは送らない（2 つの発言が同じ枝で重なる）。
    if (target && chatsTurns.has(target)) { setError(msg("Wait for the current reply to finish.")); flashOutcome("error"); return; }
    if (!(await ensureNativeAiConsent())) return;
    // 待つ間に画面の会話が替わった（消えていて新しい会話になったなど）ら送らない（本文は入力欄に残る）。
    if (!composerMountedRef.current || sending.current || loadingRef.current || !sameTarget()) return;
    if (panelTurns.get(noteId)?.current() || (target && (chatsTurns.has(target) || notePanelTurns.has(target)))) {
      setError(msg("Wait for the current reply to finish."));
      return;
    }
    const assistantId = crypto.randomUUID();
    const turn = startPanelTurn(target, assistantId, chatStream, sameIdentity);
    panelTurns.set(noteId, turn);
    const keepUnsent = () => {
      turn.rejectedText = text;
      const scope = `note:${noteId}`;
      const existing = takePendingDraft(scope);
      const ids = takePendingDraftSelection(scope);
      const combined = existing.trim() && existing !== payloadText ? [payloadText.trimEnd(), existing].join("\n\n") : payloadText;
      savePendingDraft(scope, combined, { persistent: embedded, selectionIds: activeIds.length ? activeIds : ids, quotePrefix: draftPrefix(activeSelection, text) });
    };
    const finishTurn = () => {
      if (!turn.messages.length && display === undefined && !composerMountedRef.current && sameIdentity()) {
        keepUnsent();
      }
      if (panelTurns.get(noteId) === turn) panelTurns.delete(noteId);
      turn.ready();
      turn.identify("");
      turn.finish();
    };
    const continued = target;
    if (continued) {
      notePanelTurns.add(continued);
      activeTurnsRef.current.add(continued);
    }
    sending.current = true;
    // 履歴の一覧を開いたまま送ったら、会話の表示へ戻す（送った発言と回答が見えるように）。
    setHistoryOpen(false);
    setActiveTurnAssistantId(assistantId);
    setBusy(true);
    setError("");
    setNotice("");
    flashOutcome(null);
    let saved = false;
    try { saved = await flush(); } catch { /* Keep the question for retry. */ }
    if (!saved || !sameTarget()) {
      turn.failed = true;
      finishTurn();
      if (continued) {
        notePanelTurns.delete(continued);
        activeTurnsRef.current.delete(continued);
      }
      if (sameIdentity()) {
        if (!saved) setError(msg("Resolve the page's unsaved changes first, then ask again."));
        setActiveTurnAssistantId(null);
        flashOutcome("error");
        sending.current = false;
        setBusy(false);
      }
      return;
    }

    // 選区画像（D5）：画像対応モデルのときだけ PNG を作って標準のアップロード経路に乗せる。
    // 非画像モデルでは呼ばず、キャプチャやアップロードに失敗しても送信を止めず文字だけで続行する。
    // 撮って上げている間は入力欄の下に「準備中」を出す（入力欄はロックしない。送信待ちの間に書き足した文字は残る）。
    let selectionUpload: UploadFile | null = null;
    const releaseSelectionPreview = () => {
      if (!selectionUpload?.previewUrl) return;
      previewUrlsRef.current.delete(selectionUpload.previewUrl);
      URL.revokeObjectURL(selectionUpload.previewUrl);
    };
    const willCapture = Boolean(activeCapture && modelOption.supportsImageInput);
    let tickets: string[] = [];
    // 古くなった凭证だけ、ここで上げ直す（タイルに進み具合が出る）。待つ間に失敗・外された添付があれば送らない。
    // 待つあいだは入力欄の下に「準備中」を出す。
    if (uploads.needsWait(sentIdList)) setUploadProgress({ key: msg("Preparing attachments…") });
    const prepared = await uploads.prepareSend(sentIdList).catch(() => ({ ok: false, reason: "failed" } as const));
    if (sameIdentity() && !willCapture) setUploadProgress(null);
    if (!prepared.ok || !sameTarget()) {
      if (prepared.ok && prepared.tickets.length) void cleanupClientUploads(prepared.tickets);
      turn.failed = true;
      finishTurn();
      if (continued) {
        notePanelTurns.delete(continued);
        activeTurnsRef.current.delete(continued);
      }
      if (sameIdentity()) {
        setUploadProgress(null);
        // 容量不足（413 storage_limit）は onStorageLimit が案内を出しているので、一般の失敗文を重ねない。
        if (!prepared.ok && prepared.reason === "failed" && !failedStorageLimit(sentIdList.map((id) => uploads.get(id)))) {
          setError(failedUploadMessage(sentIdList.map((id) => uploads.get(id))));
        }
        setActiveTurnAssistantId(null);
        flashOutcome("error");
        sending.current = false;
        setBusy(false);
      }
      return;
    }
    // 凭证は送信が持っていく（受け付けられたら添付は入力欄から消え、断られたら入力欄に残った添付を上げ直す）。
    uploads.detach(sentIdList);
    tickets = prepared.tickets;
    if (willCapture && activeCapture) {
      setUploadProgress({ key: msg("Preparing attachments…") });
      try {
        const blob = await activeCapture();
        if (sameTarget()) {
          if (blob && blob.size > 0) {
            const imageFile = new File([blob], "selection.png", { type: "image/png" });
            const candidateFiles = [...rawFiles, imageFile];
            const selectionProblem = getUploadValidationError(candidateFiles, uploadOptions, t) || getUploadRequestError(candidateFiles, payloadText, t);
            if (!selectionProblem) {
              selectionUpload = createUploadFile(imageFile);
              if (selectionUpload.previewUrl) previewUrlsRef.current.add(selectionUpload.previewUrl);
            } else {
              setNotice(msg("Could not attach the selection screenshot this time."));
            }
          } else {
            setNotice(msg("Could not attach the selection screenshot this time."));
          }
        }
      } catch {
        if (sameIdentity()) setNotice(msg("Could not attach the selection screenshot this time."));
      }
      // 選区画像は送信のときに撮るので、ここで上げる。容量が足りない・上げられないときは画像だけあきらめて送る。
      if (selectionUpload && sameTarget()) {
        const selectionTicket = await uploadOptionalChatFile(selectionUpload.file, rawFiles, identitySignal);
        if (selectionTicket && sameTarget()) tickets = [...tickets, selectionTicket];
        else {
          if (selectionTicket) void cleanupClientUploads([selectionTicket]);
          releaseSelectionPreview();
          selectionUpload = null;
          if (sameIdentity()) setNotice(msg("Could not attach the selection screenshot this time."));
        }
      }
      if (sameIdentity()) setUploadProgress(null);
    }
    if (!sameTarget()) {
      if (tickets.length) void cleanupClientUploads(tickets);
      releaseSelectionPreview();
      turn.failed = true;
      finishTurn();
      if (continued) {
        notePanelTurns.delete(continued);
        activeTurnsRef.current.delete(continued);
      }
      if (sameIdentity()) {
        uploads.release(sentIdList);
        uploads.sync(filesRef.current, uploadEligible);
        setActiveTurnAssistantId(null);
        sending.current = false;
        setBusy(false);
      }
      return;
    }
    stick.current = true;

    const allSentFiles = selectionUpload ? [...sentFiles, selectionUpload] : sentFiles;
    const userMessageId = crypto.randomUUID();
    for (const item of allSentFiles) if (item.previewUrl) turn.previews.set(item.id, item.file);
    turn.messages = [
      ...messagesRef.current,
      {
        id: userMessageId, role: "USER", content: displayText,
        attachments: allSentFiles.map(({ id, file, previewUrl }) => ({ id, filename: file.name, mimeType: file.type || "application/octet-stream", size: file.size, previewUrl })),
        ...(sentPages.length ? { pages: sentPages } : {}),
      },
      { id: assistantId, role: "ASSISTANT", content: "" },
    ];
    turn.ready();
    setMessages(turn.messages);
    // 定型ボタン（display あり）で送ったときは、入力欄に書きかけの本文を残す。送信待ちの間に書き足した文字があれば残す。
    if (display === undefined) {
      setInput((current) => (current === text ? "" : current.startsWith(text) ? current.slice(text.length).trimStart() : current));
    }
    setSeconds(0);
    setStreaming(true);
    const body = new FormData();
    body.append("restoreOnFailure", "1");
    body.append("message", payloadText);
    body.append("model", model);
    if (modelOption.provider !== "auto") body.append("reasoning", reasoning);
    body.append("webSearch", "off");
    body.append("noteId", noteId);
    if (activeSelection || activeIds.length) body.append("noteSelection", "1");
    if (activeIds.length) body.append("selectionIds", JSON.stringify(activeIds));
    if (autoApplyOn) body.append("autoApply", "1");
    if (target) body.append("sessionId", target);
    if (tickets.length) body.append("uploads", JSON.stringify(tickets));
    if (sentPages.length) body.append("pages", JSON.stringify(sentPages.map((page) => page.id)));

    // サーバーが発言を受け付けたか。受け付ける前に断られたら、添付は入力欄に残し、上げたファイルは片付ける。
    let accepted = false;
    let savedId = "";
    // 回答を保存できたときの完了イベント。一覧（このパネルと Chats）を読み直さずに合わせる。
    let turnDone: ChatStreamDone | null = null;
    try {
      const { streamFailed, done } = await streamChat(
        body,
        (id) => {
          if (!sameTarget()) return;
          sessionId.current = id;
          setChatId(id);
          savedId = id;
          turn.sessionId = id;
          turn.identify(id);
          notePanelTurns.add(id);
          activeTurnsRef.current.add(id);
          accepted = true;
          guestLimitHitRef.current = false;
          restoredPrefix.current = "";
          keepTextOnly.current = false;
          savePendingDraft(`note:${noteId}`, "", { persistent: embedded });
          if (activeSelection || activeIds.length) {
            setRestoredSelectionIds([]);
            onClearSelection?.(submittedSelection);
          }
          if (display === undefined) {
            setFiles((list) => list.filter((item) => !sentFiles.includes(item)));
            setAttachedPages((list) => list.filter((page) => !sentPages.includes(page)));
          }
        },
        (chunk, activity, elapsedMs) => {
          if (!sameIdentity()) return;
          chatStream.store.update(PANEL_STREAM_KEY, assistantId, (current) =>
            appendLiveReply(current ?? liveReplyOf(undefined), chunk, activity, elapsedMs));
        },
        { signal: identitySignal, isCurrent: sameIdentity },
      ).finally(() => {
        if (!sameIdentity()) return;
        const live = chatStream.store.find(assistantId);
        if (live) turn.messages = turn.messages.map((message) => message.id === assistantId ? withLiveReply(message, live) : message);
        commitLiveReply(assistantId);
      });
      if (!sameIdentity()) return;
      const reply = turn.messages.at(-1);
      if (!hasAssistantMessageOutput(reply) && !done && !reply?.activity?.some(step => step.kind === "failure")) {
        throw new Error(msg("Failed to send the request."));
      }
      turn.failed = streamFailed;
      flashOutcome(streamFailed ? "error" : "completed");
      if (done && !streamFailed && done.sessionId === savedId) {
        turnDone = done;
        // 手元の発言と回答を保存済みの ID に替える（表示の key は仮の ID のまま。開き直したときと同じ操作が使える）。
        setMessages((current) => reconcileTurnIds(current, { userId: userMessageId, assistantId }, done)
          ?? applyAnswerModel(current, assistantId, done));
        setActiveTurnAssistantId((current) => (current === assistantId ? done.assistantMessageId : current));
      }
    } catch (caught) {
      turn.failed = true;
      const detail = caught instanceof Error ? caught.message : msg("Unknown error.");
      const storageRefused = caught instanceof StorageLimitError;
      const rejected = !accepted && shouldRestoreSend(caught);
      if (!accepted) {
        if (tickets.length) void cleanupClientUploads(tickets);
        releaseSelectionPreview();
      }
      if (!sameIdentity()) return;
      flashOutcome("error");
      if (storageRefused) showStorageLimit(caught);
      if (caught instanceof UsageLimitError) showUsageLimit(caught);
      if (rejected) {
        if (display === undefined) guestLimitHitRef.current = true;
        if (caught instanceof RejectedSendError && caught.sessionGone) {
          resetChat();
          if (target) window.dispatchEvent(new CustomEvent(NOTE_CHAT_DELETED_EVENT, { detail: { id: target } }));
          void loadChats();
        }
        setError(detail);
        setMessages((current) => current.filter((item) => item.id !== userMessageId && item.id !== assistantId));
      }
      // 未保存の本文は入力欄から送ったものなら戻す（待つ間に書き足した文は後ろに残す）。
      // 待つ間に別のノートへ移っていたら、入力欄の代わりにこのノートの分として預けておく。
      if (rejected && display === undefined && !composerMountedRef.current) {
        keepUnsent();
      }
      if (rejected && display === undefined) {
        const nextInput = inputValueRef.current.trim() ? [text.trimEnd(), inputValueRef.current].join("\n\n") : text;
        if (embedded && guestLimitHitRef.current) {
          savePendingDraft(`note:${noteId}`, activeSelection ? composeQuotedMessage(activeSelection, nextInput) : nextInput, { persistent: true, selectionIds: activeIds, quotePrefix: draftPrefix(activeSelection, nextInput) });
        }
        setInput((current) => (current.trim() ? [text.trimEnd(), current].join("\n\n") : text));
      }
      if (rejected) return;
      // 保存状態が不明なら失敗した吹き出しを残す。解放した選区画像の URL は外す。
      const droppedSelectionId = !accepted ? selectionUpload?.id : undefined;
      setMessages((current) => current.map((message) => message.id === userMessageId && droppedSelectionId
        ? { ...message, attachments: message.attachments?.filter((item) => item.id !== droppedSelectionId) }
        : message.id === assistantId
        ? { ...message, content: message.content ? `${message.content}\n\n${failureText(detail)}` : failureText(detail), failed: true,
          activity: applyActivityEvent(message.activity ?? [], { type: "failure", id: "request-failure", offset: message.content ? message.content.length + 2 : 0, detail }) }
        : message));
    } finally {
      finishTurn();
      if (continued) {
        notePanelTurns.delete(continued);
        activeTurnsRef.current.delete(continued);
      }
      if (savedId) {
        notePanelTurns.delete(savedId);
        activeTurnsRef.current.delete(savedId);
      }
      if (sameIdentity()) {
        setStreaming(false);
        sending.current = false;
        setBusy(false);
        // 送った凭证はサーバーが使って消した（断られたときも、上の片付けで消した）。入力欄に残った添付は上げ直す。
        uploads.release(sentIdList);
        if (!accepted) uploads.sync(filesRef.current, uploadEligible);
      }
      // 会話ができた・進んだので、パネルの履歴と Chats の一覧を合わせる（題名は回答のあとに付く）。
      // 完了イベントがあれば、その題名と更新日時で一覧を直し、読み直さない。
      if (accepted && sameIdentity()) {
        // 控えの一覧とこの会話の発言は古くなった（手元の画面の状態は控えず、次に読むときにサーバーから取り直す）。
        invalidatePageAssistantCache(noteId, savedId);
        const done = turnDone;
        const patched = done && chatsRef.current ? upsertChatRowWithDone(chatsRef.current, done) : null;
        if (patched) {
          chatsPatchRef.current += 1;
          chatsRef.current = patched;
          setChats(patched);
        } else {
          void loadChats();
        }
        window.dispatchEvent(new CustomEvent(NOTE_CHAT_SAVED_EVENT, { detail: { id: savedId, ...(done ? { done } : {}) } }));
      }
    }
  }

  useLayoutEffect(() => { sendRef.current = send; });

  function submit(event: FormEvent) {
    event.preventDefault();
    void send(input);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // IME の確定 Enter では送らない。
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      event.preventDefault();
      void send(event.currentTarget.value);
    }
    if (event.key === "Escape" && !phone) onClose();
  }

  const { noteCharacterState, replyCharacterState } = deriveNoteAssistantCharacterStates({
    messages,
    activeTurnAssistantId,
    liveOutput: liveReplyStarted,
    runningActivity,
    busy,
    streaming,
    outcome,
    isTyping: open && (inputFocused || Boolean(input.trim())),
    hidden: docHidden,
  });
  // 丸いボタンのキャラクターは殻が描く。描く前（画面に出る前）に知らせる。
  useLayoutEffect(() => {
    onCharacterStateChange(noteCharacterState);
  }, [noteCharacterState, onCharacterStateChange]);

  const chatTitle = chats?.find((chat) => chat.id === chatId)?.title;
  const relative = new Intl.RelativeTimeFormat(tag, { numeric: "auto" });

  const panel = (
    <div ref={attach} className={`note-ai-panel ${phone ? "is-sheet" : ""} ${skipEnterMotion ? "is-revealed" : ""}`} style={panelStyle} role="dialog" aria-modal={phone || undefined} aria-label={t(panelTitle)}>
      {phone && <div className="sheet-grip" {...bind}><div className="model-sheet-grab" aria-hidden="true" /></div>}
      <header className="note-ai-header">
        {messages.length ? <AppIcon size={24} /> :
          <AppIcon size={24} state={replyCharacterState} animated={replyCharacterState !== "idle" && replyCharacterState !== "hidden"} />}
        <span className="note-ai-title" title={displayPageTitle(noteTitle, t, pageKind)}>{chatTitle || t(panelTitle)}</span>
        <button type="button" className={`notion-icon-button grid ${historyOpen ? "is-active" : ""}`} aria-label={t(kindText.history)} title={t(kindText.history)} aria-pressed={historyOpen}
          onClick={() => { if (!historyOpen) { setHistoryOpenedAt(Date.now()); void loadChats(); } setHistoryOpen(!historyOpen); }}><History size={16} /></button>
        <button type="button" className="notion-icon-button grid" disabled={busy || (!chatId && messages.length === 0 && !historyOpen && !loadingChat)} aria-label={t("New chat")} title={t("New chat")} onClick={newChat}><SquarePen size={16} /></button>
        <button type="button" className="notion-icon-button grid" onClick={onClose} aria-label={t("Close")}><X size={16} /></button>
      </header>

      {historyOpen ? (
        <div className="note-ai-list note-ai-history">
          <p className="note-ai-history-heading">{t(kindText.history)}</p>
          {!chats ? <p className="note-ai-history-empty" role="status">{t(chatsFailed ? "Could not load the history." : "Loading…")}</p>
            : chats.length === 0 ? <p className="note-ai-history-empty">{t("No chats")}</p> : (
            <ul>
              {chats.map((chat) => (
                <li key={chat.id}>
                  <button type="button" className={`note-ai-history-item ${chat.id === chatId ? "is-current" : ""}`} disabled={busy && chat.id !== chatId} aria-current={chat.id === chatId || undefined}
                    onPointerEnter={(event) => { if (event.pointerType !== "touch") warmHistoryChat(chat.id, PAGE_ASSISTANT_HOVER_PREFETCH_DELAY_MS); }}
                    onPointerLeave={() => window.clearTimeout(historyWarmTimer.current)}
                    onFocus={() => warmHistoryChat(chat.id, 0)}
                    onClick={() => (chat.id === chatId ? setHistoryOpen(false) : void openChat(chat.id))}>
                    <span className="note-ai-history-title">{chat.title}</span>
                    <span className="note-ai-history-time">{relativeTime(chat.updatedAt, Math.max(historyOpenedAt, Date.parse(chat.updatedAt) || 0), relative)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
      <div ref={listRef} className="note-ai-list" onScroll={onListScroll}>
        {loadingChat ? <p className="note-ai-history-empty" role="status">{t("Loading…")}</p> : messages.length === 0 ? (
          <div className="note-ai-empty">
            <p>{!editable ? t(kindText.readOnly)
              : autoApplyOn ? t("Tell the AI how to change this page. Its changes are applied right away, and you can undo them.")
              : pageKind === "note" ? t("Tell the AI how to change this note. You review its proposal before anything changes.")
              : t("Tell the AI how to change this page. You review its proposal before anything changes.")}</p>
            {/* 範囲を選んでいる間は、範囲用のボタン（入力欄の上）だけを出す。 */}
            {!hasSelection && <div className="note-ai-chips">
              {actions.map((action) => (
                <button key={action.label} type="button" className="note-ai-chip" disabled={voiceActive || busy || loadingChat || !confirmedView} onClick={() => void send(action.prompt, t(action.label))}>{t(action.label)}</button>
              ))}
              {/* 「画成図」はチャットへの頼み事ではない：ノートを保存してから、ノートの「…」と同じ要求と窓（DrawDiagramHost）を使う。 */}
              {pageKind === "note" && <button type="button" className="note-ai-chip" disabled={voiceActive || busy || loadingChat}
                {...AI_CREATION_INTENT_HANDLERS}
                onClick={() => void drawNoteDiagram(noteId, model, flush)}>{t("Generate whiteboard")}</button>}
              {/* このノートを材料にした AI のスライド生成の窓（SlidesWizardHost）。保存は窓が要求の前に行う。
                  アプリの中では、窓を出し入れできるアプリにだけ出す（古いアプリは窓から戻れない）。 */}
              {pageKind === "note" && (!embedded || nativeCanShowSlidesWizard()) && <button type="button" className="note-ai-chip" disabled={voiceActive || busy || loadingChat}
                aria-haspopup="dialog" {...AI_CREATION_INTENT_HANDLERS} onClick={() => openSlidesWizard({ entry: { type: "note", pageId: noteId, title: noteTitle }, model })}>{t("Generate slides")}</button>}
            </div>}
          </div>
        ) : <ProposalHostContext.Provider value={proposalHost}><ChatStreamContext.Provider value={chatStream}>{messages.map((message) => (
          <ChatMessage key={message.renderKey ?? message.id} message={message} isStreaming={streaming && message.id === activeTurnAssistantId} thinkingSeconds={seconds}
            live={streaming && message.id === activeTurnAssistantId}
            characterState={message.id === activeTurnAssistantId ? replyCharacterState : undefined} characterSize={28} />
        ))}</ChatStreamContext.Provider></ProposalHostContext.Provider>}
      </div>
      )}

      {upgradeLimit && <UpgradePrompt kind="chat" onClose={() => setUpgradeLimit(false)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
        onBeforeUpgrade={saveQuestion} />}
      {storageLimit && <StorageLimitPrompt limit={storageLimit} actions={!embedded} onClose={() => setStorageLimit(null)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
        onBeforeSignIn={saveQuestion}
        onBeforeUpgrade={saveQuestion} />}
      {guestLimit && <GuestLimitPrompt kind="chat" onClose={() => setGuestLimit(false)} attachmentsLost={files.length > 0 || attachedPages.length > 0}
        onBeforeSignIn={saveQuestion} />}
      {(uploadError || error) && <p className="note-ai-error" role="alert">{uploadError || t(error)}</p>}
      {notice && !uploadError && !error && <p className="note-ai-notice" role="status">{t(notice)}</p>}
      {/* チャットの入力欄と同じ理由で、ページ翻訳の対象から外す（書き換えられると React の更新が失敗する）。 */}
      <form className="note-ai-form" onSubmit={submit} translate="no">
        {hasSelection && (
          <div className="note-ai-selection">
            <div className="chat-quote note-ai-quote" role="group" aria-label={selectionText ? t("Selected text") : t("Selected items")}>
              {pageKind === "note" && selectionIds.length > 0 && selectionText && (
                <span className="note-ai-quote-badge">
                  {selectionIds.length === 1 ? t("1 block") : t("{count} blocks", { count: selectionIds.length })}
                </span>
              )}
              <span className="chat-quote-text">
                {selectionText || (pageKind === "note"
                  ? (selectionIds.length === 1 ? t("1 block") : t("{count} blocks", { count: selectionIds.length }))
                  : t("Selected items: {count}", { count: selectionIds.length }))}
              </span>
              {Boolean(selection?.captureImage && modelOption.supportsImageInput) && (
                <ImageIcon size={13} className="note-ai-quote-vision" aria-hidden="true" />
              )}
              <button type="button" className="chat-quote-remove" disabled={busy} onClick={() => { setNotice(""); setRestoredSelectionIds([]); onClearSelection?.(); }}
                aria-label={t("Remove selection")} title={t("Remove selection")}>
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <div className="note-ai-chips note-ai-selection-chips">
              {pickedActions.map((action) => (
                <button key={action.label} type="button" className="note-ai-chip is-compact" disabled={voiceActive || busy || loadingChat || !confirmedView}
                  onClick={() => void send(action.prompt, t(action.label))}>{t(action.label)}</button>
              ))}
            </div>
          </div>
        )}
        {(attachedPages.length > 0 || files.length > 0) && (
          // 添付したノートとファイル。押すと外れる（チャットの入力欄と同じ）。
          <ul className="note-ai-attachments" aria-label={t("Attached pages")}>
            {attachedPages.map((page) => (
              <li key={page.id}>
                <button type="button" className="note-ai-attachment" disabled={busy} aria-label={t("Remove {title}", { title: displayPageTitle(page.title, t, page.kind) })}
                  onClick={() => { setError(""); setAttachedPages((list) => list.filter((item) => item.id !== page.id)); }}>
                  {page.icon ? <span aria-hidden="true"><NoteIcon icon={page.icon} /></span> : <PageKindIcon kind={page.kind} size={13} aria-hidden="true" />}
                  <span className={pageTitleClassName("truncate", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                  <X size={13} aria-hidden="true" />
                </button>
              </li>
            ))}
            {files.map(({ id, file, previewUrl }) => {
              const badge = previewUrl ? null : getFileBadgeInfo({ filename: file.name, mimeType: file.type });
              const upload = uploadStates.get(id);
              return (
                <li key={id} className={upload?.status === "failed" ? "has-upload-status" : undefined}>
                  <button type="button" className={`note-ai-attachment ${upload?.status === "failed" ? "is-upload-failed" : ""}`} disabled={busy} title={file.name} aria-label={t("Remove {title}", { title: file.name })} onClick={() => removeFile(id)}>
                    {/* 裏で上げている間は小さな進み具合の輪（チャットの入力欄のタイルと同じ）。 */}
                    {upload?.status === "uploading" && <span role="status" aria-label={t("Uploading…")}><UploadProgressRing progress={upload.progress} size={14} /></span>}
                    {/* eslint-disable-next-line @next/next/no-img-element -- 選んだ画像のその場のプレビュー（blob: URL）。 */}
                    {previewUrl ? <img src={previewUrl} alt="" className="note-ai-attachment-thumb" /> : badge && <FileTypeBadge kind={badge.kind} label={badge.label} size="sm" />}
                    <span className="truncate">{file.name}</span>
                    <X size={13} className="note-ai-attachment-x" aria-hidden="true" />
                  </button>
                  {/* アップロードのコードをダウンロードできなかったときは、上げ直しても読めない。同じ場所に「ページを再読み込み」を出す。 */}
                  {upload?.status === "failed" && (isChunkLoadFailedMessage(upload.error) ? (
                    <button type="button" className="note-ai-attachment-retry" onClick={reloadPage}
                      aria-label={t("Reload page")} title={t(upload.error)}>
                      <RotateCw size={13} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  ) : (
                    <button type="button" className="note-ai-attachment-retry" disabled={busy} onClick={() => { setError(""); uploads.retry(id); }}
                      aria-label={t("Retry upload")} title={t("Upload failed. Try again.")}>
                      <RotateCw size={13} strokeWidth={2.2} aria-hidden="true" />
                    </button>
                  ))}
                </li>
              );
            })}
          </ul>
        )}
        <div className="note-ai-composer">
          <textarea ref={inputRef} readOnly={voiceActive} value={input} rows={1}
            onFocus={() => setInputFocused(true)} onBlur={() => setInputFocused(false)}
            onChange={(event) => editQuestion(event.target.value)} onKeyDown={onKeyDown}
            onPaste={(event) => {
              const pasted = getClipboardFiles(event.clipboardData.items, event.clipboardData.files);
              if (!pasted.length) return;
              // 添付ファイルがある時だけ既定の貼り付けを止め、クリップボード由来の File をメモリへ複製してから添付に回す。
              event.preventDefault();
              handlePasteFiles(pasted);
            }}
            placeholder={t(kindText.placeholder)} aria-label={t("Instruction for the AI")} className="note-ai-input" />
          <div className="note-ai-tools">
            <AttachMenu className="relative" backToClose={phone} constrainToPanel={phone} disabled={busy} onFilesChange={(event) => { addFiles(Array.from(event.target.files ?? [])); event.target.value = ""; }}
              onAttachPages={() => setPageDialogOpen(true)}
              onGenerateImage={onGenerateImage ? () => {
                // スマホでは「＋」ごとパネルが消えるので、画像ダイアログの戻り先を AI ボタンにする。
                if (phone) { fabElement?.focus({ preventScroll: true }); onClose(); }
                onGenerateImage();
              } : undefined} />
            {onModelChange && onReasoningChange && <ModelSelect value={model} reasoning={reasoning} onModelChange={onModelChange} onReasoningChange={onReasoningChange} />}
            {/* 「自動適用」：モデル選択の隣に置くコンパクトなスイッチ。色だけでなくつまみの位置で ON/OFF が一目で分かる。 */}
            {canAutoApply && (
              <button
                type="button"
                role="switch"
                aria-checked={autoApplyOn}
                className={`note-ai-auto ${autoApplyOn ? "is-active" : ""}`}
                title={autoApplyOn ? t("Auto-apply is on: AI changes are applied right away. You can undo them.") : t("Auto-apply AI changes (you can undo them)")}
                onClick={() => { const next = !autoApplyOn; setAutoApply(next); saveAutoApply(pageKind, next); }}
              >
                <span className="note-ai-auto-label">{t("Auto-apply")}</span>
                <span className="note-ai-auto-track" data-on={autoApplyOn} aria-hidden="true">
                  <span className="note-ai-auto-thumb" />
                </span>
              </button>
            )}
            <VoiceComposerActions
              key={JSON.stringify([noteId, chatId, loadingChat, busy, historyOpen])}
              inputRef={inputRef}
              onText={editQuestion}
              onActiveChange={setVoiceActive}
              phone={phone}
              disabled={busy || loadingChat || held}
              hidden={streaming}
            >
              <button type="submit" className="note-ai-send" disabled={busy || loadingChat || held || !input.trim() || Boolean(uploadError) || uploadsPending} aria-label={t("Send")}><ArrowUp size={16} /></button>
            </VoiceComposerActions>
          </div>
        </div>
        {uploadProgress && <div role="status" className="note-ai-progress">{t(uploadProgress.key, uploadProgress.vars)}</div>}
      </form>
      {pageDialogOpen && <LazyAttachPageDialog initial={attachedPages} onLazyDismiss={() => setPageDialogOpen(false)} onClose={() => setPageDialogOpen(false)} onAttach={(pages) => { setError(""); setAttachedPages(pages); }} />}
    </div>
  );

  if (hidden || !open) return null;
  if (!phone) return panel;
  return createPortal(
    <div className={`model-sheet-root note-ai-root ${skipEnterMotion ? "is-revealed" : ""}`}>
      <button type="button" className="model-sheet-backdrop" aria-label={t("Close")} onClick={onClose} />
      {panel}
    </div>,
    document.body,
  );
}
