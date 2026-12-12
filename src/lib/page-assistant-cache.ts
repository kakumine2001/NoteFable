import { getDialogCacheEpoch } from "@/lib/dialog-cache";
import { isDataSaverConnection } from "@/lib/idle-preload";
import { NATIVE_CACHE_SCOPE_EVENT, subscribePersistentCacheWipe } from "@/lib/persistent-cache";
import { NOTE_CHAT_DELETED_EVENT } from "@/lib/page-assistant-events";
import { subscribeCrossTabIdentityChange } from "@/lib/web-identity";
import type { Message } from "@/types/chat";

// ページの AI アシスタント（page-assistant-panel.tsx）が読むサーバーの応答の、メモリだけの控え（#310）。
// - 控えるのは、このページの会話一覧（GET /api/sessions?noteId=）と会話の発言（GET /api/sessions/:id/messages）の
//   サーバーの応答そのものだけ。画面の状態（送ったばかりの発言、仮の ID、blob: のプレビュー、失敗の文）は控えない。
// - ディスクには書かない。識別子（だれのデータか）が変わったら（このタブ・別のタブでのログイン・ログアウト・削除、
//   GET /api/account がアカウント違いを見つけた、アプリが cacheScope の値を替えた）すぐ全部捨て、取得中の応答も使わない。
// - Chats で会話を消したら（NOTE_CHAT_DELETED_EVENT）、その会話の控えを消し、一覧からも外す。
// - 控えは「すぐ見せる」ためだけに使う。送り先を決めるのは、開くたびに取り直したサーバーの応答（パネル側の決まり、
//   docs/architecture/notes-flow.md「页面里的 AI 助手」）。
// - 先読み：エディターを開いて手が空いたとき（殻の page-assistant.tsx が本体の先読みのあとに呼ぶ）と、PC の履歴一覧で
//   会話にポインターを乗せた・キーボードで選んだとき。省データ設定・低速回線・オフラインでは先読みしない。

export type NoteChat = { id: string; title: string; updatedAt: string };

export type NoteChatsResult = { status: "ok"; chats: NoteChat[] } | { status: "failed" };
export type SessionMessagesResult = { status: "ok"; messages: Message[] } | { status: "missing" } | { status: "failed" };

// この時間内に取った控えがあれば、先読みはもう取りに行かない（開いたときは必ず取り直す）。
export const PAGE_ASSISTANT_PREFETCH_FRESH_MS = 30_000;
// PC の履歴一覧で、ポインターが乗ってから先読みを始めるまで（一覧をなでただけで何本も取りに行かない）。
export const PAGE_ASSISTANT_HOVER_PREFETCH_DELAY_MS = 80;
// 発言の先読みを同時に走らせる数の上限。
export const MAX_CONCURRENT_PAGE_ASSISTANT_PREFETCHES = 2;
const MAX_CACHED_PAGES = 40;
const MAX_CACHED_SESSIONS = 30;
// 発言の控えの合計の大きさ（JSON の文字数）。1 件でこれを超える会話は控えない。
const MAX_CACHED_MESSAGE_CHARS = 2 * 1024 * 1024;

type Entry<T> = { value: T; at: number; size: number };
type Inflight<T> = { generation: number; promise: Promise<T> };

const chatLists = new Map<string, Entry<NoteChat[]>>();
const sessionMessages = new Map<string, Entry<Message[]>>();
let messageChars = 0;
// 項目ごとの書き換え番号。消した（送信で古くなった）あとに、消す前に始めた取得の応答を書かないために使う。
const versions = new Map<string, number>();
const inflight = new Map<string, Inflight<unknown>>();
// 先読みで最後に取りに行った時刻（成否を問わない）。読めない一覧・会話を、ポインターを乗せるたびに取りに行かない。
const prefetchedAt = new Map<string, number>();
let prefetching = 0;
// 識別子の世代。変わったら控えを全部捨て、取得中の応答は書かない（呼び出し側には新しい識別子で取り直した結果を返す）。
let generation = 0;
let dialogEpoch: number | null = null;
// アプリの WebView で最後に見た cacheScope() の値（ブラウザでは null）。
let nativeScope: string | null = null;
let bound = false;
let unbind: (() => void) | null = null;

const listKey = (pageId: string) => `list:${pageId}`;
const messagesKey = (sessionId: string) => `messages:${sessionId}`;
const now = () => Date.now();

function readNativeScope(): string | null {
  const native = (window as unknown as { NoteFableNative?: { cacheScope?: unknown } }).NoteFableNative;
  if (!native || typeof native.cacheScope !== "function") return null;
  try {
    const value = (native.cacheScope as () => unknown)();
    return typeof value === "string" ? value : "";
  } catch {
    return "";
  }
}

// /note-embed：アプリが自分のキャッシュを消した・cacheScope() を替えた。iOS はページを切り替えるたびに同じ値でも
// 知らせてくるので、値が変わったときだけ捨てる。
function onNativeScope() {
  const scope = readNativeScope();
  if (scope === nativeScope) return;
  nativeScope = scope;
  clearPageAssistantCache();
}

function onChatDeleted(event: Event) {
  const id = (event as CustomEvent<{ id?: unknown }>).detail?.id;
  if (typeof id === "string" && id) forgetSession(id);
}

function bindIdentitySources() {
  if (bound || typeof window === "undefined") return;
  bound = true;
  // 別のタブでのログイン・ログアウト・アカウント削除。
  const offCrossTab = subscribeCrossTabIdentityChange(clearPageAssistantCache);
  // このタブでのログイン・ログアウト、GET /api/account のアカウント違い、アプリが範囲を替えたとき（persistent-cache.ts）。
  const offWipe = subscribePersistentCacheWipe(clearPageAssistantCache);
  const hasEvents = typeof window.addEventListener === "function";
  nativeScope = readNativeScope();
  if (hasEvents) {
    window.addEventListener(NATIVE_CACHE_SCOPE_EVENT, onNativeScope);
    window.addEventListener(NOTE_CHAT_DELETED_EVENT, onChatDeleted);
  }
  unbind = () => {
    offCrossTab();
    offWipe();
    if (hasEvents) {
      window.removeEventListener(NATIVE_CACHE_SCOPE_EVENT, onNativeScope);
      window.removeEventListener(NOTE_CHAT_DELETED_EVENT, onChatDeleted);
    }
  };
}

// 読み書きの前に必ず呼ぶ。ダイアログの控え（dialog-cache.ts）が識別子の変更で世代を進めていたら、こちらも捨てる
// （ログイン・ログアウトの画面や GET /api/account のアカウント違いは clearDialogCaches で知らせてくる）。
function syncIdentity() {
  bindIdentitySources();
  const epoch = getDialogCacheEpoch();
  if (dialogEpoch === null) {
    dialogEpoch = epoch;
    return;
  }
  if (epoch !== dialogEpoch) {
    dialogEpoch = epoch;
    clearPageAssistantCache();
  }
}

// 識別子が変わった：控えも、取得中の応答の行き先もすべて捨てる。
export function clearPageAssistantCache() {
  generation += 1;
  chatLists.clear();
  sessionMessages.clear();
  messageChars = 0;
  inflight.clear();
  // 世代が進んだので、前の取得の応答はどの番号でも書かれない。
  versions.clear();
  prefetchedAt.clear();
}

function versionOf(key: string) {
  return versions.get(key) ?? 0;
}

function bump(key: string) {
  versions.set(key, versionOf(key) + 1);
  inflight.delete(key);
}

function touch<T>(map: Map<string, Entry<T>>, key: string): Entry<T> | undefined {
  const entry = map.get(key);
  if (!entry) return undefined;
  map.delete(key);
  map.set(key, entry);
  return entry;
}

function writeList(pageId: string, chats: NoteChat[]) {
  chatLists.delete(pageId);
  chatLists.set(pageId, { value: chats, at: now(), size: 0 });
  while (chatLists.size > MAX_CACHED_PAGES) {
    const oldest = chatLists.keys().next().value;
    if (oldest === undefined) break;
    chatLists.delete(oldest);
  }
}

function estimateChars(value: unknown) {
  try {
    return JSON.stringify(value).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function dropMessages(sessionId: string) {
  const entry = sessionMessages.get(sessionId);
  if (!entry) return;
  sessionMessages.delete(sessionId);
  messageChars -= entry.size;
}

function writeMessages(sessionId: string, messages: Message[]) {
  dropMessages(sessionId);
  const size = estimateChars(messages);
  if (size > MAX_CACHED_MESSAGE_CHARS) return;
  sessionMessages.set(sessionId, { value: messages, at: now(), size });
  messageChars += size;
  while (sessionMessages.size > MAX_CACHED_SESSIONS || messageChars > MAX_CACHED_MESSAGE_CHARS) {
    const oldest = sessionMessages.keys().next().value;
    if (oldest === undefined) break;
    dropMessages(oldest);
  }
}

// 控えている一覧（新しい順）。無ければ null。
export function getCachedNoteChats(pageId: string): NoteChat[] | null {
  syncIdentity();
  return touch(chatLists, pageId)?.value ?? null;
}

// 控えている会話の発言（サーバーの応答のまま）。無ければ null。
export function getCachedSessionMessages(sessionId: string): Message[] | null {
  syncIdentity();
  return touch(sessionMessages, sessionId)?.value ?? null;
}

// 送信が受け付けられた：このページの一覧と、その会話の発言の控えは古い。消して、消す前に始めた取得の応答も書かない
// （手元の画面の状態は控えない。次に読んだときにサーバーから取り直す）。
export function invalidatePageAssistantCache(pageId: string, sessionId?: string) {
  syncIdentity();
  chatLists.delete(pageId);
  bump(listKey(pageId));
  prefetchedAt.delete(listKey(pageId));
  if (sessionId) {
    dropMessages(sessionId);
    bump(messagesKey(sessionId));
    prefetchedAt.delete(messagesKey(sessionId));
  }
}

// 会話が消された（Chats で削除）：発言の控えを消し、控えている一覧からも外す。消す前に始めた取得の応答は書かない。
function forgetSession(sessionId: string) {
  dropMessages(sessionId);
  bump(messagesKey(sessionId));
  for (const [pageId, entry] of chatLists) {
    if (!entry.value.some((chat) => chat.id === sessionId)) continue;
    chatLists.set(pageId, { ...entry, value: entry.value.filter((chat) => chat.id !== sessionId) });
  }
  for (const key of [...inflight.keys()]) if (key.startsWith("list:")) bump(key);
}

// 同じ項目を取りに行っている途中なら、その応答を一緒に待つ（同じ識別子の世代のものだけ）。
// 取得中に識別子が変わったら、その応答は使わず新しい識別子で 1 回だけ取り直す。
function shared<T extends NoteChatsResult | SessionMessagesResult>(key: string, run: () => Promise<T | "stale">, attempt = 0): Promise<T> {
  syncIdentity();
  const existing = inflight.get(key) as Inflight<T> | undefined;
  if (existing && existing.generation === generation) return existing.promise;
  const entry: Inflight<T> = {
    generation,
    promise: run().then((result) => {
      if (result !== "stale") return result;
      if (inflight.get(key) === entry) inflight.delete(key);
      return attempt < 1 ? shared(key, run, attempt + 1) : ({ status: "failed" } as T);
    }),
  };
  inflight.set(key, entry);
  void entry.promise.finally(() => {
    if (inflight.get(key) === entry) inflight.delete(key);
  });
  return entry.promise;
}

// このページの会話一覧をサーバーから読む（控えも新しくする）。
export function fetchNoteChats(pageId: string): Promise<NoteChatsResult> {
  const key = listKey(pageId);
  return shared<NoteChatsResult>(key, async () => {
    const startGeneration = generation;
    const startVersion = versionOf(key);
    try {
      const response = await fetch(`/api/sessions?noteId=${encodeURIComponent(pageId)}`, { cache: "no-store" });
      const data = response.ok ? await response.json().catch(() => null) : null;
      syncIdentity();
      if (generation !== startGeneration) return "stale";
      if (!data || !Array.isArray(data.sessions)) return { status: "failed" };
      const chats = (data.sessions as NoteChat[]).map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
      if (versionOf(key) === startVersion) {
        // 前の一覧にあって今は無い会話（別の場所で消された）の発言は、もう見せない。
        const listed = new Set(chats.map((chat) => chat.id));
        for (const chat of chatLists.get(pageId)?.value ?? []) if (!listed.has(chat.id)) dropMessages(chat.id);
        writeList(pageId, chats);
      }
      return { status: "ok", chats };
    } catch {
      syncIdentity();
      return generation !== startGeneration ? "stale" : { status: "failed" };
    }
  });
}

// 会話の発言をサーバーから読む（控えも新しくする）。消えた会話（404）は一時的な失敗と区別し、控えも消す。
export function fetchSessionMessages(sessionId: string): Promise<SessionMessagesResult> {
  const key = messagesKey(sessionId);
  return shared<SessionMessagesResult>(key, async () => {
    const startGeneration = generation;
    const startVersion = versionOf(key);
    try {
      const response = await fetch(`/api/sessions/${sessionId}/messages`, { cache: "no-store" });
      if (response.status === 404) {
        syncIdentity();
        if (generation !== startGeneration) return "stale";
        if (versionOf(key) === startVersion) dropMessages(sessionId);
        return { status: "missing" };
      }
      const data = response.ok ? await response.json().catch(() => null) : null;
      syncIdentity();
      if (generation !== startGeneration) return "stale";
      if (!data || !Array.isArray(data.messages)) return { status: "failed" };
      const messages = data.messages as Message[];
      if (versionOf(key) === startVersion) writeMessages(sessionId, messages);
      return { status: "ok", messages };
    } catch {
      syncIdentity();
      return generation !== startGeneration ? "stale" : { status: "failed" };
    }
  });
}

function isFresh(entry: Entry<unknown> | undefined) {
  return Boolean(entry && now() - entry.at < PAGE_ASSISTANT_PREFETCH_FRESH_MS);
}

function canPrefetch() {
  return typeof window !== "undefined" && !isDataSaverConnection();
}

// 先読みでこの時間内に取りに行ったなら（読めなかったときも）、もう行かない。
function recentlyPrefetched(key: string) {
  const at = prefetchedAt.get(key);
  return at !== undefined && now() - at < PAGE_ASSISTANT_PREFETCH_FRESH_MS;
}

function markPrefetched(key: string) {
  const time = now();
  for (const [other, at] of prefetchedAt) if (time - at >= PAGE_ASSISTANT_PREFETCH_FRESH_MS) prefetchedAt.delete(other);
  prefetchedAt.set(key, time);
}

// 会話の発言を先読みする（画面には触れない）。新しい控えがある・取得中・同時の先読みが多いときは何もしない。
export function prefetchSessionMessages(sessionId: string) {
  if (!sessionId || !canPrefetch()) return;
  syncIdentity();
  const key = messagesKey(sessionId);
  if (isFresh(sessionMessages.get(sessionId)) || inflight.has(key) || recentlyPrefetched(key)) return;
  if (prefetching >= MAX_CONCURRENT_PAGE_ASSISTANT_PREFETCHES) return;
  markPrefetched(key);
  prefetching += 1;
  void fetchSessionMessages(sessionId).finally(() => {
    prefetching -= 1;
  });
}

// このページの会話一覧と、その一番新しい会話の発言を先読みする（画面には触れない）。
export function prefetchPageAssistant(pageId: string) {
  if (!pageId || !canPrefetch()) return;
  syncIdentity();
  const listed = chatLists.get(pageId);
  const key = listKey(pageId);
  let list: Promise<NoteChatsResult>;
  if (isFresh(listed) && listed) list = Promise.resolve({ status: "ok", chats: listed.value });
  else if (inflight.has(key) || !recentlyPrefetched(key)) {
    if (!inflight.has(key)) markPrefetched(key);
    list = fetchNoteChats(pageId);
  } else return;
  void list.then((result) => {
    if (result.status === "ok" && result.chats[0]) prefetchSessionMessages(result.chats[0].id);
  });
}

export function resetPageAssistantCacheForTests() {
  clearPageAssistantCache();
  versions.clear();
  prefetchedAt.clear();
  prefetching = 0;
  generation = 0;
  dialogEpoch = null;
  nativeScope = null;
  unbind?.();
  unbind = null;
  bound = false;
}
