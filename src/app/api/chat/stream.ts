import type { AutoApply } from "@/lib/ai-auto-apply";
import { imageModelLabel } from "@/lib/image-model";
import { releaseUnsavedImages } from "@/lib/chat-send-failure";
import { imageTool, stageChatImage, withImageTool } from "./image-tool";
import { hasWebpageCall, webpageTool, withWebpageReader } from "@/lib/webpage-tool";
import { isAccountUser } from "@/lib/auth";
import { refundUsage } from "@/lib/usage-limits";
import { pageToolDefinitions } from "@/lib/page-ai/tools";
import { withNotes, type UserTimeZone } from "@/lib/chat-turn-context";
import type { Locale } from "@/lib/i18n/locale";
import { STOP_DRAIN_GRACE_MS } from "@/lib/chat-tools";
import { ToolBudget } from "@/lib/tool-budget";
import { toDbReasoning } from "@/lib/models";
import { prisma } from "@/lib/prisma";
import { applyActivityEvent, contextActivityEvent, discardActivitySteps, parseActivityEvent, type ActivityEvent, type ActivityStep } from "@/lib/chat-activity";
import { chatStreamDone } from "@/lib/chat-turn-done";
import type { ProjectContext } from "@/lib/chat-project-context";
import type { AttachedContextNote } from "@/lib/chat-attached-notes";
import { consumeSseData } from "@/lib/sse";
import { ToolMarkupGuard } from "@/lib/tool-markup-guard";
import { AnswerImageGuard } from "@/lib/answer-image-guard";
import { newAnswerStats } from "@/lib/answer-stats";
import { UpstreamError } from "@/lib/upstream-fetch";
import {
  parseDeepSeekResponsesDeltaFromEvent,
  type DeepSeekResponsesEvent,
} from "@/lib/deepseek-responses";
import type { WebSearchMode } from "@/lib/web-search";
import { msg, fmt } from "@/lib/i18n/translate";
import { logHarness, safeErrorFields } from "@/lib/harness-log";
import { estimateTokens, fitHistory } from "@/lib/context-budget";
import type { PageKind } from "@/lib/page-kinds";
import {
  encodeActivityStreamEvent,
  encodeImageGeneratingStreamEvent,
  encodeDoneStreamEvent,
  encodeTextStreamEvent,
  formatWebCitations,
  getErrorMessage,
  getWebCitation,
  parseResponsesDelta,
  routeFailureKind,
  type ResponsesStreamEvent,
} from "./wire";
import { newAnswerId, saveAssistant, saveGeneratedTitle, SessionGoneError } from "./persistence";
import { openProviderStream } from "./providers";
import { createToolRunner, resolveSelectionContext } from "./tool-runner";
import { splitQuotedMessage } from "@/lib/chat-quote";
import type { PreparedChatTurn } from "./prepare";

// 利用者が「停止」を押したかを見に行く間隔。停止は別のリクエスト（POST /api/sessions/:id/stop）で会話に書かれる。
export const STOP_POLL_MS = 1000;
// 回答の期限で打ち切ったときの失敗の説明。
const DEADLINE_MESSAGE = msg("This answer took too long and was stopped. Ask for a smaller part, or try again.");
// 回答を DB に保存できなかったときの失敗の説明（Prisma の例外文には問い合わせの引数が入るので、そのまま見せない）。
const SAVE_FAILED_MESSAGE = msg("This answer could not be saved. Please try again.");
// 読み手がいなくなった（切断）ときの失敗の説明（中断の例外文は翻訳できないので、そのまま見せない）。
const CONNECTION_CLOSED_MESSAGE = msg("The connection was closed before the answer finished.");

export type ChatInstructionOptions = {
  webSearchMode: WebSearchMode;
  pageTools?: boolean;
  imageTools?: boolean;
  linkCount?: number;
  note?: { id: string; title: string; kind?: PageKind; continuedInChats?: boolean };
  project?: ProjectContext | null;
  customInstructions?: string | null;
  attachedNotes?: AttachedContextNote[];
  selection?: { text: boolean; ids: string[] } | null;
  attachedSelection?: { id: string; title: string; kind: PageKind; ids: string[] } | null;
  autoApply?: AutoApply;
  preview?: boolean;
  uiLocale?: Locale;
  now?: Date;
  zone?: UserTimeZone;
};

// 前処理済みの送信内容から上流 AI ストリームを開き、SSE の中継・停止/期限の制御・回答の保存までを行う。
// 呼び出しから new ReadableStream の start() まで await を挟まない。
export function streamChatAnswer(
  turn: PreparedChatTurn,
  request: Request,
  buildInstructions: (options: ChatInstructionOptions) => string,
): ReadableStream<Uint8Array> {
  const {
    deadlineAt,
    drainCutoffAt,
    requestedAt,
    zone,
    uiLocale,
    message,
    links,
    noteId,
    noteSelection,
    selectionPageId,
    selectionIds,
    autoApply,
    model,
    upstreamModel,
    modelOption,
    reasoning,
    webSearchMode,
    rerun,
    pageIds,
    user,
    note,
    usageTicket,
    sessionId,
    stopBaseline,
    contextNote,
    projectContext,
    hasAttachments,
    userMessageId,
    replacedIds,
    rerunSelection,
    isFirstMessage,
    placeholderTitle,
    attachedNotes,
    restoredItems,
    coveredMessageIds,
    historyInput,
    currentTurn,
    tail,
    currentWithoutHistoryImages,
  } = turn;

  // 上流 API の byte stream を文字列として読むためのデコーダー。
  const decoder = new TextDecoder();
  // クライアントへ返す text/plain stream を byte stream に戻すためのエンコーダー。
  const encoder = new TextEncoder();
  // ストリーム中にクライアントへ返したアシスタント本文の累積値。完了後に DB へ保存する。
  let assistantText = "";
  // 本文または編集案を実際に利用者へ送れたか。取り消しで送る前に失敗したら、作りかけがあっても回数は戻す。
  let delivered = false;
  // SSE の 1 行が chunk の境界で分断されることがあるため、未処理の末尾を保持する。
  let buffer = "";
  // AI タイトル生成の完了待ち。ストリームを閉じる前に待ち、完了イベント（とクライアントの一覧再取得）に間に合わせる。
  let titleTask: Promise<{ title?: string; icon?: string }> = Promise.resolve({});
  let providerContext: string | undefined;
  // 回答前の推論要約・検索・ツールの途中経過。画面と同じ形で積み上げ、回答と一緒に保存して再読み込み後も見られるようにする。
  let activitySteps: ActivityStep[] = [];
  // リクエスト開始から本文の最初の差分が届くまでの時間（「Thought for Ns」用）。
  const streamStartedAt = Date.now();
  let thinkingMs: number | undefined;
  // この回答の中で出た編集案・新規ノート案。回答を保存したあとで、その回答に紐付ける。
  const proposalIds: string[] = [];
  // 利用者が「停止」を押したとき、または読み手がいなくなった（切断）ときに、上流への要求と以後の処理を止める。
  const stop = new AbortController();
  const stopOnDisconnect = () => stop.abort();
  if (request.signal.aborted) stop.abort();
  else request.signal.addEventListener("abort", stopOnDisconnect, { once: true });
  // 「停止」を押して止まったか。切断とは扱いが違う：停止は届いた分をそのまま回答として残し、切断は途中で失敗した回答として残す。
  let userStopped = false;
  // 生成中に別の端末で会話自体が削除されたか（停止とは別に扱い、削除済みの会話へ保存を試みない）。
  let sessionDeleted = false;

  // 保存の 1 回目が DB に届いたのに応答だけ失われたとき、送り直しで同じ回答を 2 つ作らないよう、行の ID を先に決めておく。
  const answerId = newAnswerId();

  return new ReadableStream({
    cancel() {
      stop.abort();
    },
    async start(controller) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let workspaceRunner: ReturnType<typeof createToolRunner> | undefined;
      // 回答の保存に入ったか・保存できたか。保存の失敗は Prisma の例外文ではなく登録済みの文で伝え、保存できた回答には失敗文を足さない。
      let savingAnswer = false;
      let answerSaved = false;
      let stagedImage: Awaited<ReturnType<typeof stageChatImage>> | undefined;
      // 失敗の処理に入ったか。入ったあとに届いた停止・期限・切断は、回答の扱い（失敗・停止・期限・切断）を変えない。
      let settled = false;
      // 「停止」は別のリクエストで会話に書かれる。値が変わったら止める。
      let checkingStop = false;
      const stopPoll = setInterval(() => {
        if (checkingStop || stop.signal.aborted) return;
        checkingStop = true;
        prisma.session.findUnique({ where: { id: sessionId }, select: { stopRequestedAt: true } })
          .then((row) => {
            // 保存に入ったあとの停止は見ない（保存の失敗を停止として扱って、失敗文を隠さないように）。
            // ほかの理由（期限・切断）で止めたあと、失敗の処理に入ったあとに届いた停止も見ない。
            // 止めた理由は先に来た 1 つだけにする（期限・失敗の扱いと停止の扱いが混ざらないように）。
            if (settled || savingAnswer || stop.signal.aborted) return;
            if (!row) {
              sessionDeleted = true;
              proposalsClosed = true;
              toolCutoff.abort();
              stop.abort();
              return;
            }
            if ((row.stopRequestedAt?.getTime() ?? 0) === stopBaseline) return;
            userStopped = true;
            stop.abort();
          })
          .catch(() => { /* 見に行けなかったら次の回で見る */ })
          .finally(() => { checkingStop = false; });
      }, STOP_POLL_MS);
      // 回答の期限。過ぎたら停止と同じく上流とツールを止め、届いた分に期限切れの説明を付けて保存する。
      // （ループは期限の少し前からツールなしのまとめに入るので、ふつうはここまで来ない。）
      let deadlineReached = false;
      const deadlineTimer = setTimeout(() => {
        if (stop.signal.aborted) return;
        deadlineReached = true;
        stop.abort();
      }, Math.max(0, deadlineAt - Date.now()));
      // 止められたあと（停止・期限・切断）に、実行中の提案のツールを待つ上限。期限のときは drainCutoffAt まで、停止・切断のときは
      // STOP_DRAIN_GRACE_MS だけ待つ（停止がすぐ効くように）。過ぎたら上流の読み取りを打ち切り、あるものを保存する（関数の上限までに
      // 保存を必ず終える）。提案のツールにも toolCutoff で知らせ、誰にも届かない提案を新しく保存・適用させない。
      const toolCutoff = new AbortController();
      let drainCut = false;
      // 回答に付ける提案の一覧を締めたか（打ち切ったとき・失敗の処理に入ったとき）。締めたあとに終わった提案は一覧に足さない。
      // 返金・保存・紐付け・ログが同じ一覧を見るようにする（打ち切りのあとに終わった提案は回答に付かない）。
      let proposalsClosed = false;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const startDrainTimer = () => {
        const until = deadlineReached ? drainCutoffAt : Math.min(Date.now() + STOP_DRAIN_GRACE_MS, drainCutoffAt);
        drainTimer = setTimeout(() => {
          drainCut = true;
          proposalsClosed = true;
          toolCutoff.abort();
          // 待っている読み取りを終わらせる（ツールのループのストリームを取り消す）。
          void reader?.cancel().catch(() => {});
        }, Math.max(0, until - Date.now()));
      };
      // 読み終えたら（保存に入る前に）呼ぶ。保存の途中で打ち切りが起きないようにする。
      const endDrainTimer = () => {
        stop.signal.removeEventListener("abort", startDrainTimer);
        clearTimeout(drainTimer);
      };
      if (stop.signal.aborted) startDrainTimer();
      else stop.signal.addEventListener("abort", startDrainTimer, { once: true });
      // 読み手がいなくなったあとの書き込みは捨てる（閉じたストリームへの書き込みで保存処理まで止まらないように）。届いたら true。
      const emit = (chunk: string) => {
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          // 読み手がいない
          return false;
        }
      };
      const close = () => {
        try { controller.close(); } catch { /* すでに閉じている */ }
      };
      // 本文の差分を画面へ流し、保存する本文にも足す。画面へ流せなかった分は、見えていないので保存も数えもしない。
      const forwardText = (delta: string) => {
        if (!delta) return;
        thinkingMs ??= Date.now() - streamStartedAt;
        if (!emit(encodeTextStreamEvent(delta))) return;
        assistantText += delta;
        if (delta.trim()) delivered = true;
      };
      // ほかのサイトの画像はリンクにしてから流す（iOS と保存済みの本文も、表示しただけで外へ送らないように）。
      const imageGuard = new AnswerImageGuard();
      // 回答の集計（上流への要求・送り直し・トークン・ツールの結果）と、終わり方。最後に chat.answer のログ 1 行にする。
      const stats = newAnswerStats();
      const budget = new ToolBudget({
        deadlineAt, contextWindow: modelOption.tokenLimits?.contextWindow,
        pendingRefs: () => workspaceRunner?.pendingRefs() ?? [],
      });
      let outcome = "completed";
      try {
        // 前処理の間にすでに切断されていたら、上流への要求を始めずに終了する。
        stop.signal.throwIfAborted();
        // 使ったプロジェクトの指示とノートを、最初の途中経過として流す。回答と一緒に保存され、再読み込み後も出典を見られる。
        const contextEvent = projectContext
          ? contextActivityEvent({
              projectName: projectContext.projectName,
              hasInstructions: !!projectContext.instructions,
              notes: projectContext.notes.map((item) => ({
                id: item.id,
                title: item.title,
                ...(item.kind && item.kind !== "note" ? { kind: item.kind } : {}),
                ...(item.icon ? { icon: item.icon } : {}),
                ...(item.truncated ? { truncated: true } : {}),
              })),
              ...(projectContext.files?.length
                ? { files: projectContext.files.map((item) => ({ id: item.id, filename: item.filename, ...(item.truncated ? { truncated: true } : {}) })) }
                : {}),
            })
          : null;
        if (contextEvent) {
          activitySteps = applyActivityEvent(activitySteps, contextEvent);
          emit(encodeActivityStreamEvent(contextEvent));
        }
        // OpenAI と DeepSeek はストリーム形式が少し違う。
        // この API で差分を吸収し、フロントエンドには常にプレーンテキストの連続 chunk として返す。
        const pageTools = modelOption.supportsPageTools ? pageToolDefinitions({ vision: modelOption.supportsImageInput }) : [];
        const imageTools = modelOption.supportsPageTools && !noteId && !!message;
        if (imageTools) pageTools.push(imageTool);
        const includeReader = links.length > 0 || hasWebpageCall(restoredItems);
        if (includeReader) pageTools.push(webpageTool);
        const { attachedSelection, focusSelection } = resolveSelectionContext({
          note,
          rerun,
          rerunSelection,
          selectionPageId,
          selectionIds,
          pageIds,
          attachedNotes,
          projectContext,
        });
        const instructions = buildInstructions({
          imageTools,
          linkCount: links.length,
          webSearchMode, pageTools: modelOption.supportsPageTools, note: contextNote ? { ...contextNote, continuedInChats: !note } : undefined, project: projectContext,
          // カスタム指示はログインした利用者の設定。匿名の行に値が残っていても使わない。
          customInstructions: isAccountUser(user) ? user.customInstructions : null, attachedNotes,
          selection: note && (noteSelection || selectionIds.length) ? { text: noteSelection, ids: selectionIds } : null,
          attachedSelection,
          autoApply,
          preview: pageTools.some((tool) => tool.name === "preview_page"),
          uiLocale,
          now: requestedAt,
          zone,
        });
        // 圧縮の無いモデル（DeepSeek / Gemini）は、コンテキストに収まるよう古い履歴を外す。今回の発言だけで収まらなければ失敗にする。
        let modelHistory = historyInput;
        let current = currentTurn;
        if (!modelOption.supportsCompaction && modelOption.tokenLimits) {
          const fitted = fitHistory({
            history: historyInput,
            current,
            currentWithoutHistoryImages,
            fixedTokens: estimateTokens(instructions) + estimateTokens(JSON.stringify(pageTools)) + estimateTokens(tail),
            contextWindow: modelOption.tokenLimits.contextWindow,
            maxOutputTokens: modelOption.tokenLimits.maxOutputTokens,
            provider: modelOption.provider,
          });
          if (fitted.dropped) logHarness("chat.history_trimmed", { provider: modelOption.provider, model, dropped: fitted.dropped, kept: historyInput.length - fitted.dropped });
          modelHistory = fitted.history;
          current = fitted.current;
        }
        // Claude は注記の直前にキャッシュの区切りを置くので、末尾の注記を別に渡す。
        const input = [...modelHistory, current];
        const inputWithTail = [...modelHistory, { ...current, content: withNotes(current.content, { after: tail }) }];
        workspaceRunner = modelOption.supportsPageTools
          ? createToolRunner({
              userId: user.id,
              userRequest: splitQuotedMessage(message).body,
              automatic: turn.automatic,
              deadlineAt,
              canCorrectDraft: () => !stop.signal.aborted && budget.canCorrectDraft(),
              uiLocale,
              sessionId,
              replacedIds,
              autoApply,
              panelPageId: noteId ?? undefined,
              vision: modelOption.supportsImageInput,
              imageInput: { provider: modelOption.provider, messages: input },
              focusSelection,
              cutoffSignal: toolCutoff.signal,
              isClosed: () => proposalsClosed,
              onProposalId: (id) => { proposalIds.push(id); },
            })
          : undefined;
        const images = workspaceRunner && imageTools ? withImageTool(workspaceRunner) : undefined;
        const runner = images?.run ?? workspaceRunner;
        const runTool = includeReader ? withWebpageReader(links, stop.signal, runner, modelOption.tokenLimits?.contextWindow) : runner;
        const upstream = await openProviderStream({
          modelOption,
          upstreamModel,
          instructions,
          input,
          inputWithTail,
          tail,
          reasoning,
          webSearchMode,
          pageTools,
          restoredItems,
          coveredMessageIds,
          userId: user.id,
          sessionId,
          runTool,
          signal: stop.signal,
          deadlineAt,
          stats, budget,
          onProviderContext: (context) => { providerContext = context; },
        });
        if (isFirstMessage) {
          titleTask = saveGeneratedTitle({
            sessionId,
            userId: user.id,
            placeholder: placeholderTitle,
            provider: modelOption.provider,
            model: upstreamModel,
            message,
          });
        }
        // 上流 AI からの SSE を読み取る reader。
        reader = upstream.getReader();
        const guard = modelOption.provider === "deepseek" ? new ToolMarkupGuard() : null;
        let completed = false;
        const webCitations = new Map<string, string>();

        const forwardData = (data: string[]) => {
          for (const payload of data) {
            const event = JSON.parse(payload) as ResponsesStreamEvent & DeepSeekResponsesEvent & Parameters<typeof parseActivityEvent>[0] & { ids?: unknown };
            // ラウンドを送り直した：失敗した試行の推論・検索を保存する途中経過から外す（画面へは流さない）。
            const kept = discardActivitySteps(activitySteps, event);
            if (kept) {
              activitySteps = kept;
              continue;
            }
            // 推論要約や検索の動きは、本文とは別の途中経過イベントとして流す。
            const activity = parseActivityEvent(event);
            if (activity) {
              activitySteps = applyActivityEvent(activitySteps, activity);
              const sent = emit(encodeActivityStreamEvent(activity));
              if (sent && (activity.type === "proposal" || activity.type === "create_proposal")) delivered = true;
            }
            const citation = getWebCitation(event);
            if (citation) webCitations.set(citation.url, citation.title);
            // プロバイダー別の形式から、画面に出す本文差分だけを取り出す。
            const delta =
              modelOption.provider === "deepseek"
                ? parseDeepSeekResponsesDeltaFromEvent(event)
                : parseResponsesDelta(event);
            if (event.type === "response.completed") completed = true;
            forwardText(imageGuard.push(guard ? guard.push(delta) : delta));
          }
        };

        // 止められたあと（停止・期限・切断）の読み残し。本文は足さず、ツールの途中経過と提案だけを流す。
        // 実行中だった提案のツール（propose_* など）は止めずに実行させるので、ループが閉じるまで（待つ上限まで）読み、
        // できた提案を画面へ届けて回答に紐付ける（読み切らずに保存すると、提案だけが回答なしで残る）。
        const forwardToolActivity = (data: string[]) => {
          for (const payload of data) {
            let event: unknown;
            try { event = JSON.parse(payload); } catch { continue; }
            const type = (event as { type?: unknown } | null)?.type;
            if (typeof type !== "string" || !type.startsWith("notefable.")) continue;
            // 止める前に送り直しを決めていたラウンドの、失敗した試行の推論・検索は、ここでも保存から外す。
            const kept = discardActivitySteps(activitySteps, event as { type?: unknown; ids?: unknown });
            if (kept) {
              activitySteps = kept;
              continue;
            }
            const activity = parseActivityEvent(event as Parameters<typeof parseActivityEvent>[0]);
            if (!activity) continue;
            activitySteps = applyActivityEvent(activitySteps, activity);
            const sent = emit(encodeActivityStreamEvent(activity));
            if (sent && (activity.type === "proposal" || activity.type === "create_proposal")) delivered = true;
          }
        };
        const drainAfterStop = async (first: Uint8Array | undefined) => {
          let chunk = first;
          while (chunk) {
            buffer += decoder.decode(chunk, { stream: true });
            const batch = consumeSseData(buffer);
            buffer = batch.remainder;
            forwardToolActivity(batch.data);
            const next = await reader!.read();
            chunk = next.done ? undefined : next.value;
          }
          forwardToolActivity(consumeSseData(buffer + decoder.decode(), true).data);
          buffer = "";
        };

        while (true) {
          const { done, value } = await reader.read();
          // 止められたあとに届いた分は、本文に足さない。done でも buffer に残った未フラッシュのツール途中経過は流す。
          if (stop.signal.aborted) {
            if (!sessionDeleted) await drainAfterStop(done ? undefined : value);
            throw new Error(CONNECTION_CLOSED_MESSAGE);
          }
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          // 最後の未完成行は次の chunk と結合する。
          const batch = consumeSseData(buffer);
          buffer = batch.remainder;
          forwardData(batch.data);
        }

        // TextDecoder 内の未確定 byte と、改行なしで終わる最後の data 行を処理する。
        buffer += decoder.decode();
        const finalBatch = consumeSseData(buffer, true);
        buffer = finalBatch.remainder;
        forwardData(finalBatch.data);

        const imageRequest = images?.request();
        if (imageRequest && completed) {
          // Start the card before any caption. This also flushes X-Session-Id for Stop.
          thinkingMs ??= Date.now() - streamStartedAt;
          emit(encodeImageGeneratingStreamEvent());
          if (imageRequest.answer) {
            const text = (assistantText.trim() ? "\n\n" : "") + imageRequest.answer;
            forwardText(imageGuard.push(guard ? guard.push(text) : text));
          }
        }
        if (guard) {
          if (!completed) throw new Error(msg("DeepSeek stream ended before completion. Please retry."));
          forwardText(imageGuard.push(guard.finish()));
        }
        // 画像の書き方を決めるために待っていた末尾を流す（空かどうかの判定より前に）。
        forwardText(imageGuard.finish());
        if (guard) {
          // 本文が無くても、編集案・新規ページ案を出していれば正常な回答（Claude・GPT と同じ規則）。
          if (!assistantText.trim() && !proposalIds.length && !imageRequest) throw new Error(msg("DeepSeek returned an empty response. Please retry."));
        }
        if (modelOption.provider !== "deepseek") {
          if (!completed) throw new Error(msg("Response stream ended before completion. Please retry."));
          if (!assistantText.trim() && !proposalIds.length && !imageRequest) throw new Error(msg("The model returned an empty response. Please retry."));
        }

        if (imageRequest) {
          stagedImage = await stageChatImage(turn, request, imageRequest, stop.signal);
          stop.signal.throwIfAborted();
        }

        // 読み終えたので、保存の途中で期限や停止による打ち切りが起きないようにする。
        clearTimeout(deadlineTimer);
        clearInterval(stopPoll);
        endDrainTimer();
        // Source links alone are not a textual answer. Keep image-only turns
        // out of the text action row and return their chat reservation.
        if (!stagedImage || assistantText.trim()) forwardText(formatWebCitations(webCitations));

        // ユーザーに実際に流した本文だけをアシスタント発言として保存する。
        savingAnswer = true;
        const saved = await saveAssistant({
          sessionId,
          userId: user.id,
          userMessageId,
          answerId,
          content: assistantText,
          activitySteps,
          thinkingMs,
          model,
          reasoning,
          proposalIds,
          providerContext,
          image: stagedImage?.attachment,
          strictProposals: true,
        });
        // 保存できた回答のあとで何かが失敗しても、保存済みの回答に失敗文は足さない。
        answerSaved = true;
        if (stagedImage) {
          if (!assistantText.trim() && !proposalIds.length) await refundUsage(usageTicket);
          delivered = true;
        }

        const titled = await titleTask;
        // 題名は、この送信で付けたとき（最初の発言）だけ送る。送る直前の行の題名を読み、生成中に利用者が付けた名前を
        // 古い題名で戻させない。読めなければ書いたときの値（AI の題名、無ければ仮題名）。
        let title: string | undefined;
        if (isFirstMessage) {
          try {
            const row = await prisma.session.findFirst({ where: { id: sessionId, userId: user.id }, select: { title: true } });
            title = row?.title;
          } catch {
            // 題名が読めなくても回答は保存済み。完了イベントは書いたときの値で送る。
          }
          title ??= titled.title ?? saved.touched?.title;
        }
        // 保存した発言と回答の ID、会話の題名と更新日時を最後に 1 回だけ送る。画面はこれで手元の表示を保存済みに合わせ、
        // 添付・別の版・提案が無い普通の送信なら、一覧と発言を読み直さない（docs/architecture/chat-flow.md「完成事件」）。
        emit(encodeDoneStreamEvent(chatStreamDone({
          sessionId,
          userMessageId,
          assistantMessageId: saved.id,
          parentId: saved.parentId,
          active: saved.active ?? true,
          // 取り直した行（同じ ID で保存済みだった）では木を見ていないので、読み直してもらう。
          versions: saved.versions ?? true,
          attachments: hasAttachments || !!stagedImage,
          ...(stagedImage && saved.active === true ? { generatedImage: {
            id: stagedImage.attachment.id,
            dataUrl: `/api/attachments/${stagedImage.attachment.id}/image`,
            mimeType: stagedImage.attachment.mimeType,
            modelLabel: imageModelLabel(stagedImage.attachment.imageModel),
          } } : {}),
          proposals: proposalIds.length,
          thinkingMs,
          // 保存したモデルと推論の強さ（送った値が使えず既定に戻ったときも、画面の表示を保存済みに合わせる）。
          model,
          reasoningEffort: toDbReasoning(reasoning),
          updatedAt: saved.touched?.updatedAt,
          title,
          icon: titled.icon,
        })));
      } catch (error) {
        // 回答の扱いをここで決める。このあとに届いた停止・期限・切断では変えない（止めた理由は先に来た 1 つだけ）。
        settled = true;
        clearInterval(stopPoll);
        clearTimeout(deadlineTimer);
        request.signal.removeEventListener("abort", stopOnDisconnect);
        endDrainTimer();
        const userStoppedFirst = userStopped;
        const sessionDeletedFirst = sessionDeleted || error instanceof SessionGoneError;
        const deadlineFirst = deadlineReached;
        const abortedFirst = stop.signal.aborted;
        // 回答に付ける提案の一覧を締める（読み取りを止めるのを待つ間に終わった提案も足さない）。
        // 実行中の提案のツールにも知らせ、締めたあとに保存・自動適用させない（カードも元に戻すも無い変更を残さない）。
        proposalsClosed = true;
        toolCutoff.abort();
        // 異常出力を検出したら上流の読み取りも止める。
        await reader?.cancel().catch(() => {});
        if (answerSaved) {
          logHarness("chat.after_save_failed", safeErrorFields(error), "error");
          return;
        }
        if (stagedImage) {
          await refundUsage(stagedImage.ticket);
          await releaseUnsavedImages([stagedImage.attachment.imageStoragePath], sessionId);
        }
        if (sessionDeletedFirst) {
          outcome = "session_deleted";
          if (!delivered && !proposalIds.length) await refundUsage(usageTicket);
          await titleTask;
          return;
        }
        // 画像の書き方を決めるために待っていた末尾も、届いた本文として流して残す（閉じていない書き方はリンク側に倒してある）。
        // 停止・切断のあとは流さない（停止のあとに本文を足さない。利用者に見えなかった末尾は保存も数えもしない）。期限は読み手がいるので流す。
        if (!abortedFirst || deadlineFirst) forwardText(imageGuard.finish());
        if (userStoppedFirst) {
          outcome = "stopped";
          // 利用者が「停止」を押した：届いた分だけを回答として残す。失敗ではないので、エラー文は足さない。
          // 何も届いていなければ何も保存せず、回数も戻す（再生成なら、元の回答が表示のまま残る）。提案を作っていれば回答に残すので戻さない。
          if (!delivered && !proposalIds.length) await refundUsage(usageTicket);
          thinkingMs ??= Date.now() - streamStartedAt;
          if (assistantText.trim() || proposalIds.length) {
            await saveAssistant({
              sessionId,
              userId: user.id,
              userMessageId,
              answerId,
              content: assistantText,
              activitySteps,
              thinkingMs,
              model,
              reasoning,
              proposalIds,
            }).catch((saveError: unknown) => logHarness("chat.save_failed", { phase: "stopped", ...safeErrorFields(saveError) }, "error"));
          }
          await titleTask;
          return;
        }
        // 上流 API が途中で失敗しても、すでにユーザーへ返した本文は失わない。
        // 途中本文があれば末尾にエラー文を追記し、画面表示と DB 履歴が同じ内容になるよう保存する。
        // 期限で打ち切ったときは、中断の例外ではなく期限切れの説明にする。切断も中断の例外文（翻訳できない）ではなく登録済みの文にする。
        const detail = deadlineFirst ? DEADLINE_MESSAGE : savingAnswer ? SAVE_FAILED_MESSAGE
          : abortedFirst ? CONNECTION_CLOSED_MESSAGE : getErrorMessage(error);
        // 読み手がいなくなった（切断）のは失敗ではないが、ほかと分けて数える。
        outcome = deadlineFirst ? "deadline" : savingAnswer ? "save_failed" : abortedFirst ? "disconnected"
          : `failed:${error instanceof UpstreamError ? error.category : stats.failure ?? routeFailureKind(error)}`;
        if (savingAnswer) logHarness("chat.save_failed", { phase: "answer", ...safeErrorFields(error) }, "error");
        if (deadlineFirst) logHarness("chat.deadline", { provider: modelOption.provider, model, delivered, proposals: proposalIds.length });
        const errorText = fmt("Request failed: {detail}", { detail });
        // 本文も提案も返せなかった失敗は回数に数えない（作った提案は回答に紐付けて残すので数える）。
        if (!delivered && !proposalIds.length) await refundUsage(usageTicket);
        // 本文が出る前に失敗しても、そこまでの考えた時間を残す。
        thinkingMs ??= Date.now() - streamStartedAt;
        const persistedText = assistantText
          ? `${assistantText}\n\n${errorText}`
          : errorText;
        const failure: ActivityEvent = { type: "failure", id: "request-failure", offset: persistedText.length - errorText.length, detail };
        activitySteps = applyActivityEvent(activitySteps, failure);

        emit(encodeTextStreamEvent(assistantText ? `\n\n${errorText}` : errorText));
        emit(encodeActivityStreamEvent(failure));

        // 失敗の記録も保存できなければ、ログに残して閉じる（画面には失敗文まで流してある）。
        await saveAssistant({
          sessionId,
          userId: user.id,
          userMessageId,
          answerId,
          content: persistedText,
          activitySteps,
          thinkingMs,
          model,
          reasoning,
          proposalIds,
        }).catch((saveError: unknown) => logHarness("chat.save_failed", { phase: "failure", ...safeErrorFields(saveError) }, "error"));

        await titleTask;
      } finally {
        // Unsubmitted copies also belong to this answer on normal completion.
        // Finish releasing them while the stream is still open.
        const progress = budget.report();
        await workspaceRunner?.close().catch((error: unknown) => logHarness("chat.draft_cleanup_failed", safeErrorFields(error), "error"));
        close();
        // 本文・タイトル・ツールの引数は書かない（数・ID・列挙値だけ）。
        logHarness("chat.answer", {
          sessionId, messageId: answerId, provider: modelOption.provider, model, upstreamModel, effort: reasoning,
          panel: Boolean(noteId), outcome, compactionRestored: restoredItems.length > 0, requests: stats.requests, retries: stats.retries, webSearches: stats.webSearches,
          ...progress, toolCalls: stats.tools, usage: stats.usage, requestIds: stats.requestIds,
          delivered, proposals: proposalIds.length, textChars: assistantText.length,
          // 止められたあと、実行中の提案のツールを待つ上限で打ち切ったか（そのあとに終わった提案は回答に付かない）。
          ...(drainCut ? { drainCut: true } : {}),
          ttftMs: thinkingMs, totalMs: Date.now() - requestedAt.getTime(),
        }, outcome.startsWith("failed") || outcome === "save_failed" || outcome === "deadline" ? "error" : "info");
        clearInterval(stopPoll);
        clearTimeout(deadlineTimer);
        endDrainTimer();
        reader?.releaseLock();
        // 切断の見張りを外す。これは回答が終わるまで request を参照し続ける役目も持つ：Node の Request は、オブジェクトが
        // 回収されると request.signal へ切断を伝えなくなる（参照がなくなると、途中の切断に気づけない）。
        request.signal.removeEventListener("abort", stopOnDisconnect);
      }
    },
  });
}
