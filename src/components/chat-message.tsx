"use client";

import Image from "next/image";
import { Download, RefreshCw } from "lucide-react";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { ImageGenerationStage } from "@/components/paper-artist";
import { SentFileCard } from "@/components/file-attachment";
import type { ViewerImage } from "@/components/image-viewer";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { IMAGE_VIEWER_INTENT_HANDLERS, LazyImageViewer, preloadImageViewerWhenIdle } from "@/lib/lazy-dialogs";
import { AnswerActions, ReportAnswerButton, isSavedMessageId } from "@/components/answer-actions";
import { AnswerSources } from "@/components/answer-sources";
import { splitAnswerSources } from "@/lib/answer-sources";
import { UserMessageEditor, UserTurnActions, VersionNav, type TurnActions } from "@/components/turn-actions";
import { AssistantMarkdown, useAssistantMarkdownStatus } from "@/components/assistant-markdown";
import { ChatActivity } from "@/components/chat-activity";
import type { ProgressStep } from "@/lib/chat-activity";
import { PageProposal } from "@/components/page-proposal";
import { isImageMimeType } from "@/lib/client-files";
import { reasoningLabels } from "@/lib/reasoning-labels";
import { useModels } from "@/components/models-provider";
import { AppIcon } from "@/components/app-icon";
import { deriveRunningCharacterActivity, type CharacterState } from "@/lib/characters";
import type { Message, StoredProposal } from "@/types/chat";
import { useExitValue } from "@/lib/use-exit-value";
import { useT } from "@/components/i18n-provider";
import { answerMarkdown, failureText } from "@/lib/failure-text";
import { splitQuotedMessage } from "@/lib/chat-quote";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { ChatStreamContext } from "@/components/chat-stream-context";
import { withLiveReply, type LiveReply } from "@/lib/chat-stream-store";

// Keep the SVG tree intact while the active reply receives text deltas.
const ReplyAvatar = memo(AppIcon);

type GeneratedImage = NonNullable<Message["generatedImages"]>[number];

function GeneratedImageCard({ image, onOpen }: {
  image?: GeneratedImage;
  onOpen: (image: ViewerImage, opener: HTMLElement) => void;
}) {
  const t = useT();
  // A history refresh publishes the URL of the same attachment. Keep using the delivered
  // bytes for this mounted card (including opening and saving) even if the network goes away.
  const [source, setSource] = useState(image);
  const [state, setState] = useState<"loading" | "loaded" | "error">("loading");
  const [watchedGeneration, setWatchedGeneration] = useState(!image);
  const [firstDeliveredId, setFirstDeliveredId] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [retryPending, setRetryPending] = useState(false);
  if (source?.id !== image?.id) {
    if (!image) {
      setWatchedGeneration(true);
      setFirstDeliveredId(undefined);
    } else if (watchedGeneration && !firstDeliveredId) {
      setFirstDeliveredId(image.id);
    }
    setAttempt(0);
    setRetryPending(false);
    setSource(image);
    setState("loading");
  }
  const isFreshReveal = watchedGeneration && image && image.id === firstDeliveredId;
  const attachment = source && source.dataUrl === `/api/attachments/${source.id}/image`;
  const effectiveSrc = attachment && attempt > 0
    ? `${source.dataUrl}?retry=${attempt}${attempt >= 2 ? "&direct=1" : ""}`
    : source?.dataUrl;
  useEffect(() => {
    if (!retryPending) return;
    const timer = setTimeout(() => {
      setRetryPending(false);
      setAttempt(attempt + 1);
    }, attempt === 0 ? 500 : 800);
    return () => clearTimeout(timer);
  }, [retryPending, attempt, source?.id]);
  const checkCached = useCallback((img: HTMLImageElement | null) => {
    if (img?.complete && img.naturalWidth > 0) setState("loaded");
  }, []);
  const loaded = state === "loaded";
  const modelLabel = image?.modelLabel ?? source?.modelLabel;
  const inline = source?.dataUrl.startsWith("data:");
  if (state === "error" && image) {
    return (
      <button className="image-load-retry" type="button" onClick={() => { setSource(image); setAttempt(attempt + 1); setState("loading"); }}>
        <RefreshCw size={16} aria-hidden="true" />{t("Retry")}
      </button>
    );
  }
  return (
    <figure className="generated-image-card">
      {/* A saved attachment replacing a legacy, temporary ID must not restart the page turn. */}
      <ImageGenerationStage key={!image || isFreshReveal ? "live" : "history"} busy={!image} ready={loaded}>
        {source && effectiveSrc && (
          <div className="generated-image-shell">
            <button
              type="button"
              className="generated-image-trigger"
              aria-label={t("Open image")}
              {...IMAGE_VIEWER_INTENT_HANDLERS}
              onClick={(event) => onOpen({
                id: source.id, src: effectiveSrc, alt: t("Generated image"),
                mimeType: source.mimeType, downloadName: `notefable-${source.id}.png`,
              }, event.currentTarget)}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- The original is private or already inline. */}
              <img
                key={source.id + ":" + attempt}
                ref={checkCached}
                src={effectiveSrc}
                alt={t("Generated image")}
                width={1024}
                height={1024}
                loading={inline || isFreshReveal ? "eager" : "lazy"}
                className="generated-image"
                data-loaded={loaded}
                onLoad={() => { setRetryPending(false); setState("loaded"); }}
                onError={() => {
                  if (attachment && attempt < 2) setRetryPending(true);
                  else setState("error");
                }}
              />
            </button>
            {loaded && (
              <a href={effectiveSrc} download={`notefable-${source.id}.png`} className="generated-image-download"
                aria-label={t("Download image")} title={t("Download")}>
                <span className="generated-image-download-circle" aria-hidden="true"><Download size={20} /></span>
              </a>
            )}
          </div>
        )}
      </ImageGenerationStage>
      {loaded && modelLabel && (
        <figcaption className="image-model-caption">{t("Generated by {model}", { model: modelLabel })}</figcaption>
      )}
    </figure>
  );
}

type ChatMessageProps = {
  // 表示対象の 1 メッセージ。role によってレイアウトを切り替える。
  message: Message;
  // 現在ストリーミング中かどうか。空のアシスタント本文を待機表示にする判断で使う。
  isStreaming: boolean;
  // 待機中の途中経過ヘッダーに出す経過秒数。
  thinkingSeconds: number;
  // 送信を始めた時刻（ミリ秒）。渡すと、待機中の秒数をこの発言だけで数える（親の画面を毎秒描き直さない）。thinkingSeconds より優先する。
  thinkingStartedAt?: number;
  // 生成中の回答か。true のとき、届いた分を入れ物（ChatStreamContext）から読んで message に重ねる。
  // 届くたびに描き直すのはこの発言だけで、親の画面（会話の一覧）は描き直さない。
  live?: boolean;
  // この回答がまだ生成中か（最後のメッセージで、会話が応答を待っている間）。生成中は回答の操作を出さない。
  isGenerating?: boolean;
  // 回答の操作（コピー・ノートに保存・Markdown）が元の会話を指すための情報。sessionId が無ければ操作は出さない。
  sessionId?: string | null;
  conversationTitle?: string;
  // 編集・再生成・版の切り替え・分岐。渡さなければ（ノートの AI アシスタントなど）その操作は出さない。
  actions?: TurnActions;
  // 自分の発言を書き直せるか（画像を作った発言は、作り直すと文章の回答になるので書き直させない）。
  canEdit?: boolean;
  // 送ったが断られた書き直し（上限・通信の失敗など）。この発言の編集欄を、その文のまま開き直す。
  editDraft?: string;
  // 最新のアシスタント回答にだけ渡す AI キャラクターのリアルタイム状態。
  characterState?: CharacterState;
  // 回答の頭に出すキャラクターの大きさ。チャットは 40px、幅の狭いノートの AI パネルは 28px。
  characterSize?: number;
};

const noLiveReply = () => undefined;
const unsubscribeNothing = () => {};

// 単一ユーザー画像の自然アスペクト比を保持し、スクロール復帰やローカル→サーバー URL 切替時のリフローを防ぐ。
const singleImageAspectCache = new Map<string, number>();

function markImageLoadedIfComplete(img: HTMLImageElement | null) {
  if (img && img.complete && img.naturalWidth > 0) {
    img.dataset.loaded = "true";
  }
}

function markImageLoaded(event: React.SyntheticEvent<HTMLImageElement>) {
  event.currentTarget.dataset.loaded = "true";
}

function rememberSingleImageAspect(id: string, src: string, width: number, height: number) {
  if (width <= 0 || height <= 0) return;
  const ratio = width / height;
  if (singleImageAspectCache.size > 256) {
    const oldest = singleImageAspectCache.keys().next().value;
    if (oldest !== undefined) singleImageAspectCache.delete(oldest);
  }
  singleImageAspectCache.set(id, ratio);
  singleImageAspectCache.set(src, ratio);
}

// 生成中の回答なら、届いた分を発言に重ねる。届いた分が変わったときだけ描き直す。
function useLiveMessage(message: Message, live: boolean) {
  const stream = useContext(ChatStreamContext);
  const store = live ? stream?.store : undefined;
  const messageId = message.id;
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribe(messageId, listener) : unsubscribeNothing),
    [store, messageId],
  );
  const getSnapshot = useCallback((): LiveReply | undefined => store?.find(messageId), [store, messageId]);
  const reply = useSyncExternalStore(subscribe, getSnapshot, noLiveReply);
  const merged = useMemo(() => (reply ? withLiveReply(message, reply) : message), [message, reply]);
  const onLiveRender = stream?.onLiveRender;
  // 届いた分を描いた直後、画面に出る前に知らせる（最下部に付いていく）。
  useLayoutEffect(() => {
    if (reply) onLiveRender?.();
  }, [reply, onLiveRender]);
  return merged;
}

// 待機中の秒数を、この発言の中だけで数える（startedAt が無ければ数えない）。
function useThinkingSeconds(startedAt: number | undefined, ticking: boolean, fallback: number) {
  const [now, setNow] = useState(() => Date.now());
  const counting = ticking && startedAt !== undefined;
  useEffect(() => {
    if (!counting) return;
    const interval = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(interval);
  }, [counting]);
  // 0 秒の表示を避けるため、最低 1 秒に丸める。
  return counting ? Math.max(1, Math.round((now - startedAt) / 1000)) : fallback;
}

export const ChatMessage = memo(function ChatMessage({
  message: baseMessage,
  isStreaming,
  thinkingSeconds: thinkingSecondsProp,
  thinkingStartedAt,
  live = false,
  isGenerating = false,
  sessionId = null,
  conversationTitle = "",
  actions,
  canEdit = false,
  editDraft,
  characterState,
  characterSize = 40,
}: ChatMessageProps) {
  const t = useT();
  const message = useLiveMessage(baseMessage, live);
  // 自分の発言をその場で書き直している間。断られた書き直しが戻ってきたときは、開いた状態から始める。
  const [editing, setEditing] = useState(editDraft !== undefined);
  const [viewerState, setViewerState] = useState<{ image: ViewerImage; opener: HTMLElement | null } | null>(null);
  const { options: modelOptions } = useModels();
  // メッセージの役割ごとに表示密度を変える。
  // ユーザー発言は短い吹き出し、アシスタント発言は Markdown・コード・生成画像を扱うため横幅を広く取る。
  const generatedImages = message.generatedImages ?? [];
  const hasGeneratedImages = generatedImages.length > 0;
  const shouldShowImagePreview = !!message.isGeneratingImage && !hasGeneratedImages;
  // 本文のある回答で、Markdown の描き手がまだ届いていない（まだ待てる）間は、途中経過のまま待たせる（書きかけの記号や仮の文字を出して、
  // 届いたときに描き直して跳ばないように）。開いた直後の会話は一覧ごと待つ（workspace-message-list.tsx）ので、ここで待つのは
  // 生成中・生成し終えたばかりの回答だけ。待てる時間を過ぎた・読めなかったときは、記号を外した文字で出す（assistant-markdown-loader.ts）。
  const markdownStatus = useAssistantMarkdownStatus(message.role === "ASSISTANT" && message.content.length > 0);
  const awaitingMarkdown = message.role === "ASSISTANT" && message.content.length > 0 && markdownStatus === "loading";
  const shouldShowThinking =
    message.role === "ASSISTANT" &&
    ((isStreaming && !message.content) || awaitingMarkdown) &&
    !hasGeneratedImages && !shouldShowImagePreview;
  const thinkingSeconds = useThinkingSeconds(thinkingStartedAt, shouldShowThinking, thinkingSecondsProp);
  const steps = message.activity ?? [];
  // 編集案は進捗の一覧ではなく、回答の下に承認カードとして出す。
  const activity = steps.filter((step): step is ProgressStep => step.kind !== "proposal" && step.kind !== "create_proposal" && step.kind !== "failure");
  const { failure, markdown, interrupted, hasAnswer, citations } = useMemo(() => {
    const failure = message.activity?.find((step) => step.kind === "failure");
    const markdown = answerMarkdown(message.content, failure);
    const interrupted = markdown !== message.content;
    const hasAnswer = message.role === "ASSISTANT" && !!markdown.trim() && !message.usageLimit && !message.storageLimit
      && (!message.failed || interrupted);
    return { failure, markdown, interrupted, hasAnswer, citations: hasAnswer ? splitAnswerSources(markdown) : null };
  }, [message]);
  // 保存済みの提案を優先し、ストリーム中でまだ保存側に出ていないものだけを足す。
  const stored = message.proposals ?? [];
  const proposals: StoredProposal[] = [...stored, ...steps.filter((step): step is StoredProposal => (step.kind === "proposal" || step.kind === "create_proposal") && !stored.some((item) => item.id === step.id))];
  const userQuote = message.role === "USER" ? splitQuotedMessage(message.content) : { quote: null, body: message.content };
  const sources = citations && <AnswerSources sources={citations.sources} />;
  const shouldShowActivity = message.role === "ASSISTANT" && (shouldShowThinking || activity.length > 0);
  // Keep the menu for a saved failure even without a reply, so the user can regenerate or report it.
  const shouldShowAnswerActions =
    message.role === "ASSISTANT" &&
    !!sessionId &&
    !isGenerating &&
    !awaitingMarkdown &&
    !message.isGeneratingImage &&
    (hasAnswer || (interrupted && isSavedMessageId(message.id)));
  // 生成中に操作行と同じ高さをあらかじめ確保し、完了してボタンが出た瞬間に本文が上へ跳ねるのを防ぐ。
  const shouldReserveAnswerActions =
    message.role === "ASSISTANT" &&
    isGenerating &&
    !awaitingMarkdown &&
    !message.failed &&
    !message.isGeneratingImage &&
    message.content.trim().length > 0;
  // 操作行が出ない AI の出力（画像だけの回答、sessionId の無いノートの AI アシスタント）にも「報告」を出す（Google Play の AI 生成コンテンツのポリシー）。
  const shouldShowReportOnly =
    message.role === "ASSISTANT" &&
    !(shouldShowAnswerActions && sessionId) &&
    !isGenerating &&
    !awaitingMarkdown &&
    (!message.failed || interrupted) &&
    !message.isGeneratingImage &&
    (message.content.trim().length > 0 || hasGeneratedImages || !!message.attachments?.length);
  // 待機中は経過秒数、完了後は本文が届くまでにかかった秒数を出す（生成し終えて描き手だけを待っている間も、数え続けない）。
  const activitySeconds = shouldShowThinking && isStreaming
    ? thinkingSeconds
    : message.thinkingMs !== undefined
      ? Math.max(1, Math.round(message.thinkingMs / 1000))
      : null;

  // 回答したモデルの表示名。未知の ID（廃止したモデルなど）は誤った名前を出さないよう省く。
  // 画像は選んだチャットモデルに関係なく OpenAI の画像 API で作るので、生成成功・生成中・失敗のいずれでも画像の回答には出さない。
  const isImageAnswer = hasGeneratedImages || !!message.isGeneratingImage || !!message.isImageTurn;
  const hideAssistantHeader = isImageAnswer && !message.failed && !message.content.trim();
  const avatarState = shouldShowImagePreview ? "idle"
    : characterState === "thinking" || characterState === "responding"
      ? deriveRunningCharacterActivity(message.activity) ?? characterState
      : characterState ?? "idle";
  const modelName = message.role === "ASSISTANT" && message.model && !isImageAnswer
    ? modelOptions.find(option => option.id === message.model && option.provider !== "auto")?.label
    : undefined;
  const effort = message.reasoningEffort?.toLowerCase();
  const modelLabel = modelName && effort && Object.hasOwn(reasoningLabels, effort)
    ? `${modelName} · ${t(reasoningLabels[effort])}` : modelName;
  const retainedLabel = useExitValue(hideAssistantHeader ? null : modelLabel ?? "", 260);
  const waitingSeconds = useExitValue(shouldShowThinking && !activity.length ? activitySeconds ?? -1 : null, 260);
  const fadingWait = shouldShowImagePreview && !shouldShowActivity && waitingSeconds !== null;

  const userImages =
    message.role === "USER"
      ? (message.attachments ?? []).filter(
          (attachment) => isImageMimeType(attachment.mimeType) && Boolean(attachment.previewUrl ?? attachment.dataUrl),
        )
      : [];
  const userFiles =
    message.role === "USER"
      ? (message.attachments ?? []).filter((attachment) => !isImageMimeType(attachment.mimeType))
      : [];
  const assistantFiles =
    message.role === "ASSISTANT" ? (message.attachments ?? []) : [];
  // 拡大表示を開ける画像が出たら、手が空いたときに拡大表示を先読みしておく（ページの中で 1 回だけ）。
  const hasViewerImages = hasGeneratedImages || userImages.length > 0;
  useEffect(() => {
    if (hasViewerImages) preloadImageViewerWhenIdle();
  }, [hasViewerImages]);
  const userImageLayoutClass =
    userImages.length === 1
      ? "is-single"
      : userImages.length === 2
        ? "is-pair"
        : "is-grid";

  return (
    <article
      className={message.role === "USER" ? "notion-turn is-user motion-page-enter" : "notion-turn motion-page-enter"}
      data-message-id={message.id}
    >
      <div className={message.role === "USER" ? "user-turn-column w-full min-w-0" : "w-full min-w-0"}>
        {/* 自分の発言にはラベルを付けない。回答の上は製品名を繰り返さず、選んだ AI キャラクターと必要なモデル名だけを出す。 */}
        {message.role === "ASSISTANT" && (
          <>
            <span className="sr-only">{t("AI reply")}</span>
            <div className="reply-header-slot" aria-hidden={hideAssistantHeader} inert={hideAssistantHeader}>
              <div>
                {retainedLabel !== null && (
                  <div className="notion-role-label is-assistant">
                    <ReplyAvatar size={characterSize} layout="chat" state={avatarState}
                      animated={avatarState !== "idle" && avatarState !== "hidden"} />
                    {retainedLabel && <span className="notion-role-model">{retainedLabel}</span>}
                  </div>
                )}
              </div>
            </div>
            {(shouldShowActivity || fadingWait) && (
              <div className="reply-header-slot" aria-hidden={fadingWait} inert={fadingWait}>
                <div>
                  <ChatActivity steps={activity} drawingImage={shouldShowImagePreview} isThinking={shouldShowThinking || fadingWait}
                    seconds={fadingWait ? (waitingSeconds < 0 ? null : waitingSeconds) : activitySeconds} />
                </div>
              </div>
            )}
          </>
        )}
        {message.role === "ASSISTANT" ? (
          <div className="markdown-body">
            {(hasGeneratedImages || shouldShowImagePreview) && (
              <div className="generated-image-grid">
                <GeneratedImageCard image={generatedImages[0]} onOpen={(image, opener) => setViewerState({ image, opener })} />
                {generatedImages.slice(1).map((item) => (
                  <GeneratedImageCard key={item.id} image={item} onOpen={(image, opener) => setViewerState({ image, opener })} />
                ))}
              </div>
            )}
            {markdown && !awaitingMarkdown && (
              // 本文の揃った回答は、本文の一部を選ぶと「NoteFable に聞く」で引用できる（quote-selection.tsx）。提案カードは対象外。
              <div data-answer-markdown="" data-quotable={shouldShowAnswerActions && hasAnswer ? "" : undefined}>
                <AssistantMarkdown content={message.usageLimit || message.storageLimit ? t(message.content) : citations?.body ?? markdown} />
              </div>
            )}
            {/* Never let an unfinished code fence absorb the notice into its Copy code action. */}
            {interrupted && failure && !awaitingMarkdown && <p>{failureText(failure.detail, t)}</p>}
            {proposals.map((proposal) => <PageProposal key={proposal.id} proposal={proposal} />)}
          </div>
        ) : (
          <>
            {userImages.length > 0 && (
              // 添付画像は本文吹き出しの外に独立して並べ、テキスト吹き出しと分離する（ChatGPT / Gemini / Claude と同型）。
              <div className={`user-image-attachments ${userImageLayoutClass}`}>
                {userImages.map((attachment) => {
                  // 送信直後は previewUrl、履歴取得後はサーバーの dataUrl を使う。
                  const imageUrl = attachment.previewUrl ?? attachment.dataUrl!;
                  const cachedAspect =
                    userImages.length === 1
                      ? (singleImageAspectCache.get(attachment.id) ?? singleImageAspectCache.get(imageUrl))
                      : undefined;
                  return (
                    <button
                      key={attachment.id}
                      type="button"
                      className={`user-image-thumb-trigger ${userImageLayoutClass}`}
                      aria-label={t("Open image")}
                      title={attachment.filename}
                      {...IMAGE_VIEWER_INTENT_HANDLERS}
                      onClick={(event) =>
                        setViewerState({
                          image: {
                            id: attachment.id,
                            src: imageUrl,
                            alt: attachment.filename || t("Image"),
                            mimeType: attachment.mimeType,
                            downloadName: attachment.filename || `notefable-${attachment.id}.png`,
                          },
                          opener: event.currentTarget,
                        })
                      }
                    >
                      <Image
                        ref={markImageLoadedIfComplete}
                        src={imageUrl}
                        alt={attachment.filename}
                        width={560}
                        height={560}
                        unoptimized
                        className={`user-image-thumb ${userImageLayoutClass}`}
                        style={cachedAspect ? { aspectRatio: cachedAspect } : undefined}
                        onLoad={(event) => {
                          markImageLoaded(event);
                          if (userImages.length === 1) {
                            const img = event.currentTarget;
                            rememberSingleImageAspect(attachment.id, imageUrl, img.naturalWidth, img.naturalHeight);
                          }
                        }}
                      />
                    </button>
                  );
                })}
              </div>
            )}
            {userFiles.length > 0 && (
              <div className="user-file-attachments">
                {userFiles.map((attachment) => (
                  <SentFileCard
                    key={attachment.id}
                    filename={attachment.filename}
                    mimeType={attachment.mimeType}
                    size={attachment.size}
                  />
                ))}
              </div>
            )}
            {!!message.pages?.length && (
              // 発言に添付したノート。押すとそのノートを開く（ゴミ箱に入ったノートはサーバーが返さない）。
              // 文字の大きさは ul に付ける（base.css の button { font: inherit } がレイヤー外で、button の text-xs より強いため）。
              <ul className="user-page-attachments text-xs" aria-label={t("Attached pages")}>
                {message.pages.map((page) => (
                  <li key={page.id} className="min-w-0 max-w-full">
                    <button
                      type="button"
                      onClick={() => window.dispatchEvent(new CustomEvent("notefable:open-note", { detail: { id: page.id } }))}
                      className="inline-flex max-w-full items-center gap-1 rounded-lg border border-[var(--notion-border)] bg-[var(--notion-sidebar)] px-2.5 py-1 text-[var(--notion-muted)] hover:bg-[var(--notion-hover)]"
                    >
                      {page.icon ? <span aria-hidden="true"><NoteIcon icon={page.icon} /></span> : <PageKindIcon kind={page.kind} size={12} aria-hidden="true" />}
                      <span className={pageTitleClassName("truncate", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {editing && actions ? (
              <div className="notion-user-block is-editing">
                <UserMessageEditor initial={editDraft ?? message.content}
                  onCancel={() => { setEditing(false); if (editDraft !== undefined) actions.dismissEditDraft(); }}
                  onSubmit={(text) => { setEditing(false); actions.edit(message.id, text); }} />
              </div>
            ) : message.content ? (
              <div className="notion-user-block">
                <div className="text-[15px] leading-7 text-[var(--notion-text)]">
                  {userQuote.quote && (
                    // 回答から引用して聞いた発言は、先頭の引用を本文と分けて灰色で出す（省略せず全文）。
                    <div className="chat-quote is-sent mb-2"><span className="chat-quote-text">{userQuote.quote}</span></div>
                  )}
                  <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{userQuote.body}</div>
                </div>
              </div>
            ) : null}
          </>
        )}
        {shouldShowAnswerActions && sessionId && (
          <AnswerActions messageId={message.id} content={hasAnswer ? markdown : ""} sessionId={sessionId} conversationTitle={conversationTitle}
            savedPageId={message.savedPageId} renderKey={message.renderKey} versions={message.versions} actions={actions} sources={sources} />
        )}
        {shouldReserveAnswerActions && (
          <div className="answer-actions answer-actions-placeholder" aria-hidden="true" />
        )}
        {/* 操作行の出ない回答（本文の無い回答）にも、別の版があれば切り替えだけは出す。 */}
        {message.role === "ASSISTANT" && !shouldShowAnswerActions && !shouldShowReportOnly && !isGenerating && !awaitingMarkdown && message.versions && actions && (
          <div className="answer-actions"><VersionNav versions={message.versions} onShow={actions.showVersion} /></div>
        )}
        {shouldShowReportOnly && <ReportAnswerButton messageId={message.id} sources={sources}
          navigation={message.versions && actions && <VersionNav versions={message.versions} onShow={actions.showVersion} />} />}
        {assistantFiles.length > 0 && (
          // アシスタント側の通常添付は統一ファイルカードとして表示する。
          <div className="mt-3 flex flex-wrap gap-2">
            {assistantFiles.map((attachment) => (
              <SentFileCard
                key={attachment.id}
                filename={attachment.filename}
                mimeType={attachment.mimeType}
                size={attachment.size}
              />
            ))}
          </div>
        )}
        {message.role === "USER" && actions && !editing && isSavedMessageId(message.id) && (
          <UserTurnActions content={message.content} versions={message.versions} canEdit={canEdit}
            onEdit={() => setEditing(true)} onShowVersion={actions.showVersion} />
        )}
      </div>
      {viewerState && (
        <LazyImageViewer
          image={viewerState.image}
          returnFocusTo={viewerState.opener}
          onClose={() => setViewerState(null)}
          onLazyDismiss={() => setViewerState(null)}
        />
      )}
    </article>
  );
}, areChatMessagePropsEqual);

function areChatMessagePropsEqual(previous: ChatMessageProps, next: ChatMessageProps) {
  // 大きな Markdown や画像を含むメッセージは再描画コストが高い。
  // 通常は message オブジェクトが変わった時だけ描画し、待機中アシスタントだけ秒数更新で再描画する。
  // 生成中に届いた分（live）は、この比較を通らずに発言の中で読む。
  if (
    previous.message !== next.message ||
    previous.isStreaming !== next.isStreaming ||
    previous.live !== next.live ||
    previous.thinkingStartedAt !== next.thinkingStartedAt ||
    previous.characterSize !== next.characterSize ||
    previous.isGenerating !== next.isGenerating ||
    previous.sessionId !== next.sessionId ||
    previous.conversationTitle !== next.conversationTitle ||
    previous.actions !== next.actions ||
    previous.canEdit !== next.canEdit ||
    previous.editDraft !== next.editDraft ||
    previous.characterState !== next.characterState
  ) {
    return false;
  }

  const isWaitingAssistant =
    // 空本文のアシスタントがストリーミング中なら、経過秒数の更新だけは再描画対象にする。
    next.message.role === "ASSISTANT" &&
    next.message.content.length === 0 &&
    !next.message.generatedImages?.length &&
    next.isStreaming;

  return !isWaitingAssistant || previous.thinkingSeconds === next.thinkingSeconds;
}
