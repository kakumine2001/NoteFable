"use client";

import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { CanvasData } from "@/lib/canvas-document";
import { INVALID_NOTE_BLOCK, MAX_PAGE_VERSION, NoteValidationError, validateNoteContent } from "@/lib/note-document";
import { repairDraftFormatting } from "@/lib/note-paste-format";
import { writeClipboardText } from "@/lib/clipboard";
import { draftSavedIn, isNetworkSaveError, markNetworkSaveError, NoteSaveError, NoteSaveQueue, type NoteDraft, type NoteQueueHandle } from "@/lib/note-save-queue";
import { flushCanvasEditors, flushCanvasEditorsSync } from "@/lib/canvas-flush";
import { byPosition, OrderRefreshSync, pageProjectId, type ReorderRequest, withPageProject } from "@/lib/list-order";
import { runTransition } from "@/lib/view-transition";
import { chunkLoadErrorMessage } from "@/lib/chunk-load-error";
import { descendantIdsOf } from "@/lib/note-tree";
import { isImportableMarkdownFile, MAX_IMPORT_FILE_BYTES, MAX_IMPORT_FILES, MAX_IMPORT_TOTAL_BYTES } from "@/lib/note-import-limits";
import { isCanvasKind, pageKindFeatures, pageKindOf, type PageKind } from "@/lib/page-kinds";
import { CANVAS_DRAFT_PREFIX, canvasSaveBody, canvasSavedPage, newPageBody } from "@/lib/canvas-save";
import {
  dispatchLeavePageSave,
  draftFingerprint,
  initLeaveSaveBridge,
  KEEPALIVE_MAX_BYTES,
  warmLeaveSaveWorker,
  type LeaveSaveDoneMessage,
} from "@/lib/leave-page-save";
import { markAnswerPagesUnavailable, restoreAnswerPage } from "@/lib/answer-save-state";
import { PAGES_TRASHED_EVENT, PAGES_WILL_CHANGE_EVENT, PAGES_WILL_TRASH_EVENT, type PagesWillTrashDetail } from "@/lib/proposal-sync";
import { preloadPageEditor } from "@/lib/preload-editor";
import { requestNoteTitleFocus } from "@/lib/note-position";
import { takeEarlyPage } from "@/lib/early-page";
import { MINIMAL_SAVE_HEADERS, noteSavedPage } from "@/lib/note-save-response";
import { dispatchBacklinksStale } from "@/lib/note-backlinks";
import {
  dispatchProjectsChanged,
  getDialogCacheEpoch,
  invalidateAllPageShares,
  invalidateCachedProjectDetail,
  onCachedPagesTrashed,
  PROJECTS_CHANGED_EVENT,
  setCachedWorkspacePages,
  type ProjectsChangedDetail,
} from "@/lib/dialog-cache";
import { afterSheetHistory, isSheetCleanupPopState, replaceSheetUrl, restoreSheetMarker } from "@/lib/use-back-to-close";
import { getIdentityRevision, hasEstablishedIdentity, identityFetch, isIdentityCurrent, markIdentityEstablished, subscribeCrossTabIdentityChange } from "@/lib/web-identity";
import { cacheToken, currentIdentityScope, evictCached, evictCachedBelow, isCachedRow, PAGES_CACHE_KEY, pageCacheKey, persistentCacheReadable, readCached, subscribeNativeCacheScopeChange, subscribePersistentCacheWipe, writeCached, type CacheToken } from "@/lib/persistent-cache";
import { clearAllUnconfirmedSaves, clearLegacyUnconfirmedSave, clearPageUnconfirmedSaves, clearUnconfirmedSave, hasUnconfirmedSave, matchesUnconfirmedSave, recordUnconfirmedSave } from "@/lib/unconfirmed-saves";
import { draftEntries, NoteDraftStorage, storedDraft } from "@/lib/note-draft-storage";
import { safeSlice } from "@/lib/page-ai/clip";
import { isClientRequestId } from "@/lib/page-ai/ids";
import { fetchWorkspacePageList, markWorkspacePageListMutated, type WorkspacePageListResult } from "@/lib/workspace-page-list";
import { mergeRevalidatedPages, usePageListRevalidation, type PageListRevalidateOutcome } from "@/lib/page-list-sync";
import { readLivePageTitle, setLivePageTitle, useLivePageList, withLivePageTitles } from "@/lib/live-page-titles";
import type { Locale } from "@/lib/i18n/locale";
import type { NoteContent, NotePage, NotePageSettings, NotePageSummary } from "@/types/notes";
import { fmt, msg } from "@/lib/i18n/translate";

const DRAFT_PREFIX = "notefable:page-draft:v1:";
const draftStorage = new WeakMap<NoteSaveQueue, NoteDraftStorage>();
type LiveDraft = { draft: NoteDraft; backup: NoteDraftStorage; kind: PageKind };
const VALID_PAGE_ID = /^[A-Za-z0-9_-]{1,120}$/;
// 空き時間に先読みした一覧をそのまま使ってよい時間。これより古ければ、初めてワークスペースを開くときに捨てて main と同じく読み直す。
const PRELOADED_LIST_MAX_AGE_MS = 5 * 60_000;
const PREFETCH_HOVER_DELAY_MS = 65;
const PREFETCH_FRESH_MS = 5000;
const MAX_PREFETCHED = 20;
// アプリからまとめて頼まれた先読みは、この時間内に取ったものを取り直さない（開くときに裏で最新版と照合する）。
const BATCH_PREFETCH_FRESH_MS = 30_000;
const MAX_CONCURRENT_PREFETCHES = 2;
// ネイティブアプリの埋め込み WebView（/note-embed）でメモリを使いすぎないよう、
// 常駐再利用時に保持するクリーンな保存キューの件数に上限を設ける（未保存・保存中のキューは捨てない）。
const MAX_EMBEDDED_CACHED_QUEUES = 8;

export type SelectPageOptions = {
  // 未キャッシュのページを読み込む間、いま表示しているページをそのまま残すか（デスクトップ・分割表示は true でちらつきを防ぎ、スマホでホームから開くときは false）。
  keepCurrent?: boolean;
};

// キャンバスエディターからの変更を保存キューへ反映する。再マウント前のアップロード完了などで関数アップデータが渡されたときは、
// 保存キューが現在持っている最新の本体（再開後の編集も含む）に対してマージし、世代不一致・ロック・削除時は無視する。
// 競合中（conflict）に遅れて完了した画像アップロードは queue.edit 経由で下書きへ取り込み（conflict 状態は維持し上書き送信しない）、
// 副本保存（Save a copy）で失われないようにする。
export function applyCanvasEditorChange(
  queue: Pick<NoteQueueHandle, "readCurrent" | "edit">,
  expectedGeneration: number,
  locked: boolean,
  change: CanvasData | ((latest: CanvasData) => CanvasData | null),
): boolean {
  const snap = queue.readCurrent();
  if (snap.generation !== expectedGeneration) return false;
  if (typeof change === "function") {
    if (snap.gone || locked) return false;
    const currentData = snap.content.data ?? snap.page.data;
    if (!currentData) return false;
    const next = change(currentData);
    if (!next || next === currentData) return false;
    queue.edit({ ...snap.content, data: next });
    return true;
  }
  if (change === snap.content.data) return false;
  queue.edit({ ...snap.content, data: change });
  return true;
}

function mergeSummaryMeta(entry: NotePageSummary, page: NotePageSummary): NotePageSummary {
  return {
    ...entry,
    favoritedAt: page.favoritedAt ?? null,
    fullWidth: page.fullWidth,
    smallText: page.smallText,
    font: page.font,
    locked: page.locked,
    ...(page.shareEnabled !== undefined ? { shareEnabled: page.shareEnabled, shareExpiresAt: page.shareExpiresAt ?? null } : {}),
  };
}

const QUEUE_META_KEYS = ["favoritedAt", "fullWidth", "smallText", "font", "locked", "shareEnabled", "shareExpiresAt"] as const;

// 対応する保存キューのページメタデータ（ロック・お気に入り・表示設定）を最新値へそろえる。
function syncQueueMeta(queueMap: ReadonlyMap<string, NoteSaveQueue>, page: NotePageSummary, { notify = true }: { notify?: boolean } = {}): boolean {
  const queue = queueMap.get(page.id);
  if (!queue) return false;
  const next = {
    ...queue.page,
    favoritedAt: page.favoritedAt ?? null,
    fullWidth: page.fullWidth,
    smallText: page.smallText,
    font: page.font,
    locked: page.locked,
    ...(page.shareEnabled !== undefined ? { shareEnabled: page.shareEnabled, shareExpiresAt: page.shareExpiresAt ?? null } : {}),
  };
  // どの値も変わらないなら、キューのページを置き換えず購読者にも知らせない（本文の入力ごとに描き直させない）。
  if (QUEUE_META_KEYS.some((key) => next[key] !== queue.page[key])) {
    queue.page = next;
    if (notify) queue.notify();
  }
  return true;
}

// 一覧（pages）への書き込みの記録。upsertSummary が setPages を呼ばずに済ませる近道（本文だけの編集や保存の開始では一覧の行が
// 変わらない）を、比べる一覧が本当に最新のときだけに限るために使う。sent: 頼んだ書き込みの番号。ran / result: 更新を計算した
// 最後の番号とその結果。committed: 最後にコミットされた一覧（一覧の effect が入れる）。React 19 は同期・連続入力・普通の優先度の
// 更新を同じ描画でまとめて頼んだ順に計算し（flushSync も同じ）、この一覧を transition で書く所は無いので、最後に頼んだ書き込みまで
// 計算され、その結果がコミット済みの一覧と同じなら、待っている書き込みは無い（page-list-writes.test.tsx が確かめる）。
// transition で一覧へ書くと追い越しが起きてこの前提が崩れる。一覧への書き込みはすべて writePageList を通す。
export type PageListWrites = { sent: number; ran: number; result: NotePageSummary[] | null; committed: NotePageSummary[] | null };

export function writePageList(
  setPages: Dispatch<SetStateAction<NotePageSummary[]>>,
  writes: { current: PageListWrites },
  action: SetStateAction<NotePageSummary[]>,
) {
  const seq = ++writes.current.sent;
  setPages((current) => {
    const next = typeof action === "function" ? action(current) : action;
    if (seq >= writes.current.ran) {
      writes.current.ran = seq;
      writes.current.result = next;
    }
    return next;
  });
}

// 待っている書き込みが無ければ、コミット済みの一覧を返す。
export function settledPageList(writes: PageListWrites): NotePageSummary[] | null {
  return writes.ran === writes.sent && writes.result !== null && writes.result === writes.committed ? writes.committed : null;
}

async function readPageResponse(response: Response) {
  let data;
  try {
    data = await response.json();
  } catch (caught) {
    if (response.ok && caught instanceof TypeError) throw markNetworkSaveError(caught);
    throw caught;
  }
  if (!response.ok) throw new NoteSaveError(data.error || msg("Page request failed. Your draft has been kept."), response.status, data.page);
  return data;
}

async function pageRequest(
  url: string,
  method = "GET",
  body?: unknown,
  headers?: Readonly<Record<string, string>>,
  options?: { signal?: AbortSignal; isCurrent?: () => boolean },
) {
  if (options?.isCurrent && !options.isCurrent()) {
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  let response: Response;
  const init: RequestInit = {
    method, cache: "no-store",
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }),
  };
  try {
    response = await fetch(url, init);
  } catch (caught) {
    // fetch() 自体の失敗（通信断）だけに印を付ける。
    throw markNetworkSaveError(caught);
  } finally {
    if (method.toUpperCase() !== "GET" && (options?.isCurrent?.() ?? true)) markWorkspacePageListMutated();
  }
  let data;
  try {
    data = await response.json();
  } catch (caught) {
    if (response.ok && caught instanceof TypeError) throw markNetworkSaveError(caught);
    throw caught;
  }
  if (!response.ok) throw new NoteSaveError(data.error || msg("Page request failed. Your draft has been kept."), response.status, data.page);
  return data;
}

// ページ一覧の取得。識別子の確立前は 1 本ずつ送り、/app の HTML が先に始めた同じ URL の取得（early-workspace.ts）があればそれを使う。
async function listRequest(url: string, signal?: AbortSignal) {
  return readPageResponse(await identityFetch(url, { cache: "no-store", ...(signal ? { signal } : {}) }));
}

// サーバーが返した（または保存を認めた）ページ本文を端末に残す（persistent-cache.ts）。古い版で新しい版を戻さない。
function persistPage(page: NotePage | null | undefined, token: CacheToken) {
  if (!page || typeof page.id !== "string" || typeof page.version !== "number") return;
  void writeCached(pageCacheKey(page.id), page, token, { version: page.version });
}

// ダイアログを開いた後に別タブが同じキーを更新していたら、その編集は破棄対象ではない。
function readStoredNoteDraft(id: string, queue?: NoteSaveQueue): string | null | undefined {
  try {
    const slot = queue && draftStorage.get(queue);
    return slot ? localStorage.getItem(slot.draftKey) : storedDraft(DRAFT_PREFIX + id);
  }
  catch { return undefined; }
}

function hasLocalDraft(id: string) {
  try {
    return storedDraft(DRAFT_PREFIX + id) !== null || storedDraft(CANVAS_DRAFT_PREFIX + id) !== null;
  } catch {
    return true;
  }
}

type CanvasDraftParserModule = Pick<typeof import("@/lib/canvas-draft-parser"), "parseCanvasDraft">;
const defaultImportCanvasDraftParser = (): Promise<CanvasDraftParserModule> => import("@/lib/canvas-draft-parser");
let importCanvasDraftParser: () => Promise<CanvasDraftParserModule> = defaultImportCanvasDraftParser;
let canvasDraftParserPromise: Promise<CanvasDraftParserModule> | null = null;
let loadedCanvasDraftParser: CanvasDraftParserModule | null = null;

// クラッシュしたキャンバス下書きが localStorage に残っている稀な場合だけ検証パーサーを読み込む。
// 同時呼び出しは 1 本の Promise を共有し、失敗時はキャッシュを消して再試行できるようにする。
function loadCanvasDraftParser(): Promise<CanvasDraftParserModule> {
  if (loadedCanvasDraftParser) return Promise.resolve(loadedCanvasDraftParser);
  if (!canvasDraftParserPromise) {
    const pending = importCanvasDraftParser().then(
      (mod) => {
        loadedCanvasDraftParser = mod;
        return mod;
      },
      (error) => {
        if (canvasDraftParserPromise === pending) canvasDraftParserPromise = null;
        throw error;
      },
    );
    canvasDraftParserPromise = pending;
  }
  return canvasDraftParserPromise;
}

// テスト用: キャンバス下書きパーサーの動的読み込み差し替えとキャッシュ初期化。
export function setCanvasDraftParserLoaderForTests(loader?: () => Promise<CanvasDraftParserModule>) {
  importCanvasDraftParser = loader ?? defaultImportCanvasDraftParser;
  canvasDraftParserPromise = null;
  loadedCanvasDraftParser = null;
}

function hasCanvasDraft(id: string) {
  try { return storedDraft(CANVAS_DRAFT_PREFIX + id) !== null; }
  catch { return false; }
}

// ブラウザに残したノートの下書き。新しい項目を持たない旧下書きは、保存済みページの値で補ってから検証する。壊れていれば例外。
function parseNoteDraft(cached: string, page: NotePage): NoteDraft | undefined {
  const parsed = JSON.parse(cached);
  if (!Number.isSafeInteger(parsed.version) || parsed.version < 0 || parsed.version > MAX_PAGE_VERSION) return undefined;
  const { title, blocks, icon = page.icon, cover = page.cover, coverPosition = page.coverPosition } = parsed;
  const content = { title, blocks, icon, cover, coverPosition };
  try {
    const recoveryId = typeof parsed.recoveryId === "string" && parsed.recoveryId.length <= 64 ? parsed.recoveryId : undefined;
    const copyRequestId = isClientRequestId(parsed.copyRequestId) ? parsed.copyRequestId : undefined;
    const editId = isClientRequestId(parsed.editId) ? parsed.editId : undefined;
    return {
      ...validateNoteContent(content), version: parsed.version,
      ...(parsed.repaired === true && { repaired: true }),
      ...(recoveryId && { recoveryId }), ...(copyRequestId && { copyRequestId }), ...(editId && { editId }),
    };
  } catch (error) {
    if (!(error instanceof NoteValidationError) || error.message !== INVALID_NOTE_BLOCK) throw error;
    // A copy request made for the invalid input must not be replayed with
    // repaired blocks. A later request for the repaired draft gets its own ID.
    content.blocks = repairDraftFormatting(content.blocks);
    return { ...validateNoteContent(content), version: parsed.version, repaired: true };
  }
}

// Skip backups the server has already confirmed, including a completed save
// from the original tab that would hide a second editor's still-unsaved draft.
function recoverDraft(page: NotePage, primary: string, previous?: NotePage) {
  const kind = pageKindOf(page);
  try {
    for (const entry of draftEntries(primary)) {
      const backup = new NoteDraftStorage(primary, entry);
      let draft: NoteDraft | undefined;
      try {
        // Parse exactly the bytes the storage slot will compare before clearing.
        if (isCanvasKind(kind)) {
          if (!loadedCanvasDraftParser) continue;
          draft = loadedCanvasDraftParser.parseCanvasDraft(kind, entry.raw, page);
          if (!draft) backup.clear();
        } else draft = parseNoteDraft(entry.raw, page);
      } catch { continue; }
      if (!draft) continue;
      // An older confirmed body can still prove that its own backup was
      // saved, even when a different tab has since saved a new version.
      // A lost response followed by Undo can also look just like the old
      // page. Only the fresh body can settle that outstanding write.
      const confirmedEarlier = previous && previous.version < page.version && draftSavedIn(draft, previous)
        && !(draft.recoveryId && hasUnconfirmedSave(currentIdentityScope(), page.id, draft.version, draft.recoveryId));
      if (!confirmedEarlier && !draftSavedIn(draft, page)) return { backup, draft };
      backup.clear();
      if (draft.recoveryId) clearUnconfirmedSave(page.id, draft.recoveryId);
    }
  } catch { /* Opening still works if storage is unavailable. */ }
  return { backup: new NoteDraftStorage(primary), draft: undefined };
}

// この端末に残るページの下書き（ノート・ホワイトボード・スライド）が、version より新しい版を元に書かれているか。そうなら、別のタブが
// version より新しい版を保存し、その上の未保存の編集（取り消しなど）を下書きに残している。version までの本文（先読み・端末キャッシュ・
// このタブの保存済みのキュー）では、その下書きを復元することも、保存済みと判断することもできない。
function draftNeedsRefresh(page: NotePage, cached: boolean): boolean {
  const kind = pageKindOf(page);
  try {
    for (const { raw } of draftEntries((isCanvasKind(kind) ? CANVAS_DRAFT_PREFIX : DRAFT_PREFIX) + page.id)) {
      let parsed: { version?: unknown; recoveryId?: unknown } | null;
      try { parsed = JSON.parse(raw); } catch { continue; }
      const base = parsed?.version;
      if (typeof base !== "number" || !Number.isSafeInteger(base) || base < page.version || base > MAX_PAGE_VERSION) continue;
      if (base === page.version && !(cached && typeof parsed?.recoveryId === "string"
        && hasUnconfirmedSave(currentIdentityScope(), page.id, base, parsed.recoveryId))) continue;
      // An unusable backup must not prevent opening a valid cached page offline.
      if (isCanvasKind(kind) && loadedCanvasDraftParser && !loadedCanvasDraftParser.parseCanvasDraft(kind, raw, page)) continue;
      return true;
    }
  } catch { /* Storage may be unavailable. */ }
  return false;
}

// 端末に残したページ本文。未保存の下書き（このタブ・別のタブ）があるページは使わない：下書きの版と残した版が食い違うと、
// 実際には無い衝突を出してしまうので、いつもどおりサーバーから読む。一覧（サーバーの値）がもっと新しい版を知っていても使わない。
// お気に入り・表示設定・ロック・共有は版を進めずに変わるので、一覧にあればそちらの値に合わせる（古い設定で開かない）。
async function readStoredPage(id: string, summary?: NotePageSummary): Promise<NotePage | null> {
  if (hasLocalDraft(id)) return null;
  const page = await readCached<NotePage>(pageCacheKey(id));
  if (!isCachedRow(page) || page.id !== id || typeof page.version !== "number" || !Array.isArray(page.blocks)) return null;
  if (summary && summary.version > page.version) return null;
  if (hasLocalDraft(id)) return null;
  if (!summary) return page;
  return {
    ...page,
    favoritedAt: summary.favoritedAt ?? null,
    fullWidth: summary.fullWidth,
    smallText: summary.smallText,
    font: summary.font,
    locked: summary.locked,
    ...(summary.shareEnabled !== undefined ? { shareEnabled: summary.shareEnabled, shareExpiresAt: summary.shareExpiresAt ?? null } : {}),
  };
}

// /note-embed の HTML が JS より先に始めていた取得（early-page.ts）があればそれを使う。届かなかった・壊れていたら取り直す。
async function firstPageRequest(id: string) {
  const early = takeEarlyPage(id);
  const response = early ? await early : null;
  if (response) {
    try { return await readPageResponse(response); }
    catch (caught) { if (caught instanceof NoteSaveError) throw caught; }
  }
  return pageRequest(`/api/pages/${id}`);
}


// embedded: Android アプリの WebView に載せる /note-embed（1 ページだけを開き、一覧は読まない）。
export function useNotePages(
  enabled: boolean,
  { embedded = false, onMissing, locale }: { embedded?: boolean; onMissing?: (id: string) => void; locale?: Locale } = {},
) {
  const enabledRef = useRef(enabled);
  useEffect(() => { enabledRef.current = enabled; }, [enabled]);
  const onMissingRef = useRef(onMissing);
  useEffect(() => { onMissingRef.current = onMissing; }, [onMissing]);
  const localeRef = useRef(locale);
  useEffect(() => { localeRef.current = locale; }, [locale]);
  const orderSync=useRef(new OrderRefreshSync());
  const reorderBusy=useRef(false);
  const [pages, setPagesState] = useState<NotePageSummary[]>([]);
  const pagesRef = useRef<NotePageSummary[]>([]);
  const pageListWrites = useRef<PageListWrites>({ sent: 0, ran: 0, result: null, committed: null });
  const listIdentityRev = useRef<number | null>(null);
  const listCacheEpoch = useRef<number | null>(null);
  // 端末に残した一覧（persistent-cache.ts）を出している（サーバーから読むまで）。表示だけに使い、処理の判断は loaded で行う。
  const [listHydrated, setListHydrated] = useState(false);
  const listHydratedRef = useRef(false);
  // サーバーから一覧を読んだ取得を始めたときの世代。一覧とその後の手元の変更は、これで端末に残す。
  const listPersistToken = useRef<CacheToken | null>(null);
  // 端末に残した本文で開き、まだサーバーで確かめていないページ。
  const diskPages = useRef(new Set<string>());
  // 題名の入力中に一覧より先に進んでいる題名（live-page-titles.ts）のうち、このフックが置いたもの。
  // 一覧から行が消えたとき・画面を閉じたときに片付ける（終了時の flush による通知で戻さない）。
  const ownLiveTitles = useRef(new Set<string>());
  const unmounted = useRef(false);
  // 置いた・消した（前と変わった）ときに true。
  const putLiveTitle = useCallback((id: string, title: string | null) => {
    if (title === null) { if (!ownLiveTitles.current.delete(id)) return false; }
    else if (unmounted.current) return false;
    else ownLiveTitles.current.add(id);
    return setLivePageTitle(id, title);
  }, []);
  // ページを選ぶ小窓（ページの添付・プロジェクトの参考ページなど）が使う一覧の写し。先に進んでいる題名も重ねる。
  const publishPickerPages = useCallback((list: NotePageSummary[]) => {
    if (
      !embedded &&
      loaded.current &&
      listIdentityRev.current !== null &&
      isIdentityCurrent(listIdentityRev.current) &&
      listCacheEpoch.current !== null
    ) {
      setCachedWorkspacePages(withLivePageTitles(list), listCacheEpoch.current);
    }
  }, [embedded]);
  useEffect(() => {
    unmounted.current = false;
    const owned = ownLiveTitles.current;
    return () => {
      unmounted.current = true;
      let cleared = false;
      for (const id of [...owned]) cleared = putLiveTitle(id, null) || cleared;
      // 小窓の写しにも、保存されていない題名を残さない。
      if (cleared) publishPickerPages(pagesRef.current);
    };
  }, [putLiveTitle, publishPickerPages]);
  // 先に進んでいる題名がもう要らないか（一覧の行 row と比べる）。一覧が同じ題名に追いついた、編集中の内容（キュー）を捨てた、
  // または未保存の編集が無いのに一覧の方が新しい版を知っている（別タブでの改名などを、古い題名で隠さない）とき。
  const liveTitleSettled = useCallback((id: string, row: { title: string; version: number }) => {
    const live = readLivePageTitle(id);
    if (live === undefined) return false;
    if (row.title === live) return true;
    const queue = queues.current.get(id);
    return !queue || (!queue.dirty && queue.status !== "saving" && row.version > queue.version);
  }, []);
  useEffect(() => {
    pagesRef.current = pages;
    pageListWrites.current.committed = pages;
    // 一覧から消えた行（ゴミ箱・一覧の読み直し・識別子の切り替え）と、もう要らなくなった（liveTitleSettled）先に進んでいた題名は捨てる
    // （保存されない題名や古い題名を一覧に出し続けない）。題名を出す部品は購読しているので、消せばすぐ一覧の行に替わる。
    for (const id of [...ownLiveTitles.current]) {
      const row = pages.find((page) => page.id === id);
      if (!row || liveTitleSettled(id, row)) putLiveTitle(id, null);
    }
    publishPickerPages(pages);
    const token = listPersistToken.current;
    if (embedded || !loaded.current || !token) return;
    const timer = setTimeout(() => { void writeCached(PAGES_CACHE_KEY, pages, token); }, 300);
    return () => clearTimeout(timer);
  }, [pages, embedded, putLiveTitle, publishPickerPages, liveTitleSettled]);
  const [groupError, setGroupError] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [active, setActive] = useState<NoteSaveQueue>();
  // 一覧の初回取得中（listLoading）と、未キャッシュのページを読み込み中（openingId）を分ける。
  // 既に開いているページがある間のページ切り替えでは loading を立てず、画面を白くしない。
  const [listLoading, setListLoading] = useState(false);
  const [listLoaded, setListLoaded] = useState(false);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const loading = listLoading || (openingId !== null && (!active || activeId === null));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 書き出し・取り込みの失敗。一覧の読み込み失敗（error）と分けて、画面を隠さず、閉じられる帯で出す。
  const [actionError, setActionError] = useState("");
  const [uploadError, setUploadError] = useState<{ queue: NoteQueueHandle; message: string }>();
  const [exportError, setExportError] = useState<{ origin: string | null; message: string; waiting?: NoteSaveQueue; failedUpload?: NoteQueueHandle }>();
  const reportActionError = useCallback((message: string, queue?: NoteQueueHandle) => {
    if (!queue) return setActionError(message);
    setUploadError((previous) => message ? { queue, message } : previous?.queue === queue ? undefined : previous);
    if (!message) setExportError((previous) => previous?.failedUpload === queue ? undefined : previous);
  }, []);
  // 書き出しを止めた保存・アップロードが解決した後や、別ページに移った後には案内を残さない。
  useEffect(() => {
    if (!exportError) return;
    const { origin, waiting } = exportError;
    const clearIfResolved = () => {
      if (activeId !== origin || waiting?.status === "saved") setExportError(undefined);
    };
    clearIfResolved();
    return waiting?.subscribe(clearIfResolved);
  }, [activeId, exportError]);
  // ゴミ箱へ移す操作の失敗。確認の小窓の中に出す（一覧の読み込み失敗とは分け、「再試行」で一覧を読み直させない）。
  const [trashError, setTrashError] = useState("");
  const [backupError, setBackupErrorState] = useState("");
  const backupErrorRef = useRef("");
  const setBackupError = useCallback((next: string) => {
    if (backupErrorRef.current === next) return;
    backupErrorRef.current = next;
    setBackupErrorState(next);
  }, []);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const queues = useRef(new Map<string, NoteSaveQueue>());
  // A stale disk owner can be discovered after a network page has already
  // been edited. Keep its draft in memory even if browser storage was full.
  // Only an owned server response for the same page may revive it.
  const awaitingOwner = useRef(new Map<string, LiveDraft>());
  const resumeAfterCheck = useRef<{ id: string; navigation: number } | null>(null);
  const identityEpochRef = useRef(0);
  const identityAbortRef = useRef(new AbortController());
  const isIdentityActive = useCallback(
    (epoch: number, rev: number) => epoch === identityEpochRef.current && (embedded || isIdentityCurrent(rev)),
    [embedded],
  );
  const currentRequestOptions = useCallback(
    (epoch = identityEpochRef.current, rev = getIdentityRevision()) => ({
      signal: embedded ? undefined : identityAbortRef.current.signal,
      isCurrent: () => isIdentityActive(epoch, rev),
    }),
    [embedded, isIdentityActive],
  );
  const invalidateQueueAutoRetry = useCallback(() => {
    identityEpochRef.current += 1;
    clearAllUnconfirmedSaves();
    setUploadError(undefined);
    setExportError(undefined);
    for (const queue of queues.current.values()) {
      queue.clearOnlineRetry();
      if (queue.uploadIds.size) queue.notify();
    }
  }, []);
  // ホバー・フォーカスで先読みしたページ本体（副作用を出さないよう、開くまで NoteSaveQueue は作らない）。
  const prefetched = useRef(new Map<string, { page: NotePage; fetchedAt: number; startedMeta: number }>());
  const inflightPages = useRef(new Map<string, Promise<{ page: NotePage; startedMeta: number }>>());
  const inflightPrefetches = useRef(new Set<string>());
  const invalidationSeq = useRef(new Map<string, number>());
  const prefetchBatch = useRef(0);
  const prefetchTimer = useRef<{ id: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const createdWhileLoading = useRef<NotePageSummary[]>([]);
  const loaded = useRef(false);
  const started = useRef(false);
  const workspaceUsed = useRef(enabled);
  const preloadInflight = useRef(false);
  const preloadEpoch = useRef(0);
  const listLoadedAt = useRef(0);
  const navigation = useRef(0);
  const actionBusy = useRef(false);
  const displayedId = useRef<string | null>(null);
  const pendingId = useRef<string | null>(null);
  // ページの本文が画面に出ているか（/app がホーム・チャットの間は false）。端末の「戻る」でページへ戻るときに使う。
  const pageShown = useRef(true);
  const setPageShown = useCallback((shown: boolean) => { pageShown.current = shown; }, []);

  // この画面で表示設定・お気に入りを変えるたびに進める番号。ページごとに最後に変えた番号を覚える（取得・保存の応答が古い値で戻さないため）。
  const metaSequence = useRef(0);
  const metaChanged = useRef(new Map<string, number>());
  const markMeta = useCallback((id: string) => { metaChanged.current.set(id, ++metaSequence.current); }, []);

  const preloadKind = useCallback((kind: PageKind) => {
    if (kind === "note" && localeRef.current) preloadPageEditor("note", localeRef.current);
    else preloadPageEditor(kind);
  }, []);

  const invalidatePageCache = useCallback((id: string) => {
    prefetched.current.delete(id);
    inflightPages.current.delete(id);
    invalidationSeq.current.set(id, (invalidationSeq.current.get(id) ?? 0) + 1);
    // 端末に残した本文も外す（ゴミ箱・404・チャットからの適用など、古くなった・無くなったページ）。
    diskPages.current.delete(id);
    void evictCached(pageCacheKey(id));
  }, []);

  const cachePrefetched = useCallback((id: string, page: NotePage, seq: number, startedMeta: number, epoch: number) => {
    if (epoch !== identityEpochRef.current) return;
    if ((invalidationSeq.current.get(id) ?? 0) !== seq || queues.current.has(id)) return;
    const prev = prefetched.current.get(id);
    if (prev && prev.page.version > page.version) return;
    // LRU 風に新しい順へ並べ直し、上限を超えた古い先読みから捨てる。
    prefetched.current.delete(id);
    prefetched.current.set(id, { page, fetchedAt: Date.now(), startedMeta });
    if (prefetched.current.size > MAX_PREFETCHED) {
      const oldest = prefetched.current.keys().next().value;
      if (oldest !== undefined) prefetched.current.delete(oldest);
    }
  }, []);

  const fetchPage = useCallback((id: string): Promise<{ page: NotePage; startedMeta: number }> => {
    const inflight = inflightPages.current.get(id);
    if (inflight) return inflight;
    const startedMeta = metaSequence.current;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    const token = cacheToken();
    const requestOptions = currentRequestOptions(epoch, rev);
    const promise = (embedded ? firstPageRequest(id) : pageRequest(`/api/pages/${id}`, "GET", undefined, undefined, requestOptions)).then((data) => {
      if (isIdentityActive(epoch, rev)) persistPage(data.page as NotePage, token);
      return { page: data.page as NotePage, startedMeta };
    });
    const wrapped = promise.finally(() => {
      if (inflightPages.current.get(id) === wrapped) inflightPages.current.delete(id);
    });
    inflightPages.current.set(id, wrapped);
    return wrapped;
  }, [currentRequestOptions, embedded, isIdentityActive]);

  const cancelPrefetch = useCallback((id?: string) => {
    const current = prefetchTimer.current;
    if (!current) return;
    if (id !== undefined && current.id !== id) return;
    clearTimeout(current.timer);
    prefetchTimer.current = null;
  }, []);

  const runPrefetch = useCallback((id: string) => {
    if (!id || displayedId.current === id) return;
    const summary = pagesRef.current.find((entry) => entry.id === id);
    if (summary) preloadKind(pageKindOf(summary));
    if (queues.current.has(id) || inflightPages.current.has(id)) return;
    const cached = prefetched.current.get(id);
    if (cached && Date.now() - cached.fetchedAt < PREFETCH_FRESH_MS) return;
    if (inflightPrefetches.current.size >= MAX_CONCURRENT_PREFETCHES) return;
    const seq = invalidationSeq.current.get(id) ?? 0;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    inflightPrefetches.current.add(id);
    void fetchPage(id)
      .then(({ page, startedMeta }) => { if (isIdentityActive(epoch, rev)) cachePrefetched(id, page, seq, startedMeta, epoch); })
      .catch(() => { /* 先読みの失敗は無視し、実際に開いたときに通常どおり扱う。 */ })
      .finally(() => { if (epoch === identityEpochRef.current) inflightPrefetches.current.delete(id); });
  }, [cachePrefetched, fetchPage, isIdentityActive, preloadKind]);

  const prefetch = useCallback((id: string, immediate = false) => {
    if (!id || displayedId.current === id || queues.current.has(id)) return;
    cancelPrefetch();
    if (immediate) { runPrefetch(id); return; }
    const timer = setTimeout(() => {
      if (prefetchTimer.current?.id === id) prefetchTimer.current = null;
      runPrefetch(id);
    }, PREFETCH_HOVER_DELAY_MS);
    prefetchTimer.current = { id, timer };
  }, [cancelPrefetch, runPrefetch]);

  // アプリが一覧を出したときに渡す「次に開きそうなページ」を、順番に 1 件ずつ先読みする（/note-embed の notefableEmbed.prefetch）。
  // 種類が分かればそのエディター本体も先に読む。新しい依頼が来たら前の依頼の残りはやめる。
  const prefetchPages = useCallback(async (entries: { id: string; kind?: PageKind }[]) => {
    const batch = ++prefetchBatch.current;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    for (const { id, kind } of entries) {
      if (batch !== prefetchBatch.current || !isIdentityActive(epoch, rev)) return;
      if (kind) preloadKind(kind);
      if (displayedId.current === id || queues.current.has(id) || inflightPages.current.has(id)) continue;
      const cached = prefetched.current.get(id);
      if (cached && Date.now() - cached.fetchedAt < BATCH_PREFETCH_FRESH_MS) continue;
      const seq = invalidationSeq.current.get(id) ?? 0;
      try {
        const { page, startedMeta } = await fetchPage(id);
        if (isIdentityActive(epoch, rev)) cachePrefetched(id, page, seq, startedMeta, epoch);
      } catch { /* 先読みの失敗は無視し、実際に開いたときに通常どおり扱う。 */ }
    }
  }, [cachePrefetched, fetchPage, isIdentityActive, preloadKind]);

  const hasCached = useCallback((id: string) => queues.current.has(id) || prefetched.current.has(id), []);

  const touchQueue = useCallback((id: string, queue: NoteSaveQueue) => {
    queues.current.delete(id);
    queues.current.set(id, queue);
    if (!embedded || queues.current.size <= MAX_EMBEDDED_CACHED_QUEUES) return;
    for (const [candidateId, candidate] of queues.current) {
      if (queues.current.size <= MAX_EMBEDDED_CACHED_QUEUES) break;
      if (candidateId === id || candidateId === displayedId.current || candidateId === pendingId.current) continue;
      if (candidate.dirty || candidate.status === "saving" || flushCanvasEditorsSync(candidateId, true)) continue;
      candidate.dispose();
      queues.current.delete(candidateId);
    }
  }, [embedded]);

  const cancelPending = useCallback(() => {
    if (!pendingId.current) return;
    ++navigation.current;
    pendingId.current = null;
    setOpeningId(null);
    setError("");
  }, []);

  // ネイティブアプリの常駐 WebView が一覧へ戻ったとき：編集画面を閉じて DOM/キャンバスを解放しつつ、
  // queues の LRU キャッシュと読み込み済み JS チャンクはそのまま残して次回を即座に開けるようにする。
  const deactivate = useCallback(() => {
    ++navigation.current;
    cancelPrefetch();
    pendingId.current = null;
    displayedId.current = null;
    setOpeningId(null);
    setActiveId(null);
    setActive(undefined);
    setError("");
  }, [cancelPrefetch]);

  // local: 編集中の内容（queue.page は開いた時点の古い行）から作った 1 件。お気に入り・表示設定は一覧の値を残す。
  // それ以外（サーバーから読んだ・保存した行）は、お気に入り・表示設定をサーバーの値にそろえる（別タブ・アプリでの変更を拾う）。

  // local: 編集中の内容（queue.page は開いた時点の古い行）から作った 1 件。お気に入り・表示設定は一覧の値を残す。
  // since: 保存を始めた時点の番号。その後にこの画面で設定を変えていたら一覧の値を残し、変えていなければサーバーの値（別のタブ・アプリでの変更）を使う。
  const upsertSummary = useCallback((page: NotePageSummary, { local = false, since, syncTree = false }: { local?: boolean; since?: number; syncTree?: boolean } = {}) => {
    const resolveFields = (existing: NotePageSummary) => {
      const changedLocally = since !== undefined && (metaChanged.current.get(page.id) ?? 0) > since;
      const meta = local || changedLocally || page.locked === undefined
        ? {
            favoritedAt: existing.favoritedAt, fullWidth: existing.fullWidth, smallText: existing.smallText, font: existing.font, locked: existing.locked,
            shareEnabled: existing.shareEnabled, shareExpiresAt: existing.shareExpiresAt,
          }
        : {
            favoritedAt: page.favoritedAt ?? null, fullWidth: page.fullWidth, smallText: page.smallText, font: page.font, locked: page.locked,
            shareEnabled: page.shareEnabled, shareExpiresAt: page.shareExpiresAt ?? null,
          };
      const nextCover = page.cover !== undefined ? page.cover : existing.cover;
      const nextCoverPosition = page.cover !== undefined ? (page.coverPosition ?? null) : existing.coverPosition;
      const nextParentId = syncTree && page.parentId !== undefined ? page.parentId : existing.parentId;
      const nextProjectId = syncTree && (page.projectId !== undefined || page.groupId !== undefined) ? pageProjectId(page) : pageProjectId(existing);
      const sameExceptTitle = existing.icon === page.icon && existing.cover === nextCover && existing.coverPosition === nextCoverPosition
        && existing.version === page.version && existing.updatedAt === page.updatedAt
        && existing.parentId === nextParentId && pageProjectId(existing) === nextProjectId
        && existing.favoritedAt === meta.favoritedAt && existing.fullWidth === meta.fullWidth && existing.smallText === meta.smallText && existing.font === meta.font && existing.locked === meta.locked
        && existing.shareEnabled === meta.shareEnabled && existing.shareExpiresAt === meta.shareExpiresAt;
      const unchanged = sameExceptTitle && existing.title === page.title;
      return { meta, nextCover, nextCoverPosition, nextParentId, nextProjectId, unchanged, titleOnly: sameExceptTitle && !unchanged };
    };
    // 編集中の内容（キュー）が無いページの、先に進んでいた題名は保存されない（競合の副本を作って捨てたなど）。一覧を書く前に消し、
    // 同じ描画でサーバーの行を出す（それ以外の要らなくなった題名は、書いた一覧の行と比べて描画の後に消す）。
    if (!local && !queues.current.has(page.id) && putLiveTitle(page.id, null)) publishPickerPages(pagesRef.current);
    // 本文だけの編集・保存の開始・無変更の再照合では一覧の行は変わらない。待っている書き込みが無く、コミット済みの行のままで
    // よいなら setPages 自体を呼ばない（同じ値の setState でも、React は直前に描き直した後だと一度 Home を描き直してから止まる）。
    const settled = settledPageList(pageListWrites.current);
    const settledEntry = settled?.find((entry) => entry.id === page.id);
    if (settled && settledEntry) {
      const fields = page.version < settledEntry.version ? null : resolveFields(settledEntry);
      if (!fields || fields.unchanged) {
        // 手元の題名に一覧が追いついた（または一覧の方が新しい）。先に出していた題名は要らない。
        if (local && putLiveTitle(page.id, null)) publishPickerPages(settled);
        return;
      }
      if (local && fields.titleOnly) {
        // 題名の入力：一覧の行と違うのが題名だけなら一覧は書かず、題名を出す部品だけへ先に知らせる（一覧を持つ画面全体を
        // 1 文字ごとに描き直さない）。一覧は保存の応答（版・更新日時と一緒に題名も替わる）で追いつく。
        if (putLiveTitle(page.id, page.title)) publishPickerPages(settled);
        return;
      }
    }
    // 一覧へ書く。手元の題名もこの書き込みで一覧に入るので、先に出していた題名は消す（同じ描画で一覧の行に替わる）。
    if (local) putLiveTitle(page.id, null);
    // 保存のたびに行が動かないよう、作成順を保つ。
    writePageList(setPagesState, pageListWrites, (current) => {
      const existing = current.find((entry) => entry.id === page.id);
      if (!existing) return [withPageProject(page), ...current].sort(byPosition);
      // 一覧の版より古い応答（遅れて届いたもの）では戻さない。
      if (page.version < existing.version) return current;
      const { meta, nextCover, nextCoverPosition, nextParentId, nextProjectId, unchanged } = resolveFields(existing);
      if (unchanged) return current;
      // 所属グループ・親・位置は移動と並べ替え（またはゴミ箱復元などの syncTree）の操作だけが決める（並べ替えの最中に届いた古い値で戻さない）。
      // 種類は変わらない。種類を持たない応答で消さない。
      // AI が書いた目印（aiUpdatedAt）も、持たない応答で消さない。
      return current.map((entry) => entry.id === page.id ? withPageProject({
        ...page, ...meta, cover: nextCover, coverPosition: nextCoverPosition, kind: page.kind ?? entry.kind, position: entry.position, parentId: nextParentId,
        aiUpdatedAt: page.aiUpdatedAt !== undefined ? page.aiUpdatedAt : entry.aiUpdatedAt,
      }, nextProjectId) : entry);
    });
  }, [putLiveTitle, publishPickerPages]);

  const install = useCallback((page: NotePage, previous?: NotePage, live?: LiveDraft) => {
    const kind = pageKindOf(page);
    if (isCanvasKind(kind)) {
      // ホワイトボード・スライドにノートの下書きは無い（古い画面が残したものは、ノートの本文として送ると断られ続けるので捨てる）。
      // 本体の下書き（CANVAS_DRAFT_PREFIX）は select 側で必要時だけ canvas-draft-parser を動的に読み込んで復元する。
      try { localStorage.removeItem(DRAFT_PREFIX + page.id); } catch { /* 壊れた端末キャッシュは DB の本文に影響させない。 */ }
    }
    const draftKey = (isCanvasKind(kind) ? CANVAS_DRAFT_PREFIX : DRAFT_PREFIX) + page.id;
    const pending = live ?? awaitingOwner.current.get(page.id);
    awaitingOwner.current.delete(page.id);
    const resume = pending?.kind === kind ? pending : undefined;
    const { draft, backup } = resume ?? recoverDraft(page, draftKey, previous);
    // 最後に書いた下書きの内容。保存の状態だけが変わった通知で、同じ（ホワイトボード・スライドでは最大 2 MB の）内容を書き直さない。
    let writtenDraft: NoteDraft | null = null;
    const queueIdentityEpoch = identityEpochRef.current;
    const queueIdentityRev = getIdentityRevision();
    const queueCacheEpoch = cacheToken().epoch;
    const isSameIdentity = () =>
      identityEpochRef.current === queueIdentityEpoch
      && (embedded || isIdentityCurrent(queueIdentityRev))
      && cacheToken().epoch === queueCacheEpoch;
    const queueRequestOptions = () => ({
      signal: embedded ? undefined : identityAbortRef.current.signal,
      isCurrent: () => isSameIdentity() && queues.current.get(page.id) === queue,
    });
    // 前回の保存が通信断で失敗した（サーバーに届いて応答だけ失われたかもしれない）。ホワイトボード・スライドの次の送信では
    // 本体も付けて送り、サーバーが「同じ内容の再送＝保存済み」と判定できるようにする（題名だけの再送は常に 409 になるため）。
    let resendCanvasData = false;
    const queue: NoteSaveQueue = new NoteSaveQueue(page, async (content, version): Promise<NotePage> => {
      // 別タブで識別子が切り替わった直後（storage イベントが届く前のわずかな隙間を含む）は、新しいアカウントの Cookie で送らない。
      if (!embedded && !isIdentityCurrent(queueIdentityRev)) {
        throw new Error(msg("Page request failed. Your draft has been kept."));
      }
      const started = metaSequence.current;
      const token = cacheToken();
      const requestOptions = queueRequestOptions();
      try {
        if (isCanvasKind(kind)) {
          // ホワイトボード・スライドは { title, icon, data?, version }。応答は版と一覧の 1 件だけなので、送った本体と合わせてページを作り直す。
          // queue.page.data は最後に保存できた本体（読み込み・保存・最新版の読み込みのたびに替わる）。
          const saved = queue.page.data;
          const body = canvasSaveBody(content, version, resendCanvasData ? undefined : saved);
          let data;
          try {
            data = await pageRequest(`/api/pages/${page.id}`, "PATCH", body, undefined, requestOptions);
          } catch (caught) {
            // 題名・アイコンだけの保存は、サーバーが本体のハッシュで「すでに保存済み」を確かめられず必ず 409 になる。
            // 離脱保存・閉じたタブが同じ内容を先に確定させていただけなら、本体つきで 1 回だけ確かめ直すと成功扱いになる
            // （版が合わないのでサーバーは書き込まない。別の場所で本体や題名が変わっていれば、また 409 で本当の衝突になる）。
            if (!(caught instanceof NoteSaveError && caught.status === 409) || "data" in body || content.data === undefined) throw caught;
            if (!embedded && !isIdentityCurrent(queueIdentityRev)) throw caught;
            data = await pageRequest(`/api/pages/${page.id}`, "PATCH", { ...body, data: content.data }, undefined, requestOptions);
          }
          resendCanvasData = false;
          const stillActive = isSameIdentity() && queues.current.get(page.id) === queue;
          // 送っている間にゴミ箱へ移った・アカウントが替わった（キューを捨てた）ページを、一覧に戻さない。
          if (stillActive) upsertSummary(data.page, { since: started });
          if (stillActive) dispatchBacklinksStale(page.id);
          const savedPage = canvasSavedPage(queue.page, data, content, saved);
          // サーバーが受け取った版を端末にも残す（閉じてすぐ開き直しても、保存した内容から出る）。
          if (stillActive) persistPage(savedPage, token);
          return savedPage;
        }
        // 応答は版と一覧の 1 件だけにしてもらう（本文を毎回送り返させない。note-save-response.ts）。本文は送ったものを使う。
        const data = await pageRequest(`/api/pages/${page.id}`, "PATCH", { ...content, version }, MINIMAL_SAVE_HEADERS, requestOptions);
        const stillActive = isSameIdentity() && queues.current.get(page.id) === queue;
        // 保存の間にこの画面でロックなどを変えていたら、応答の（変更前かもしれない）値で戻さない。変えていなければ別のタブ・アプリでの変更を拾う。
        // 送っている間にゴミ箱へ移った・アカウントが替わった（キューを捨てた）ページは、一覧に戻さない。
        if (stillActive) upsertSummary(data.page, { since: started });
        // 開いている別のページのバックリンクを読み直してもらう（メンションを書いてすぐ移った先でも、保存の後に出る）。
        if (stillActive) dispatchBacklinksStale(page.id);
        const savedPage = noteSavedPage(queue.page, data, content);
        if (stillActive) persistPage(savedPage, token);
        return savedPage;
      } catch (caught) {
        if (isNetworkSaveError(caught)) resendCanvasData = true;
        if (caught instanceof NoteSaveError && (caught.status === 409 || caught.status === 423) && caught.latest && isSameIdentity() && queues.current.get(page.id) === queue) {
          // 直後に NoteSaveQueue.run の catch が emitChanged で購読者へ知らせるため、ここでは二重通知しない。
          syncQueueMeta(queues.current, caught.latest, { notify: false });
          writePageList(setPagesState, pageListWrites, (current) => current.map((entry) => entry.id === page.id ? mergeSummaryMeta(entry, caught.latest!) : entry));
        }
        throw caught;
      }
    }, (preserveBackup) => {
      const sameOwner = isSameIdentity() && queues.current.get(page.id) === queue;
      if (sameOwner) {
        upsertSummary({
          ...queue.page,
          title: queue.content.title.trim() || "Untitled",
          icon: queue.content.icon,
          cover: queue.content.cover,
          coverPosition: queue.content.coverPosition,
        }, { local: true });
        // 未保存の編集がある間は、離脱保存を受け取る Service Worker を起こしておく（止まっていると BFCache へ入るときの
        // BroadcastChannel が届かない）。間引いて送るので入力のたびには送らない。
        if (queue.dirty) warmLeaveSaveWorker();
      }
      try {
        if (!queue.dirty) {
          if (!preserveBackup && sameOwner) backup.clear();
          writtenDraft = null;
        }
        else {
          const draft = queue.draft;
          if (!isCanvasKind(kind) || !writtenDraft || writtenDraft.editId !== draft.editId || writtenDraft.version !== draft.version
            || writtenDraft.copyRequestId !== draft.copyRequestId || writtenDraft.recoveryId !== draft.recoveryId) {
            backup.write(JSON.stringify(draft));
            writtenDraft = draft;
          }
        }
        if (sameOwner) setBackupError("");
      } catch { if (sameOwner) setBackupError(msg("Browser draft backup is unavailable. Keep this tab open until Saved appears.")); }
    }, draft, {
      canAutoRetry: isSameIdentity,
      // ノートの 409 には本文まで入っている。ホワイトボード・スライドの 409 は一覧の 1 件だけなので、本体を読み直す。
      conflictPage: async (error) => {
        if (!isCanvasKind(kind)) return error.latest;
        if (!isSameIdentity()) return undefined;
        const data = await pageRequest(`/api/pages/${page.id}`, "GET", undefined, undefined, queueRequestOptions());
        return isSameIdentity() && queues.current.get(page.id) === queue ? data.page as NotePage : undefined;
      },
      onUnconfirmedSave: (content, version, recoveryId) => {
        if (isSameIdentity()) recordUnconfirmedSave(currentIdentityScope(), page.id, version, content, recoveryId);
      },
      onClearUnconfirmed: (recoveryId) => {
        clearUnconfirmedSave(page.id, recoveryId);
      },
      matchesUnconfirmedSave: (serverPage, baseVersion, recoveryId) =>
        isSameIdentity() && matchesUnconfirmedSave(currentIdentityScope(), serverPage, baseVersion, recoveryId),
    });
    draftStorage.set(queue, backup);
    // 応答喪失後に続けて入力して閉じた下書きを、確認済みの自分の版（version + 1）へ付け替えた。
    // 1 秒の自動保存を待たず再び閉じても整合が保てるよう、下書きの基準版もここで更新しておく。
    if (resume && queue.draftAlreadySaved) {
      try { backup.clear(); } catch { /* A reload will recheck the same backup. */ }
    } else if (queue.draftRebased || (resume && !backup.hasCurrentBackup())) {
      try {
        const draft = queue.draft;
        backup.write(JSON.stringify(draft));
        writtenDraft = draft;
      } catch { setBackupError(msg("Browser draft backup is unavailable. Keep this tab open until Saved appears.")); }
    }
    touchQueue(page.id, queue);
    queue.schedule();
    return queue;
  }, [embedded, touchQueue, upsertSummary, setBackupError]);

  const syncPageUrl = useCallback((id: string, historyMode: "push" | "replace" | "none") => {
    if (historyMode === "none") return;
    const rev = getIdentityRevision();
    const apply = () => {
      if (!embedded && !isIdentityCurrent(rev)) return;
      if (displayedId.current !== id) return;
      const url = new URL(window.location.href);
      if (url.searchParams.get("view") !== "pages") return;
      url.searchParams.set("page", id);
      if (url.href === window.location.href) return;
      if (historyMode === "push") {
        if (window.history.state?.notefableSheet) {
          window.history.replaceState(null, "", url);
          restoreSheetMarker();
        } else {
          window.history.pushState(null, "", url);
        }
      } else {
        window.history.replaceState(null, "", url);
      }
    };
    // タブレット等のドロワー後始末（history.back）が予約・実行中なら、それが終わってから URL を書き換える。
    // 目印の履歴にいても、すでに history.back を呼んだ後（戻りの popstate 待ち）なら、書いた URL ごと戻されるので待つ。
    if (window.history.state?.notefableSheet && !isSheetCleanupPopState()) apply();
    else afterSheetHistory(apply);
  }, [embedded]);

  // 開けたら true。ノートが無い（ゴミ箱に入った・削除された）ときだけ false で、呼び出し側が古いリンクを片付けられる。
  const select = useCallback(async (id: string, historyMode: "push" | "replace" | "none" = "push", { keepCurrent = true }: SelectPageOptions = {}): Promise<boolean> => {
    const currentUrl = new URL(window.location.href);
    const alreadyAtUrl = currentUrl.searchParams.get("view") !== "pages" || currentUrl.searchParams.get("page") === id;
    if (historyMode === "push" && displayedId.current === id && alreadyAtUrl) {
      // 読み込み中に元のページへ戻った操作も、後から来る応答で上書きしない。
      if (pendingId.current) { ++navigation.current; pendingId.current = null; setOpeningId(null); setError(""); }
      return true;
    }
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return true;
    const intent = ++navigation.current;
    cancelPrefetch(id);
    setError("");
    let existing = queues.current.get(id);
    // 404（gone）で残っていたキューは、ゴミ箱から復元された可能性があるため即表示せずサーバーで再確認する。
    let usableExisting = existing && !existing.gone ? existing : undefined;
    let prefetchedEntry = !existing ? prefetched.current.get(id) : undefined;
    let draftParserPromise: Promise<CanvasDraftParserModule> | null = null;
    const startDraftParser = () => {
      if (loadedCanvasDraftParser) return Promise.resolve(loadedCanvasDraftParser);
      if (!draftParserPromise) {
        draftParserPromise = loadCanvasDraftParser();
        draftParserPromise.catch(() => undefined);
      }
      return draftParserPromise;
    };
    const knownSummary = pagesRef.current.find((entry) => entry.id === id);
    const knownIsNote = knownSummary !== undefined && !isCanvasKind(pageKindOf(knownSummary));
    // クラッシュしたキャンバス下書きが残っている場合だけ、ページ取得と並行してパーサーを読み始める。
    if (!knownIsNote && (!existing || (existing.gone && !existing.dirty)) && hasCanvasDraft(id)) {
      startDraftParser();
    }
    // 端末に残した本文（persistent-cache.ts）があれば、サーバーの取得を始めてからそれで先に開く。取得はそのまま裏の照合に使う。
    const earlierRead = inflightPages.current.get(id);
    let network: Promise<{ page: NotePage; startedMeta: number }> | null = null;
    if (!existing && !prefetchedEntry && persistentCacheReadable()) {
      const seq = invalidationSeq.current.get(id) ?? 0;
      const startedMeta = metaSequence.current;
      network = fetchPage(id);
      let networkSettled = false;
      const settled = network.then(() => { networkSettled = true; }, () => { networkSettled = true; });
      // 読み込み中として扱う（戻る・ゴミ箱・取り消しがこの間にも効く）。端末の読み出しが遅い・止まったときはサーバーの応答を待たせない。
      pendingId.current = id;
      setOpeningId(id);
      const stored = await Promise.race([
        readStoredPage(id, pagesRef.current.find((entry) => entry.id === id)).catch(() => null),
        settled.then(() => null),
      ]);
      if (intent !== navigation.current || !isIdentityActive(epoch, rev)) {
        if (isIdentityActive(epoch, rev)) void network.then(({ page, startedMeta: meta }) => cachePrefetched(id, page, seq, meta, epoch)).catch(() => undefined);
        return true;
      }
      existing = queues.current.get(id);
      usableExisting = existing && !existing.gone ? existing : undefined;
      prefetchedEntry = !existing ? prefetched.current.get(id) : undefined;
      if (stored && !existing && !prefetchedEntry && !networkSettled && (invalidationSeq.current.get(id) ?? 0) === seq) {
        prefetchedEntry = { page: stored, fetchedAt: 0, startedMeta };
        diskPages.current.add(id);
      }
    }
    if (!usableExisting && prefetchedEntry && isCanvasKind(pageKindOf(prefetchedEntry.page)) && !loadedCanvasDraftParser && hasCanvasDraft(id)) {
      const prefetchSeq = invalidationSeq.current.get(id) ?? 0;
      pendingId.current = id;
      setOpeningId(id);
      if (!keepCurrent) {
        displayedId.current = null;
        setActiveId(null);
        setActive(undefined);
      }
      try {
        await startDraftParser();
        if (intent !== navigation.current || !isIdentityActive(epoch, rev)) return true;
        existing = queues.current.get(id);
        usableExisting = existing && !existing.gone ? existing : undefined;
        if (!usableExisting) {
          // パーサー読み込み中に先読みが無効化された場合は、下のネットワーク取得で最新版を読み直す。
          prefetchedEntry = (invalidationSeq.current.get(id) ?? 0) !== prefetchSeq
            ? undefined : prefetched.current.get(id) ?? prefetchedEntry;
        }
      } catch (caught) {
        if (intent !== navigation.current || !isIdentityActive(epoch, rev)) return true;
        pendingId.current = null;
        setOpeningId(null);
        setError(chunkLoadErrorMessage(caught, msg("Failed to open page.")));
        return true;
      }
    }
    // 先読み（または端末キャッシュ）の本文、または前に開いて保存済みのままのキューが、この端末の下書きの元の版より古い（別のタブが
    // 新しい版を保存し、その上の編集を下書きに残して閉じた・落ちた）。その本文で開くと、同じ中身なら保存済みと誤って下書きを消し、
    // 違っても裏の照合が新しい版で置き換えて下書きを消してしまう。使わずにサーバーから読み直し、いつもの復元（同じ版なら続きから
    // 保存・違えば衝突）に任せる。読み直せなければ下書きを残したまま開かない。このタブの未保存の編集があるキューはそのまま使う。
    let previousSavedPage: NotePage | undefined;
    if (usableExisting && !usableExisting.dirty && usableExisting.status === "saved" && usableExisting.externalRevision === undefined
      && draftNeedsRefresh(usableExisting.page, true)
      && !flushCanvasEditorsSync(id, displayedId.current !== id) && !usableExisting.dirty) {
      previousSavedPage = usableExisting.page;
      usableExisting.dispose();
      queues.current.delete(id);
      if (displayedId.current === id) {
        // 捨てたキューのエディターに入力させない（読み直す間は読み込み中にする）。
        displayedId.current = null;
        setActiveId(null);
        setActive(undefined);
      }
      existing = undefined;
      usableExisting = undefined;
    }
    if (!usableExisting && prefetchedEntry && draftNeedsRefresh(prefetchedEntry.page, true)) {
      previousSavedPage = prefetchedEntry.page;
      prefetched.current.delete(id);
      diskPages.current.delete(id);
      prefetchedEntry = undefined;
    }
    if (usableExisting || prefetchedEntry) {
      if (prefetchedEntry) prefetched.current.delete(id);
      const queue = usableExisting ?? install(prefetchedEntry!.page);
      if (usableExisting) touchQueue(id, usableExisting);
      pendingId.current = null;
      setOpeningId(null);
      setActiveId(id);
      displayedId.current = id;
      setActive(queue);
      // 先読みしたページは先読み開始時点以降のローカル変更がなければ新しい設定（ロック等）を反映し、既存キューは裏の再照合で合わせる。
      upsertSummary(
        {
          ...queue.page,
          title: queue.content.title.trim() || "Untitled",
          icon: queue.content.icon,
          cover: queue.content.cover,
          coverPosition: queue.content.coverPosition,
        },
        prefetchedEntry ? { since: prefetchedEntry.startedMeta } : { local: true },
      );
      syncPageUrl(id, historyMode);
      // 先読み直後で十分に新しい場合以外は、裏で最新版を照合して別タブの更新・削除を拾う。
      const shouldRevalidate = Boolean(usableExisting) || !prefetchedEntry || Date.now() - prefetchedEntry.fetchedAt >= PREFETCH_FRESH_MS;
      if (shouldRevalidate) {
        const seq = invalidationSeq.current.get(id) ?? 0;
        void (network ?? fetchPage(id)).then(({ page: latestPage, startedMeta }) => {
          if (!isIdentityActive(epoch, rev) || (invalidationSeq.current.get(id) ?? 0) !== seq) return;
          const currentQueue = queues.current.get(id);
          if (currentQueue !== queue) return;
          diskPages.current.delete(id);
          if (latestPage.version > currentQueue.version) {
            // ホワイトボード等に 400ms 待ちの未提出の線や、切替後に進行中のアップロードがあれば、先に同期でキューへ渡してから判定する。
            const hasPendingEditorWork = flushCanvasEditorsSync(id, displayedId.current !== id);
            const reconciled = currentQueue.reconcileServerPage(
              latestPage,
              msg("This page was changed in another tab. Save a copy or load the latest version."),
              { hasPendingEditorWork },
            );
            if (reconciled === "loaded" && displayedId.current === id) setEditorEpoch((value) => value + 1);
            if (reconciled === "adopted" && queues.current.get(id) === currentQueue) persistPage(latestPage, cacheToken());
          } else if (currentQueue.status === "error" && !currentQueue.gone && currentQueue.dirty) {
            // 前回の保存が一時失敗して下書きだけ残っていた場合、再表示時の再照合で衝突がなければ自動で再送する。
            void currentQueue.flush();
          }
          if (latestPage.version >= currentQueue.version) {
            if ((metaChanged.current.get(id) ?? 0) <= startedMeta) syncQueueMeta(queues.current, latestPage);
            upsertSummary({
              ...latestPage,
              title: currentQueue.content.title.trim() || "Untitled",
              icon: currentQueue.content.icon,
              cover: currentQueue.content.cover,
              coverPosition: currentQueue.content.coverPosition,
            }, { since: startedMeta });
          }
        }).catch((caught) => {
          const gone = caught instanceof NoteSaveError && caught.status === 404;
          if (!gone) return;
          // 照合の途中でゴミ箱・復元・開き直し・識別子変更があったなら、古い 404 で消さない。
          if (!isIdentityActive(epoch, rev) || (invalidationSeq.current.get(id) ?? 0) !== seq) return;
          const currentQueue = queues.current.get(id);
          if (currentQueue !== queue) return;
          markAnswerPagesUnavailable([id]);
          const hasPendingEditorWork = flushCanvasEditorsSync(id, displayedId.current !== id);
          if (currentQueue?.dirty || hasPendingEditorWork) {
            if (currentQueue) {
              currentQueue.gone = true;
              currentQueue.status = "error";
              currentQueue.error = caught instanceof Error ? caught.message : msg("Failed to open page.");
              currentQueue.notify();
            }
            return;
          }
          invalidatePageCache(id);
          currentQueue.dispose();
          queues.current.delete(id);
          writePageList(setPagesState, pageListWrites, (current) => current.filter((page) => page.id !== id));
          if (displayedId.current === id) {
            displayedId.current = null;
            setActiveId(null);
            setActive(undefined);
            // 別の未キャッシュページへ移動中（pendingId）なら、URL 変更や popstate でその遷移をキャンセルしない。
            if (!pendingId.current || pendingId.current === id) {
              setError(caught instanceof Error ? caught.message : msg("Failed to open page."));
              // ドロワーなどが開いていても「戻る」の目印を消さない（replaceSheetUrl）。
              replaceSheetUrl((url) => {
                if (url.searchParams.get("page") !== id) return false;
                url.searchParams.delete("page");
                return true;
              }, () => window.dispatchEvent(new Event("popstate")));
              onMissingRef.current?.(id);
            }
          }
        });
      }
      return true;
    }

    pendingId.current = id;
    setOpeningId(id);
    if (!keepCurrent) {
      displayedId.current = null;
      setActiveId(null);
      setActive(undefined);
    }
    try {
      let latestPage: NotePage;
      let startedMeta: number;
      let started = network;
      let refetchedForDraft = false;
      while (true) {
        const seq = invalidationSeq.current.get(id) ?? 0;
        const request = started ?? fetchPage(id);
        const fetched = await request;
        started = null;
        if (intent !== navigation.current || !isIdentityActive(epoch, rev)) {
          if (isIdentityActive(epoch, rev)) cachePrefetched(id, fetched.page, seq, fetched.startedMeta, epoch);
          return true;
        }
        // ホバー先読みに相乗りしている間に AI 編集・アイコン変更等で無効化された場合は、取り直して最新版を開く。
        if ((invalidationSeq.current.get(id) ?? 0) !== seq) continue;
        const existingNow = queues.current.get(id);
        const kind = pageKindOf(fetched.page);
        const hasGoneDirty = Boolean(existingNow?.gone && existingNow.dirty);
        if (isCanvasKind(kind) && (!existingNow || existingNow.gone) && !hasGoneDirty && !loadedCanvasDraftParser && hasCanvasDraft(id)) {
          await startDraftParser().catch((error) => {
            throw new Error(chunkLoadErrorMessage(error, msg("Failed to open page.")));
          });
          if (intent !== navigation.current || !isIdentityActive(epoch, rev)) {
            if (isIdentityActive(epoch, rev)) cachePrefetched(id, fetched.page, seq, fetched.startedMeta, epoch);
            return true;
          }
          if ((invalidationSeq.current.get(id) ?? 0) !== seq) continue;
        }
        // 下書きを復元する取得が、下書きの元の版より古い本文を返した（別のタブが保存する前に始まった先読みに相乗りした）。
        // 一度だけ取り直す。それでも古ければ（サーバーが知らない版の下書き）、下書きを残したまま衝突として開く。
        if (!refetchedForDraft && (!existingNow || existingNow.gone) && !hasGoneDirty && draftNeedsRefresh(fetched.page, request === earlierRead)) {
          previousSavedPage ??= fetched.page;
          refetchedForDraft = true;
          continue;
        }
        latestPage = fetched.page;
        startedMeta = fetched.startedMeta;
        break;
      }
      const existingAfter = queues.current.get(id);
      let queue: NoteSaveQueue;
      if (existingAfter?.gone) {
        // 復元されたページを再度開いたとき：古い gone 状態を消し、未保存下書きは通常の版照合で引き継ぐ。
        const backup = draftStorage.get(existingAfter);
        const live = existingAfter.dirty && backup
          ? { draft: existingAfter.draft, kind: existingAfter.kind, backup } : undefined;
        existingAfter.dispose();
        queue = install(latestPage, previousSavedPage, live);
      } else {
        queue = existingAfter ?? install(latestPage, previousSavedPage);
        if (existingAfter && latestPage.version > existingAfter.version) {
          const hasPendingEditorWork = flushCanvasEditorsSync(id, displayedId.current !== id);
          const reconciled = existingAfter.reconcileServerPage(
            latestPage,
            msg("This page was changed in another tab. Save a copy or load the latest version."),
            { hasPendingEditorWork },
          );
          if (reconciled === "loaded") setEditorEpoch((value) => value + 1);
          if (reconciled === "adopted" && queues.current.get(id) === existingAfter) persistPage(latestPage, cacheToken());
        }
      }
      // 同じ取得に相乗りしていた先読みが、キューを作る前にこのページを先読みの置き場へ入れていることがある。
      // 残すと、キューが LRU で捨てられた後に編集前の内容で開いてしまうので、ここで捨てる。
      prefetched.current.delete(id);
      setActiveId(id);
      displayedId.current = id;
      setActive(queue);
      upsertSummary({
        ...latestPage,
        title: queue.content.title.trim() || "Untitled",
        icon: queue.content.icon,
        cover: queue.content.cover,
        coverPosition: queue.content.coverPosition,
      }, { since: startedMeta });
      syncPageUrl(id, historyMode);
      return true;
    } catch (caught) {
      if (intent !== navigation.current || !isIdentityActive(epoch, rev)) return true;
      setError(caught instanceof Error ? caught.message : msg("Failed to open page."));
      const gone = caught instanceof NoteSaveError && caught.status === 404;
      // 別のタブで捨てた（または削除した）ノートが一覧に残っていたら外す。
      if (gone) {
        markAnswerPagesUnavailable([id]);
        invalidatePageCache(id);
        writePageList(setPagesState, pageListWrites, (current) => current.filter((page) => page.id !== id));
      }
      return !gone;
    }
    finally { if (intent === navigation.current && isIdentityActive(epoch, rev)) { pendingId.current = null; setOpeningId(null); } }
  }, [cachePrefetched, cancelPrefetch, fetchPage, install, invalidatePageCache, isIdentityActive, syncPageUrl, touchQueue, upsertSummary]);

  // 読み込み済みの一覧を、今の識別子のまま読み直してよいか。別タブ・このタブで識別子が変わった後は、前の識別子の一覧へ混ぜない。
  const canRevalidateList = useCallback(() => (
    !embedded &&
    loaded.current &&
    listIdentityRev.current !== null &&
    isIdentityCurrent(listIdentityRev.current) &&
    listCacheEpoch.current !== null &&
    listCacheEpoch.current === getDialogCacheEpoch()
  ), [embedded]);

  // 表示中の一覧を裏で読み直す（別タブ・別の端末での新規作成・改名・ゴミ箱・復元・移動などを拾う。page-list-sync.ts）。
  // 読み込み中の表示もエラーの帯も出さず、失敗したら今の一覧のまま。開いているページ・選択・未保存の編集・読んでいる間に
  // このタブで変えた行はそのまま残す（mergeRevalidatedPages）。
  const revalidateList = useCallback(async (): Promise<PageListRevalidateOutcome> => {
    if (!canRevalidateList()) return "skipped";
    const requestEpoch = preloadEpoch.current;
    const epoch = identityEpochRef.current;
    const identityRev = getIdentityRevision();
    const cacheEpoch = getDialogCacheEpoch();
    const orderMark = orderSync.current.mark();
    const before = new Map(pagesRef.current.map((page) => [page.id, page]));
    const listToken = cacheToken();
    const signal = embedded ? undefined : identityAbortRef.current.signal;
    let result: WorkspacePageListResult;
    try {
      result = await fetchWorkspacePageList(signal ? { signal } : undefined);
    } catch {
      return "failed";
    }
    if (result.status !== "ok") return "skipped";
    if (
      requestEpoch !== preloadEpoch.current
      || !isIdentityActive(epoch, identityRev)
      || cacheEpoch !== getDialogCacheEpoch()
      || !canRevalidateList()
    ) {
      return "skipped";
    }
    const fetched = orderSync.current.reconcile(result.pages, orderMark);
    const keepLocal = (id: string) => {
      if (displayedId.current === id || pendingId.current === id) return true;
      const queue = queues.current.get(id);
      return Boolean(queue && (queue.dirty || queue.status === "saving"));
    };
    listPersistToken.current = listToken;
    listLoadedAt.current = Date.now();
    writePageList(setPagesState, pageListWrites, (current) => mergeRevalidatedPages(before, current, fetched, keepLocal));
    // 先読みしただけの本文のうち、サーバーの版より古いもの・一覧から消えたものは捨てる（開くときに取り直す）。
    const versions = new Map(fetched.map((page) => [page.id, page.version]));
    for (const [id, entry] of prefetched.current) {
      const version = versions.get(id);
      if (version === undefined || version > entry.page.version) prefetched.current.delete(id);
    }
    return "ok";
  }, [canRevalidateList, embedded, isIdentityActive]);

  const pageListSync = usePageListRevalidation({ enabled: enabled && !embedded, canRun: canRevalidateList, run: revalidateList });

  const runLoad = useCallback(async (silent: boolean) => {
    // 読み込み中のページ選択（pendingId）はそのまま残す。消すと、その後の cancelPending が効かず、取り消した選択が後から開く。
    const requestEpoch = preloadEpoch.current;
    const epoch = identityEpochRef.current;
    const identityRev = getIdentityRevision();
    const signal = embedded ? undefined : identityAbortRef.current.signal;
    const isCurrentLoad = () => requestEpoch === preloadEpoch.current && isIdentityActive(epoch, identityRev);
    started.current = true;
    pageListSync.readStarted();
    if (!silent) {
      workspaceUsed.current = true;
      setListLoading(true);
      setError("");
    }
    try {
      const orderMark = orderSync.current.mark();
      const startedMeta = metaSequence.current;
      const cacheEpoch = getDialogCacheEpoch();
      const initialUrl = new URL(window.location.href);
      const initialInPagesView = initialUrl.searchParams.get("view") === "pages";
      const rawRequested = initialInPagesView ? initialUrl.searchParams.get("page") : null;
      // 冷直リンク（?view=pages&page=<id>）は 1 本の GET /api/pages?include=<id> で一覧と対象ページ本文をまとめて取得する。
      const includeId =
        !embedded &&
        rawRequested &&
        VALID_PAGE_ID.test(rawRequested) &&
        !displayedId.current &&
        !pendingId.current &&
        !queues.current.has(rawRequested) &&
        !inflightPages.current.has(rawRequested)
          ? rawRequested
          : null;
      const includeSeq = includeId ? (invalidationSeq.current.get(includeId) ?? 0) : 0;
      // 冷直リンク先にクラッシュしたキャンバス下書きがあれば、一覧＋本文の取得と並行してパーサーを読み始める。
      if (includeId && hasCanvasDraft(includeId)) {
        void loadCanvasDraftParser().catch(() => undefined);
      }
      const listToken = cacheToken();
      const requestList = async () => {
        try {
          return await listRequest(includeId ? `/api/pages?include=${encodeURIComponent(includeId)}` : "/api/pages", signal);
        } catch (caught) {
          if (!includeId || !isCurrentLoad()) throw caught;
          // まとめ取得だけが失敗する場合（本文が大きすぎる等）に Retry が同じ失敗を繰り返さないよう、一覧だけで 1 回やり直す
          // （本文は main と同じく select が別に読む）。
          return await listRequest("/api/pages", signal);
        }
      };
      let data: Awaited<ReturnType<typeof pageRequest>>;
      if (!embedded && !loaded.current && pagesRef.current.length === 0 && persistentCacheReadable()) {
        // 端末に残した一覧（とリンク先のページ本文）を、サーバーの応答より先に出す（persistent-cache.ts）。
        let listArrived = false;
        const listPromise = requestList().finally(() => { listArrived = true; });
        void readCached<NotePageSummary[]>(PAGES_CACHE_KEY).then(async (cached) => {
          if (!Array.isArray(cached) || !cached.every(isCachedRow) || listArrived || loaded.current || !isCurrentLoad() || pagesRef.current.length > 0) return;
          pagesRef.current = cached;
          writePageList(setPagesState, pageListWrites, cached);
          listHydratedRef.current = true;
          setListHydrated(true);
          setListLoading(false);
          if (!includeId || !cached.some((page) => page.id === includeId)) return;
          const summary = cached.find((page) => page.id === includeId);
          const stored = await readStoredPage(includeId, summary);
          if (!stored || listArrived || !isCurrentLoad() || displayedId.current || pendingId.current || queues.current.has(includeId) || inflightPages.current.has(includeId)) return;
          if ((invalidationSeq.current.get(includeId) ?? 0) !== includeSeq) return;
          // 裏の照合は、まとめ取得の本文を使う（同じページをもう 1 本取りに行かない）。
          // 一覧の取得が失敗しても、端末の版で開いたページはページ単独で照合する（古い版のまま残さない）。
          const derived = listPromise.catch(() => null).then((listed) => {
            if (!isCurrentLoad()) throw new Error("stale");
            const included = (listed?.page ?? null) as NotePage | null;
            if (included && included.id === includeId) return { page: included, startedMeta };
            return pageRequest(`/api/pages/${includeId}`, "GET", undefined, undefined, currentRequestOptions(epoch, identityRev)).then((fresh) => {
              if (isCurrentLoad()) persistPage(fresh.page as NotePage, listToken);
              return { page: fresh.page as NotePage, startedMeta };
            });
          });
          const wrapped = derived.finally(() => {
            if (inflightPages.current.get(includeId) === wrapped) inflightPages.current.delete(includeId);
          });
          inflightPages.current.set(includeId, wrapped);
          prefetched.current.set(includeId, { page: stored, fetchedAt: 0, startedMeta });
          diskPages.current.add(includeId);
          preloadKind(pageKindOf(stored));
          await select(includeId, "replace");
        });
        data = await listPromise;
      } else {
        try {
          data = await listRequest(includeId ? `/api/pages?include=${encodeURIComponent(includeId)}` : "/api/pages", signal);
        } catch (caught) {
          if (!includeId || !isCurrentLoad()) throw caught;
          data = await listRequest("/api/pages", signal);
        }
      }
      // 読み込み中に別タブで認証状態が変わっていたら結果を破棄する。
      if (!isCurrentLoad()) return;
      listPersistToken.current = listToken;
      persistPage((data.page ?? null) as NotePage | null, listToken);
      listHydratedRef.current = false;
      markIdentityEstablished(identityRev);
      data.pages = orderSync.current.reconcile(data.pages as NotePageSummary[], orderMark).sort(byPosition);
      listIdentityRev.current = identityRev;
      listCacheEpoch.current = cacheEpoch;
      loaded.current = true;
      setListLoaded(true);
      listLoadedAt.current = Date.now();
      const known = new Set<string>(data.pages.map((page: NotePageSummary) => page.id));
      for (const id of awaitingOwner.current.keys()) {
        if (!known.has(id)) awaitingOwner.current.delete(id);
      }
      const currentById = new Map(pagesRef.current.map((page) => [page.id, page]));
      const extra = createdWhileLoading.current
        .filter((page) => !known.has(page.id))
        .map((page) => withPageProject(currentById.get(page.id) ?? page));
      createdWhileLoading.current = [];
      const merged = extra.length ? [...extra, ...data.pages].sort(byPosition) : data.pages;
      pagesRef.current = merged;
      writePageList(setPagesState, pageListWrites, merged);
      const url = new URL(window.location.href);
      const inPagesView = url.searchParams.get("view") === "pages";
      const resume = resumeAfterCheck.current;
      resumeAfterCheck.current = null;
      const requested = inPagesView ? url.searchParams.get("page")
        : resume && resume.navigation === navigation.current && enabledRef.current ? resume.id : null;
      const displayedInMerged = Boolean(displayedId.current && merged.some((page: NotePageSummary) => page.id === displayedId.current));
      const summary = merged.find((page: NotePageSummary) => page.id === requested);
      const includedPage = (data.page ?? null) as NotePage | null;
      if (displayedInMerged) {
        // すでに画面に表示している有効なページ（新規作成直後で URL 更新がシート後始末待ちのケースを含む）は、
        // 古い URL の ?page= で上書きしない。
      } else if (summary) {
        if (includedPage && includedPage.id === summary.id && includedPage.version >= summary.version) {
          preloadKind(pageKindOf(includedPage));
          cachePrefetched(includedPage.id, includedPage, includeSeq, startedMeta, epoch);
        } else {
          preloadKind(pageKindOf(summary));
        }
        await select(summary.id, inPagesView ? "replace" : "none");
      } else if (inPagesView) {
        displayedId.current = null; setActiveId(null); setActive(undefined);
        if (requested) {
          // 存在しない（削除済みなど）ノートを指す URL を開いた：指定を外して Notes のホームに戻す。
          // ドロワーなどが開いていても「戻る」の目印を消さない（replaceSheetUrl）。
          replaceSheetUrl((current) => {
            if (current.searchParams.get("page") !== requested) return false;
            current.searchParams.delete("page");
            return true;
          }, () => window.dispatchEvent(new Event("popstate")));
        }
      }
    } catch (caught) {
      if (!isCurrentLoad()) return;
      if (workspaceUsed.current) {
        setError(caught instanceof Error ? caught.message : msg("Failed to load pages."));
      }
      // 失敗したら、次にノートを開く（分割表示を開き直すなど）ときにもう一度読み込めるようにする。
      started.current = false;
    }
    finally {
      if (requestEpoch === preloadEpoch.current && epoch === identityEpochRef.current) {
        preloadInflight.current = false;
        setListLoading(false);
        // 読んでいる間に別タブから知らせが届いていたら、読み終えた一覧をもう一度読み直す。
        pageListSync.readSettled();
      }
    }
  }, [cachePrefetched, currentRequestOptions, embedded, isIdentityActive, pageListSync, preloadKind, select]);

  const load = useCallback(() => runLoad(false), [runLoad]);

  // チャット表示のまま最初の API 応答で識別子が確立した後の空き時間に、既存の初回一覧取得を前倒しで 1 回だけ呼ぶ。
  const preloadList = useCallback(async () => {
    // ワークスペースを一度使った後は先読みしない（失敗後の再読み込みは main と同じく load() が行い、エラー表示も load() が消す）。
    if (embedded || workspaceUsed.current || loaded.current || started.current || !hasEstablishedIdentity()) return;
    started.current = true;
    preloadInflight.current = true;
    await runLoad(true);
  }, [embedded, runLoad]);

  // 端末に残したものが別のアカウントのものだった（GET /api/account）・識別子が変わった：まだサーバーで確かめていない一覧と、
  // 残した本文で開いたまま照合していないページ（編集していないもの）を外す。
  useEffect(() => subscribePersistentCacheWipe((reason) => {
    if (reason === "account-mismatch" && !embedded) return; // Reset and refetch below.
    invalidateQueueAutoRetry();
    if (listHydratedRef.current && !loaded.current) {
      listHydratedRef.current = false;
      setListHydrated(false);
      pagesRef.current = [];
      writePageList(setPagesState, pageListWrites, []);
    }
    for (const id of diskPages.current) {
      prefetched.current.delete(id);
      const queue = queues.current.get(id);
      if (!queue || queue.dirty || queue.status === "saving") continue;
      queue.dispose();
      queues.current.delete(id);
      if (displayedId.current === id) {
        displayedId.current = null;
        setActiveId(null);
        setActive(undefined);
      }
    }
    diskPages.current.clear();
  }), [embedded, invalidateQueueAutoRetry]);

  useEffect(() => subscribeNativeCacheScopeChange(invalidateQueueAutoRetry), [invalidateQueueAutoRetry]);

  useEffect(() => {
    if (embedded) return;
    const resetWorkspace = (keepRequestedPage = false) => {
      // 破棄する前に、開いているホワイトボード・スライドの未提出変更を端末の下書き（localStorage）へ退避する。
      // changed() は同一識別子でなければ一覧更新や Service Worker 起動を行わず、下書き保存だけを残す。
      flushCanvasEditorsSync();
      const interrupted = pendingId.current ?? displayedId.current;
      awaitingOwner.current.clear();
      if (keepRequestedPage) {
        for (const [id, queue] of queues.current) {
          const backup = draftStorage.get(queue);
          // Keep both the live draft and its exact slot. Validation cannot
          // restore oversized edits and a different tab may own the primary key.
          if (queue.dirty && backup) {
            awaitingOwner.current.set(id, { draft: queue.draft, backup, kind: queue.kind });
          }
        }
      }
      identityAbortRef.current.abort();
      identityAbortRef.current = new AbortController();
      invalidateQueueAutoRetry();
      for (const queue of queues.current.values()) queue.dispose();
      queues.current.clear();
      for (const id of [...ownLiveTitles.current]) putLiveTitle(id, null);
      cancelPrefetch();
      preloadEpoch.current += 1;
      navigation.current += 1;
      resumeAfterCheck.current = keepRequestedPage && interrupted ? { id: interrupted, navigation: navigation.current } : null;
      prefetchBatch.current += 1;
      metaSequence.current += 1;
      const resetEpoch = preloadEpoch.current;
      preloadInflight.current = false;
      loaded.current = false;
      listLoadedAt.current = 0;
      listIdentityRev.current = null;
      listCacheEpoch.current = null;
      listPersistToken.current = null;
      listHydratedRef.current = false;
      orderSync.current = new OrderRefreshSync();
      reorderBusy.current = false;
      actionBusy.current = false;
      metaChanged.current.clear();
      metaQueue.current.clear();
      prefetched.current.clear();
      inflightPages.current.clear();
      inflightPrefetches.current.clear();
      invalidationSeq.current.clear();
      diskPages.current.clear();
      createdWhileLoading.current = [];
      displayedId.current = null;
      pendingId.current = null;
      pagesRef.current = [];
      writePageList(setPagesState, pageListWrites, []);
      setListHydrated(false);
      setListLoaded(false);
      setActiveId(null);
      setActive(undefined);
      setOpeningId(null);
      setBusy(false);
      setError("");
      setActionError("");
      setGroupError("");
      setTrashError("");
      setBackupError("");
      setEditorEpoch((value) => value + 1);
      // 前のアカウントのページ ID が URL に残らないよう外す（view=pages 自体は残し、ドロワー等の目印も保つ）。
      if (!keepRequestedPage) replaceSheetUrl((url) => {
        const hadPage = url.searchParams.has("page");
        const hadReveal = url.searchParams.has("reveal");
        if (!hadPage && !hadReveal) return false;
        url.searchParams.delete("page");
        url.searchParams.delete("reveal");
        return true;
      });
      if (enabledRef.current) {
        workspaceUsed.current = true;
        started.current = true;
        setListLoading(true);
        queueMicrotask(() => {
          if (unmounted.current || preloadEpoch.current !== resetEpoch) return;
          if (!enabledRef.current) {
            started.current = false;
            workspaceUsed.current = false;
            setListLoading(false);
            return;
          }
          void runLoad(false);
        });
      } else {
        workspaceUsed.current = false;
        started.current = false;
        setListLoading(false);
      }
    };
    const offChange = subscribeCrossTabIdentityChange(() => resetWorkspace());
    const offMismatch = subscribePersistentCacheWipe((reason) => {
      // Account verification may invalidate an initial list read without a
      // storage event. Retry a requested deep link with server ownership checks.
      if (reason === "account-mismatch") resetWorkspace(true);
    });
    return () => { offChange(); offMismatch(); };
  }, [cancelPrefetch, embedded, invalidateQueueAutoRetry, putLiveTitle, runLoad, setBackupError]);

  useEffect(() => {
    if (!enabled) return;
    const firstUse = !workspaceUsed.current;
    workspaceUsed.current = true;
    preloadInflight.current = false;
    // 空き時間の先読みから時間が経っていたら、その一覧は使わず main と同じく開いた時点で読み直す（古い一覧を見せない）。
    const stalePreload = firstUse && loaded.current && Date.now() - listLoadedAt.current > PRELOADED_LIST_MAX_AGE_MS &&
      queues.current.size === 0 && displayedId.current === null && pendingId.current === null;
    if (stalePreload) { loaded.current = false; setListLoaded(false); started.current = false; }
    if (!loaded.current && !started.current) {
      started.current = true;
      const epoch = identityEpochRef.current;
      const rev = getIdentityRevision();
      queueMicrotask(() => {
        if (!isIdentityActive(epoch, rev)) return;
        if (stalePreload) { pagesRef.current = []; writePageList(setPagesState, pageListWrites, []); }
        void load();
      });
      return;
    }
    if (!loaded.current && started.current) {
      const epoch = identityEpochRef.current;
      const rev = getIdentityRevision();
      queueMicrotask(() => {
        if (!isIdentityActive(epoch, rev)) return;
        // 端末に残した一覧を出している間は、読み込み中の表示で隠さない。
        if (!loaded.current && started.current && !listHydratedRef.current) setListLoading(true);
      });
      return;
    }
    if (loaded.current && !displayedId.current && !pendingId.current) {
      const epoch = identityEpochRef.current;
      const rev = getIdentityRevision();
      queueMicrotask(() => {
        if (!isIdentityActive(epoch, rev) || displayedId.current || pendingId.current) return;
        const url = new URL(window.location.href);
        if (url.searchParams.get("view") !== "pages") return;
        const requested = url.searchParams.get("page");
        if (!requested) return;
        if (!VALID_PAGE_ID.test(requested)) {
          replaceSheetUrl((current) => {
            if (current.searchParams.get("page") !== requested) return false;
            current.searchParams.delete("page");
            return true;
          }, () => window.dispatchEvent(new Event("popstate")));
          return;
        }
        const summary = pagesRef.current.find((page) => page.id === requested);
        if (summary) preloadKind(pageKindOf(summary));
        void select(requested, "replace").then((opened) => {
          if (opened || !isIdentityActive(epoch, rev)) return;
          replaceSheetUrl((current) => {
            if (current.searchParams.get("page") !== requested) return false;
            current.searchParams.delete("page");
            return true;
          }, () => window.dispatchEvent(new Event("popstate")));
        });
      });
    }
  }, [enabled, isIdentityActive, load, preloadKind, select]);

  useEffect(() => {
    // チャットの編集案が適用された時に、読み込み済みのページを最新の版へそろえる（そうしないと次の保存が 409 になる）。
    function onPageUpdated(event: Event) {
      const page = (event as CustomEvent<NotePage | undefined>).detail;
      if (!page) return;
      invalidatePageCache(page.id);
      // まだ開いていないページでも、一覧の題名と版は最新にする。
      if (loaded.current) upsertSummary(page);
      const queue = queues.current.get(page.id);
      // 遅れて届いた古い版（自動適用の読み直しが前後したときなど）で、新しい版を古い版へ戻さない。
      if (!queue || page.version <= queue.version) return;
      // 開いているホワイトボード等に 400ms 待ちの未提出ストローク・ドラッグや、切替後に進行中のアップロードがあれば、先に同期でキューへ渡してから判定する。
      // そうしないと、エディターの再マウント時の unmount flush や遅延アップロードが古い画布を新しい版へ上書きしたり、進行中の画像を失ったりする。
      const hasPendingEditorWork = flushCanvasEditorsSync(page.id, displayedId.current !== page.id);
      const chatConflictMessage = msg("This page was changed from the chat. Save a copy or load the latest version.");
      if (!hasPendingEditorWork && !queue.dirty && queue.status !== "saving") {
        // ホワイトボード・スライドで本体（data）の無い応答が届いたら、古い本体と新しい版を組み合わせない（別のタブの保存を上書きさせる）。
        // 読み直してから替える。
        if (isCanvasKind(pageKindOf(page.kind ? page : queue.page)) && page.data === undefined) {
          const epoch = identityEpochRef.current;
          const rev = getIdentityRevision();
          void pageRequest(`/api/pages/${page.id}`, "GET", undefined, undefined, currentRequestOptions(epoch, rev)).then((data) => {
            if (!isIdentityActive(epoch, rev)) return;
            const current = queues.current.get(page.id);
            if (current !== queue || data.page.version <= current.version) return;
            const pendingNow = flushCanvasEditorsSync(page.id, displayedId.current !== page.id);
            const reconciled = current.reconcileServerPage(data.page, chatConflictMessage, { hasPendingEditorWork: pendingNow });
            if (reconciled === "loaded" && displayedId.current === page.id) setEditorEpoch((value) => value + 1);
            if (reconciled === "adopted" && queues.current.get(page.id) === current) persistPage(data.page, cacheToken());
          }).catch(() => { /* 次に開いた時に読み直す。 */ });
          return;
        }
      }
      const reconciled = queue.reconcileServerPage(page, chatConflictMessage, { hasPendingEditorWork });
      if (reconciled === "loaded" && displayedId.current === page.id) setEditorEpoch((value) => value + 1);
      if (reconciled === "adopted" && queues.current.get(page.id) === queue) persistPage(page, cacheToken());
    }
    // チャットで作った新しいページ・ゴミ箱から復元したページを、読み込み済みの一覧へ加える（未読み込みなら後の取得に含まれる）。
    function onPageCreated(event: Event) {
      const page = (event as CustomEvent<NotePage | undefined>).detail;
      if (!page) return;
      invalidatePageCache(page.id);
      restoreAnswerPage(page.id);
      // 一覧の取得中に作られたページは、取得結果に含まれないことがあるので覚えておいて合流させる。
      if (loaded.current) {
        const nextProject = pageProjectId(page);
        orderSync.current.saved([{
          id: page.id,
          ...(page.parentId !== undefined ? { parentId: page.parentId } : {}),
          ...(page.projectId !== undefined || page.groupId !== undefined ? { groupId: nextProject, projectId: nextProject } : {}),
        }]);
        upsertSummary(page, { syncTree: true });
      } else {
        createdWhileLoading.current.push(page);
      }
      const existingQueue = queues.current.get(page.id);
      if (existingQueue?.gone) {
        if (existingQueue.dirty) {
          existingQueue.markRestored(page);
        } else {
          existingQueue.dispose();
          queues.current.delete(page.id);
        }
      }
    }
    // アプリ（/note-embed）や別の画面から届いた表示設定・お気に入り。一覧を読んでいない埋め込みでも、開いたページの 1 件に効く。
    function onPageMeta(event: Event) {
      const page = (event as CustomEvent<NotePageSummary | undefined>).detail;
      if (!page) return;
      markMeta(page.id);
      const queueUpdated = syncQueueMeta(queues.current, page);
      writePageList(setPagesState, pageListWrites, (current) => current.map((entry) => entry.id === page.id ? {
        ...entry, favoritedAt: page.favoritedAt ?? null, fullWidth: page.fullWidth, smallText: page.smallText, font: page.font, locked: page.locked,
      } : entry));
      // 先読みしただけのページ（キューがまだ無い）は、古い設定のまま開かないよう先読みを捨てる（開くときに取り直す）。
      if (!queueUpdated) invalidatePageCache(page.id);
    }
    // AI の提案で作ったページを「元に戻す」前に、そのページ（とサブページ）の入力中の内容を保存する（「ゴミ箱へ移す」と同じ）。
    // 保存できなければ false を返し、元に戻すのを止めてもらう（保存できない下書きを捨てない）。
    function onPagesWillTrash(event: Event) {
      const detail = (event as CustomEvent<PagesWillTrashDetail | undefined>).detail;
      if (!detail || !Array.isArray(detail.ids)) return;
      const ids = new Set<string>();
      for (const id of detail.ids) {
        if (typeof id !== "string") continue;
        ids.add(id);
        for (const childId of descendantIdsOf(pagesRef.current, id)) ids.add(childId);
      }
      // 開いているページや切替後にアップロード継続中のページが対象なら、エディターがまだ渡していない変更や進行中アップロードを
      // 先に渡してもらう（「ゴミ箱へ移す」と同じ）。渡し切れなければ元に戻すのを止める。
      const openPage = displayedId.current !== null && ids.has(displayedId.current);
      const hasPendingUpload = [...ids].some((id) => flushCanvasEditorsSync(id, true));
      const pending = [...ids].flatMap((id) => { const queue = queues.current.get(id); return queue ? [queue] : []; });
      if (!openPage && !hasPendingUpload && !pending.length) return;
      detail.waits.push((async () => {
        if ((openPage || hasPendingUpload) && !(await flushCanvasEditors(ids))) return false;
        return (await Promise.all(pending.map((queue) => queue.flush()))).every(Boolean);
      })());
    }
    // AI の提案で作ったページを「元に戻す」でゴミ箱へ移した（サブページも一緒）。一覧と保存キューから外し、開いていたら閉じる。
    function onPagesTrashed(event: Event) {
      const detail = (event as CustomEvent<{ ids?: unknown; preserveDrafts?: unknown } | undefined>).detail;
      const ids = detail?.ids;
      if (!Array.isArray(ids) || !ids.length) return;
      const preserveDrafts = detail?.preserveDrafts === true;
      const removed = new Set(ids.filter((id): id is string => typeof id === "string"));
      markAnswerPagesUnavailable(removed);
      for (const id of removed) {
        invalidatePageCache(id);
        // 待っている保存も止める（送ると 404 になり、一覧に戻してしまう）。遅れて完了した処理も再挿入させない。
        const trashedQueue = queues.current.get(id);
        if (trashedQueue) {
          trashedQueue.gone = true;
          trashedQueue.dispose();
        }
        queues.current.delete(id);
        // Undo moves the page to Trash. Only this tab was flushed, so any
        // remaining backups can belong to offline editors and must survive restore.
        if (!preserveDrafts && !hasLocalDraft(id)) clearPageUnconfirmedSaves(id);
      }
      // 一覧を読む前に作られたページとして覚えていたものからも外す（読んだときに一覧へ戻さない）。
      createdWhileLoading.current = createdWhileLoading.current.filter((page) => !removed.has(page.id));
      // 開こうとしている途中なら、届いた結果でゴミ箱のページを開き直さない（読み込み中の表示も終える）。
      if (pendingId.current && removed.has(pendingId.current)) cancelPending();
      runTransition(() => writePageList(setPagesState, pageListWrites, (current) => current.filter((page) => !removed.has(page.id))), "list");
      if (displayedId.current && removed.has(displayedId.current)) {
        displayedId.current = null;
        setActiveId(null);
        setActive(undefined);
      }
      // URL がゴミ箱へ移ったページを指していたら外す（開いている途中のページも）。ドロワーなどの「戻る」の目印は残す。
      replaceSheetUrl((url) => {
        const requested = url.searchParams.get("page");
        if (!requested || !removed.has(requested)) return false;
        url.searchParams.delete("page");
        return true;
      });
    }
    function onPagesWillChange(event: Event) {
      const detail = (event as CustomEvent<PagesWillTrashDetail | undefined>).detail;
      if (!detail || !Array.isArray(detail.ids)) return;
      const ids = new Set(detail.ids.filter((id): id is string => typeof id === "string"));
      const openPage = displayedId.current !== null && ids.has(displayedId.current);
      const hasPendingUpload = [...ids].some((id) => flushCanvasEditorsSync(id, true));
      const pending = [...ids].flatMap((id) => { const queue = queues.current.get(id); return queue ? [queue] : []; });
      if (!openPage && !hasPendingUpload && !pending.length) return;
      detail.waits.push((async () => {
        if ((openPage || hasPendingUpload) && !(await flushCanvasEditors(ids))) return false;
        return (await Promise.all(pending.map((queue) => queue.flush()))).every(Boolean);
      })());
    }
    function onProjectsChanged(event: Event) {
      const detail = (event as CustomEvent<ProjectsChangedDetail | undefined>).detail;
      if (!detail || detail.action !== "deleted" || !detail.projectId) return;
      const deletedId = detail.projectId;
      invalidateCachedProjectDetail(deletedId);
      const affected = pagesRef.current.filter((page) => pageProjectId(page) === deletedId).map((page) => page.id);
      if (affected.length) orderSync.current.saved(affected.map((pid) => ({ id: pid, groupId: null, projectId: null })));
      runTransition(() => {
        writePageList(setPagesState, pageListWrites, (current) => current.map((page) =>
          pageProjectId(page) === deletedId
            ? withPageProject(page, null)
            : page,
        ));
      }, "list");
    }
    window.addEventListener("notefable:page-meta", onPageMeta);
    window.addEventListener("notefable:page-updated", onPageUpdated);
    window.addEventListener("notefable:page-created", onPageCreated);
    window.addEventListener(PAGES_TRASHED_EVENT, onPagesTrashed);
    window.addEventListener(PAGES_WILL_TRASH_EVENT, onPagesWillTrash);
    window.addEventListener(PAGES_WILL_CHANGE_EVENT, onPagesWillChange);
    window.addEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    return () => {
      window.removeEventListener("notefable:page-meta", onPageMeta);
      window.removeEventListener("notefable:page-updated", onPageUpdated);
      window.removeEventListener("notefable:page-created", onPageCreated);
      window.removeEventListener(PAGES_TRASHED_EVENT, onPagesTrashed);
      window.removeEventListener(PAGES_WILL_TRASH_EVENT, onPagesWillTrash);
      window.removeEventListener(PAGES_WILL_CHANGE_EVENT, onPagesWillChange);
      window.removeEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    };
  }, [currentRequestOptions, isIdentityActive, upsertSummary, markMeta, invalidatePageCache, cancelPending]);

  useEffect(() => {
    function onPopState(event: PopStateEvent) {
      // タブレット等のドロワーを閉じた後始末（use-back-to-close の history.back）はユーザーの「戻る」ではないので、進行中のページ選択を消さない。
      if (isSheetCleanupPopState(event)) return;
      const url = new URL(window.location.href);
      const id = url.searchParams.get("page");
      if (url.searchParams.get("view") === "pages" && id) {
        // ホーム・チャットから戻るときは、前に開いていたページを読み込み中の画面に見せない。同じページへ戻るときも最新版を照合する。
        if (id !== displayedId.current) void select(id, "none", { keepCurrent: pageShown.current });
        else if (!pageShown.current) void select(id, "none");
        else if (pendingId.current) cancelPending();
      } else if (pendingId.current) {
        cancelPending();
      }
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [select, cancelPending]);

  useEffect(() => {
    return initLeaveSaveBridge((done: LeaveSaveDoneMessage) => {
      markWorkspacePageListMutated();
      const id = done.pageId;
      const savedVersion = typeof done.savedVersion === "number" ? done.savedVersion : undefined;
      if (savedVersion !== undefined) {
        // 端末・先読みの本文は、離脱保存の版より古いときだけ捨てる。このタブ（離脱保存の応答）や別のタブが
        // すでに残した同じ版以降の本文は消さない（オフラインで開き直すときに使う）。取得中の古い応答は先読みに残さない。
        invalidationSeq.current.set(id, (invalidationSeq.current.get(id) ?? 0) + 1);
        inflightPages.current.delete(id);
        const prefetchedEntry = prefetched.current.get(id);
        if (prefetchedEntry && prefetchedEntry.page.version < savedVersion) prefetched.current.delete(id);
        void evictCachedBelow(pageCacheKey(id), savedVersion);
      }
      // 一覧はすでにある行の題名・アイコン・版だけを、より新しい版のときに進める（行を足さない：通知は Service Worker の履歴から
      // 別の識別子の文書にも届きうる）。お気に入り・ロック・フォント・共有などは版を進めずに変わるので、通知の古い値で戻さない
      // （別のタブの変更は一覧の再読み込みが拾う）。このタブで編集中・保存中の行はこのタブの値のまま。
      const queue = queues.current.get(id);
      const page = done.page;
      if (page && loaded.current && typeof page.version === "number" && !(queue && (queue.dirty || queue.inFlight))) {
        const nextVersion = page.version;
        writePageList(setPagesState, pageListWrites, (current) => {
          if (!current.some((entry) => entry.id === id && entry.version < nextVersion)) return current;
          return current.map((entry) => entry.id === id && entry.version < nextVersion ? {
            ...entry,
            title: page.title,
            icon: page.icon,
            ...(page.cover !== undefined ? { cover: page.cover, coverPosition: page.coverPosition ?? null } : {}),
            version: nextVersion,
            updatedAt: page.updatedAt,
          } : entry);
        });
      }
      // 離脱保存がサーバーで確定した場合、送った時点と同一の下書きだけが localStorage に残っていれば掃除する。
      // すでに別の新しい編集が入っていたら（dirty なキューがある・指紋が異なる）絶対に消さない。
      if (done.draftKey && done.draftFingerprint && !queues.current.get(done.pageId)?.dirty) {
        const held = awaitingOwner.current.get(done.pageId);
        if (held && held.backup.draftKey === done.draftKey && held.backup.leaveFingerprints(held.draft).draftFingerprint === done.draftFingerprint) {
          awaitingOwner.current.delete(done.pageId);
        }
        try {
          const current = localStorage.getItem(done.draftKey);
          const fp = current === null ? null : draftFingerprint(current);
          if (current !== null && (fp === done.draftFingerprint || fp === done.supersededFingerprint)) {
            localStorage.removeItem(done.draftKey);
            const recoveryId: unknown = JSON.parse(current)?.recoveryId;
            if (typeof recoveryId === "string") clearUnconfirmedSave(done.pageId, recoveryId);
          }
        } catch { /* localStorage へのアクセス失敗は無視する。 */ }
      }
    });
  }, []);

  useEffect(() => {
    const leaveDispatched = new Map<NoteSaveQueue, { key: string; transport: string }>();
    function flushDirtyQueuesForLeave(forceWhenInFlight: boolean, persisted = false) {
      // 開いているホワイトボード（400ms 待ち）やスライドの未提出変更を先に同期でキューへ渡す。
      flushCanvasEditorsSync();
      const remainingKeepalive = { value: KEEPALIVE_MAX_BYTES };
      for (const queue of queues.current.values()) {
        if (!queue.dirty || queue.status === "conflict" || queue.gone || !queue.isCurrentGeneration(queue.generation)) continue;
        const inFlight = queue.inFlight;
        // タブ切替（visibilitychange）では同じリビジョンがすでに送信中なら二重送信しない。
        // pagehide では通常 fetch がブラウザに中断されるため、送信中でも離脱経路（SW / keepalive）で送り直す。
        if (!forceWhenInFlight && inFlight && inFlight.revision === queue.currentRevision) continue;
        const dispatchKey = `${queue.currentRevision}:${queue.version}:${inFlight ? `${inFlight.revision}:${inFlight.version}` : ""}`;
        const prev = leaveDispatched.get(queue);
        // visibilitychange(hidden) で SW postMessage を送った直後に BFCache（pagehide persisted=true）へ入ると
        // Chromium がその postMessage を凍結するため、persisted=true 時は keepalive / BroadcastChannel で送り直す。
        if (prev && prev.key === dispatchKey && !(persisted && prev.transport === "sw")) continue;
        // 前に隠したときの離脱保存（同じリビジョン）の結果をまだ待っている：同じ内容を重ねて送らない（BFCache へ入るときは除く）。
        if (!prev && !persisted && queue.externalRevision === queue.currentRevision) continue;

        const isCanvas = isCanvasKind(queue.kind);
        const sentRevision = queue.currentRevision;
        const sentGeneration = queue.generation;
        const sentContent = queue.content;
        const sentVersion = queue.version;
        const sentSavedData = queue.page.data;
        // すでに同じ基準版で別の送信（進行中・先の離脱保存・応答喪失）が走っている場合、キャンバスの題名のみ変更でも
        // 本体を付けて送り、サーバーの alreadySaved ハッシュ照合で偽の 409 を防ぐ。
        const includeCanvasData = isCanvas && (
          Boolean(prev)
          || Boolean(inFlight)
          || queue.hasPotentialDuplicateAt(sentVersion)
        );
        const bodyObj = isCanvas
          ? canvasSaveBody(sentContent, sentVersion, includeCanvasData ? undefined : sentSavedData)
          : { ...sentContent, version: sentVersion };
        let inFlightBody: string | undefined;
        if (inFlight && inFlight.revision !== sentRevision) {
          // 保存中にさらに編集された状態で離脱する：直前の送信が先に確定していた場合だけ
          // サーバーの alreadySaved 判定で確かめてから最新を保存する（別タブの更新は 409 で保護）。
          // キャンバスは題名のみ変更だった場合でもハッシュ照合が効くよう data を含める。
          inFlightBody = JSON.stringify(
            isCanvas
              ? {
                  title: inFlight.content.title,
                  icon: inFlight.content.icon,
                  ...(inFlight.content.data !== undefined ? { data: inFlight.content.data } : {}),
                  version: inFlight.version,
                }
              : { ...inFlight.content, version: inFlight.version },
          );
        }
        // Bind the worker acknowledgement to this queue's exact backup. A
        // different tab can already have edited this page by the time we leave.
        const backup = draftStorage.get(queue);
        const draftKey = backup?.draftKey ?? (isCanvas ? CANVAS_DRAFT_PREFIX : DRAFT_PREFIX) + queue.pageId;
        const fingerprints = backup?.leaveFingerprints(queue.draft);

        const started = metaSequence.current;
        const token = cacheToken();
        markWorkspacePageListMutated();
        const { transport, promise } = dispatchLeavePageSave(
          {
            pageId: queue.pageId,
            url: `/api/pages/${queue.pageId}`,
            body: JSON.stringify(bodyObj),
            ...(inFlightBody !== undefined ? { inFlightBody } : {}),
            ...(isCanvas ? {} : { prefer: "return=minimal" as const }),
            draftKey,
            ...fingerprints,
            ...(persisted ? { persisted: true } : {}),
          },
          remainingKeepalive,
        );
        leaveDispatched.set(queue, { key: dispatchKey, transport });
        if (transport === "sw-bc") {
          // 結果は届かない（BFCache に入った文書へは返らない）。戻ってきたときの送信が 409 になったら、この内容が確定済みかを先に確かめる。
          queue.addCommitCandidate(sentContent, sentVersion);
          continue;
        }
        const applied = promise.then((outcome) => {
          if (queues.current.get(queue.pageId) !== queue || !queue.isCurrentGeneration(sentGeneration)) return;
          if (outcome.ok) {
            if (outcome.page) {
              const savedPage = isCanvas
                ? canvasSavedPage(queue.page, { version: outcome.version, page: outcome.page }, sentContent, sentSavedData)
                : noteSavedPage(queue.page, { version: outcome.version, page: outcome.page }, sentContent);
              if (!queue.applyExternalSave(sentRevision, savedPage, sentGeneration)) return;
              upsertSummary(outcome.page as NotePageSummary, { since: started });
              dispatchBacklinksStale(queue.pageId);
              persistPage(savedPage, token);
            } else if (typeof outcome.version === "number") {
              const fallbackPage = { ...queue.page, ...sentContent, version: outcome.version };
              if (!queue.applyExternalSave(sentRevision, fallbackPage, sentGeneration)) return;
              dispatchBacklinksStale(queue.pageId);
              persistPage(fallbackPage, token);
            }
          } else {
            if ((outcome.status === 409 || outcome.status === 423) && outcome.latest) {
              syncQueueMeta(queues.current, outcome.latest, { notify: false });
              writePageList(setPagesState, pageListWrites, (current) =>
                current.map((entry) => (entry.id === queue.pageId ? mergeSummaryMeta(entry, outcome.latest!) : entry)),
              );
            }
            queue.applyExternalFailure(sentRevision, outcome.status, outcome.error, outcome.latest, sentGeneration);
          }
        });
        // 結果が届くまで、キュー自身は同じ内容を送らない（待ちの自動保存・保存中の次の送信も、この結果の後に正しい版で送る）。
        queue.attachExternalSave(sentRevision, sentContent, sentVersion, applied);
      }
    }
    function beforeUnload(event: BeforeUnloadEvent) {
      // 切り替え前のページも対象。ファイルは本文の離脱保存やブラウザの下書きでは復元できない。
      if (awaitingOwner.current.size || [...queues.current.values()].some((queue) => queue.isCurrentGeneration(queue.generation) && (queue.dirty || queue.uploadIds.size))) {
        event.preventDefault();
        event.returnValue = true;
      }
    }
    function onVisibilityChange() {
      if (document.visibilityState === "hidden") flushDirtyQueuesForLeave(false, false);
      else leaveDispatched.clear();
    }
    function onPageHide(event: PageTransitionEvent) {
      flushDirtyQueuesForLeave(true, Boolean(event.persisted));
    }
    function onPageShow(event: PageTransitionEvent) {
      leaveDispatched.clear();
      // bfcache から戻ったとき、凍結中に応答を取りこぼした未保存キューがあれば即座に再同期する。
      if (event.persisted) {
        for (const queue of queues.current.values()) {
          if (queue.dirty && queue.status !== "conflict" && !queue.gone && queue.isCurrentGeneration(queue.generation)) void queue.flush();
        }
      }
    }
    function retryOnOnline() {
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      for (const queue of queues.current.values()) queue.handleOnline();
    }
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("online", retryOnOnline);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    const currentQueues = queues.current;
    return () => {
      if (prefetchTimer.current) { clearTimeout(prefetchTimer.current.timer); prefetchTimer.current = null; }
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("online", retryOnOnline);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      for (const queue of currentQueues.values()) {
        if (queue.isCurrentGeneration(queue.generation)) void queue.flush();
      }
    };
  }, [upsertSummary]);

  // kind の空のページを、parentId の中（サブページ）か groupId のプロジェクトの最上位（どちらもなければプロジェクトなし）に作る。
  // copy（衝突した下書きを新しいページとして保存）は、開いているページと同じ種類で、同じ親の下に作る。
  async function create(copy = false, parentId: string | null = null, kind: PageKind = "note", groupId: string | null = null) {
    if (actionBusy.current) return;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    const sourceQueue = copy ? (active ?? (activeId ? queues.current.get(activeId) : undefined)) : undefined;
    const sourceId = copy ? (sourceQueue?.pageId ?? activeId) : null;
    const sourceGeneration = sourceQueue?.generation;
    const isCopySourceCurrent = () => (
      !copy
      || (
        sourceId !== null
        && sourceQueue !== undefined
        && sourceGeneration !== undefined
        && queues.current.get(sourceId) === sourceQueue
        && sourceQueue.isCurrentGeneration(sourceGeneration)
      )
    );
    const isCreateCurrent = () => isIdentityActive(epoch, rev) && isCopySourceCurrent();
    if (!isCreateCurrent()) return;
    const requestOptions = {
      signal: embedded ? undefined : identityAbortRef.current.signal,
      isCurrent: isCreateCurrent,
    };
    const opener = typeof document === "undefined" ? null : document.activeElement;
    actionBusy.current = true;
    setBusy(true);
    setError("");
    try {
      // 競合の副本は開いているページの今の中身を写す。ホワイトボードなどがまだ渡していない変更も先に渡してもらう。
      // 待っても終わらない画像のアップロードがあれば作らない（副本に画像が入らない）。
      if (copy && !(await flushCanvasEditors(sourceId ?? undefined))) throw new Error(msg("Wait for images to finish uploading, then try again."));
      if (!isCreateCurrent()) return;
      const current = copy ? sourceQueue : undefined;
      const content: NoteContent = copy && current ? { ...current.content, title: `${safeSlice(current.content.title, 185)} (copy)` } : { title: "Untitled", icon: null, cover: null, coverPosition: null, blocks: [] };
      // 競合の副本は元のページと同じ親の下に作る（サブページなら同じ親、グループも親に従う）。一覧が無い /note-embed でも元の親を引き継ぐ。
      // 一覧で明示的に最上位（parentId: null）へ移動済みのページは、古い queue.page.parentId へ戻さない（一覧欠席・undefined のみ fallback）。
      const summaryEntry = copy && sourceId ? pagesRef.current.find((entry) => entry.id === sourceId) : undefined;
      const copyParent = copy && sourceId
        ? (summaryEntry && summaryEntry.parentId !== undefined ? summaryEntry.parentId : (current?.page.parentId ?? null))
        : null;
      const parent = copy ? copyParent : parentId;
      const pageKind = copy && current ? pageKindOf(current.page) : kind;
      // プロジェクトは親がないときだけ（サブページのプロジェクトは親に従う）。競合の副本には付けない：一覧の groupId は
      // 別の端末で消されたプロジェクトを指したままのことがあり、404 で下書きを救えなくなる（副本は今までどおりプロジェクトなし）。
      const group = copy || parent ? null : groupId;
      const clientRequestId = current?.prepareCopy();
      const createBody = (target: string | null) => ({
        ...newPageBody(pageKind, content, target, group),
        ...(clientRequestId && { clientRequestId }),
      });
      if (pageKind === "note") preloadKind(pageKind);
      let createdResponse;
      try {
        createdResponse = await pageRequest("/api/pages", "POST", createBody(parent), undefined, requestOptions);
      } catch (caught) {
        if (!isCreateCurrent()) return;
        // 元の親ページが別の端末でゴミ箱・削除済みだった場合でも、競合した下書きを最上位へ救出できるようにする。
        if (copy && parent && caught instanceof NoteSaveError && caught.status === 404) {
          createdResponse = await pageRequest("/api/pages", "POST", createBody(null), undefined, requestOptions);
        } else {
          throw caught;
        }
      }
      if (!isCreateCurrent()) return;
      const { page } = createdResponse;
      if (copy && current && current.copyRequestId === clientRequestId) {
        const latest = current.latest ?? current.page;
        if (isCanvasKind(pageKindOf(current.page)) && latest.data === undefined) {
          // ホワイトボード・スライドの 409 は本体を含まない。古い本体と新しい版を組み合わせないよう、元のページのキューと下書きを捨て、
          // 次に開いたときにサーバーから読み直す。
          current.dispose();
          queues.current.delete(current.page.id);
          invalidatePageCache(current.page.id);
          // dispose() clears this queue's own record. Remove only the legacy,
          // unscoped marker here, never evidence belonging to another editor.
          clearLegacyUnconfirmedSave(current.page.id);
          try { draftStorage.get(current)?.clear(); } catch { /* Keep the backup if storage is unavailable. */ }
          upsertSummary(latest);
        } else {
          current.loadLatest(latest);
          upsertSummary(current.page);
        }
      }
      invalidatePageCache(page.id);
      if (!loaded.current) createdWhileLoading.current.push(page);
      const queue = install(page);
      if (!copy && pageKind === "note") requestNoteTitleFocus(queue, opener);
      runTransition(() => upsertSummary(page), "list");
      const createdProjectId = pageProjectId(page);
      if (createdProjectId) dispatchProjectsChanged({ source: "workspace", action: "pages-moved", projectId: createdProjectId });
      ++navigation.current;
      pendingId.current = null;
      setOpeningId(null);
      setActiveId(page.id);
      displayedId.current = page.id;
      setActive(queue);
      // アプリに埋め込んだ 1 ページだけの画面（/note-embed）は戻る履歴を持たないので、積まずに置き換える。
      // チャットの分割表示から作成した場合はチャットの URL に ?page= を足さない（syncPageUrl が view=pages のときだけ書く）。
      // ドロワーを閉じた後始末（history.back）がまだ終わっていなければ、それを待ってから書く（syncPageUrl）。
      if (embedded) {
        const url = new URL(window.location.href);
        url.searchParams.set("page", page.id);
        window.history.replaceState(null, "", url);
      } else {
        syncPageUrl(page.id, "push");
      }
    } catch (caught) { if (isCreateCurrent()) setError(caught instanceof Error ? caught.message : msg("Failed to create page.")); }
    finally { if (epoch === identityEpochRef.current) { actionBusy.current = false; setBusy(false); } }
  }

  // ノートをゴミ箱へ移す（サーバーの DELETE は deletedAt を付けるだけで、30 日間は復元できる）。名前は従来どおり remove。
  // 失敗の理由は trashError に出す（確認の小窓の中に出す）。一覧の読み込み失敗（error）に出すと、その「再試行」が一覧の読み直しになってしまう。
  async function remove(id: string, confirmDiscardRejectedDraft?: () => boolean): Promise<boolean> {
    if (actionBusy.current) return false;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    const requestOptions = currentRequestOptions(epoch, rev);
    actionBusy.current = true;
    setBusy(true);
    setTrashError("");
    try {
      // ホワイトボードなどのエディターがまだ渡していない変更も先に渡してもらう（src/lib/canvas-flush.ts）。
      // 待っても終わらない画像のアップロードがあれば、ゴミ箱へ移さない（移すと画像の入っていない版が残る）。
      const targetTreeIds = [id, ...descendantIdsOf(pagesRef.current, id)];
      if (!(await flushCanvasEditors(targetTreeIds))) throw new Error(msg("Wait for images to finish uploading, then try again."));
      if (!isIdentityActive(epoch, rev)) return false;
      const queue = queues.current.get(id);
      const unsaved = msg("Resolve the unsaved draft before moving this page to Trash.");
      const rejected = queue && !(await queue.flush()) ? queue : undefined;
      if (!isIdentityActive(epoch, rev)) return false;
      if (rejected && !rejected.hasRejectedBlocks) throw new Error(unsaved);
      const rejectedRevision = rejected?.currentRevision;
      const rejectedDraft = rejected ? JSON.stringify(rejected.draft) : undefined;
      const backup = rejected ? readStoredNoteDraft(id, rejected) : undefined;
      // サブページも一緒にゴミ箱へ入る。開いている（未保存の）サブページも先に保存する。
      // 待っている間に増えた・動いたサブページも含めるよう、最新の一覧（pagesRef）から辿る。
      for (const childId of descendantIdsOf(pagesRef.current, id)) {
        const child = queues.current.get(childId);
        if (child && !(await child.flush())) throw new Error(unsaved);
        if (!isIdentityActive(epoch, rev)) return false;
        if (rejected && hasLocalDraft(childId)) throw new Error(unsaved);
      }
      // 失敗した本人のノートだけ、かつ同じ編集がまだ拒否されている場合だけ二度目の確認を出す。
      // キャンセル・DELETE 失敗時には、端末の下書きもキューもそのまま残す。
      if (rejected) {
        const unchanged = () => queues.current.get(id) === rejected && rejected.currentRevision === rejectedRevision
          && rejected.hasRejectedBlocks && readStoredNoteDraft(id, rejected) === backup;
        if (!confirmDiscardRejectedDraft || !unchanged()) throw new Error(unsaved);
        if (!confirmDiscardRejectedDraft()) return false;
        if (!isIdentityActive(epoch, rev)) return false;
        if (!unchanged()) throw new Error(unsaved);
      }
      // 400 は版番号の比較より先に返る。破棄する場合は DELETE の書き込み時にも元の版を照合する。
      const data = await pageRequest(`/api/pages/${id}${rejected ? `?version=${rejected.version}` : ""}`, "DELETE", undefined, undefined, requestOptions);
      if (!isIdentityActive(epoch, rev)) return false;
      // 開いている別のページのバックリンクから、ゴミ箱へ移ったページ（とサブページ）を外す。
      dispatchBacklinksStale(id);
      const removed = new Set<string>([id, ...(Array.isArray(data.ids) ? data.ids as string[] : [])]);
      onCachedPagesTrashed(removed);
      markAnswerPagesUnavailable(removed);
      createdWhileLoading.current = createdWhileLoading.current.filter((page) => !removed.has(page.id));
      for (const removedId of removed) {
        invalidatePageCache(removedId);
        const removedQueue = queues.current.get(removedId);
        if (removedQueue) {
          removedQueue.gone = true;
          removedQueue.dispose();
        }
        queues.current.delete(removedId);
        if (pendingId.current === removedId) cancelPending();
        // 確認後に届いた別タブの編集、未読の子ページの下書きは、復元時に回収できるよう残す。
        // 通常の flush に成功した下書きは保存キュー自身がすでに片付けている。
        if (removedId === id && rejectedDraft !== undefined && readStoredNoteDraft(id, rejected) === rejectedDraft) {
          try { if (rejected) draftStorage.get(rejected)?.clear(); } catch { /* ストレージが使用不能なら残す */ }
        }
        if (hasLocalDraft(removedId)) continue;
        clearPageUnconfirmedSaves(removedId);
      }
      // 保存・DELETE を待っている間に作られた・復元された・名前や並びが変わったページを、古い一覧で上書きしない。
      runTransition(() => writePageList(setPagesState, pageListWrites, (current) => current.filter((page) => !removed.has(page.id))), "list");
      createdWhileLoading.current = createdWhileLoading.current.filter((page) => !removed.has(page.id));
      if (displayedId.current && removed.has(displayedId.current)) {
        displayedId.current = null;
        setActiveId(null);
        setActive(undefined);
      }
      // URL がゴミ箱へ移ったページを指していたら外す。ドロワーなどの「戻る」の目印は残す（replaceSheetUrl）。
      replaceSheetUrl((url) => {
        const requested = url.searchParams.get("page");
        if (!requested || !removed.has(requested)) return false;
        url.searchParams.delete("page");
        return true;
      });
      return true;
    } catch (caught) { if (isIdentityActive(epoch, rev)) setTrashError(caught instanceof Error && caught.message ? caught.message : msg("Failed to move the page to Trash.")); return false; }
    finally { if (epoch === identityEpochRef.current) { actionBusy.current = false; setBusy(false); } }
  }

  // ページ操作（移動・お気に入り・表示設定・アイコン・改名）は、失敗したら画面の状態を変えず、理由だけ groupError に出す。
  async function groupAction<T>(run: () => Promise<T>): Promise<T | null> {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return null;
    setGroupError("");
    try { return await run(); }
    catch (caught) {
      if (isIdentityActive(epoch, rev)) setGroupError(caught instanceof Error ? caught.message : msg("Could not save the change. Please try again."));
      return null;
    }
  }

  // プロジェクトへ移す。サブページだった場合は親から外れ、子孫も同じプロジェクトへ移る。
  const moveNote = (id: string, groupId: string | null) => groupAction(async () => {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    const data = await pageRequest(`/api/pages/${id}/group`, "PUT", { groupId }, undefined, currentRequestOptions(epoch, rev));
    if (!isIdentityActive(epoch, rev)) return false;
    invalidateAllPageShares();
    const moved = new Set<string>(Array.isArray(data.ids) ? data.ids : [id]);
    orderSync.current.saved(Array.from(moved, (pid) => ({
      id: pid,
      groupId,
      projectId: groupId,
      ...(pid === id ? { parentId: null } : {}),
    })));
    runTransition(() => writePageList(setPagesState, pageListWrites, (current) => current.map((page) => page.id === id ? withPageProject({ ...page, parentId: null }, groupId) : moved.has(page.id) ? withPageProject(page, groupId) : page)), "list");
    dispatchProjectsChanged({ source: "workspace", action: "pages-moved", projectId: groupId ?? undefined });
    return true;
  });

  // 別のページの中へ移す（null で最上位へ）。子孫も一緒に動き、プロジェクトは新しい親にそろう。
  const moveToPage = (id: string, parentId: string | null) => groupAction(async () => {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    const { pages: moved } = await pageRequest(`/api/pages/${id}/parent`, "PUT", { parentId }, undefined, currentRequestOptions(epoch, rev));
    if (!isIdentityActive(epoch, rev)) return false;
    invalidateAllPageShares();
    const normalizedMoved = (moved as NotePageSummary[]).map((page) => withPageProject(page));
    orderSync.current.saved(normalizedMoved.map((page) => ({
      id: page.id,
      parentId: page.parentId ?? null,
      groupId: page.projectId,
      projectId: page.projectId,
    })));
    const byId = new Map(normalizedMoved.map((page) => [page.id, page]));
    runTransition(() => writePageList(setPagesState, pageListWrites, (current) => current.map((page) => {
      const next = byId.get(page.id);
      return next ? withPageProject({ ...page, parentId: next.parentId ?? null }, next.projectId) : page;
    })), "list");
    dispatchProjectsChanged({ source: "workspace", action: "pages-moved" });
    return true;
  });

  // 一覧の 1 件と、対応する保存キューのページメタデータを最新値へそろえる。
  const applyMeta = (page: NotePageSummary) => { markMeta(page.id); applyMetaRows(page); };
  const applyMetaRows = (page: NotePageSummary) => {
    syncQueueMeta(queues.current, page);
    writePageList(setPagesState, pageListWrites, (current) => current.map((entry) => entry.id === page.id ? mergeSummaryMeta(entry, page) : entry));
  };

  // 1 ページのお気に入り・表示設定は 1 つずつ送る（続けて切り替えたとき、古い応答が後から届いて新しい設定を戻さないように）。
  const metaQueue = useRef(new Map<string, Promise<unknown>>());
  function serialMeta<T>(id: string, run: () => Promise<T>, fallback: T): Promise<T> {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    const previous = metaQueue.current.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => (isIdentityActive(epoch, rev) ? run() : fallback));
    metaQueue.current.set(id, next);
    void next.finally(() => { if (metaQueue.current.get(id) === next) metaQueue.current.delete(id); }).catch(() => undefined);
    return next;
  }

  const setFavorite = (id: string, favorite: boolean) => serialMeta(id, () => groupAction(async () => {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    const { page } = await pageRequest(`/api/pages/${id}/favorite`, "PUT", { favorite }, undefined, currentRequestOptions(epoch, rev));
    if (!isIdentityActive(epoch, rev)) return false;
    runTransition(() => applyMeta(page), "list");
    return true;
  }), null);

  const updateSettings = (id: string, settings: Partial<NotePageSettings>) => serialMeta(id, () => groupAction(async () => {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (settings.locked === true) {
      if (!(await flushCanvasEditors(id))) throw new Error(msg("Wait for images to finish uploading, then try again."));
      if (!isIdentityActive(epoch, rev)) return false;
      const queue = queues.current.get(id);
      if (queue && !(await queue.flush())) throw new Error(msg("Resolve the unsaved draft before locking this page."));
      if (!isIdentityActive(epoch, rev)) return false;
    }
    const { page } = await pageRequest(`/api/pages/${id}/settings`, "PUT", settings, undefined, currentRequestOptions(epoch, rev));
    if (!isIdentityActive(epoch, rev)) return false;
    applyMeta(page);
    return true;
  }), null);

  // ページを（サブページも一緒に）複製して、複製を開く。サーバーは保存済みの本文を写すので、先に未保存の編集を保存する。
  async function duplicate(id: string) {
    if (actionBusy.current) return false;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    const requestOptions = currentRequestOptions(epoch, rev);
    actionBusy.current = true;
    setBusy(true);
    setError("");
    try {
      const targetTreeIds = [id, ...descendantIdsOf(pagesRef.current, id)];
      // 待っても終わらない画像のアップロードがあれば複製しない（複製に画像が入らない）。
      if (!(await flushCanvasEditors(targetTreeIds))) throw new Error(msg("Wait for images to finish uploading, then try again."));
      if (!isIdentityActive(epoch, rev)) return false;
      for (const pageId of targetTreeIds) {
        const queue = queues.current.get(pageId);
        if (queue && !(await queue.flush())) throw new Error(msg("Resolve the unsaved draft before duplicating this page."));
        if (!isIdentityActive(epoch, rev)) return false;
      }
      const data = await pageRequest(`/api/pages/${id}/duplicate`, "POST", undefined, undefined, requestOptions);
      if (!isIdentityActive(epoch, rev)) return false;
      const copies = (data.pages as NotePageSummary[]).map((copy) => withPageProject(copy));
      // サーバーは一覧全体の並びを書き直すので、全件の新しい位置を当てはめる（並べ替えと同じ）。
      const items = (data.items ?? []) as { id: string; position: number }[];
      orderSync.current.saved(items);
      const positions = new Map(items.map((item) => [item.id, item.position]));
      runTransition(() => writePageList(setPagesState, pageListWrites, (current) => [...current.filter((page) => !copies.some((copy) => copy.id === page.id)), ...copies]
        .map((page) => positions.has(page.id) ? { ...page, position: positions.get(page.id) } : page).sort(byPosition)), "list");
      if (copies.some((copy) => pageProjectId(copy))) dispatchProjectsChanged({ source: "workspace", action: "pages-moved" });
      actionBusy.current = false;
      await select(data.page.id);
      return true;
    } catch (caught) { if (isIdentityActive(epoch, rev)) setError(caught instanceof Error ? caught.message : msg("Could not duplicate the page.")); return false; }
    finally { if (epoch === identityEpochRef.current) { actionBusy.current = false; setBusy(false); } }
  }

  // サイドバーのアイコンから変える。開いている・キャッシュにあるノートは編集と同じ経路（自動保存）に乗せ、無いノートは専用の API で書く。
  const changeIcon = (id: string, icon: string | null) => groupAction(async () => {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    // 開いている・キャッシュにあるページは編集と同じ自動保存に載せる。ホワイトボード・スライドはエディターがある種類だけ
    // （読み取り専用の仮の画面には保存の失敗・衝突を直す案内が無いので、専用の API で書く）。
    const queue = (id === activeId ? active : undefined) ?? queues.current.get(id);
    if (queue && (!isCanvasKind(pageKindOf(queue.page)) || pageKindFeatures(pageKindOf(queue.page)).editor)) {
      if (queue.gone) return false;
      if (queue.status === "conflict") throw new Error(queue.error || msg("This page was changed in another tab."));
      queue.edit({ ...queue.content, icon });
      return true;
    }
    const { page } = await pageRequest(`/api/pages/${id}/icon`, "PUT", { icon }, undefined, currentRequestOptions(epoch, rev));
    if (!isIdentityActive(epoch, rev)) return false;
    // 一覧と、読み込み済みの編集内容を新しい版へそろえる（未保存の編集が残っていれば、上書きせず衝突として知らせる）。
    window.dispatchEvent(new CustomEvent<NotePage>("notefable:page-updated", { detail: page }));
    return true;
  });

  // サイドバーからタイトルを変える。開いている・キャッシュにあるノートは自動保存に載せ、無いページは専用の API で書く。
  const renamePage = (id: string, title: string) => groupAction(async () => {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    const normalized = title.replace(/\r?\n/g, " ").trim();
    if (!normalized) return false;
    const queue = (id === activeId ? active : undefined) ?? queues.current.get(id);
    if (queue && (!isCanvasKind(pageKindOf(queue.page)) || pageKindFeatures(pageKindOf(queue.page)).editor)) {
      if (queue.gone) return false;
      if (queue.status === "conflict") throw new Error(queue.error || msg("This page was changed in another tab."));
      queue.edit({ ...queue.content, title: normalized });
      return true;
    }
    const version = queue?.version ?? pagesRef.current.find((entry) => entry.id === id)?.version ?? 0;
    try {
      const { page } = await pageRequest(`/api/pages/${encodeURIComponent(id)}/title`, "PUT", { title: normalized, version }, undefined, currentRequestOptions(epoch, rev));
      if (!isIdentityActive(epoch, rev)) return false;
      window.dispatchEvent(new CustomEvent<NotePage>("notefable:page-updated", { detail: page }));
      return true;
    } catch (caught) {
      if (isIdentityActive(epoch, rev) && caught instanceof NoteSaveError && caught.status === 409 && caught.latest) {
        window.dispatchEvent(new CustomEvent<NotePage>("notefable:page-updated", { detail: caught.latest }));
      }
      throw caught;
    }
  });

  async function reorder(move:ReorderRequest) {
    if(reorderBusy.current) throw new Error(msg("Wait for the previous move to finish."));
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    reorderBusy.current=true;
    try {
      const {items}=await pageRequest("/api/pages/reorder","POST",move, undefined, currentRequestOptions(epoch, rev));
      if (!isIdentityActive(epoch, rev)) return false;
      invalidateAllPageShares();
      orderSync.current.saved(items);
      writePageList(setPagesState, pageListWrites, current=>current.map(page=>{
        const item=items.find((entry:{id:string})=>entry.id===page.id) as ({id:string;position?:number;groupId?:string|null;projectId?:string|null;parentId?:string|null}|undefined);
        if(!item) return page;
        const nextProject=item.projectId!==undefined || item.groupId!==undefined ? pageProjectId(item) : pageProjectId(page);
        return withPageProject({...page,...item},nextProject);
      }).sort(byPosition));
      dispatchProjectsChanged({ source: "workspace", action: "pages-moved" });
      return true;
    } finally { if (epoch === identityEpochRef.current) reorderBusy.current=false; }
  }

  async function fetchExportedMarkdown(id: string, fallbackError: string): Promise<{ markdown: string; fileName: string } | null> {
    if (actionBusy.current) return null;
    const origin = displayedId.current;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return null;
    actionBusy.current = true;
    setActionError("");
    setExportError(undefined);
    const requestOptions = currentRequestOptions(epoch, rev);
    const isCurrent = () => isIdentityActive(epoch, rev) && origin === displayedId.current;
    let waiting: NoteSaveQueue | undefined;
    try {
      const ready = await flushCanvasEditors(id);
      if (!isIdentityActive(epoch, rev)) return null;
      const queue = queues.current.get(id);
      if (!ready || queue?.uploadIds.size) {
        if (!flushCanvasEditorsSync(id, true)) {
          if (isCurrent()) setExportError({ origin, failedUpload: queue, message: msg("Upload failed. Try again.") });
          return null;
        }
        waiting = queue;
        throw new Error(msg("Wait for images to finish uploading, then try again."));
      }
      if (queue && !(await queue.flush())) {
        waiting = queue;
        throw new Error(msg("Resolve the unsaved draft before exporting this page."));
      }
      if (!isIdentityActive(epoch, rev)) return null;
      const data = await pageRequest(`/api/pages/${encodeURIComponent(id)}/export`, "GET", undefined, undefined, requestOptions);
      if (!isIdentityActive(epoch, rev)) return null;
      return {
        markdown: String(data.markdown ?? ""),
        fileName: typeof data.fileName === "string" && data.fileName ? data.fileName : "note.md",
      };
    } catch (caught) {
      // メニューは押した時点で閉じているので、メニューの中ではなくノートの上に出す。
      if (isCurrent()) setExportError({ origin, waiting, message: caught instanceof Error && caught.message ? caught.message : fallbackError });
      return null;
    } finally {
      if (epoch === identityEpochRef.current) actionBusy.current = false;
    }
  }

  async function exportPage(id: string): Promise<boolean> {
    const exported = await fetchExportedMarkdown(id, msg("Could not export the page."));
    if (!exported) return false;
    const blob = new Blob([exported.markdown], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = exported.fileName;
    link.style.display = "none";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
    return true;
  }

  async function copyPageMarkdown(id: string): Promise<boolean> {
    const origin = displayedId.current;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    const fetchPromise = fetchExportedMarkdown(id, msg("Could not copy the page."));

    // Safari / Firefox はクリック後の非同期待ちでクリップボード権限が失効するため、
    // ClipboardItem に Promise を渡してユーザー操作内で即座に write() を開始する。
    if (
      typeof navigator !== "undefined" &&
      navigator.clipboard &&
      typeof navigator.clipboard.write === "function" &&
      typeof ClipboardItem !== "undefined"
    ) {
      let exported: { markdown: string; fileName: string } | null = null;
      const blobPromise = fetchPromise.then((result) => {
        exported = result;
        if (!result) throw new Error("abort");
        return new Blob([result.markdown], { type: "text/plain" });
      });
      try {
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": blobPromise })]);
        return true;
      } catch {
        if (!exported) return false;
        const fallback = await writeClipboardText((exported as { markdown: string }).markdown);
        if (!fallback && isIdentityActive(epoch, rev) && origin === displayedId.current) {
          setExportError({ origin, message: msg("Could not copy the page.") });
        }
        return fallback;
      }
    }

    const exported = await fetchPromise;
    if (!exported) return false;
    const copied = await writeClipboardText(exported.markdown);
    if (!copied && isIdentityActive(epoch, rev) && origin === displayedId.current) {
      setExportError({ origin, message: msg("Could not copy the page.") });
    }
    return copied;
  }

  // 選んだファイルを送る前に、数・拡張子・大きさを確かめる。合わなければ理由を出して false。
  // 取り込み先を尋ねる前にも呼ぶ（先を選ばせてから断らない）。
  // 一覧（プロジェクトを含む）を読み込めているか。読めていない間は、プロジェクトがあるかどうか分からない。
  // 読めていなければ理由を出し、読み直しを始めて false（取り込み先を尋ねずに「プロジェクトなし」へ入れない）。
  function ensureListLoaded(): boolean {
    if (loaded.current) return true;
    // 読み込みの途中なら、終わるのを待ってもらう（失敗の表示は出さない）。
    if (listLoading) return false;
    setActionError(msg("Failed to load pages."));
    if (!started.current) { started.current = true; void load(); }
    return false;
  }

  function checkImportFiles(fileList: File[]): boolean {
    // 別の操作（書き出しなど）の途中は取り込めない。取り込み先を選ばせてから黙って捨てないよう、ここで止める。
    if (actionBusy.current) return false;
    let problem = "";
    let totalBytes = 0;
    if (fileList.length > MAX_IMPORT_FILES) problem = fmt("You can import up to {max} files at once.", { max: MAX_IMPORT_FILES });
    for (const file of fileList) {
      if (problem) break;
      if (!isImportableMarkdownFile(file.name)) problem = msg("Only Markdown (.md, .markdown, .txt) files can be imported.");
      else if (file.size > MAX_IMPORT_FILE_BYTES) problem = msg("Note content exceeds 1 MiB.");
      totalBytes += file.size;
    }
    if (!problem && totalBytes > MAX_IMPORT_TOTAL_BYTES) problem = msg("Import exceeds 4 MB.");
    setActionError(problem);
    return !problem;
  }

  // groupId は取り込み先のプロジェクト。null は「プロジェクトなし」。
  async function importMarkdown(fileList: File[], groupId: string | null = null): Promise<NotePageSummary[]> {
    if (actionBusy.current || !fileList.length) return [];
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return [];
    if (!checkImportFiles(fileList)) return [];
    const requestOptions = currentRequestOptions(epoch, rev);
    actionBusy.current = true;
    setBusy(true);
    setActionError("");
    try {
      const files = await Promise.all(fileList.map(async (file) => ({ name: file.name, markdown: await file.text() })));
      if (!isIdentityActive(epoch, rev)) return [];
      // サーバーは JSON にした本文の大きさで断る（改行や引用符は 2 バイトになる）ので、送る形で測り直す。
      const payload = groupId ? { files, groupId } : { files };
      if (new TextEncoder().encode(JSON.stringify(payload)).byteLength > MAX_IMPORT_TOTAL_BYTES) throw new Error(msg("Import exceeds 4 MB."));
      const data = await pageRequest("/api/pages/import", "POST", payload, undefined, requestOptions);
      if (!isIdentityActive(epoch, rev)) return [];
      const created = ((data.pages ?? []) as NotePageSummary[]).map((item) => withPageProject(item));
      if (created.length) {
        runTransition(() => writePageList(setPagesState, pageListWrites, (current) => {
          const ids = new Set(created.map((item) => item.id));
          return [...created, ...current.filter((item) => !ids.has(item.id))].sort(byPosition);
        }), "list");
        if (groupId) dispatchProjectsChanged({ source: "workspace", action: "pages-moved", projectId: groupId });
      }
      return created;
    } catch (caught) {
      if (isIdentityActive(epoch, rev)) setActionError(caught instanceof Error && caught.message ? caught.message : msg("Could not import Markdown files."));
      return [];
    } finally {
      if (epoch === identityEpochRef.current) {
        actionBusy.current = false;
        setBusy(false);
      }
    }
  }

  async function flushSubtree(id: string, includeSubpages: boolean): Promise<boolean> {
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return false;
    const ids = includeSubpages ? [id, ...descendantIdsOf(pagesRef.current, id)] : [id];
    if (!(await flushCanvasEditors(ids))) return false;
    if (!isIdentityActive(epoch, rev)) return false;
    for (const pageId of ids) {
      const queue = queues.current.get(pageId);
      if (queue && !(await queue.flush())) return false;
      if (!isIdentityActive(epoch, rev)) return false;
    }
    return true;
  }

  async function loadLatest() {
    const queue = active;
    if (!queue) return;
    const epoch = identityEpochRef.current;
    const rev = getIdentityRevision();
    if (!isIdentityActive(epoch, rev)) return;
    const conflict = queue.latest;
    const rejected = queue.hasRejectedBlocks;
    const revision = queue.currentRevision;
    const backup = rejected ? readStoredNoteDraft(queue.pageId, queue) : undefined;
    if (!rejected && !conflict) return;
    // The other editor can have saved again since the conflict was reported.
    // Discard exactly the confirmed draft only after a fresh read succeeds.
    const generation = queue.generation;
    const sameDraft = () => isIdentityActive(epoch, rev) && queue.isCurrentGeneration(generation)
      && queues.current.get(queue.pageId) === queue && queue.latest === conflict && queue.currentRevision === revision;
    let latest: NotePage;
    setActionError("");
    try { latest = (await pageRequest(`/api/pages/${queue.page.id}`, "GET", undefined, undefined, currentRequestOptions(epoch, rev))).page as NotePage; }
    catch (caught) {
      if (sameDraft() && displayedId.current === queue.pageId) setActionError(caught instanceof Error && caught.message ? caught.message : msg("Failed to open page."));
      return;
    }
    if (!sameDraft()) return;
    // A stroke drawn during the read may still be in the editor's debounce.
    // Publish it before checking the revision one last time, without yielding.
    if (flushCanvasEditorsSync(queue.pageId, displayedId.current !== queue.pageId)) {
      if (displayedId.current === queue.pageId) setActionError(msg("Wait for images to finish uploading, then try again."));
      return;
    }
    if (!sameDraft() || (rejected && (!queue.hasRejectedBlocks || readStoredNoteDraft(queue.pageId, queue) !== backup))) return;
    if (!latest || latest.id !== queue.pageId || !Array.isArray(latest.blocks) || !Number.isSafeInteger(latest.version)
      || latest.version < Math.max(queue.version, conflict?.version ?? 0) || (isCanvasKind(queue.kind) && !latest.data)) {
      if (displayedId.current === queue.pageId) setActionError(msg("Failed to open page."));
      return;
    }
    queue.loadLatest(latest, { preserveBackup: rejected && backup !== JSON.stringify(queue.draft) });
    upsertSummary(queue.page);
    // 読み直している間に別のページへ移っていたら、そのページのエディターは作り直さない。
    if (displayedId.current === queue.page.id) setEditorEpoch((value) => value + 1);
  }

  // 画面へ渡す一覧には、題名の入力中に先に進んでいる題名を重ねる（この描画の時点の値。入力そのものでは描き直さない）。
  const livePages = useLivePageList(pages);

  const visibleError = actionError || (uploadError && uploadError.queue === active ? uploadError.message : "")
    || (exportError?.origin === activeId ? exportError.message : "");
  const dismissActionError = () => {
    setActionError("");
    if (uploadError?.queue === active) setUploadError(undefined);
    setExportError(undefined);
  };
  return { pages: livePages, groupError, reorder, moveNote, moveToPage, setFavorite, updateSettings, applyShareMeta: applyMeta, flushSubtree, duplicate, changeIcon, renamePage, exportPage, copyPageMarkdown, importMarkdown, checkImportFiles, ensureListLoaded, activeId, active: active as NoteQueueHandle | undefined, loading, listLoading, listLoaded: listLoaded || listHydrated, openingId, busy, error, actionError: visibleError, reportActionError, dismissActionError, trashError, clearTrashError: () => setTrashError(""), backupError, editorEpoch, select, prefetch, preloadList, prefetchPages, cancelPrefetch, hasCached, cancelPending, deactivate, setPageShown, create, remove, load, loadLatest };
}
