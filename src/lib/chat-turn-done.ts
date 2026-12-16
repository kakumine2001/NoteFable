import { ROOT_PARENT } from "@/lib/chat-branches";
import type { Message } from "@/types/chat";

// /api/chat が回答を保存できたときに、ストリームを閉じる直前に 1 回だけ送る完了イベント（`data: {"done":{…}}`）。
// 画面はこれで手元に出していた発言と回答を保存済みの ID に合わせ、一覧の題名と並びを直す。添付・別の版・提案が無い
// 普通の送信なら、回答のあとに一覧（GET /api/sessions）と発言（GET /api/sessions/:id/messages）を読み直さない。
// 古いクライアントは { activity } 以外のオブジェクトを読み飛ばすので、足しても壊れない。Android / iOS の ChatStream も同じ形を読む。
export type ChatStreamDone = {
  sessionId: string;
  // この回答が答えた発言（普通の送信・編集では今回できた発言、再生成では元の発言）。
  userMessageId: string;
  assistantMessageId: string;
  // 発言の親（前の回答、会話の先頭なら "root"）。画面は手元の直前の発言と比べ、違えば読み直す
  // （前の回のあと読み直しが間に合わず手元の ID のまま・別の端末で発言が増えた・開いたときの読み直しを捨てた）。
  parentId?: string;
  // 回答を表示中の枝に保存したか（生成中に別の版へ切り替えられていたら false）。
  active: boolean;
  // 発言か回答に別の版がある（「‹ 2/3 ›」の数字はサーバーから読む）。
  versions: boolean;
  // 今回の送信でファイルを受け取った（保存済みの添付 ID と画像の URL はサーバーから読む）。
  attachments: boolean;
  // The attachment is already committed. Display it even if history refresh fails.
  generatedImage?: NonNullable<Message["generatedImages"]>[number];
  // この回答が出した提案の数（保存済みの提案カードはサーバーから読む）。
  proposals: number;
  // 送信から本文の最初の差分までの時間（保存した値。読み直したときと同じ表示にする）。
  thinkingMs?: number;
  // 保存したモデルと推論の強さ（DB の大文字の値）。送った値が使えず既定に戻ったときも、表示を保存済みに合わせる。
  model?: string;
  reasoningEffort?: string;
  // 会話の更新日時（一覧の並び）。
  updatedAt?: string;
  // この送信で題名を付けたとき（最初の発言）だけ：AI の題名、作れなかったら仮題名。
  title?: string;
  // この送信で AI がアイコンを付けたときだけ。
  icon?: string;
};

// サーバー側：保存した内容から完了イベントを作る（無い値は送らない）。
export function chatStreamDone(input: Omit<ChatStreamDone, "updatedAt"> & { updatedAt?: Date | null }): ChatStreamDone {
  return {
    sessionId: input.sessionId,
    userMessageId: input.userMessageId,
    assistantMessageId: input.assistantMessageId,
    ...(input.parentId ? { parentId: input.parentId } : {}),
    active: input.active,
    versions: input.versions,
    attachments: input.attachments,
    ...(input.generatedImage ? { generatedImage: input.generatedImage } : {}),
    proposals: input.proposals,
    ...(typeof input.thinkingMs === "number" ? { thinkingMs: input.thinkingMs } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.updatedAt ? { updatedAt: input.updatedAt.toISOString() } : {}),
    ...(input.title ? { title: input.title } : {}),
    ...(input.icon ? { icon: input.icon } : {}),
  };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// クライアント側：`{ done }` の中身を読む。必須の値が欠けていたら null（読み直しに任せる）。
export function parseChatStreamDone(value: unknown): ChatStreamDone | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const image = raw.generatedImage as Partial<ChatStreamDone["generatedImage"]> | undefined;
  const generatedImage = raw.active !== false && image && nonEmptyString(image.id) && /^[a-z0-9]+$/i.test(image.id) &&
    image.mimeType === "image/png" && image.dataUrl === `/api/attachments/${image.id}/image`
    ? { id: image.id, mimeType: image.mimeType, dataUrl: image.dataUrl, ...(nonEmptyString(image.modelLabel) ? { modelLabel: image.modelLabel } : {}) }
    : undefined;
  if (!nonEmptyString(raw.sessionId) || !nonEmptyString(raw.userMessageId) || !nonEmptyString(raw.assistantMessageId)) return null;
  return {
    sessionId: raw.sessionId,
    userMessageId: raw.userMessageId,
    assistantMessageId: raw.assistantMessageId,
    ...(nonEmptyString(raw.parentId) ? { parentId: raw.parentId } : {}),
    // 欠けていたら、読み直す側に倒す。
    active: raw.active !== false,
    versions: raw.versions !== false,
    attachments: raw.attachments !== false || !!generatedImage,
    ...(generatedImage ? { generatedImage } : {}),
    proposals: typeof raw.proposals === "number" && Number.isFinite(raw.proposals) ? raw.proposals : 1,
    ...(typeof raw.thinkingMs === "number" && Number.isFinite(raw.thinkingMs) ? { thinkingMs: raw.thinkingMs } : {}),
    ...(nonEmptyString(raw.model) ? { model: raw.model } : {}),
    ...(nonEmptyString(raw.reasoningEffort) ? { reasoningEffort: raw.reasoningEffort } : {}),
    ...(nonEmptyString(raw.updatedAt) ? { updatedAt: raw.updatedAt } : {}),
    ...(nonEmptyString(raw.title) ? { title: raw.title } : {}),
    ...(nonEmptyString(raw.icon) ? { icon: raw.icon } : {}),
  };
}

// 読み直さずに、手元の表示を保存済みに合わせてよいか。サーバーだけが持つ値（添付 ID・画像 URL・版の数字・保存済みの提案）が
// 要らない普通の送信のときだけ。uploads は、この送信でファイルを送ったか（画面側でも確かめる）。
export function canReconcileTurnLocally(done: ChatStreamDone, local: { uploads: boolean }) {
  return done.active && !done.versions && !done.attachments && done.proposals === 0 && !local.uploads;
}

// A differing parent or a pending history refresh prevents an ID swap,
// but the provider and effort are already confirmed for the local answer.
export function applyAnswerModel(messages: Message[], assistantId: string, done: ChatStreamDone): Message[] {
  if (!done.active || (!done.model && !done.reasoningEffort)) return messages;
  return messages.map(message => message.id === assistantId && message.role === "ASSISTANT"
    ? { ...message, model: done.model ?? message.model, reasoningEffort: done.reasoningEffort ?? message.reasoningEffort }
    : message);
}

// 手元の発言と回答（仮の ID）を保存済みの ID に替える。React の key（renderKey）は仮の ID のまま残し、
// 入場アニメーションをやり直したり、開いていたメニューなどの状態を失ったりしないようにする。
// どちらかが見つからない、または手元の発言の直前がサーバーの親と違う（それより前が保存済みに合っていない）なら
// null（読み直しに任せる）。
export function reconcileTurnIds(
  messages: Message[],
  local: { userId: string; assistantId: string },
  done: ChatStreamDone,
): Message[] | null {
  const userIndex = messages.findIndex((message) => message.id === local.userId);
  if (userIndex < 0 || !messages.some((message) => message.id === local.assistantId)) return null;
  // A just-delivered image may still lack version and attachment metadata.
  if (userIndex > 0 && messages[userIndex - 1].isImageTurn && messages[userIndex - 1].generatedImages?.length) return null;
  const before = userIndex > 0 ? messages[userIndex - 1].id : ROOT_PARENT;
  if (!done.parentId || before !== done.parentId) return null;
  const saved = {
    ...(done.model ? { model: done.model } : {}),
    ...(done.reasoningEffort ? { reasoningEffort: done.reasoningEffort } : {}),
  };
  return messages.map((message) => {
    if (message.id === local.userId) return { ...message, ...saved, id: done.userMessageId, renderKey: message.renderKey ?? message.id };
    if (message.id !== local.assistantId) return message;
    return {
      ...message,
      ...saved,
      id: done.assistantMessageId,
      renderKey: message.renderKey ?? message.id,
      ...(done.thinkingMs !== undefined ? { thinkingMs: done.thinkingMs } : {}),
    };
  });
}

// 一覧の行を完了イベントに合わせる（題名・更新日時、まだアイコンが無い行だけ AI のアイコン）。行が無ければ null（読み直しに任せる）。
export function patchSessionsWithDone<T extends { id: string; title: string; icon?: string | null; updatedAt: string }>(
  sessions: readonly T[],
  done: ChatStreamDone,
): T[] | null {
  if (!sessions.some((session) => session.id === done.sessionId)) return null;
  return sessions.map((session) => session.id !== done.sessionId ? session : {
    ...session,
    ...(done.title ? { title: done.title } : {}),
    ...(done.icon && !session.icon ? { icon: done.icon } : {}),
    ...(done.updatedAt ? { updatedAt: done.updatedAt } : {}),
  });
}

// 完了イベントで直した一覧の行を覚えておく。直す前に読み始めた一覧が後から届いたら、その行を重ね直す
// （AI のアイコンと並びが古い一覧で戻らないように。題名・整理の変更を守る SessionOrganizationSync と同じ考え方）。
export class SessionDonePatches {
  private sequence = 0;
  private patches = new Map<string, { done: ChatStreamDone; sequence: number }>();

  // 一覧を読みに行く直前に呼ぶ。
  mark() {
    return this.sequence;
  }

  remember(done: ChatStreamDone) {
    this.sequence += 1;
    this.patches.set(done.sessionId, { done, sequence: this.sequence });
  }

  // mark より後の直しを届いた一覧に重ねる。届いた行の方が新しければ（別の端末の発言など）そのまま。
  // mark までの直しは、その一覧にもう入っているので忘れる。
  reconcile<T extends { id: string; title: string; icon?: string | null; updatedAt: string }>(sessions: T[], started: number): T[] {
    let next = sessions;
    for (const [sessionId, patch] of this.patches) {
      if (patch.sequence <= started) {
        this.patches.delete(sessionId);
        continue;
      }
      const row = next.find((session) => session.id === sessionId);
      if (!row || (patch.done.updatedAt && (Date.parse(row.updatedAt) || 0) >= (Date.parse(patch.done.updatedAt) || 0))) continue;
      next = patchSessionsWithDone(next, patch.done) ?? next;
    }
    return next;
  }
}

type ChatRow = { id: string; title: string; updatedAt: string };

// ページの AI パネルの会話一覧（新しい順）に、完了イベントの会話を入れる。新しい会話は題名と更新日時が揃っているときだけ足す。
// 入れられなければ null（読み直しに任せる）。
export function upsertChatRowWithDone(rows: readonly ChatRow[], done: ChatStreamDone): ChatRow[] | null {
  const patched = patchSessionsWithDone(rows, done)?.map(({ id, title, updatedAt }) => ({ id, title, updatedAt }))
    ?? (done.title && done.updatedAt ? [{ id: done.sessionId, title: done.title, updatedAt: done.updatedAt }, ...rows] : null);
  if (!patched) return null;
  return patched
    .map((row, index) => ({ row, index }))
    .sort((a, b) => (Date.parse(b.row.updatedAt) || 0) - (Date.parse(a.row.updatedAt) || 0) || a.index - b.index)
    .map(({ row }) => row);
}
