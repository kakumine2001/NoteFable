import { NextResponse } from "next/server";
import { isDeepStrictEqual } from "node:util";
import type { Prisma } from "@/generated/prisma/client";
import { getOrCreateUser } from "@/lib/auth";
import { assertCanvasFilesOwner, CANVAS_TOO_LARGE, MAX_CANVAS_REQUEST_BYTES, validateCanvasData, validateCanvasPage } from "@/lib/canvas-document";
import { prepareCanvas, readOwnedPage, writeCanvas } from "@/lib/canvas-store";
import { noteApiError } from "@/lib/note-api";
import { assertCoverOwner, claimCover } from "@/lib/note-covers";
import { assertNoteFilesOwner, noteFilePaths } from "@/lib/note-files";
import { assertNoteWhiteboardsOwner } from "@/lib/note-whiteboards";
import { claimNoteFiles, claimStoredFiles } from "@/lib/stored-files";
import { MAX_PAGE_VERSION, NoteValidationError, readNoteRequest, validateNoteUpdate } from "@/lib/note-document";
import { extractNoteWhiteboardPageIds } from "@/lib/whiteboard/frames";
import { scheduleNoteEmbeddingSync } from "@/lib/note-embeddings";
import { snapshotBeforeSave } from "@/lib/note-revisions";
import { schedulePurgeExpiredNotes } from "@/lib/note-trash";
import { NOTE_ONLY_ACTION_ERRORS, pageKindRejection } from "@/lib/page-kind-errors";
import { descendantIds, lockNoteOrder, PAGE_FULL_SELECT, PAGE_SUMMARY_SELECT, pickPageSummary, serializePageRow } from "@/lib/note-tree-server";
import { prefersMinimalReturn, PREFERENCE_APPLIED_MINIMAL } from "@/lib/note-save-response";
import { isCanvasKind, pageKindOf, type CanvasKind } from "@/lib/page-kinds";
import { prisma } from "@/lib/prisma";
import { msg } from "@/lib/i18n/translate";

type Context = { params: Promise<{ pageId: string }> };

// 更新しなかった保存（応答を失った再送も含む）は、ファイルの確保も履歴の追加・剪定も取り消す。
// 現在の版と照らし合わせるのはロールバック後。書き込めたのにページが読めない場合も確定させない。
class SaveSkipped extends Error {}

async function trySave<T>(write: (tx: Prisma.TransactionClient) => Promise<T | null>, options?: { timeout: number }) {
  try {
    return await prisma.$transaction(async (tx) => {
      const page = await write(tx);
      if (!page) throw new NoteValidationError(msg("Page not found."), 404);
      return page;
    }, options);
  } catch (error) {
    if (error instanceof SaveSkipped) return null;
    throw error;
  }
}

// ゴミ箱のノートは、この API からは読めず、保存もできない（ゴミ箱の API だけが扱う）。
// ホワイトボード・スライドは、ページの行と本体（NoteCanvas.data）を 1 本の SQL（LEFT JOIN）で同一スナップショットから原子的に読む。
export async function GET(_request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { pageId } = await context.params;
    const page = await readOwnedPage(user.id, pageId);
    if (!page) return NextResponse.json({ error: msg("Page not found.") }, { status: 404 });
    return NextResponse.json({ page }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) { return noteApiError(error); }
}

// 保存。ページの種類で本文の形が違う：ノートは { title, icon?, cover?, coverPosition?, blocks, version }、
// ホワイトボード・スライドは { title, icon?, data?, version }（saveCanvas）。種類は作った後は変わらないので、先に読んだ種類で分ける。
// ノートの成功応答は既定では { page }（本文 blocks を含む全項目）。今の画面（use-note-pages.ts）は Prefer: return=minimal を付けて送り、
// { version, page }（page は一覧の 1 件で本文なし。ホワイトボード・スライドと同じ形）を受け取る（1 秒ごとの自動保存で本文を送り返さない）。
// 付けない古い画面・アプリには従来どおり全項目を返す。409 はどちらでも最新の全項目（競合の解決に本文が要る）。
export async function PATCH(request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { pageId } = await context.params;
    const target = await prisma.notePage.findFirst({ where: { id: pageId, userId: user.id, deletedAt: null }, select: { kind: true } });
    if (!target) return NextResponse.json({ error: msg("Page not found.") }, { status: 404 });
    const kind = pageKindOf(target);
    if (isCanvasKind(kind)) {
      const body = await readNoteRequest(request, MAX_CANVAS_REQUEST_BYTES, CANVAS_TOO_LARGE);
      // 古い画面（ノートのエディター）がホワイトボード・スライドにノートの本文を送ってきた：上書きせず、訳した文で断る。
      if (body && typeof body === "object" && "blocks" in body) return pageKindRejection(request, NOTE_ONLY_ACTION_ERRORS.save, kind);
      return await saveCanvas(body, user.id, pageId, kind);
    }
    const minimal = prefersMinimalReturn(request);
    const update = validateNoteUpdate(await readNoteRequest(request));
    assertCoverOwner(update.cover, user.id);
    assertCoverOwner(update.icon, user.id, "icon");
    assertNoteFilesOwner(update.blocks, user.id);
    // 版番号を更新条件に含め、別タブの新しい内容を上書きしない。
    const where = { id: pageId, userId: user.id, deletedAt: null };
    const writable = { ...where, version: update.version };
    const saved = await trySave(async (tx) => {
      // 埋め込みの確認と未登録ファイルの確認でだけ、同じ版の旧本文を一度読む。
      let blocks: Prisma.JsonValue | undefined;
      const existingBlocks = async () => {
        if (blocks !== undefined) return blocks;
        const current = await tx.notePage.findFirst({ where: writable, select: { blocks: true } });
        if (!current) throw new SaveSkipped();
        blocks = current.blocks;
        return blocks;
      };
      if (extractNoteWhiteboardPageIds(update.blocks).length > 0) {
        await assertNoteWhiteboardsOwner(tx, update.blocks, user.id, { allowExistingIds: extractNoteWhiteboardPageIds(await existingBlocks()) });
      }
      if (update.present.includes("cover")) await claimCover(tx, update.cover, user.id);
      if (update.present.includes("icon")) await claimCover(tx, update.icon, user.id, "icon");
      await claimNoteFiles(tx, update.blocks, user.id, async () => noteFilePaths(await existingBlocks()));
      // 上書きされる前の状態を、間隔を空けて履歴に残す。版が違う保存（競合・再送）では何も入らない。
      await snapshotBeforeSave(tx, { noteId: pageId, userId: user.id, version: update.version });
      const changed = await tx.notePage.updateMany({
        where: writable,
        data: { title: update.title, ...Object.fromEntries(update.present.map((key) => [key, update[key]])), blocks: update.blocks as unknown as Prisma.InputJsonValue, version: { increment: 1 } },
      });
      if (!changed.count) throw new SaveSkipped();
      return tx.notePage.findFirst({ where, select: minimal ? PAGE_SUMMARY_SELECT : PAGE_FULL_SELECT });
    });
    const current = saved ?? await prisma.notePage.findFirst({ where, select: PAGE_FULL_SELECT });
    if (!current) return NextResponse.json({ error: msg("Page not found.") }, { status: 404 });
    const page = serializePageRow(current);
    if (!saved) {
      const alreadySaved = page.title === update.title && update.present.every((key) => page[key] === update[key])
        && "blocks" in page && isDeepStrictEqual(page.blocks, update.blocks);
      if (!alreadySaved) return NextResponse.json({ error: msg("This page was changed in another tab."), page }, { status: 409 });
    }
    if (saved) scheduleNoteEmbeddingSync(user.id, [page.id]);
    if (minimal) {
      // 応答だけ失われた保存の再送（alreadySaved）も、読んだ全項目から一覧の 1 件だけを返す。
      return NextResponse.json(
        { version: page.version, page: pickPageSummary(page) },
        { headers: { "Preference-Applied": PREFERENCE_APPLIED_MINIMAL } },
      );
    }
    return NextResponse.json({ page });
  } catch (error) { return noteApiError(error); }
}

// ホワイトボード・スライドの保存。本体（最大 2 MB）を送り返さないよう、応答は { version, page }（page は一覧の 1 件、本体なし）。
// data を省略すると題名・アイコンだけを変える（本体はそのまま）。icon を省略すると保存済みのアイコンを残す。
// 版が合わなければ 409（一覧の 1 件と現在の版。最新の本体は GET で読み直す）。題名・アイコン・本体が同じ再送は成功として扱う。
async function saveCanvas(body: unknown, userId: string, pageId: string, kind: CanvasKind) {
  const input = validateCanvasPage(kind, body);
  const value = body as { version?: unknown; icon?: unknown };
  if (!Number.isSafeInteger(value.version) || Number(value.version) < 0 || Number(value.version) > MAX_PAGE_VERSION) {
    throw new NoteValidationError(msg("A valid page version is required."));
  }
  const version = value.version as number;
  const iconPresent = "icon" in value;
  if (iconPresent) assertCoverOwner(input.icon, userId, "icon");
  assertCanvasFilesOwner(input, userId);
  const canvas = input.data ? prepareCanvas(kind, input.data, input.size!, input.filePaths) : null;
  const where = { id: pageId, userId, deletedAt: null, kind };
  const writable = { ...where, version, locked: false };
  const saved = await trySave(async (tx) => {
    if (iconPresent) await claimCover(tx, input.icon, userId, "icon");
    // 本体が参照するファイル（note-files）を使用中に戻す（ノートの claimNoteFiles と同じく、ページの行より先に）。
    if (canvas) await claimStoredFiles(tx, canvas.filePaths, userId, async () => {
      const current = await tx.notePage.findFirst({ where: writable, select: { canvas: { select: { data: true } } } });
      if (!current) throw new SaveSkipped();
      return current.canvas ? validateCanvasData(kind, current.canvas.data).filePaths : [];
    });
    // ノートと同じく、上書きされる前の状態を間隔を空けて履歴に残す（題名だけの変更でも。本体は DB の中で写す）。
    await snapshotBeforeSave(tx, { noteId: pageId, userId, version, kind });
    const changed = await tx.notePage.updateMany({
      where: writable,
      data: { title: input.title, ...(iconPresent ? { icon: input.icon } : {}), version: { increment: 1 } },
    });
    if (!changed.count) throw new SaveSkipped();
    if (canvas) await writeCanvas(tx, pageId, canvas);
    return tx.notePage.findFirst({ where, select: PAGE_SUMMARY_SELECT });
  }, { timeout: 20_000 });
  const current = saved ?? await prisma.notePage.findFirst({ where, select: PAGE_SUMMARY_SELECT });
  if (!current) return NextResponse.json({ error: msg("Page not found.") }, { status: 404 });
  const page = serializePageRow(current);
  // 本体を送らなかった古い版は再送かどうか分からない。照合時は題名・アイコンを読んだ版に限定し、
  // 読んだ直後の別の保存と混ぜない。JSONB のキー順でハッシュが違うときだけ DB で本体を比較する。
  let alreadySaved = false;
  if (!saved && canvas && page.title === input.title && (!iconPresent || page.icon === input.icon)) {
    const sameVersion = { noteId: pageId, note: { ...where, version: page.version } };
    const stored = await prisma.noteCanvas.findUnique({ where: sameVersion, select: { hash: true } });
    if (stored) {
      alreadySaved = stored.hash === canvas.hash || Boolean(await prisma.noteCanvas.findFirst({
        where: { ...sameVersion, data: { equals: canvas.data as Prisma.InputJsonValue } }, select: { noteId: true },
      }));
    }
  }
  if (!saved && !alreadySaved && page.locked) {
    return NextResponse.json(
      { error: msg("This page is locked."), code: "PAGE_LOCKED", page, version: page.version },
      { status: 423 },
    );
  }
  if (!saved && !alreadySaved) return NextResponse.json({ error: msg("This page was changed in another tab."), page, version: page.version }, { status: 409 });
  if (saved) scheduleNoteEmbeddingSync(userId, [pageId]);
  return NextResponse.json({ version: page.version, page });
}

// ノートをゴミ箱へ移す（deletedAt を付けるだけで、位置・グループ・本文はそのまま）。復元は /api/pages/trash/:id。
// サブページも同じ時刻で一緒にゴミ箱へ入る（復元するとまとめて戻る）。応答の ids はゴミ箱へ入れたすべてのページ。種類は問わない。
export async function DELETE(request: Request, context: Context) {
  try {
    const user = await getOrCreateUser();
    const { pageId } = await context.params;
    const versions = new URL(request.url).searchParams.getAll("version");
    const expected = versions.length ? Number(versions[0]) : null;
    if (expected !== null && (versions.length !== 1 || !/^\d+$/.test(versions[0]) || !Number.isSafeInteger(expected) || expected > MAX_PAGE_VERSION)) {
      throw new NoteValidationError(msg("A valid page version is required."));
    }
    const ids = await prisma.$transaction(async (tx) => {
      // 同時に別のページをこのページの下へ移されても、取り残さない。
      await lockNoteOrder(tx, user.id);
      const data = { deletedAt: new Date() };
      const owner = { userId: user.id, deletedAt: null };
      // まず対象ルートが生きていること（version 指定時は版一致も）を原子的に確かめてから子孫をゴミ箱へ移す。
      // すでにゴミ箱にあるルートに対する再 DELETE で、別経路で生き残った子ページを巻き込まない。
      const changed = await tx.notePage.updateMany({
        where: expected !== null ? { ...owner, id: pageId, version: expected } : { ...owner, id: pageId },
        data,
      });
      if (!changed.count) {
        if (expected !== null) {
          const current = await tx.notePage.findFirst({ where: { ...owner, id: pageId }, select: { id: true } });
          if (!current) return null;
          throw new NoteValidationError(msg("This page was changed in another tab."), 409);
        }
        return null;
      }
      const children = await descendantIds(tx, user.id, pageId);
      if (children.length) await tx.notePage.updateMany({ where: { ...owner, id: { in: children } }, data });
      return [pageId, ...children];
    });
    if (!ids) return NextResponse.json({ error: msg("Page not found.") }, { status: 404 });
    // 期限切れのゴミ箱の掃除は応答後に回し、この操作の応答時間と成否に影響させない。
    schedulePurgeExpiredNotes(user.id);
    return NextResponse.json({ ok: true, ids });
  } catch (error) { return noteApiError(error); }
}
