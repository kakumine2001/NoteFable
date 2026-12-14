import { buildAttachmentPrompt, type PreparedAttachment } from "@/lib/files";
import { isSupportedImageMimeType } from "@/lib/image-types";
import { readStoredImage } from "@/lib/storage";
import { hasToolMarkup } from "@/lib/tool-markup-guard";
import { prepareClaudeImage } from "@/lib/claude-image";
import { MAX_UPLOAD_FILE_BYTES } from "@/lib/upload-limits";
import { failureText, isFailureInfo, type FailureInfo } from "@/lib/failure-text";
import { UPSTREAM_ERROR_SENTENCES } from "@/lib/upstream-fetch";
import { fmt } from "@/lib/i18n/translate";
import { blankReplyNote, previousReplyNote, withNotes, type ProposalFact } from "@/lib/chat-turn-context";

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
// blank: 本文が無い（答えた発言の後ろに注記を足す）。text: 本文を送り、次の発言の先頭に注記（followUp）を足す。
type AssistantReplay =
  | { kind: "drop" }
  | { kind: "refused" }
  | { kind: "blank"; note: string }
  | { kind: "text"; content: string; followUp: string | null };

// 断られた失敗の詳細。旧版は Claude の停止理由をそのまま文にしていた。
const LEGACY_REFUSAL_DETAIL = fmt("Claude response stopped: {reason}. Please retry.", { reason: "refusal" });

function isRefusal(detail: string) {
  return detail === UPSTREAM_ERROR_SENTENCES.refusal || detail === LEGACY_REFUSAL_DETAIL;
}

function verifiedFailure(message: HistoryMessage) {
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

export function classifyAssistantMessage(message: HistoryMessage, hygiene: HistoryHygiene = {}): AssistantReplay {
  const failure = verifiedFailure(message);
  // 断られた依頼は会話から外す（Claude の案内: 断られたら、その原因になった発言を外すか言い換えてから続ける）。
  if (failure && isRefusal(failure.detail)) return { kind: "refused" };
  const text = failure ? message.content.slice(0, failure.offset).trimEnd() : message.content;
  // DSML の印はどの回答でも、行頭の <tool_result> は DeepSeek の回答だけを壊れた記法とみなす（コードブロックの中は除く）。
  const deepSeek = Boolean(message.model && hygiene.isDeepSeekModel?.(message.model));
  if (hasToolMarkup(text, { lineMarkers: deepSeek })) return { kind: "drop" };
  const proposals = hygiene.proposals?.get(message.id) ?? [];
  const interrupted = Boolean(failure);
  const image = message.attachments.some((item) => item.imageStoragePath && isSupportedImageMimeType(item.mimeType));
  if (!text.trim()) {
    return { kind: "blank", note: blankReplyNote({ image, interrupted, proposals }) };
  }
  return { kind: "text", content: text, followUp: previousReplyNote({ image, interrupted, proposals }) };
}

// 今回の発言の先頭に足す注記（直前の回答が途中で切れた・提案を出した）。履歴として送り直すときも同じ文になる。
export function currentTurnNote(newestFirstMessages: HistoryMessage[], hygiene: HistoryHygiene = {}) {
  const replays = new Map(newestFirstMessages.filter((message) => message.role === "ASSISTANT").map((message) => [message.id, classifyAssistantMessage(message, hygiene)]));
  const inputs = new Map(newestFirstMessages.filter((message) => message.role !== "ASSISTANT").map((message) => [message.id, { role: "user", content: "" }]));
  return assemble(newestFirstMessages, replays, inputs).carry;
}

// 古い順に並べながら、回答の扱いに応じて注記を前後の発言へ足す。carry は最後の回答について次の発言（今回の発言）へ足す注記。
function assemble(newestFirstMessages: HistoryMessage[], replays: ReadonlyMap<string, AssistantReplay>, inputs: ReadonlyMap<string, HistoryInput>) {
  const output: HistoryInput[] = [];
  // 直前の回答について、次の発言の先頭に足す注記。
  let carry: string | null = null;
  // 最後に積んだ発言（回答がまだ続いていないもの）と、その先頭に足した注記。
  type OpenUser = { index: number; carried: string | null };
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
    } else if (replay.kind === "blank") {
      if (answered) output[answered.index] = { ...output[answered.index], content: withNotes(output[answered.index].content, { after: replay.note }) };
      carry = null;
    } else {
      output.push({ role: "assistant", content: replay.content });
      carry = replay.followUp;
    }
  }
  return { output, carry };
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
): Promise<HistoryInput[]> {
  // 新しい添付から優先して、会話履歴全体の上限内に収める。
  let remainingTextChars = maxAttachmentTextChars;
  let remainingImageFiles = !supportsImageInput ? 0
    : currentTurn ? newestFirstMessages.reduce((count, message) => count + message.attachments.filter((item) => item.imageStoragePath).length, 0)
    : MAX_HISTORY_IMAGE_FILES;
  let remainingImageBytes = !supportsImageInput ? 0 : currentTurn ? maxTotalImageBytes : Math.min(MAX_HISTORY_IMAGE_BYTES, maxTotalImageBytes);
  const inputByMessageId = new Map<string, HistoryInput>();
  const replays = new Map<string, AssistantReplay>();

  // 先に回答を分類し、断られた回答のすぐ前の発言（assemble() で一緒に外す）を決める。
  // その発言の添付には上限を使わない（ストレージも読まない）。外さない古い発言の分を残すため。
  const refusedRequests = new Set<string>();
  newestFirstMessages.forEach((message, index) => {
    if (message.role !== "ASSISTANT") return;
    // 回答の添付（画像モードの生成画像）はモデルへ送らない。
    const replay = classifyAssistantMessage(message, hygiene);
    replays.set(message.id, replay);
    const asked = newestFirstMessages[index + 1];
    if (replay.kind === "refused" && asked && asked.role !== "ASSISTANT") refusedRequests.add(asked.id);
  });

  // 今の残りの容量に入るか（枚数を除く）。残りは減る一方なので、今入らない画像はこの先も入らない。
  const fitsImageBudget = (attachment: HistoryAttachment) =>
    optimizeClaudeImages
      ? remainingImageBytes >= 1024 && attachment.size <= MAX_UPLOAD_FILE_BYTES
      : attachment.size <= remainingImageBytes && attachment.size <= maxImageBytes;
  // 履歴の画像は、下のループと同じ順（新しい発言から、発言の中は添付の順）で、送る候補になりうるものを並べておく。
  const isImageCandidate = (attachment: HistoryAttachment) =>
    supportsImageInput && Boolean(attachment.imageStoragePath) && isSupportedImageMimeType(attachment.mimeType);
  const imageCandidates = newestFirstMessages.flatMap((message) =>
    message.role === "ASSISTANT" || refusedRequests.has(message.id) ? [] : message.attachments.filter(isImageCandidate),
  );
  // 下のループで次に出会う候補の番号（imageCandidates と同じ順に数える）。
  let nextCandidate = 0;
  // ストレージからの読み込みは、残りの枚数ぶん（最大 HISTORY_IMAGE_READ_AHEAD 枚）先まで並行して始める。
  // 縮小・採否・予算の計算は、これまでどおり 1 枚ずつ順番に行う（縮小の目標は前の画像の大きさで決まるため）。
  // 読めなかった画像は null（これまでどおり飛ばす）。使い終わった読み込みは手放す。
  const readLimit = optimizeClaudeImages ? MAX_UPLOAD_FILE_BYTES : undefined;
  const reads = new Map<number, Promise<Buffer | null>>();
  const readCandidate = (index: number) => {
    let pending = reads.get(index);
    if (!pending) {
      pending = readStoredImage(imageCandidates[index].imageStoragePath!, readLimit).then((buffer) => buffer, () => null);
      reads.set(index, pending);
    }
    return pending;
  };
  const readAheadFrom = (index: number) => {
    const window = Math.min(remainingImageFiles, HISTORY_IMAGE_READ_AHEAD);
    // 縮小しないときは元の大きさがそのまま予算を使うので、先に読む分も残りの予算から差し引き、入らない画像は読まない。
    let projectedBytes = remainingImageBytes;
    for (let next = index, started = 0; next < imageCandidates.length && started < window; next++) {
      const candidate = imageCandidates[next];
      if (optimizeClaudeImages ? !fitsImageBudget(candidate) : candidate.size > projectedBytes || candidate.size > maxImageBytes) continue;
      if (!optimizeClaudeImages) projectedBytes -= candidate.size;
      void readCandidate(next);
      started += 1;
    }
  };

  for (const message of newestFirstMessages) {
    if (message.role === "ASSISTANT") continue;
    const role = "user";

    if (!message.attachments.length || refusedRequests.has(message.id)) {
      inputByMessageId.set(message.id, { role, content: message.content });
      continue;
    }

    const textAttachments: PreparedAttachment[] = [];
    const imageParts: { type: "input_image"; image_url: string }[] = [];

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

      const index = isImageCandidate(attachment) ? nextCandidate++ : undefined;
      if (index === undefined || remainingImageFiles <= 0 || !fitsImageBudget(attachment)) {
        if (index !== undefined) reads.delete(index);
        continue;
      }

      try {
        readAheadFrom(index);
        const original = await readCandidate(index);
        reads.delete(index);
        if (!original) continue;
        const prepared = optimizeClaudeImages
          ? await prepareClaudeImage(original, attachment.mimeType, Math.min(maxImageBytes, Math.floor(remainingImageBytes / remainingImageFiles)))
          : { buffer: original, mimeType: attachment.mimeType };
        const image = prepared.buffer;
        if (image.byteLength > remainingImageBytes || image.byteLength > maxImageBytes) continue;

        imageParts.push({
          type: "input_image",
          image_url: `data:${prepared.mimeType};base64,${image.toString("base64")}`,
        });
        remainingImageFiles -= 1;
        remainingImageBytes -= image.byteLength;
      } catch {
        // 一時ディスク(ホスティング再起動後など)から消えた画像は、本文履歴だけで会話を続ける。
      }
    }

    const attachmentPrompt = buildAttachmentPrompt(textAttachments);

    if (!attachmentPrompt && !imageParts.length) {
      inputByMessageId.set(message.id, { role, content: message.content });
      continue;
    }

    inputByMessageId.set(message.id, {
      role,
      content: [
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
          text: message.content,
        },
        ...imageParts,
      ],
    });
  }

  return assemble(newestFirstMessages, replays, inputByMessageId).output;
}
