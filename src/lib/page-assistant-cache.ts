import { subscribeDialogCacheClear } from "@/lib/dialog-cache";
import { isDataSaverConnection } from "@/lib/idle-preload";
import { subscribeNativeCacheScopeChange, subscribePersistentCacheWipe } from "@/lib/persistent-cache";
import { NOTE_CHAT_DELETED_EVENT } from "@/lib/page-assistant-events";
import { hasProposalMessages, preloadProposalCard } from "@/lib/proposal-card-preload";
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
const inflight = new Map<string, Inflight<unknown>>();
// 先読みで最後に取りに行った時刻（成否を問わない）。読めない一覧・会話を、ポインターを乗せるたびに取りに行かない。
const prefetchedAt = new Map<string, number>();
let prefetching = 0;
// 識別子の世代。変わったら控えを全部捨て、取得中の応答は書かない（呼び出し側には新しい識別子で取り直した結果を返す）。
let generation = 0;
const identityListeners = new Set<() => void>();
let bound = false;
let unbind: (() => void) | null = null;

const listKey = (pageId: string) => `list:${pageId}`;
const messagesKey = (sessionId: string) => `messages:${sessionId}`;
const now = () => Date.now();

function onChatDeleted(event: Event) {
  const id = (event as CustomEvent<{ id?: unknown }>).detail?.id;
  if (typeof id === "string" && id) forgetSession(id);
}

function bindIdentitySources() {
  if (bound || typeof window === "undefined") return;
  bound = true;
  // ダイアログと同じ識別子の変更（別のタブでのログイン・ログアウト・アカウント削除を含む）。
  const offDialog = subscribeDialogCacheClear(clearPageAssistantCache);
  // このタブでのログイン・ログアウト、GET /api/account のアカウント違い、アプリが範囲を替えたとき（persistent-cache.ts）。
  const offWipe = subscribePersistentCacheWipe(clearPageAssistantCache);
  const hasEvents = typeof window.addEventListener === "function";
  const offScope = hasEvents ? subscribeNativeCacheScopeChange(clearPageAssistantCache) : null;
  if (hasEvents) {
    window.addEventListener(NOTE_CHAT_DELETED_EVENT, onChatDeleted);
  }
  unbind = () => {
    offDialog();
    offWipe();
    if (hasEvents) {
      offScope?.();
      window.removeEventListener(NOTE_CHAT_DELETED_EVENT, onChatDeleted);
    }
  };
}

export function getPageAssistantGeneration() {
  bindIdentitySources();
  return generation;
}

export function subscribePageAssistantReset(listener: () => void) {
  bindIdentitySources();
  identityListeners.add(listener);
  return () => { identityListeners.delete(listener); };
}

// 識別子が変わった：控えも、取得中の応答の行き先もすべて捨てる。
export function clearPageAssistantCache() {
  generation += 1;
  chatLists.clear();
  sessionMessages.clear();
  messageChars = 0;
  inflight.clear();
  prefetchedAt.clear();
  for (const listener of identityListeners) listener();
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
  bindIdentitySources();
  return touch(chatLists, pageId)?.value ?? null;
}

// 控えている会話の発言（サーバーの応答のまま）。無ければ null。
export function getCachedSessionMessages(sessionId: string): Message[] | null {
  bindIdentitySources();
  return touch(sessionMessages, sessionId)?.value ?? null;
}

// 送信が受け付けられた：このページの一覧と、その会話の発言の控えは古い。消して、消す前に始めた取得の応答も書かない
// （手元の画面の状態は控えない。次に読んだときにサーバーから取り直す）。
export function invalidatePageAssistantCache(pageId: string, sessionId?: string) {
  bindIdentitySources();
  chatLists.delete(pageId);
  inflight.delete(listKey(pageId));
  prefetchedAt.delete(listKey(pageId));
  if (sessionId) {
    dropMessages(sessionId);
    inflight.delete(messagesKey(sessionId));
    prefetchedAt.delete(messagesKey(sessionId));
  }
}

// 会話が消された（Chats で削除）：発言の控えを消し、控えている一覧からも外す。消す前に始めた取得の応答は書かない。
function forgetSession(sessionId: string) {
  dropMessages(sessionId);
  inflight.delete(messagesKey(sessionId));
  for (const [pageId, entry] of chatLists) {
    if (!entry.value.some((chat) => chat.id === sessionId)) continue;
    chatLists.set(pageId, { ...entry, value: entry.value.filter((chat) => chat.id !== sessionId) });
  }
  for (const key of [...inflight.keys()]) if (key.startsWith("list:")) inflight.delete(key);
}

// 同じ項目を取りに行っている途中なら、その応答を一緒に待つ（同じ識別子の世代のものだけ）。
// 取得中に識別子が変わったら、その応答は使わず新しい識別子で 1 回だけ取り直す。
function shared<T extends NoteChatsResult | SessionMessagesResult>(key: string, run: (isCurrent: () => boolean) => Promise<T | "stale">, attempt = 0): Promise<T> {
  bindIdentitySources();
  const existing = inflight.get(key) as Inflight<T> | undefined;
  if (existing && existing.generation === generation) return existing.promise;
  const entry: Inflight<T> = {
    generation,
    // 一覧の更新・削除・送信で取り消された取得は、控えにも送信先の確認にも使わない。
    promise: run(() => inflight.get(key) === entry).then((result) => {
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
  return shared<NoteChatsResult>(key, async (isCurrent) => {
    const startGeneration = generation;
    try {
      const response = await fetch(`/api/sessions?noteId=${encodeURIComponent(pageId)}`, { cache: "no-store" });
      const data = response.ok ? await response.json().catch(() => null) : null;
      if (generation !== startGeneration) return "stale";
      if (!isCurrent() || !data || !Array.isArray(data.sessions)) return { status: "failed" };
      const chats = (data.sessions as NoteChat[]).map(({ id, title, updatedAt }) => ({ id, title, updatedAt }));
      // 一覧から消えた会話は、同時に届く発言も含めて捨てる。
      const listed = new Set(chats.map((chat) => chat.id));
      for (const chat of chatLists.get(pageId)?.value ?? []) {
        if (listed.has(chat.id)) continue;
        dropMessages(chat.id);
        inflight.delete(messagesKey(chat.id));
      }
      writeList(pageId, chats);
      return { status: "ok", chats };
    } catch {
      return generation !== startGeneration ? "stale" : { status: "failed" };
    }
  });
}

// 会話の発言をサーバーから読む（控えも新しくする）。消えた会話（404）は一時的な失敗と区別し、控えも消す。
export function fetchSessionMessages(sessionId: string): Promise<SessionMessagesResult> {
  const key = messagesKey(sessionId);
  return shared<SessionMessagesResult>(key, async (isCurrent) => {
    const startGeneration = generation;
    try {
      const response = await fetch(`/api/sessions/${sessionId}/messages`, { cache: "no-store" });
      const data = response.ok ? await response.json().catch(() => null) : null;
      if (generation !== startGeneration) return "stale";
      if (!isCurrent()) return { status: "failed" };
      if (response.status === 404) {
        dropMessages(sessionId);
        return { status: "missing" };
      }
      if (!data || !Array.isArray(data.messages)) return { status: "failed" };
      const messages = data.messages as Message[];
      writeMessages(sessionId, messages);
      // 提案を含む会話なら、出す前に提案カードの本体を読んでおく（先読みでも開いたときでも）。
      if (hasProposalMessages(messages)) void preloadProposalCard();
      return { status: "ok", messages };
    } catch {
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
  bindIdentitySources();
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
  bindIdentitySources();
  const startedGeneration = generation;
  const listed = chatLists.get(pageId);
  const key = listKey(pageId);
  let list: Promise<NoteChatsResult>;
  if (isFresh(listed) && listed) list = Promise.resolve({ status: "ok", chats: listed.value });
  else if (inflight.has(key) || !recentlyPrefetched(key)) {
    if (!inflight.has(key)) markPrefetched(key);
    list = fetchNoteChats(pageId);
  } else return;
  void list.then((result) => {
    if (generation !== startedGeneration) return;
    if (result.status === "ok" && result.chats[0]) prefetchSessionMessages(result.chats[0].id);
  });
}

export function resetPageAssistantCacheForTests() {
  clearPageAssistantCache();
  identityListeners.clear();
  prefetching = 0;
  generation = 0;
  unbind?.();
  unbind = null;
  bound = false;
}
