"use client";

import { useCallback, useSyncExternalStore } from "react";
import { clearDialogCaches, getDialogCacheEpoch } from "@/lib/dialog-cache";
import { NATIVE_CACHE_SCOPE_EVENT, subscribePersistentCacheWipe } from "@/lib/persistent-cache";
import { subscribeCrossTabIdentityChange } from "@/lib/web-identity";

// ホワイトボードの保存済みデータ（GET /api/pages/:id の応答）を、ノート内の埋め込み・枠ピッカー・スライドの刷新で共有する
// メモリだけのキャッシュ（stale-while-revalidate）。ディスクには書かない。
// - 件数とおおよその文字数に上限があり、古いものから捨てる（画面に出ているものは捨てない）。
// - 識別子が変わったら（ログイン・ログアウト・アカウント切り替え・削除、別のタブ、アプリの cacheScope 変更）すぐ全部消し、
//   世代（generation）を進める。変わる前に始めた取得の結果は書かない。描画済み SVG のキャッシュ（render-frame.ts）も同じ世代で消える。
// Excalidraw は読まない（ノートのエディターが静的に読むため）。

export type WhiteboardPreviewEntry =
  | { status: "loading"; fetchedAt: number }
  | { status: "ready"; title: string; icon: string | null; version: number; data: unknown; fetchedAt: number }
  | { status: "missing"; fetchedAt: number; message?: string }
  | { status: "error"; fetchedAt: number; message?: string };

// 1 回の取得の結果（キャッシュの今の中身ではない）。"stale" は取得中に識別子が変わったので捨てたもの。
export type WhiteboardPreviewOutcome =
  | { status: "ready"; id: string; title: string; icon: string | null; version: number; data: unknown }
  | { status: "missing"; message?: string }
  | { status: "error"; message?: string }
  | { status: "stale" };

export type WhiteboardPreviewPageSummary = {
  id: string;
  kind?: string;
  title?: string;
  icon?: string | null;
  version?: number;
};

export const MAX_WHITEBOARD_PREVIEW_ENTRIES = 12;
export const MAX_WHITEBOARD_PREVIEW_CHARS = 16 * 1024 * 1024;
// 取り直さずにそのまま使う時間（同じノートに同じ白板の枠が並ぶとき、GET を 1 回にまとめる）。
const FRESH_MS = 1500;

type StoredPreview = { entry: WhiteboardPreviewEntry; chars: number };
type InflightPreview = { promise: Promise<WhiteboardPreviewOutcome>; superseded: boolean };

const EMPTY_ENTRY: WhiteboardPreviewEntry = { status: "loading", fetchedAt: 0 };

const store = new Map<string, StoredPreview>();
let storeChars = 0;
const inflight = new Map<string, InflightPreview>();
const subscribers = new Map<string, Set<() => void>>();
const wipeListeners = new Set<() => void>();
const generationListeners = new Set<() => void>();

let generation = 0;
let dialogEpoch: number | null = null;
let afterWipeQueued = false;
let identityBound = false;
let unsubscribeCrossTab: (() => void) | null = null;
let unsubscribePersistentWipe: (() => void) | null = null;
let unbindPageEvents: (() => void) | null = null;

function estimateJsonChars(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function hasSubscribers(pageId: string) {
  return (subscribers.get(pageId)?.size ?? 0) > 0;
}

function notify(pageId: string) {
  const set = subscribers.get(pageId);
  if (set) for (const listener of [...set]) listener();
}

// 消したあとの知らせと取り直しは、描画の途中（getSnapshot）から呼ばれても安全なように次のマイクロタスクへ回す。
function queueAfterWipe() {
  if (afterWipeQueued) return;
  afterWipeQueued = true;
  queueMicrotask(() => {
    afterWipeQueued = false;
    for (const listener of [...generationListeners]) listener();
    for (const pageId of [...subscribers.keys()]) {
      if (!hasSubscribers(pageId)) continue;
      // 画面に出ている埋め込みは、新しい識別子で読み直す（持ち主でなければ 404 →「利用できません」になる）。
      void revalidateWhiteboardPreview(pageId);
      notify(pageId);
    }
  });
}

// 識別子が変わった：白板のデータ・取得中の書き込み・描画済み SVG をすべて捨てる。
export function clearWhiteboardPreviewCaches() {
  generation += 1;
  store.clear();
  storeChars = 0;
  inflight.clear();
  for (const listener of [...wipeListeners]) listener();
  queueAfterWipe();
}

// /note-embed でアプリが cacheScope() を替えた（あるいは永続キャッシュが消えた）とき、
// ダイアログ共有キャッシュ（workspacePages / noteRevisions 等）も一緒に消さないと、
// WebView を作り直さずに開いた枠ピッカーが前の識別子の白板一覧を初期表示してしまう。
function clearForIdentityChange() {
  clearDialogCaches();
  dialogEpoch = getDialogCacheEpoch();
  clearWhiteboardPreviewCaches();
}

function bindIdentitySources() {
  if (identityBound || typeof window === "undefined") return;
  identityBound = true;
  // 別のタブでログイン・ログアウト・アカウント削除。
  unsubscribeCrossTab = subscribeCrossTabIdentityChange(clearWhiteboardPreviewCaches);
  // このタブでのログイン・ログアウト、GET /api/account が別のアカウントだと分かったとき、アプリが範囲を替えたとき。
  unsubscribePersistentWipe = subscribePersistentCacheWipe(clearForIdentityChange);
  // /note-embed：アプリが cacheScope() を替えた（ログイン・ログアウト・アカウント削除）。
  if (typeof window.addEventListener === "function") {
    window.addEventListener(NATIVE_CACHE_SCOPE_EVENT, clearForIdentityChange);
  }
}

// 読み書きの前に必ず呼ぶ。ダイアログのキャッシュ（dialog-cache.ts）が識別子の変更で世代を進めていたら、こちらも消す。
function syncIdentity() {
  bindIdentitySources();
  const epoch = getDialogCacheEpoch();
  if (dialogEpoch === null) {
    dialogEpoch = epoch;
    return;
  }
  if (epoch !== dialogEpoch) {
    dialogEpoch = epoch;
    clearWhiteboardPreviewCaches();
  }
}

// 識別子の世代。描画済み SVG のキー（render-frame.ts）と、取得を始める前後の照合に使う。
export function getWhiteboardPreviewGeneration(): number {
  syncIdentity();
  return generation;
}

function subscribeGeneration(listener: () => void) {
  generationListeners.add(listener);
  return () => {
    generationListeners.delete(listener);
  };
}

// 識別子の世代を画面から追う（変わったら、前の識別子で読んだ一覧などを出さずに読み直すため）。
export function useWhiteboardPreviewGeneration(): number {
  return useSyncExternalStore(subscribeGeneration, getWhiteboardPreviewGeneration, () => 0);
}

// 識別子が変わってキャッシュを消したその場で呼ばれる（描画済み SVG のキャッシュが登録する。画面の更新には使わない）。
export function subscribeWhiteboardPreviewWipe(listener: () => void): () => void {
  wipeListeners.add(listener);
  return () => {
    wipeListeners.delete(listener);
  };
}

function removeStored(pageId: string) {
  const current = store.get(pageId);
  if (!current) return false;
  storeChars -= current.chars;
  store.delete(pageId);
  return true;
}

function evictOverflow() {
  if (store.size <= MAX_WHITEBOARD_PREVIEW_ENTRIES && storeChars <= MAX_WHITEBOARD_PREVIEW_CHARS) return;
  for (const pageId of [...store.keys()]) {
    if (store.size <= MAX_WHITEBOARD_PREVIEW_ENTRIES && storeChars <= MAX_WHITEBOARD_PREVIEW_CHARS) break;
    // 画面に出ているもの・取得中のものは捨てない（捨てると「読み込み中」に戻ったままになる）。
    if (hasSubscribers(pageId) || inflight.has(pageId)) continue;
    removeStored(pageId);
  }
}

function setEntry(pageId: string, entry: WhiteboardPreviewEntry, chars?: number) {
  removeStored(pageId);
  const size = entry.status === "ready" ? (chars ?? estimateJsonChars(entry.data)) : 0;
  store.set(pageId, { entry, chars: size });
  storeChars += size;
  evictOverflow();
  notify(pageId);
}

function dropEntry(pageId: string) {
  if (removeStored(pageId)) notify(pageId);
}

function touch(pageId: string) {
  const current = store.get(pageId);
  if (!current) return;
  store.delete(pageId);
  store.set(pageId, current);
}

// いまのキャッシュの中身（無ければ「読み込み中」）。useSyncExternalStore の getSnapshot なので、同じ中身なら同じ参照を返す。
export function peekWhiteboardPreview(pageId: string): WhiteboardPreviewEntry {
  syncIdentity();
  return (pageId && store.get(pageId)?.entry) || EMPTY_ENTRY;
}

type PagePayload = { id?: unknown; kind?: unknown; title?: unknown; icon?: unknown; version?: unknown; data?: unknown };

function readyFromPage(page: PagePayload, fallbackId: string) {
  return {
    status: "ready" as const,
    id: typeof page.id === "string" && page.id ? page.id : fallbackId,
    title: typeof page.title === "string" ? page.title : "",
    icon: typeof page.icon === "string" ? page.icon : null,
    version: typeof page.version === "number" ? page.version : 0,
    data: page.data ?? { elements: [] },
  };
}

function isNewerThan(pageId: string, version: number) {
  const current = store.get(pageId)?.entry;
  return current?.status === "ready" && current.version > version;
}

async function requestWhiteboard(pageId: string): Promise<{ outcome: Exclude<WhiteboardPreviewOutcome, { status: "stale" }>; chars: number }> {
  try {
    const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}`, { cache: "no-store" });
    const text = await response.text().catch(() => "");
    let payload: { page?: PagePayload; error?: unknown } | null = null;
    try {
      payload = text ? JSON.parse(text) as { page?: PagePayload; error?: unknown } : null;
    } catch {
      payload = null;
    }
    const message = typeof payload?.error === "string" && payload.error ? payload.error : undefined;
    if (response.status === 404) return { outcome: { status: "missing", message }, chars: 0 };
    const page = payload?.page;
    // 失敗の応答、途中で切れた・読めない本文は「無くなった」とは限らない：エラーとして扱い、手元の中身は残す。
    if (!response.ok || !page || typeof page !== "object") return { outcome: { status: "error", message }, chars: 0 };
    if (page.kind !== "whiteboard") return { outcome: { status: "missing", message }, chars: 0 };
    return { outcome: readyFromPage(page, pageId), chars: text.length };
  } catch (caught) {
    return {
      outcome: { status: "error", message: caught instanceof Error && caught.message ? caught.message : undefined },
      chars: 0,
    };
  }
}

// サーバーから読み直してキャッシュを更新する。同じ白板の取得が進行中ならそれに相乗りする。
// 返すのは今回の取得の結果そのもの（失敗時に残した古い中身ではない）。
export function revalidateWhiteboardPreview(pageId: string): Promise<WhiteboardPreviewOutcome> {
  syncIdentity();
  if (!pageId || typeof window === "undefined") return Promise.resolve({ status: "error" });
  const running = inflight.get(pageId);
  // ゴミ箱へ移る前に始めた取得（結果は書かれない）には相乗りしない：戻した後の読み直しは新しく送る。
  if (running && !running.superseded) return running.promise;

  const startedGeneration = generation;
  if (!store.has(pageId)) setEntry(pageId, { status: "loading", fetchedAt: Date.now() });

  const job: InflightPreview = {
    superseded: false,
    promise: requestWhiteboard(pageId).then(({ outcome, chars }): WhiteboardPreviewOutcome => {
      syncIdentity();
      // 取得中に識別子が変わった：前の識別子の応答は書かないし、呼び出し側にも渡さない。
      if (startedGeneration !== generation) return { status: "stale" };
      if (inflight.get(pageId) === job) inflight.delete(pageId);
      // 取得中にゴミ箱へ移った：その知らせのほうが新しいので、キャッシュは書き換えない。
      if (job.superseded) return outcome;
      const now = Date.now();
      if (outcome.status === "ready") {
        const stored = store.get(pageId);
        const current = stored?.entry;
        if (stored && current?.status === "ready" && current.version === outcome.version) {
          // 同じ版：中身は同じなので data の参照を替えない（替えると、出ているサムネイルを全部作り直すことになる）。
          if (current.title === outcome.title && current.icon === outcome.icon) {
            current.fetchedAt = now;
          } else {
            stored.entry = { ...current, title: outcome.title, icon: outcome.icon, fetchedAt: now };
            notify(pageId);
          }
          touch(pageId);
        } else if (!isNewerThan(pageId, outcome.version)) {
          // 取得中にもっと新しい版が届いていたら（編集案の適用など）、古い版で戻さない。
          setEntry(pageId, {
            status: "ready",
            title: outcome.title,
            icon: outcome.icon,
            version: outcome.version,
            data: outcome.data,
            fetchedAt: now,
          }, chars);
        }
      } else if (outcome.status === "missing") {
        setEntry(pageId, { status: "missing", fetchedAt: now, ...(outcome.message ? { message: outcome.message } : {}) });
      } else {
        // 通信エラーなど：すでに中身があれば残す（stale-while-revalidate）。
        const current = store.get(pageId)?.entry;
        if (!current || current.status === "loading") {
          setEntry(pageId, { status: "error", fetchedAt: now, ...(outcome.message ? { message: outcome.message } : {}) });
        }
      }
      return outcome;
    }),
  };
  inflight.set(pageId, job);
  return job.promise;
}

// キャッシュに中身があればそのまま使い、裏で読み直す。取ったばかり・一覧の版と同じなら読み直さない。
export function ensureWhiteboardPreview(pageId: string, options: { force?: boolean; knownVersion?: number } = {}) {
  syncIdentity();
  if (!pageId) return;
  const running = inflight.get(pageId);
  if (running && !running.superseded) return;
  const current = store.get(pageId)?.entry;
  if (!options.force && current?.status === "ready") {
    if (Date.now() - current.fetchedAt < FRESH_MS) return;
    if (options.knownVersion !== undefined && options.knownVersion === current.version) return;
  }
  void revalidateWhiteboardPreview(pageId);
}

function revalidateActive() {
  for (const pageId of [...subscribers.keys()]) {
    if (hasSubscribers(pageId)) void revalidateWhiteboardPreview(pageId);
  }
}

function onPageUpdated(event: Event) {
  syncIdentity();
  const detail = (event as CustomEvent<PagePayload | undefined>).detail;
  const id = typeof detail?.id === "string" ? detail.id : "";
  if (!id) {
    revalidateActive();
    return;
  }
  const watched = hasSubscribers(id);
  if (!watched && !store.has(id)) return;
  if (detail?.kind === "whiteboard" && detail.data !== undefined && typeof detail.version === "number") {
    if (isNewerThan(id, detail.version)) return;
    const current = store.get(id)?.entry;
    const next = readyFromPage(detail, id);
    const title = typeof detail.title === "string" ? detail.title : (current?.status === "ready" ? current.title : next.title);
    const icon = detail.icon !== undefined ? next.icon : (current?.status === "ready" ? current.icon : null);
    setEntry(id, { status: "ready", title, icon, version: next.version, data: next.data, fetchedAt: Date.now() });
  } else if (watched) {
    void revalidateWhiteboardPreview(id);
  } else {
    // 見ている人がいないなら、次に開いたときに読み直す。
    dropEntry(id);
  }
}

function onPageMeta(event: Event) {
  syncIdentity();
  const detail = (event as CustomEvent<{ id?: string; title?: string; icon?: string | null } | undefined>).detail;
  if (!detail?.id) return;
  const stored = store.get(detail.id);
  if (stored?.entry.status !== "ready") return;
  stored.entry = {
    ...stored.entry,
    title: typeof detail.title === "string" ? detail.title : stored.entry.title,
    icon: detail.icon !== undefined ? detail.icon : stored.entry.icon,
  };
  notify(detail.id);
}

function onPagesTrashed(event: Event) {
  syncIdentity();
  const detail = (event as CustomEvent<{ ids?: string[] } | string[] | undefined>).detail;
  const ids = Array.isArray(detail) ? detail : Array.isArray(detail?.ids) ? detail.ids : [];
  for (const id of ids) {
    if (typeof id !== "string" || !id) continue;
    // 取得中の応答はゴミ箱へ移る前のものかもしれないので、届いても書かせない。
    const running = inflight.get(id);
    if (running) running.superseded = true;
    if (hasSubscribers(id) || store.has(id)) setEntry(id, { status: "missing", fetchedAt: Date.now() });
  }
}

function onPageCreated(event: Event) {
  syncIdentity();
  const detail = (event as CustomEvent<{ id?: string } | undefined>).detail;
  const id = typeof detail?.id === "string" ? detail.id : "";
  if (!id) return;
  // ゴミ箱から戻したページなど：見ていれば読み直し、見ていなければ「利用できません」の記録を捨てる。
  if (hasSubscribers(id)) void revalidateWhiteboardPreview(id);
  else if (store.get(id)?.entry.status !== "ready") dropEntry(id);
}

function onVisibilityChange() {
  if (document.visibilityState === "visible") revalidateActive();
}

function bindPageEvents() {
  if (unbindPageEvents || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  const target = window;
  const visibilityTarget = typeof document !== "undefined" && typeof document.addEventListener === "function" ? document : null;
  const bound: [string, (event: Event) => void][] = [
    ["notefable:page-updated", onPageUpdated],
    ["notefable:page-meta", onPageMeta],
    ["notefable:pages-trashed", onPagesTrashed],
    ["notefable:page-created", onPageCreated],
    ["focus", revalidateActive],
  ];
  for (const [type, handler] of bound) target.addEventListener(type, handler);
  visibilityTarget?.addEventListener("visibilitychange", onVisibilityChange);
  unbindPageEvents = () => {
    for (const [type, handler] of bound) target.removeEventListener?.(type, handler);
    visibilityTarget?.removeEventListener?.("visibilitychange", onVisibilityChange);
  };
}

export function subscribeWhiteboardPreview(
  pageId: string,
  listener: () => void,
  options: { knownVersion?: number } = {},
): () => void {
  if (!pageId) return () => {};
  syncIdentity();
  bindPageEvents();
  let set = subscribers.get(pageId);
  if (!set) {
    set = new Set();
    subscribers.set(pageId, set);
  }
  // 前に通信エラーで終わったものは、新しく見る人が来たら「読み込み中」からやり直す。
  if (!set.size && !inflight.has(pageId) && store.get(pageId)?.entry.status === "error") removeStored(pageId);
  set.add(listener);
  touch(pageId);
  ensureWhiteboardPreview(pageId, options);
  return () => {
    const current = subscribers.get(pageId);
    if (!current) return;
    current.delete(listener);
    if (!current.size) subscribers.delete(pageId);
  };
}

// 白板のデータを共有キャッシュから読む。中身があればすぐ返し、裏で読み直す。
// knownVersion（一覧にある版）がキャッシュと同じなら読み直さない。
export function useWhiteboardPreview(pageId: string, knownVersion?: number): WhiteboardPreviewEntry {
  const subscribe = useCallback(
    (listener: () => void) => subscribeWhiteboardPreview(pageId, listener, { knownVersion }),
    [pageId, knownVersion],
  );
  return useSyncExternalStore(
    subscribe,
    () => peekWhiteboardPreview(pageId),
    () => EMPTY_ENTRY,
  );
}

// ワークスペースのページ一覧（NotesWorkspace の notes.pages）で、白板の版・タイトル・削除をすぐそろえる。
export function syncWhiteboardPreviewsWithPages(pages: readonly WhiteboardPreviewPageSummary[] | null | undefined) {
  syncIdentity();
  if (!pages || !pages.length) return;
  const byId = new Map(pages.map((page) => [page.id, page]));
  const pageIds = new Set([...subscribers.keys(), ...store.keys()]);
  for (const pageId of pageIds) {
    const watched = hasSubscribers(pageId);
    const summary = byId.get(pageId);
    const existing = store.get(pageId)?.entry;
    const gone = !summary || summary.kind !== "whiteboard";
    if (!watched) {
      // 見ている人がいない：一覧と食い違うものは捨て、次に開いたときに読み直す。
      if (!existing || existing.status === "loading" || inflight.has(pageId)) continue;
      const outdated = existing.status === "ready"
        ? gone || (typeof summary?.version === "number" && summary.version !== existing.version)
        : !gone;
      if (outdated) dropEntry(pageId);
      continue;
    }
    if (gone) {
      if (existing?.status !== "missing") setEntry(pageId, { status: "missing", fetchedAt: Date.now() });
      continue;
    }
    if (existing?.status === "missing") {
      void revalidateWhiteboardPreview(pageId);
    } else if (existing?.status === "ready") {
      if (typeof summary.version === "number" && summary.version !== existing.version) {
        void revalidateWhiteboardPreview(pageId);
      } else if (
        (typeof summary.title === "string" && summary.title !== existing.title) ||
        (summary.icon !== undefined && summary.icon !== existing.icon)
      ) {
        const stored = store.get(pageId);
        if (stored) {
          stored.entry = {
            ...existing,
            title: typeof summary.title === "string" ? summary.title : existing.title,
            icon: summary.icon !== undefined ? summary.icon : existing.icon,
          };
          notify(pageId);
        }
      }
    }
  }
}

export function resetWhiteboardPreviewCachesForTests() {
  unsubscribeCrossTab?.();
  unsubscribeCrossTab = null;
  unsubscribePersistentWipe?.();
  unsubscribePersistentWipe = null;
  if (identityBound && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    window.removeEventListener(NATIVE_CACHE_SCOPE_EVENT, clearForIdentityChange);
  }
  identityBound = false;
  unbindPageEvents?.();
  unbindPageEvents = null;
  dialogEpoch = null;
  subscribers.clear();
  generationListeners.clear();
  clearWhiteboardPreviewCaches();
}
