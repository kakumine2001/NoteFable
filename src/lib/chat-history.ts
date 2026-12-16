import { buildAttachmentPrompt, type PreparedAttachment } from "@/lib/files";
import { isSupportedImageMimeType } from "@/lib/image-types";
import { readStoredImage } from "@/lib/storage";
import { hasToolMarkup } from "@/lib/tool-markup-guard";
import { prepareClaudeImage } from "@/lib/claude-image";
import { MAX_UPLOAD_FILE_BYTES } from "@/lib/upload-limits";
import { failureText, isFailureInfo, type FailureInfo } from "@/lib/failure-text";
import { UPSTREAM_ERROR_SENTENCES } from "@/lib/upstream-fetch";
import { fmt } from "@/lib/i18n/translate";
import { blankReplyNote, previousReplyNote, withNotes, type ImagePart, type ProposalFact, type ReplyNote } from "@/lib/chat-turn-context";

const MAX_HISTORY_ATTACHMENT_TEXT_CHARS = 120_000;
const MAX_HISTORY_IMAGE_FILES = 3;
const MAX_HISTORY_IMAGE_BYTES = 15 * 1024 * 1024;
// 履歴の画像をストレージから並行して読む最大数（元画像は 1 枚最大 20 MiB なので、メモリに抱える量もこれで抑える）。
const HISTORY_IMAGE_READ_AHEAD = 4;

type HistoryAttachment = {
  filename: string;
  mimeType: string;
  size: number;
  extractedText: string | null;
  imageStoragePath: string | null;
};

export type HistoryMessage = {
  id: string;
  role: string;
  content: string;
  attachments: HistoryAttachment[];
  // 回答を作ったモデルの ID（ASSISTANT 行）。DeepSeek の回答だけ、行頭の <tool_result> も壊れた記法とみなす。
  model?: string | null;
  // 失敗で終わった回答の、本文の後ろに付けた失敗文の位置と詳細（Message.activity の failure ステップ）。
  failure?: FailureInfo | null;
};

// 履歴を送る前の手入れに使う情報。
export type HistoryHygiene = {
  isDeepSeekModel?: (model: string) => boolean;
  // 回答ごとの提案（messageId → 古い順）。
  proposals?: ReadonlyMap<string, readonly ProposalFact[]>;
};

type HistoryInput = {
  role: string;
  content: unknown;
};

// 回答の行をどう送るか。
// drop: 壊れたツール記法（送ると同じ記法を真似しやすい）。refused: Claude に断られた回答（断られた依頼の発言も一緒に外す）。
// blank: 本文が無い（答えた発言の後ろに注記を足す）。text: 本文を送り、次の発言の先頭に注記と画像を足す。
type AssistantReplay =
  | { kind: "drop" }
  | { kind: "refused" }
  | { kind: "blank" | "text"; content: string; interrupted: boolean; proposals: readonly ProposalFact[] };

// 断られた失敗の詳細。旧版は Claude の停止理由をそのまま文にしていた。
const LEGACY_REFUSAL_DETAIL = fmt("Claude response stopped: {reason}. Please retry.", { reason: "refusal" });

export function isRefusedReply(message: Pick<HistoryMessage, "content" | "failure">) {
  const failure = verifiedFailure(message);
  return !!failure && isRefusal(failure.detail);
}

function isRefusal(detail: string) {
  return detail === UPSTREAM_ERROR_SENTENCES.refusal || detail === LEGACY_REFUSAL_DETAIL;
}

function verifiedFailure(message: Pick<HistoryMessage, "content" | "failure">) {
  // 失敗文は記録した位置と詳細が本文の末尾と一致するときだけ切り取る（本文の言い回しから失敗を推測しない）。
  return isFailureInfo(message.failure) && message.content.slice(message.failure.offset) === failureText(message.failure.detail)
    ? message.failure
    : null;
}

// Pin IDs before any tool calls. Never substitute an older reference if the
// user switches branches, or reintroduce an upload that was refused in chat.
export function imageReferenceSources(
  history: (HistoryMessage & { parentId?: string | null })[],
  failures: ReadonlyMap<string, FailureInfo>,
  promptId: string,
) {
  let previous: string | undefined;
  let original: string | undefined;
  // Another device may append a child between saving this prompt and
  // reading the active chain. Neither that child nor its descendants belong here.
  const firstChild = history.findLastIndex(row => row.parentId === promptId);
  for (let index = firstChild + 1; index < history.length; index++) {
    const row = history[index];
    if (row.role !== "USER" && row.role !== "ASSISTANT") continue;
    if (row.role === "ASSISTANT" && failures.has(row.id)) {
      const failure = verifiedFailure({ ...row, failure: failures.get(row.id) });
      if (failure && isRefusal(failure.detail)) {
        if (history[index + 1]?.role === "USER") index++;
        continue;
      }
    }
    if (!row.attachments.some(item => item.imageStoragePath)) continue;
    previous ??= row.id;
    if (row.role === "USER") {
      original = row.id;
      break;
    }
  }
  return { previous, original };
}

function classifyAssistantMessage(message: HistoryMessage, hygiene: HistoryHygiene = {}): AssistantReplay {
  const failure = verifiedFailure(message);
  // 断られた依頼は会話から外す（Claude の案内: 断られたら、その原因になった発言を外すか言い換えてから続ける）。
  if (failure && isRefusal(failure.detail)) return { kind: "refused" };
  const text = failure ? message.content.slice(0, failure.offset).trimEnd() : message.content;
  // DSML の印はどの回答でも、行頭の <tool_result> は DeepSeek の回答だけを壊れた記法とみなす（コードブロックの中は除く）。
  const deepSeek = Boolean(message.model && hygiene.isDeepSeekModel?.(message.model));
  if (hasToolMarkup(text, { lineMarkers: deepSeek })) return { kind: "drop" };
  return {
    kind: text.trim() ? "text" : "blank",
    content: text,
    interrupted: Boolean(failure),
    proposals: hygiene.proposals?.get(message.id) ?? [],
  };
}

type FollowUp = ReplyNote & { withoutImages: string | null };
type HistoryResult = { history: HistoryInput[]; carry: FollowUp | null };

// 画像も注記と一緒に移す。回答に画像を入れられないので、純画像なら質問の末尾、図解なら次の発言の先頭に置く。
function assemble(
  newestFirstMessages: HistoryMessage[],
  replays: ReadonlyMap<string, AssistantReplay>,
  inputs: ReadonlyMap<string, HistoryInput>,
  imagesByMessage: ReadonlyMap<string, ImagePart[]>,
): HistoryResult {
  const output: HistoryInput[] = [];
  let carry: FollowUp | null = null;
  type OpenUser = { index: number; carried: FollowUp | null };
  let openUser: OpenUser | null = null;
  for (const message of [...newestFirstMessages].reverse()) {
    const replay = replays.get(message.id);
    if (!replay) {
      const input = inputs.get(message.id);
      if (!input) continue;
      output.push({ role: input.role, content: withNotes(input.content, { before: carry }) });
      openUser = { index: output.length - 1, carried: carry };
      carry = null;
      continue;
    }
    const answered: OpenUser | null = openUser && openUser.index === output.length - 1 ? openUser : null;
    openUser = null;
    if (replay.kind === "drop") {
      carry = null;
    } else if (replay.kind === "refused") {
      // 断られた依頼の発言も外す。その発言に付けていた前の回答の注記は、次の発言へ回す。
      if (answered) output.pop();
      carry = answered?.carried ?? null;
    } else {
      const images = imagesByMessage.get(message.id) ?? [];
      const facts = {
        generated: message.attachments.filter(item => item.imageStoragePath).length,
        attached: images.length,
        interrupted: replay.interrupted,
        proposals: replay.proposals,
      };
      if (replay.kind === "blank" && answered) {
        const input = output[answered.index];
        input.content = withNotes(input.content, { after: { text: blankReplyNote(facts), images } });
        carry = null;
      } else if (replay.kind === "text" || facts.generated) {
        // 圧縮が質問だけを含む場合、後から届いた画像も次の user 発言へ回す。
        if (replay.kind === "text") output.push({ role: "assistant", content: replay.content });
        const text = previousReplyNote(facts);
        const withoutImages = images.length ? previousReplyNote({ ...facts, attached: 0 }) : null;
        carry = text ? { text, images, withoutImages } : null;
      } else {
        carry = null;
      }
    }
  }
  return { history: output, carry };
}

export async function buildHistoryInput(
  newestFirstMessages: HistoryMessage[],
  supportsImageInput: boolean,
  maxImageBytes = MAX_HISTORY_IMAGE_BYTES,
  maxAttachmentTextChars = MAX_HISTORY_ATTACHMENT_TEXT_CHARS,
  maxTotalImageBytes = MAX_HISTORY_IMAGE_BYTES,
  optimizeClaudeImages = false,
  // 編集・再生成で「今回の発言」を保存済みの添付から組み立て直すとき true。履歴用の枚数と合計の上限をかけない
  // （送信時に受け付けた添付は、作り直すときも全部渡す）。
  currentTurn = false,
  hygiene: HistoryHygiene = {},
): Promise<HistoryResult> {
  const replays = new Map<string, AssistantReplay>();
  // 先に回答を分類し、断られた回答のすぐ前の発言（assemble() で一緒に外す）を決める。
  // その発言の添付には上限を使わない（ストレージも読まない）。外さない古い発言の分を残すため。
  const refusedRequests = new Set<string>();
  newestFirstMessages.forEach((message, index) => {
    if (message.role !== "ASSISTANT") return;
    const replay = classifyAssistantMessage(message, hygiene);
    replays.set(message.id, replay);
    const asked = newestFirstMessages[index + 1];
    if (replay.kind === "refused" && asked?.role === "USER") refusedRequests.add(asked.id);
  });

  // ユーザーのアップロードと生成画像を、同じ新しい順の待ち行列で処理する。
  const imageCandidates = supportsImageInput ? newestFirstMessages.flatMap(message => {
    const replay = replays.get(message.id);
    if (message.role !== "USER" && replay?.kind !== "blank" && replay?.kind !== "text") return [];
    if (refusedRequests.has(message.id)) return [];
    return message.attachments
      .filter(attachment => attachment.imageStoragePath && isSupportedImageMimeType(attachment.mimeType))
      .map(attachment => ({ id: message.id, attachment, generated: message.role === "ASSISTANT" }));
  }) : [];
  let remainingImageFiles = currentTurn ? imageCandidates.length : MAX_HISTORY_IMAGE_FILES;
  let remainingImageBytes = currentTurn ? maxTotalImageBytes : Math.min(MAX_HISTORY_IMAGE_BYTES, maxTotalImageBytes);
  const imagesByMessage = new Map<string, ImagePart[]>();
  // Claude / Gemini は常にモデル用のコピーを準備する。他のモデルは生成画像が予算を超えるときだけ縮小する。
  const fitsImageBudget = ({ attachment, generated }: typeof imageCandidates[number], bytes: number) => {
    const limit = Math.min(maxImageBytes, bytes);
    if (optimizeClaudeImages || (generated && attachment.size > limit)) {
      return limit >= 1024 && attachment.size <= MAX_UPLOAD_FILE_BYTES;
    }
    return attachment.size <= limit;
  };
  // ストレージからの読み込みは、残りの枚数ぶん（最大 HISTORY_IMAGE_READ_AHEAD 枚）先まで並行して始める。
  // 縮小・採否・予算の計算は、これまでどおり 1 枚ずつ順番に行う（縮小の目標は前の画像の大きさで決まるため）。
  // 読めなかった画像は null（これまでどおり飛ばす）。使い終わった読み込みは手放す。
  const reads = new Map<number, Promise<Buffer | null>>();
  const readCandidate = (index: number) => {
    let pending = reads.get(index);
    if (!pending) {
      const { attachment, generated } = imageCandidates[index];
      const readLimit = optimizeClaudeImages || generated ? MAX_UPLOAD_FILE_BYTES : undefined;
      pending = readStoredImage(attachment.imageStoragePath!, readLimit).catch(() => null);
      reads.set(index, pending);
    }
    return pending;
  };
  const readAheadFrom = (index: number) => {
    const window = Math.min(remainingImageFiles, HISTORY_IMAGE_READ_AHEAD);
    // 縮小しないときは元の大きさがそのまま予算を使うので、先に読む分も残りの予算から差し引き、入らない画像は読まない。
    let projectedBytes = remainingImageBytes;
    for (let next = index; next < imageCandidates.length && reads.size < window; next++) {
      const candidate = imageCandidates[next];
      if (!fitsImageBudget(candidate, projectedBytes)) continue;
      if (!optimizeClaudeImages) projectedBytes -= Math.min(candidate.attachment.size, maxImageBytes, projectedBytes);
      void readCandidate(next);
    }
  };

  for (const [index, candidate] of imageCandidates.entries()) {
    if (remainingImageFiles <= 0 || remainingImageBytes <= 0) break;
    const { id, attachment, generated } = candidate;
    if (!fitsImageBudget(candidate, remainingImageBytes)) {
      reads.delete(index);
      continue;
    }
    try {
      readAheadFrom(index);
      const original = await readCandidate(index);
      reads.delete(index);
      if (!original?.length) continue;
      const limit = Math.min(maxImageBytes, optimizeClaudeImages ? Math.floor(remainingImageBytes / remainingImageFiles) : remainingImageBytes);
      const prepared = optimizeClaudeImages || (generated && original.byteLength > limit)
        ? await prepareClaudeImage(original, attachment.mimeType, limit)
        : { buffer: original, mimeType: attachment.mimeType };
      const image = prepared.buffer;
      if (!image.length || image.byteLength > limit) continue;

      const parts = imagesByMessage.get(id) ?? [];
      parts.push({ type: "input_image", image_url: `data:${prepared.mimeType.toLowerCase()};base64,${image.toString("base64")}` });
      imagesByMessage.set(id, parts);
      remainingImageFiles -= 1;
      remainingImageBytes -= image.byteLength;
    } catch {
      // 読み込みや縮小に失敗しても、会話を続けて残りの候補を試す。
    }
  }

  let remainingTextChars = maxAttachmentTextChars;
  const inputByMessageId = new Map<string, HistoryInput>();
  for (const message of newestFirstMessages) {
    if (message.role !== "USER") continue;
    const role = "user";
    if (!message.attachments.length || refusedRequests.has(message.id)) {
      inputByMessageId.set(message.id, { role, content: message.content });
      continue;
    }

    const textAttachments: PreparedAttachment[] = [];

    for (const attachment of message.attachments) {
      if (attachment.extractedText && remainingTextChars > 0) {
        const extractedText = attachment.extractedText.slice(0, remainingTextChars);
        remainingTextChars -= extractedText.length;
        textAttachments.push({
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: attachment.size,
          extractedText,
          ...(extractedText.length < attachment.extractedText.length ? { truncated: true } : {}),
        });
      }
    }
    const imageParts = imagesByMessage.get(message.id) ?? [];
    const attachmentPrompt = buildAttachmentPrompt(textAttachments);
    inputByMessageId.set(message.id, {
      role,
      content: attachmentPrompt || imageParts.length ? [
        ...(attachmentPrompt ? [{ type: "input_text", text: attachmentPrompt }] : []),
        { type: "input_text", text: message.content },
        ...imageParts,
      ] : message.content,
    });
  }

  return assemble(newestFirstMessages, replays, inputByMessageId, imagesByMessage);
}
