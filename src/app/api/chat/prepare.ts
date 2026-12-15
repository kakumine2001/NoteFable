import { messageLinks } from "@/lib/webpage-tool";
import { releaseUnsavedImages, rolledBack, type TurnStored } from "@/lib/chat-send-failure";
import { NextResponse } from "next/server";
import { getOrCreateUser } from "@/lib/auth";
import { clientNetworkKey, consumeUsage, refundUsage, usageLimitResponse, type UsageTicket } from "@/lib/usage-limits";
import {
  AttachmentValidationError,
  buildAttachmentPrompt,
  isImageFile,
  prepareAttachments,
  validateAttachmentFiles,
  validateMultipartRequestSize,
} from "@/lib/files";
import { MAX_CLAUDE_IMAGE_BYTES, MAX_CLAUDE_IMAGE_TOTAL_BYTES, MAX_GEMINI_IMAGE_TOTAL_BYTES, MAX_UPLOAD_FILE_BYTES } from "@/lib/upload-limits";
import { loadChatUploads, parseUploadReferences } from "@/lib/chat-uploads";
import { storageLimitResponse } from "@/lib/stored-files";
import { StorageLimitError } from "@/lib/usage-plans";
import { buildHistoryInput, currentTurnNote, imageReferenceSources, type HistoryHygiene } from "@/lib/chat-history";
import { factsByMessage, loadProposalFacts } from "@/lib/chat-proposal-facts";
import { localTime, resolveTimeZone, turnTail, withNotes, type ProposalFact, type UserTimeZone } from "@/lib/chat-turn-context";
import { requestLocale } from "@/lib/page-kind-errors";
import type { Locale } from "@/lib/i18n/locale";
import type { FailureInfo } from "@/lib/failure-text";
import { restoreCompaction } from "@/lib/chat-compaction";
import { ANSWER_DEADLINE_MS, DRAIN_CUTOFF_MS } from "@/lib/chat-tools";
import {
  getModelOption,
  normalizeModel,
  normalizeReasoning,
  type ModelOption,
  type ReasoningEffort,
} from "@/lib/models";
import { prisma } from "@/lib/prisma";
import { loadProjectContext, loadProjectInstructions, type ProjectContext } from "@/lib/chat-project-context";
import { AttachedNotesError, liveOwnedNoteIds, loadAttachedNotesContext, parseAttachedNoteIds, type AttachedContextNote } from "@/lib/chat-attached-notes";
import {
  normalizeWebSearchMode,
  type WebSearchMode,
} from "@/lib/web-search";
import { msg, fmt } from "@/lib/i18n/translate";
import { logHarness, safeErrorFields } from "@/lib/harness-log";
import { getModelRegistry, upstreamModelFor } from "@/lib/model-registry";
import { newChatProjectId } from "@/lib/new-chat-project";
import type { PageKind } from "@/lib/page-kinds";
import { makeTitle, parseChatSelectionIds } from "./wire";
import {
  appendUserTurn,
  CHAT_ATTACHMENT_SELECT,
  loadFailures,
  prepareRerunTurn,
  startChatWithUserTurn,
  type SavedUserTurn,
} from "./persistence";

export type ChatNoteRef = {
  readonly id: string;
  readonly title: string;
  readonly kind: PageKind;
  readonly projectId: string | null;
};

export type PreparedChatTurn = Readonly<{
  deadlineAt: number;
  drainCutoffAt: number;
  requestedAt: Date;
  zone: UserTimeZone;
  uiLocale: Locale;
  message: string;
  links: ReturnType<typeof messageLinks>;
  noteId: string;
  noteSelection: boolean;
  selectionPageId: string;
  selectionIds: string[];
  autoApply: boolean;
  model: string;
  upstreamModel: string;
  modelOption: ModelOption;
  reasoning: ReasoningEffort;
  webSearchMode: WebSearchMode;
  rerun: boolean;
  pageIds: string[];
  user: Awaited<ReturnType<typeof getOrCreateUser>>;
  note: ChatNoteRef | null;
  usageTicket: UsageTicket;
  sessionId: string;
  stopBaseline: number;
  contextNote: ChatNoteRef | null;
  projectContext: ProjectContext | null;
  hasAttachments: boolean;
  userMessageId: string;
  replacedIds: string[];
  rerunSelection: { pageId: string; ids: string[] } | null;
  isFirstMessage: boolean;
  placeholderTitle: string;
  attachedNotes: AttachedContextNote[];
  restoredItems: Record<string, unknown>[];
  coveredMessageIds: string[];
  imageSources: { previous?: string; original?: string };
  historyInput: { role: string; content: unknown }[];
  currentTurn: { role: string; content: unknown };
  tail: string;
  currentTurnWithTail: { role: string; content: unknown };
}>;

export type PrepareChatTurnResult =
  | { response: Response }
  | { turn: PreparedChatTurn };

// ストリームを返す前に例外で失敗したとき、route.ts の兜底が片付けるもの：数えた送信回数と、保存した発言（取り消す）。
export type ChatTurnCleanup = {
  ticket?: UsageTicket;
  savedTurn?: SavedUserTurn;
  restoreOnFailure?: boolean;
  turnStored?: TurnStored;
};

// チャット送信の前処理。添付検証、所有者確認、回数予約、セッション・発言の保存、履歴と文脈の組み立てを行い、
// 早期に返す Response か、ストリームへ渡す読み取り専用の PreparedChatTurn を返す。
export async function prepareChatTurn(
  request: Request,
  cleanup: ChatTurnCleanup,
): Promise<PrepareChatTurnResult> {
  // 回答の期限はリクエストの受け付けから数える（添付の準備にかかった時間も関数の実行時間に入るため）。
  const startedAt = Date.now();
  const deadlineAt = startedAt + ANSWER_DEADLINE_MS;
  // 止められたあとに、実行中の提案のツールを待つ最後の時刻（関数の上限までに保存とタイトルの分を残す）。
  const drainCutoffAt = startedAt + DRAIN_CUTOFF_MS;
  // 今日の日付・今の時刻と、利用者の時間帯（Vercel が IP から付ける）と画面の言語。
  const requestedAt = new Date();
  const zone = resolveTimeZone(request.headers.get("x-vercel-ip-timezone"));
  const uiLocale = requestLocale(request);
  try {
    validateMultipartRequestSize(request);
  } catch (error) {
    const status = error instanceof AttachmentValidationError ? error.status : 400;
    const message =
      error instanceof AttachmentValidationError ? error.message : "Request body is too large.";

    return { response: NextResponse.json({ error: message }, { status }) };
  }

  // multipart/form-data の解析結果。本文と添付ファイルの両方をここから取り出す。
  let formData: FormData;

  try {
    formData = await request.formData();
  } catch {
    return { response: NextResponse.json({ error: msg("Invalid multipart form data.") }, { status: 400 }) };
  }

  // ユーザーが入力した本文。空白だけの送信は後続のチェックで拒否する。
  const message = String(formData.get("message") ?? "").trim();
  // 既存チャットに送る場合のセッション ID。新規チャットでは空文字になる。
  cleanup.restoreOnFailure = formData.get("restoreOnFailure") === "1";
  const sessionId = String(formData.get("sessionId") ?? "").trim();
  // ノートを開いたまま使う AI アシスタントからの送信なら、そのノートの ID。通常のチャットでは空。
  const noteId = String(formData.get("noteId") ?? "").trim();
  // ノートエディターで選択した範囲に対する依頼かどうか（noteId がある時だけ有効）。
  const noteSelection = Boolean(noteId && formData.get("noteSelection") === "1");
  // 分割表示の通常チャットで添付ページの一部分を選んだときの対象ページ ID（所有・添付済みのページのみ有効）。
  const selectionPageId = !noteId ? String(formData.get("selectionPageId") ?? "").trim() : "";
  // ホワイトボード・スライドで選んだ要素・スライドの ID（noteId または selectionPageId がある時だけ有効）。
  const selectionIds = noteId || selectionPageId ? parseChatSelectionIds(formData.get("selectionIds")) : [];
  if (selectionIds === null) return { response: NextResponse.json({ error: msg("Invalid request.") }, { status: 400 }) };
  // AI パネルの「自動適用」（noteId がある時だけ有効）。提案をすぐ適用し、利用者はカードから元に戻せる。
  const autoApply = Boolean(noteId && formData.get("autoApply") === "1");
  // クライアントから送られたモデル ID を、許可済み ID のどれかへ正規化する。
  const registry = getModelRegistry();
  const model = normalizeModel(formData.get("model"), registry);
  // 実際に上流 API へ渡すモデル名。環境変数で別名に差し替え可能。
  const upstreamModel = upstreamModelFor(model, registry.options);
  // 対応プロバイダーや画像入力可否など、モデルの機能情報。
  const modelOption = getModelOption(model, registry.options);
  // 推論強度。モデルごとの対応値から外れていればデフォルトへ戻す。
  const reasoning = normalizeReasoning(formData.get("reasoning"), model, registry.options);
  // 検索非対応モデルでは、古いクライアントの指定も off に正規化する。
  // フィールド未指定でも検索対応モデルなら auto になる。
  // ノート用の送信は検索なし固定（ブラウザ側の指定に任せない）。
  const webSearchMode = normalizeWebSearchMode(
    noteId ? "off" : formData.get("webSearch"),
    modelOption.supportsWebSearch,
  );

  // 発言の編集（edit = 書き直す自分の発言の ID）と回答の再生成（regenerate = 作り直す回答の ID）。
  // どちらも元の版を消さずに隠し、同じ位置に新しい版を作る。
  const editId = String(formData.get("edit") ?? "").trim();
  const regenerateId = String(formData.get("regenerate") ?? "").trim();
  const rerun = Boolean(editId || regenerateId);
  if (rerun && ((editId && regenerateId) || !sessionId || noteId || (editId || regenerateId).length > 64)) {
    return { response: NextResponse.json({ error: msg("Invalid request.") }, { status: 400 }) };
  }

  // 再生成は元の発言をそのまま使うので、本文は要らない。
  if (!message && !regenerateId) {
    return { response: NextResponse.json({ error: msg("Message is required.") }, { status: 400 }) };
  }

  // 発言に添付したノートの ID。本文はここでは読まず、所有の確認のあとで文脈として読み直す。
  let pageIds: string[];
  try {
    pageIds = parseAttachedNoteIds(formData.get("pages"));
  } catch (error) {
    if (!(error instanceof AttachedNotesError)) throw error;
    return { response: NextResponse.json({ error: error.message }, { status: 400 }) };
  }

  // FormData 内の files フィールドから、実際の File オブジェクトだけを取り出す。
  // 編集・再生成は元の発言の添付を引き継ぐので、新しい添付は受け取らない。
  let files = rerun ? [] : formData
    .getAll("files")
    .filter((value): value is File => value instanceof File);

  let knownUser: Awaited<ReturnType<typeof getOrCreateUser>> | undefined;
  // 新しいチャットを入れるプロジェクト（プロジェクトの「＋」・プロジェクトのページから始めた下書きの最初の送信）。
  // 既存の会話への送信（sessionId あり）では読まない（会話のプロジェクトは一覧の「移動」で変える）。
  // 他人の・無いプロジェクトなら、添付を読み込む前、回数を数える前、何かを書く前に 404 で断る。
  const projectField = sessionId ? null : formData.get("projectId");
  let newChatProject: string | null = null;
  if (projectField !== null) {
    knownUser = await getOrCreateUser();
    const owned = await newChatProjectId(projectField, knownUser.id);
    if (owned === false) {
      return { response: NextResponse.json({ error: msg("Project not found.") }, { status: 404 }) };
    }
    newChatProject = owned;
  }

  const uploadRefs = rerun ? null : formData.get("uploads");
  if (uploadRefs) {
    try {
      const tickets = parseUploadReferences(uploadRefs);
      knownUser ??= await getOrCreateUser();
      files = await loadChatUploads(tickets, knownUser.id, files);
    } catch (error) {
      return { response: NextResponse.json({ error: error instanceof AttachmentValidationError ? error.message : msg("Unable to read attachments. Please upload them again.") }, { status: error instanceof AttachmentValidationError ? error.status : 400 }) };
    }
  }

  try {
    validateAttachmentFiles(files);
  } catch (error) {
    const status = error instanceof AttachmentValidationError ? error.status : 400;
    const message = error instanceof Error ? error.message : "Invalid attachment.";

    return { response: NextResponse.json({ error: message }, { status }) };
  }

  if (!modelOption.supportsImageInput && files.some(isImageFile)) {
    return {
      response: NextResponse.json(
        { error: fmt("Model {model} does not support image uploads. Use GPT-6 Luna for images.", { model: modelOption.label }) },
        { status: 400 },
      ),
    };
  }


  // 署名付き Cookie から匿名ユーザーを取得または作成し、以降の DB 操作の所有者にする。
  const user = knownUser ?? await getOrCreateUser();

  // ノート用の送信なら自分のノートかを確かめ、添付するノートも自分の生きたノートだけを残す（独立な読み取りなので並行実行）。
  const [note, ownedPageIds] = await Promise.all([
    noteId
      ? prisma.notePage.findFirst({ where: { id: noteId, userId: user.id, deletedAt: null }, select: { id: true, title: true, kind: true, projectId: true } })
      : Promise.resolve(null),
    pageIds.length ? liveOwnedNoteIds(user.id, pageIds) : Promise.resolve<string[]>([]),
  ]);
  if (noteId && !note) {
    return { response: NextResponse.json({ error: msg("Page not found.") }, { status: 404 }) };
  }
  // 添付するノートは自分の生きたノートだけを残す。ほかの ID は記録も文脈にも使わない。
  pageIds = ownedPageIds;

  // 1 日の送信回数を数える。上限なら会話を作る前に断る。このあとの検証で断るとき、何も返せずに失敗したときは戻す。
  const usage = await consumeUsage(user, "chat", clientNetworkKey(request));
  if (!usage.ok) {
    return { response: usageLimitResponse(usage, "chat") };
  }
  const usageTicket = usage.ticket;
  cleanup.ticket = usageTicket;

  // sessionId があれば所有者一致の既存セッションを探す。
  // ノートの中からの送信（noteId あり）は、そのノートで始めた会話だけを続けられる。
  // ノートで始めた会話は Chats の一覧にも出るので、Chats からの送信（noteId なし）は自分のどの会話も続けられる。
  // 新規チャットの会話はここでは作らず、添付の準備のあとで最初の発言と一緒に作る（途中で断った送信に空の会話を残さない）。
  const existingSession = sessionId
    ? await prisma.session.findFirst({
        where: { id: sessionId, userId: user.id, ...(note ? { noteId: note.id } : {}) },
      })
    : null;

  if (sessionId && !existingSession) {
    await refundUsage(usageTicket);
    return { response: NextResponse.json({ code: "session_not_found", error: msg("Session not found.") }, { status: 404 }) };
  }

  // ノートで始めた会話を Chats で続けるときも、どのノートの話かをモデルに伝える。ゴミ箱のノート・消えたノートなら普通のチャットとして続ける。
  const contextNote = note ?? (existingSession?.noteId
    ? await prisma.notePage.findFirst({ where: { id: existingSession.noteId, userId: user.id, deletedAt: null }, select: { id: true, title: true, kind: true, projectId: true } })
    : null);

  // プロジェクトの会話なら、共通指示と参照ノートを毎回読み直して渡す（ノートの編集は次の送信から反映される）。
  // 読み込みに失敗してもチャット自体は止めず、文脈なしで続ける。ノートの中からの送信にはプロジェクトの文脈を足さない。
  // プロジェクトの中で始めた新しいチャットは、最初の発言からそのプロジェクトの文脈を使う。
  const sessionProjectId = existingSession ? existingSession.projectId : newChatProject;
  let projectContext: ProjectContext | null = null;
  if (sessionProjectId && !note) {
    try {
      projectContext = await loadProjectContext(user.id, sessionProjectId);
    } catch (error) {
      logHarness("chat.project_context_unavailable", safeErrorFields(error), "error");
    }
  } else if (contextNote?.projectId) {
    // ページの AI パネル（とそこで始めた会話）では、ページが属するプロジェクトの共通指示だけを渡す（ページ・ファイルの本文は渡さない）。
    try {
      projectContext = await loadProjectInstructions(user.id, contextNote.projectId);
    } catch (error) {
      logHarness("chat.project_instructions_unavailable", safeErrorFields(error), "error");
    }
  }

  // 添付ファイルを、DB 保存用のメタ情報とモデル入力用の抽出テキスト/画像 data URL に変換する。
  const inlineImageTotalBytes =
    modelOption.provider === "anthropic"
      ? MAX_CLAUDE_IMAGE_TOTAL_BYTES
      : modelOption.provider === "gemini"
        ? MAX_GEMINI_IMAGE_TOTAL_BYTES
        : undefined;
  const optimizeInlineImages = inlineImageTotalBytes !== undefined;
  const imageCount = files.filter(isImageFile).length;
  // Reserve half the image budget for older turns; divide current-turn budget
  // across every image so a batch of ten can still be sent together.
  const inlineImageBudget = optimizeInlineImages
    ? Math.min(MAX_CLAUDE_IMAGE_BYTES, Math.floor((inlineImageTotalBytes / 2) / Math.max(1, imageCount)))
    : undefined;
  let attachments: Awaited<ReturnType<typeof prepareAttachments>>;
  try {
    // 画像は持ち主の容量に数えて保存する（入らなければ 413、この送信は数えない）。新規チャットの会話はまだ作っていない。
    attachments = await prepareAttachments(files, inlineImageBudget, user);
  } catch (error) {
    await refundUsage(usageTicket);
    if (error instanceof StorageLimitError) return { response: storageLimitResponse(error) };
    return { response: NextResponse.json({ error: msg("Unable to process an attachment. Please check that the file can be opened and try again.") }, { status: 400 }) };
  }
  // 抽出できたテキストを、今回のユーザー入力へ差し込む追加プロンプトにする。
  const attachmentPrompt = buildAttachmentPrompt(attachments);
  // この送信で保存した画像。発言を保存できなかったとき・取り消したときは、すぐに消して容量から外す。
  const imagePaths = attachments.flatMap((attachment) => attachment.imageStoragePath ? [attachment.imageStoragePath] : []);

  // ユーザー発言は上流 API 呼び出し前に保存する。
  let session: NonNullable<typeof existingSession>;
  let userMessage: { id: string };
  // 再生成で置き換えられる回答と、その先に続いていた発言。新しい回答を保存するときに隠す（それまでは表示のまま残し、
  // 途中で処理が落ちても元の会話が消えたように見えないようにする）。履歴とノートの文脈からは、ここで外す。
  let replacedIds: string[] = [];
  // 分割表示で送った選区 ID を、編集・再生成のときも元の発言の MessageNote から引き継ぐ。
  let rerunSelection: { pageId: string; ids: string[] } | null = null;
  let committing: { id: string; sessionId: string } | undefined;
  const beforeCommit = (sessionId: string, id: string) => { committing = { id, sessionId }; };
  try {
    if (!existingSession) {
      // 新規チャット：会話の行と最初の発言を 1 つのトランザクションで作る。保存に失敗すれば会話も残らない。
      // （編集・再生成は sessionId が要るので、ここには来ない。）
      ({ session, userMessage } = await startChatWithUserTurn({
        beforeCommit,
        userId: user.id,
        title: makeTitle(message),
        noteId: note?.id ?? null,
        projectId: newChatProject,
        message,
        model,
        reasoning,
        attachments,
        pageIds,
        selectionPageId,
        selectionIds,
      }));
    } else if (rerun) {
      session = existingSession;
      const prepared = await prepareRerunTurn({
        beforeCommit,
        sessionId: session.id,
        userId: user.id,
        editId,
        regenerateId,
        message,
        model,
        reasoning,
        supportsImageInput: modelOption.supportsImageInput,
      });
      if ("error" in prepared) {
        await refundUsage(usageTicket);
        if (prepared.error === "session") {
          return { response: NextResponse.json({ code: "session_not_found", error: msg("Session not found.") }, { status: 404 }) };
        }
        return {
          response: prepared.error === "images"
            ? NextResponse.json({ error: fmt("Model {model} does not support image uploads. Use GPT-6 Luna for images.", { model: modelOption.label }) }, { status: 400 })
            : NextResponse.json({ error: msg("Message not found.") }, { status: 404 }),
        };
      }
      userMessage = { id: prepared.userMessageId };
      replacedIds = prepared.replaced;
      rerunSelection = prepared.selection;
    } else {
      session = existingSession;
      const appended = await appendUserTurn({
        beforeCommit,
        sessionId: session.id,
        userId: user.id,
        message,
        model,
        reasoning,
        attachments,
        pageIds,
        selectionPageId,
        selectionIds,
      });
      if (!appended) {
        // 添付を準備している間に会話が消された。見つからなかったときと同じく 404 にし、回数を戻す。
        await refundUsage(usageTicket);
        await releaseUnsavedImages(imagePaths, sessionId);
        return { response: NextResponse.json({ code: "session_not_found", error: msg("Session not found.") }, { status: 404 }) };
      }
      userMessage = appended;
    }
  } catch (error) {
    // 最後の書き込み後に応答だけ失った場合は未保存と決めつけない。重複送信と画像の誤消去を防ぐ。
    if (committing && !rolledBack(error)) {
      const saved = await prisma.message.findFirst({ where: committing, select: { id: true } }).catch(() => null);
      cleanup.turnStored = saved ? true : null;
    } else {
      await releaseUnsavedImages(imagePaths, committing?.sessionId ?? sessionId);
    }
    throw error;
  }

  // 新規作成、または空の "New chat" に最初の発言が来たときだけ AI タイトルを作る。
  const isFirstMessage = !rerun && (!sessionId || (session.title === "New chat" && !session.titleManual));
  const placeholderTitle = makeTitle(message);
  const replacesPlaceholder = !rerun && session.title === "New chat" && !session.titleManual;
  // ストリーム開始前の失敗時に、編集または草稿復元に対応する送信だけ取り消せるよう記録する。
  if (!regenerateId) {
    cleanup.savedTurn = {
      sessionId: session.id,
      userId: user.id,
      userMessageId: userMessage.id,
      newChat: existingSession ? null : { title: session.title, position: session.position, projectId: newChatProject },
      editedId: editId || null,
      placeholder: replacesPlaceholder ? { title: placeholderTitle, updatedAt: session.updatedAt } : null,
      imagePaths,
    };
  }
  const completeProjectPageIds = projectContext?.notes
    .filter((item) => !item.truncated)
    .map((item) => item.id);

  // 仮タイトルの保存。取り消し（route.ts）が "New chat" に戻せるよう、失敗したときも書き終わるのを待ってから投げる。
  const titleWrite = replacesPlaceholder
    ? prisma.session.updateMany({
        where: { id: session.id, userId: user.id, title: "New chat", titleManual: false },
        data: { title: placeholderTitle },
      })
    : Promise.resolve(null);
  // この会話で添付されたノート読み込み・仮タイトルの保存・会話履歴の取得は互いに独立なので並行して行う。
  // 添付ノートの読み込みに失敗してもチャットは止めない。
  const [attachedNotes, , history] = await Promise.all([
    loadAttachedNotesContext(user.id, session.id, userMessage.id, completeProjectPageIds, replacedIds).catch((error: unknown): AttachedContextNote[] => {
      logHarness("chat.attached_notes_unavailable", safeErrorFields(error), "error");
      return [];
    }),
    titleWrite,
    // 全モデルとも会話の（表示中の枝の）全メッセージを読む。圧縮に対応するモデルはプロバイダーが要約するまで履歴を保持する。
    // 今回の発言（と、再生成で置き換えられる発言）は履歴から外す。
    prisma.message.findMany({
      where: {
        sessionId: session.id,
        active: true,
        id: { notIn: [userMessage.id, ...replacedIds] },
      },
      orderBy: [{ createdAt: "desc" }, { role: "desc" }, { id: "desc" }],
      select: {
        id: true,
        parentId: true,
        role: true,
        content: true,
        // 回答を作ったモデル。DeepSeek の回答だけ、行頭の <tool_result> も壊れた記法として履歴から外す。
        model: true,
        providerContext: true,
        attachments: CHAT_ATTACHMENT_SELECT,
      },
    }),
  ]).catch(async (error: unknown) => {
    await titleWrite.catch(() => null);
    throw error;
  });

  // 発言を保存したあと履歴を読む前に、別の端末がこの発言や置き換え対象の下へ続けた発言・競合する再生成を履歴とツール対象から外す。
  const excludedFromHistory = new Set([userMessage.id, ...replacedIds]);
  const initialExcludedCount = excludedFromHistory.size;
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const row of history) {
      if (!excludedFromHistory.has(row.id) && row.parentId && excludedFromHistory.has(row.parentId)) {
        excludedFromHistory.add(row.id);
        expanded = true;
      }
    }
  }
  const ancestorHistory = excludedFromHistory.size > initialExcludedCount
    ? history.filter((row) => !excludedFromHistory.has(row.id))
    : history;
  if (excludedFromHistory.size > initialExcludedCount) {
    replacedIds = [...excludedFromHistory].filter((id) => id !== userMessage.id);
  }

  // Manual image mode writes both messages with one transaction timestamp.
  // In newest-first order a result must precede its parent even if its random ID sorts lower.
  for (let i = 1; i < ancestorHistory.length; i++) {
    if (ancestorHistory[i].role === "ASSISTANT" && ancestorHistory[i].parentId === ancestorHistory[i - 1].id) {
      [ancestorHistory[i - 1], ancestorHistory[i]] = [ancestorHistory[i], ancestorHistory[i - 1]];
    }
  }
  const restored = modelOption.supportsCompaction
    ? restoreCompaction(ancestorHistory, modelOption.provider, upstreamModel)
    : { history: ancestorHistory, items: [] };
  const coveredMessageIds = [...ancestorHistory.map((item) => item.id), userMessage.id];

  // 履歴の手入れに使う、回答の失敗の記録と、回答が出した提案。どちらも読めなければ手入れなしで続ける。
  const assistantIds = ancestorHistory.filter((item) => item.role === "ASSISTANT").map((item) => item.id);
  let failureHistoryAvailable = true;
  const [failures, proposalFacts] = await Promise.all([
    loadFailures(session.id, assistantIds).catch((error: unknown) => {
      failureHistoryAvailable = false;
      logHarness("chat.history_failures_unavailable", safeErrorFields(error), "error");
      return new Map<string, FailureInfo>();
    }),
    loadProposalFacts(user.id, session.id, assistantIds).catch((error: unknown): ProposalFact[] => {
      logHarness("chat.proposal_facts_unavailable", safeErrorFields(error), "error");
      return [];
    }),
  ]);
  const hygiene: HistoryHygiene = {
    // 旧版の DeepSeek のモデル ID（一覧から消えたもの）も名前で見分ける。
    isDeepSeekModel: (id) => id.startsWith("deepseek") || registry.options.some((option) => option.id === id && option.provider === "deepseek"),
    proposals: factsByMessage(proposalFacts),
  };
  // Resolve against the full branch, even when the provider compacted older images.
  const imageSources = failureHistoryAvailable ? imageReferenceSources(ancestorHistory, failures, userMessage.id) : {};
  const historyRows = restored.history.map((item) => ({ ...item, failure: failures.get(item.id) ?? null }));
  // 直前の回答が途中で切れた・提案を出したことを、今回の発言の先頭で伝える（履歴として送り直すときも同じ文になる）。
  const previousReply = currentTurnNote(historyRows, hygiene);

  // 画像入力に対応する添付は、Responses API の input_image パートとして追加する。
  const imageParts = attachments
    .filter((attachment) => attachment.imageInputDataUrl)
    .map((attachment) => ({
      type: "input_image",
      image_url: attachment.imageInputDataUrl,
    }));

  // 今回のユーザー入力。添付テキスト、本文、画像の順に 1 つの user メッセージへまとめる。
  const currentUserContent = [
    ...(attachmentPrompt
      ? [
          {
            type: "input_text",
            text: attachmentPrompt,
          },
        ]
      : []),
    {
      type: "input_text",
      text: message,
    },
    ...imageParts,
  ];

  // 過去の添付の復元と、編集・再生成時の今回の発言の復元は独立なので並行して行う。
  const [historyInput, rerunContent] = await Promise.all([
    buildHistoryInput(
      historyRows,
      modelOption.supportsImageInput,
      optimizeInlineImages ? MAX_CLAUDE_IMAGE_BYTES : undefined,
      modelOption.supportsCompaction ? Infinity : undefined,
      // 編集・再生成では今回の発言の画像を保存済みの添付から読み直すので、履歴には半分を残す。
      optimizeInlineImages
        ? (rerun ? inlineImageTotalBytes / 2 : Math.max(0, inlineImageTotalBytes - attachments.reduce((sum, item) => sum + (item.imageInputBytes ?? 0), 0)))
        : undefined,
      optimizeInlineImages,
      false,
      hygiene,
    ),
    // 編集・再生成では、今回の発言を保存済みの添付から組み立て直す。送信時と同じく、履歴用の枚数・合計の上限はかけない。
    rerun
      ? (async () => {
          const prompt = await prisma.message.findFirst({
            where: { id: userMessage.id, sessionId: session.id, active: true },
            select: { id: true, role: true, content: true, attachments: CHAT_ATTACHMENT_SELECT },
          });
          if (!prompt) return null;
          const promptImages = prompt.attachments.filter((item) => item.imageStoragePath).length;
          const [rebuilt] = await buildHistoryInput(
            [prompt],
            modelOption.supportsImageInput,
            optimizeInlineImages ? Math.min(MAX_CLAUDE_IMAGE_BYTES, Math.floor((inlineImageTotalBytes / 2) / Math.max(1, promptImages))) : MAX_UPLOAD_FILE_BYTES,
            Infinity,
            optimizeInlineImages ? inlineImageTotalBytes / 2 : Infinity,
            optimizeInlineImages,
            true,
          );
          return { content: rebuilt?.content ?? prompt.content, message: prompt.content, hasAttachments: prompt.attachments.length > 0 };
        })()
      : Promise.resolve(null),
  ]);
  // 編集・再生成の準備中にほかの端末で枝が切り替わったら、非表示になった発言やその添付を送らない。
  if (rerun && !rerunContent) {
    await refundUsage(usageTicket);
    return { response: NextResponse.json({ error: msg("Message not found."), turnStored: editId ? null : false }, { status: 404 }) };
  }
  const currentTurn = {
    role: "user",
    content: withNotes(rerun ? rerunContent?.content ?? message : currentUserContent, { before: previousReply }),
  };
  // 今回の発言の末尾にだけ付ける注記（今の時刻と、この会話で出した提案の今の状態）。保存も履歴への再送もしない。
  // Claude には別に渡し、注記の手前にキャッシュの区切りを置く（buildAnthropicRequest の turnNote）。
  const tail = turnTail({ localTime: localTime(requestedAt, zone), proposals: proposalFacts });
  const currentTurnWithTail = { ...currentTurn, content: withNotes(currentTurn.content, { after: tail }) };

  return {
    turn: {
      deadlineAt,
      drainCutoffAt,
      requestedAt,
      zone,
      uiLocale,
      message: rerunContent?.message ?? message,
      links: messageLinks(rerunContent?.message ?? message),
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
      sessionId: session.id,
      stopBaseline: session.stopRequestedAt?.getTime() ?? 0,
      contextNote,
      projectContext,
      hasAttachments: attachments.length > 0 || Boolean(rerunContent?.hasAttachments),
      userMessageId: userMessage.id,
      replacedIds,
      rerunSelection,
      isFirstMessage,
      placeholderTitle,
      attachedNotes,
      restoredItems: restored.items,
      coveredMessageIds,
      imageSources,
      historyInput,
      currentTurn,
      tail,
      currentTurnWithTail,
    },
  };
}
