import { randomBytes } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { attachProposals } from "@/lib/page-ai/proposals";
import { isFailureInfo, type FailureInfo } from "@/lib/failure-text";
import { generateChatTitle } from "@/lib/chat-title";
import { toDbReasoning, type ModelProvider, type ReasoningEffort } from "@/lib/models";
import { parseStoredActivity, serializeActivity, type ActivityStep } from "@/lib/chat-activity";
import { liveOwnedNoteIds } from "@/lib/chat-attached-notes";
import { logHarness, safeErrorFields } from "@/lib/harness-log";
import { isTransientError } from "@/lib/transient-errors";
import { activationFor, subtreeIds } from "@/lib/chat-branches";
import { loadActiveLeafId, loadBranchTree, lockSession, tryLockAttachmentCopies } from "@/lib/chat-branch-store";
import { isSupportedImageMimeType } from "@/lib/image-types";
import { discardStoredFiles, unreferencedChatImages } from "@/lib/stored-files";
import { parseStoredSelectionIds, storedSelectionFrom } from "./wire";

export const CHAT_ATTACHMENT_SELECT = {
  orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
  select: { filename: true, mimeType: true, size: true, extractedText: true, imageStoragePath: true },
};

// 最初のメッセージから AI タイトルとアイコン（絵文字）を作って保存する。失敗しても仮タイトルのままにするため、例外は投げない。
// タイトルは仮タイトルのままのときだけ更新し、その間に変わったタイトルは上書きしない。
// 戻り値は、ここで実際に書き込んだタイトルとアイコン（書かなかったものは無い）。完了イベントで画面へ伝える。
export async function saveGeneratedTitle({
  sessionId,
  userId,
  placeholder,
  provider,
  model,
  message,
}: {
  sessionId: string;
  userId: string;
  placeholder: string;
  provider: ModelProvider;
  model: string;
  message: string;
}): Promise<{ title?: string; icon?: string }> {
  const written: { title?: string; icon?: string } = {};
  try {
    const generated = await generateChatTitle({ provider, model, message, userId });
    if (!generated?.title && !generated?.icon) {
      logHarness("chat.title_empty", { provider });
      return written;
    }
    if (generated.title) {
      const saved = await prisma.session.updateMany({
        where: { id: sessionId, userId, title: placeholder, titleManual: false },
        data: { title: generated.title },
      });
      if (saved.count) written.title = generated.title;
    }
    // タイトルの保存で更新日時が進むので、アイコンはその後に書く。
    if (generated.icon && await saveGeneratedIcon(sessionId, userId, generated.icon)) written.icon = generated.icon;
  } catch (error) {
    // 仮タイトルは最初の発言から作るので、Prisma の例外文（問い合わせの引数を含む）は書かない。
    logHarness("chat.title_failed", { provider, ...safeErrorFields(error) }, "error");
  }
  return written;
}

// AI が選んだアイコンは、まだアイコンが無いときだけ付ける（ユーザーが選んだアイコンは上書きしない）。
// 一覧の並びを動かさないよう、PATCH のアイコン変更と同じく更新日時を書き戻す。回答の保存と重なったら読み直す。
async function saveGeneratedIcon(sessionId: string, userId: string, icon: string) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const current = await prisma.session.findFirst({ where: { id: sessionId, userId, icon: null }, select: { updatedAt: true } });
    if (!current) return false;
    const saved = await prisma.session.updateMany({
      where: { id: sessionId, userId, icon: null, updatedAt: current.updatedAt },
      data: { icon, updatedAt: current.updatedAt },
    });
    if (saved.count) return true;
  }
  return false;
}

// 回答の行の ID。ほかの発言の ID（cuid）と同じ「c + 英小文字と数字」の形にする。
export function newAnswerId() {
  let id = "c";
  for (const byte of randomBytes(24)) id += (byte % 36).toString(36);
  return id;
}

// 失敗で終わった回答の、本文に付けた失敗文の位置と詳細。推論の要約も入る activity は、失敗の記録がある回答だけを読む。
export async function loadFailures(sessionId: string, assistantIds: string[]) {
  const failures = new Map<string, FailureInfo>();
  if (!assistantIds.length) return failures;
  const rows = await prisma.message.findMany({
    where: { sessionId, active: true, role: "ASSISTANT", id: { in: assistantIds }, activity: { contains: '"kind":"failure"' } },
    select: { id: true, activity: true },
  });
  for (const row of rows) {
    const step = parseStoredActivity(row.activity)?.find((item) => item.kind === "failure");
    if (step && isFailureInfo(step)) failures.set(row.id, { offset: step.offset, detail: step.detail });
  }
  return failures;
}

export type RerunTurnResult =
  | { error: "missing" | "images" }
  | { userMessageId: string; replaced: string[]; selection: { pageId: string; ids: string[] } | null };

// 編集・再生成の対象を決めて書き換える間、会話の行を押さえる（版の切り替えや、同じ発言への別の作り直しと重ならないように）。
export async function prepareRerunTurn({
  sessionId,
  userId,
  editId,
  regenerateId,
  message,
  model,
  reasoning,
  supportsImageInput,
}: {
  sessionId: string;
  userId: string;
  editId: string;
  regenerateId: string;
  message: string;
  model: string;
  reasoning: ReasoningEffort;
  supportsImageInput: boolean;
}): Promise<RerunTurnResult> {
  const cannotReadImages = (items: { mimeType: string; imageStoragePath: string | null }[]) =>
    !supportsImageInput && items.some((item) => item.imageStoragePath && isSupportedImageMimeType(item.mimeType));

  return prisma.$transaction(async (tx) => {
    await lockSession(tx, sessionId);
    const tree = await loadBranchTree(sessionId, tx);
    const target = tree.order.find((node) => node.id === (editId || regenerateId) && node.active && node.role === (editId ? "USER" : "ASSISTANT"));
    if (!target) return { error: "missing" as const };
    const below = subtreeIds(tree, target.id);
    if (regenerateId) {
      // 再生成：自分の発言はそのまま使い、回答だけを新しい版にする。
      const promptNode = tree.order.find((node) => node.id === tree.parent.get(target.id) && node.active && node.role === "USER");
      if (!promptNode) return { error: "missing" as const };
      const prompt = await tx.message.findFirst({
        where: { id: promptNode.id, sessionId },
        select: { attachments: CHAT_ATTACHMENT_SELECT, notes: { orderBy: { position: "asc" }, select: { noteId: true, selectionIds: true } } },
      });
      if (cannotReadImages(prompt?.attachments ?? [])) return { error: "images" as const };
      const promptNotes = prompt?.notes ?? [];
      const hasStoredSelection = promptNotes.some((item) => parseStoredSelectionIds(item.selectionIds).length > 0);
      const livePromptNotes = hasStoredSelection ? await liveOwnedNoteIds(userId, promptNotes.map((item) => item.noteId), tx) : [];
      return { userMessageId: promptNode.id, replaced: below, selection: storedSelectionFrom(promptNotes, livePromptNotes) };
    }
    // 編集：元の発言の添付とノート（選区 ID を含む）を引き継いだ新しい版を同じ親の下に作り、元の版とその先を隠す（消さない）。
    const original = await tx.message.findFirst({
      where: { id: target.id, sessionId },
      select: { attachments: CHAT_ATTACHMENT_SELECT, notes: { orderBy: { position: "asc" }, select: { noteId: true, selectionIds: true } } },
    });
    if (cannotReadImages(original?.attachments ?? [])) return { error: "images" as const };
    const originalNotes = original?.notes ?? [];
    const keptPages = await liveOwnedNoteIds(userId, originalNotes.map((item) => item.noteId), tx);
    const selectionByNoteId = new Map(originalNotes.map((item) => [item.noteId, item.selectionIds ?? null]));
    await tx.message.updateMany({ where: { sessionId, id: { in: below }, active: true }, data: { active: false } });
    const created = await tx.message.create({
      data: {
        sessionId,
        role: "USER",
        content: message,
        model,
        reasoningEffort: toDbReasoning(reasoning),
        parentId: tree.parent.get(target.id),
        ...(original?.attachments.length ? { attachments: { create: original.attachments } } : {}),
        ...(keptPages.length ? {
          notes: {
            create: keptPages.map((attachedNoteId, position) => {
              const stored = selectionByNoteId.get(attachedNoteId);
              return { noteId: attachedNoteId, position, ...(stored ? { selectionIds: stored } : {}) };
            }),
          },
        } : {}),
      },
    });
    return { userMessageId: created.id, replaced: [] as string[], selection: storedSelectionFrom(originalNotes, keptPages) };
  });
}

export type StoredTurnAttachment = {
  filename: string;
  mimeType: string;
  size: number;
  extractedText?: string | null;
  imageStoragePath?: string | null;
};

type UserTurn = {
  message: string;
  model: string;
  reasoning: ReasoningEffort;
  attachments: readonly StoredTurnAttachment[];
  pageIds: readonly string[];
  selectionPageId: string;
  selectionIds: readonly string[];
};

// 通常の送信：表示中の枝の末尾に続ける。この発言はこのあと currentUserContent として渡す。
// 呼び出し側が会話の行を押さえてから呼ぶ（末尾を読んで発言を足す間に、同時に送った 2 つの発言が同じ親の下に並んで「別の版」にならないように）。
async function createUserTurn(
  tx: Prisma.TransactionClient,
  sessionId: string,
  { message, model, reasoning, attachments, pageIds, selectionPageId, selectionIds }: UserTurn,
) {
  return tx.message.create({
    data: {
      sessionId,
      role: "USER",
      content: message,
      model,
      reasoningEffort: toDbReasoning(reasoning),
      parentId: await loadActiveLeafId(sessionId, tx),
      attachments: {
        create: attachments.map((attachment) => ({
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          size: attachment.size,
          extractedText: attachment.extractedText,
          imageStoragePath: attachment.imageStoragePath,
        })),
      },
      ...(pageIds.length ? {
        notes: {
          create: pageIds.map((attachedNoteId, position) => ({
            noteId: attachedNoteId,
            position,
            ...(selectionPageId === attachedNoteId && selectionIds.length ? { selectionIds: JSON.stringify(selectionIds) } : {}),
          })),
        },
      } : {}),
    },
  });
}

// 既存の会話への送信。添付を準備している間に会話が消された（別の端末で削除など）ときは保存せず null（呼び出し側が 404 にする）。
export async function appendUserTurn({ sessionId, userId, ...turn }: UserTurn & { sessionId: string; userId: string }) {
  return prisma.$transaction(async (tx) => {
    if (!await lockSession(tx, sessionId, userId)) return null;
    return createUserTurn(tx, sessionId, turn);
  });
}

// 新規チャットの送信：会話の行と最初の発言を 1 つのトランザクションで作る（行も発言も今までと同じ中身と順序）。
// 呼ぶのは添付の準備が済んだあとなので、それまでに断った送信には会話ができず、ここで失敗すれば会話の行も一緒に取り消される。
// 断られた発言をタイトルにした、発言のない会話が一覧に残らない。会話を消す処理は持たないので、前からある会話を消すこともない。
// projectId はプロジェクトの「＋」・プロジェクトのページから始めた新しいチャットの入れ先（呼び出し側が利用者のプロジェクトだと確かめてある）。
export async function startChatWithUserTurn({ userId, title, noteId, projectId, ...turn }: UserTurn & { userId: string; title: string; noteId: string | null; projectId: string | null }) {
  return prisma.$transaction(async (tx) => {
    const session = await tx.session.create({
      data: {
        userId,
        title,
        ...(noteId ? { noteId } : {}),
        ...(projectId ? { projectId } : {}),
      },
    });
    // 既存の会話への送信と同じ順で行を押さえる（作ったばかりの行なので、押さえられないことはない）。
    await lockSession(tx, session.id);
    const userMessage = await createUserTurn(tx, session.id, turn);
    return { session, userMessage };
  });
}

// 発言を保存したあと、回答のストリームを始める前に失敗した送信（route.ts の兜底が withdrawUserTurn に渡す）。
// 再生成は回答を保存するまで何も書かないので、取り消すものがなく、これを作らない。
export type SavedUserTurn = {
  sessionId: string;
  userId: string;
  // この送信で保存した発言（通常の送信の発言、または編集で作った新しい版）。
  userMessageId: string;
  // この送信で作った会話（新規チャット）の、作ったときの題名・並び順・プロジェクト。発言を取り消して空になり、利用者がまだ触っていなければ会話も消す。
  newChat: { title: string; position: number; projectId: string | null } | null;
  // 編集で書き直した元の発言（取り消すときに、版の切り替えと同じくこの版を表示に戻す）。
  editedId: string | null;
  // 空の "New chat" に書いた仮タイトルと、書く前の更新日時（取り消して空に戻ったら両方戻し、一覧の並びも動かさない）。
  placeholder: { title: string; updatedAt: Date } | null;
  // この送信で保存した画像。
  imagePaths: string[];
};

// 発言を保存できなかった送信の画像を、すぐに消して容量から外す（後片付けの猶予を待つと、次の送信が容量の上限で断られうる）。
// チャットの画像の保存先は毎回新しい UUID のパスで（storage.ts の newChatImagePath）、中身が同じでも共有しない。参照は添付の行だけで、
// 既にある保存先を指す添付の行は、編集（会話の行を押さえる）と分支の複製（lockAttachmentCopies）が写すときにしか作られない。保存できなかった発言の画像を
// 指す行はどこにも無いが、確定だけが伝わらなかった保存に備えて、指している行があれば消さない。確かめられなければ後片付けに任せる。
export async function releaseUnsavedImages(paths: readonly string[]) {
  if (!paths.length) return;
  try {
    const unused = await unreferencedChatImages(paths);
    if (unused.length) await discardStoredFiles(unused);
  } catch (error) {
    logHarness("chat.unsaved_images_kept", { images: paths.length, ...safeErrorFields(error) }, "error");
  }
}

// 発言を保存したあと、回答のストリームを始める前に失敗した送信を取り消す。クライアントは失敗した送信の文字と添付を入力欄に戻す
// （編集なら編集欄を開き直す）ので、発言が残ると送り直しで同じ発言が 2 つになる（新規チャットなら同じ発言の会話がもう 1 つできる）。
// 会話の行を押さえ、この発言が表示中のまま、その下に何も続いていないときだけ消す（別の端末の発言・版の切り替え・編集が入っていたら残す）。
// 会話を消すのは、この送信で作った会話が空になり、利用者がまだ触っていない（題名・アイコン・ピン・プロジェクト・並び順が作ったまま）ときだけ。
// DB の一時的な失敗は 1 度だけ送り直す（2 回目は、1 回目で消えていれば何もしない）。失敗しても投げない（元の失敗を返す）。
export async function withdrawUserTurn(turn: SavedUserTurn) {
  const { sessionId, userId, userMessageId } = turn;
  const withdraw = () => prisma.$transaction(async (tx) => {
    // 画像を消してよいか。分支の複製が写している最中なら、写した添付の行がまだ見えないので消さない（後片付けに任せる）。
    // 複製は長い会話で数十秒かかるので待たない。文字だけの送信は画像を消さないので確かめない。
    const imagesFreeable = async () => turn.imagePaths.length > 0 && await tryLockAttachmentCopies(tx, sessionId);
    // その間に会話が消されていたら、発言も添付の行も一緒に消えている。画像だけを解放する。
    if (!await lockSession(tx, sessionId, userId)) return await imagesFreeable() ? unreferencedChatImages(turn.imagePaths, tx) : [];
    const shown = await tx.message.findFirst({ where: { id: userMessageId, sessionId, active: true }, select: { id: true } });
    const below = await tx.message.findFirst({ where: { sessionId, parentId: userMessageId }, select: { id: true } });
    if (!shown || below) return [];
    // 添付の行と、添付したノートの行も一緒に消える。
    await tx.message.deleteMany({ where: { id: userMessageId, sessionId } });
    if (turn.editedId) {
      // 編集で隠した元の版を、版の切り替え（switchMessageVersion）と同じく、いまの木から表示に戻す
      // （編集のあとで元の発言に保存された回答があれば、それも出る）。
      const ids = activationFor(await loadBranchTree(sessionId, tx), turn.editedId);
      if (ids) {
        const active = [...ids];
        await tx.message.updateMany({ where: { sessionId, active: true, id: { notIn: active } }, data: { active: false } });
        await tx.message.updateMany({ where: { sessionId, active: false, id: { in: active } }, data: { active: true } });
      }
    }
    if (!await tx.message.count({ where: { sessionId } })) {
      if (turn.newChat) {
        await tx.session.deleteMany({
          where: { id: sessionId, userId, title: turn.newChat.title, titleManual: false, icon: null, pinned: false, projectId: turn.newChat.projectId, position: turn.newChat.position },
        });
      } else if (turn.placeholder) {
        await tx.session.updateMany({
          where: { id: sessionId, userId, title: turn.placeholder.title, titleManual: false },
          data: { title: "New chat", updatedAt: turn.placeholder.updatedAt },
        });
      }
    }
    // 鍵を持ったまま確かめる（編集は会話の行、分支の複製は同じ鍵で待つので、確かめたあとで画像を指す行は増えない）。
    return await imagesFreeable() ? unreferencedChatImages(turn.imagePaths, tx) : [];
  });
  try {
    let unused: string[];
    try {
      unused = await withdraw();
    } catch (error) {
      if (!isTransientError(error)) throw error;
      logHarness("chat.withdraw_retry", safeErrorFields(error), "error");
      unused = await withdraw();
    }
    if (unused.length) await discardStoredFiles(unused);
  } catch (error) {
    logHarness("chat.withdraw_failed", safeErrorFields(error), "error");
  }
}

// 回答を保存する。会話の行を押さえたうえで、いまの木を見て決める（版の切り替えや、同じ発言への別の作り直しと重ならない）。
// ・答えた発言が表示中なら、その下に表示中のまま残っている回答とその先を隠してから保存する。再生成で置き換える版は
//   ここで初めて隠れる（保存できたときにだけ入れ替わる）。同じ回答を同時に 2 つ作り直しても、表示中の版は 1 つだけになる。
// ・生成中に別の版へ切り替えられて、答えた発言が隠れていたら、回答も隠れた枝のものとして保存する。
export async function saveAssistant({
  sessionId,
  userId,
  userMessageId,
  answerId,
  content,
  activitySteps,
  thinkingMs,
  model,
  reasoning,
  proposalIds,
  providerContext,
  strictProposals,
}: {
  sessionId: string;
  userId: string;
  userMessageId: string;
  answerId: string;
  content: string;
  activitySteps: ActivityStep[];
  thinkingMs: number | undefined;
  model: string;
  reasoning: ReasoningEffort;
  proposalIds: string[];
  providerContext?: string;
  strictProposals?: boolean;
}) {
  const write = () => prisma.$transaction(async (tx) => {
    await lockSession(tx, sessionId);
    const tree = await loadBranchTree(sessionId, tx);
    const shown = new Set(tree.order.filter((node) => node.active).map((node) => node.id));
    const active = tree.order.find((node) => node.id === userMessageId)?.active ?? true;
    // 発言か回答に別の版（同じ親の下の兄弟）があるか。あれば画面は「‹ 2/3 ›」のために読み直す。
    const promptSiblings = tree.children.get(tree.parent.get(userMessageId) ?? "")?.length ?? 1;
    const versions = promptSiblings > 1 || (tree.children.get(userMessageId)?.length ?? 0) > 0;
    if (active) {
      const replaced = (tree.children.get(userMessageId) ?? []).flatMap((id) => subtreeIds(tree, id)).filter((id) => shown.has(id));
      if (replaced.length) await tx.message.updateMany({ where: { sessionId, id: { in: replaced } }, data: { active: false } });
    }
    const row = await tx.message.create({
      data: {
        id: answerId,
        sessionId,
        role: "ASSISTANT",
        content,
        ...(providerContext ? { providerContext } : {}),
        activity: serializeActivity(activitySteps),
        thinkingMs,
        model,
        reasoningEffort: toDbReasoning(reasoning),
        parentId: userMessageId,
        ...(active ? {} : { active: false }),
      },
    });
    // 正常に終わった回答では、提案の紐付けも同じトランザクションで行う（片方だけ成功して提案が履歴から消えるのを防ぐ）。
    if (strictProposals) await attachProposals(userId, proposalIds, row.id, tx);
    // 発言の親（前の回答、先頭なら root）。画面は手元の直前の発言と比べ、違えば（前の回が手元の ID のまま・別の端末の発言がある）読み直す。
    return { id: row.id, active, versions, parentId: tree.parent.get(userMessageId) };
  });
  let saved: { id: string; active?: boolean; versions?: boolean; parentId?: string };
  try {
    saved = await write();
  } catch (error) {
    // DB の一時的な失敗（接続の切断・混雑・書き込みの衝突）は 1 度だけ送り直す。
    if (!isTransientError(error)) throw error;
    logHarness("chat.save_retry", safeErrorFields(error), "error");
    try {
      saved = await write();
    } catch (retryError) {
      // 1 回目が保存できていた（同じ ID の行がある）なら、それを使う。
      const existing = await prisma.message.findFirst({ where: { id: answerId, sessionId }, select: { id: true } }).catch(() => null);
      if (!existing) throw retryError;
      saved = existing;
    }
  }
  if (!strictProposals) {
    await attachProposals(userId, proposalIds, saved.id).catch((error: unknown) => {
      logHarness("chat.attach_proposals_failed", { proposals: proposalIds.length, ...safeErrorFields(error) }, "error");
    });
  }
  // 保存後に updatedAt を更新し、セッション一覧の並び順にも反映させる。並び順だけの話なので、失敗しても回答の保存は失敗にしない。
  // 更新した行のタイトルと更新日時は完了イベントで画面へ渡す（一覧を読み直さずに済むように）。
  let touched: { title: string; updatedAt: Date } | null = null;
  try {
    touched = await prisma.session.update({ where: { id: sessionId }, data: { updatedAt: new Date() }, select: { title: true, updatedAt: true } });
  } catch (error) {
    logHarness("chat.session_touch_failed", safeErrorFields(error), "error");
  }
  return { ...saved, touched };
}
