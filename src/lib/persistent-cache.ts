// ブラウザ（と Android / iOS アプリの /note-embed WebView）に、サーバーから読んだ普通の応答を残しておく小さな永続キャッシュ。
// 起動・再読み込み・会話やページの切り替えで、まず残しておいた一覧・会話・ページをすぐ出し、裏で必ずサーバーに取り直して置き換える
// （stale-while-revalidate）。置き場は IndexedDB（無い・使えない・SSR のときは何もしない）。
//
// 残すもの：会話一覧（GET /api/sessions）、プロジェクト一覧（GET /api/chat-projects）、ページ一覧（GET /api/pages）、
// 最近の会話の発言（GET /api/sessions/:id/messages、最大 MAX_MESSAGE_ENTRIES 件）、最近のページ本文（GET /api/pages/:id、
// 最大 MAX_PAGE_ENTRIES 件・合計 MAX_PAGE_BYTES まで）。どれもサーバーがすでに絞った応答（Message.active = true、
// NotePage.deletedAt = null）で、providerContext・Cookie・トークンは入らない。生成中・送信中の発言、手元だけの仮の発言は残さない。
//
// 識別子（だれのデータか）の扱い：
// - 範囲の目印（SCOPE_KEY、localStorage に同期的に置く）を 1 つ持ち、各項目にその ID を付ける。目印と違う項目は読まない。
//   消すときは目印を先に同期的に消すので、IndexedDB の削除が終わる前に画面が離れても、古い項目はもう読まれない。
// - ブラウザ：以前このブラウザで識別子を確立した目印（IDENTITY_HINT_KEY）が無い（新しいブラウザ・消去後・ログアウト後）なら、
//   起動時に全部消して何も出さない。ログイン・ログアウト・アカウント削除（このタブ・別のタブ）でも消す（web-identity.ts）。
//   GET /api/account が返ったら、残したときのアカウントの目印（ハッシュだけ）と照らし、違えば（Cookie の期限切れ、別の端末での削除・
//   切り替え）すぐ消して、まだサーバーで確かめていない表示も画面から外す（subscribePersistentCacheWipe）。
// - アプリの WebView：アプリが渡す範囲の印（window.NoteFableNative.cacheScope()：IdentityGate が確定した Cookie の散列と、
//   アプリ側のキャッシュの名前空間。ログイン・ログアウト・アカウント削除や、アプリの GET /api/account がアカウント違いを見つけて
//   アプリ側を消したときに変わる）に結びつける。違う・空（未確定）なら消して使わない。cacheScope を持たない古いアプリでは使わない。
// - 取得を始める前に cacheToken() で世代を受け取り、書くときに照らす。取得中に識別子が変わったら、その応答は残さない。
// - このタブで消した後・別のタブで識別子が変わった後は、読み直すまでこのタブからは書かない（古い画面の状態を残さないため）。

import { IDENTITY_HINT_KEY } from "@/lib/early-workspace";
import { SESSION_MAX_AGE_SECONDS } from "@/lib/cookie-names";

export const PERSISTENT_CACHE_DB = "notefable-data-cache";
// アプリの WebView で、アプリが cacheScope() の値を替えたときに送ってくるイベント。
export const NATIVE_CACHE_SCOPE_EVENT = "notefable:cache-scope";
export const PERSISTENT_CACHE_SCOPE_KEY = "notefable:data-cache-scope:v1";

export const SESSIONS_CACHE_KEY = "list:sessions";
export const PROJECTS_CACHE_KEY = "list:projects";
export const PAGES_CACHE_KEY = "list:pages";
export const messagesCacheKey = (sessionId: string) => `messages:${sessionId}`;
export const pageCacheKey = (pageId: string) => `page:${pageId}`;

export const MAX_MESSAGE_ENTRIES = 24;
export const MAX_PAGE_ENTRIES = 12;
export const MAX_LIST_ENTRIES = 8;
export const MAX_PAGE_BYTES = 24 * 1024 * 1024;
export const MAX_MESSAGE_BYTES = 12 * 1024 * 1024;
export const MAX_LIST_BYTES = 4 * 1024 * 1024;
// 1 件でこれを超えるもの（大きなホワイトボードなど）は残さない。
export const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
// 最後のアカウント確認からログインセッションの有効期間が過ぎたら先読み表示しない。
export const SIGNED_IN_CACHE_MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000;

export type CacheKind = "list" | "messages" | "page";
export type CacheMeta = { key: string; scope: string; kind: CacheKind; bytes: number; usedAt: number; version?: number };
export type CacheBackend = {
  read(key: string): Promise<{ meta: CacheMeta; json: string } | undefined>;
  readMeta(key: string): Promise<CacheMeta | undefined>;
  write(meta: CacheMeta, json: string): Promise<void>;
  touch(meta: CacheMeta): Promise<void>;
  remove(keys: string[]): Promise<void>;
  allMeta(): Promise<CacheMeta[]>;
  clear(): Promise<void>;
};
export type CacheToken = { epoch: number };

type ScopeRecord = { id: string; account?: string; confirmedAt?: number; native?: string };
type Context = { kind: "browser" } | { kind: "native"; tag: string };
type NativeWindow = { NoteFableNative?: { postMessage?: unknown; cacheScope?: unknown } };

const LIMITS: Record<CacheKind, { entries: number; bytes: number }> = {
  list: { entries: MAX_LIST_ENTRIES, bytes: MAX_LIST_BYTES },
  messages: { entries: MAX_MESSAGE_ENTRIES, bytes: MAX_MESSAGE_BYTES },
  page: { entries: MAX_PAGE_ENTRIES, bytes: MAX_PAGE_BYTES },
};

let epoch = 0;
let disabled = false;
let initialized = false;
let adoptedScope: string | null = null;
// このページで GET /api/account が返したアカウント（範囲を後から作るときに書き込む）。
let verifiedAccount: { tag: string; at: number } | null = null;
let backendOverride: CacheBackend | null | undefined;
let backendPromise: Promise<CacheBackend | null> | null = null;
let chain: Promise<unknown> = Promise.resolve();
let now = () => Date.now();
type CacheWipeReason = "identity" | "account-mismatch";
const wipeListeners = new Set<(reason: CacheWipeReason) => void>();

function kindOf(key: string): CacheKind {
  if (key.startsWith("messages:")) return "messages";
  if (key.startsWith("page:")) return "page";
  return "list";
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function nativeHost(): NativeWindow["NoteFableNative"] | null {
  if (typeof window === "undefined") return null;
  const native = (window as unknown as NativeWindow).NoteFableNative;
  // @JavascriptInterface のメソッドも、iOS の注入スクリプトの関数も typeof で "function" になる。
  return native && typeof native.postMessage === "function" ? native : null;
}

// iOS はページを切り替えるたび同じ値でも通知する。前後とも確定済みで同じときだけ、
// メモリ上のデータをそのまま使える。ブリッジが無い・読み取り失敗・未確定なら捨てる。
export function subscribeNativeCacheScopeChange(listener: () => void) {
  const read = () => {
    try {
      const native = (window as unknown as NativeWindow).NoteFableNative;
      const value = typeof native?.cacheScope === "function" ? native.cacheScope() : "";
      return typeof value === "string" ? value : "";
    } catch {
      return "";
    }
  };
  let previous = read();
  const onScope = () => {
    const next = read();
    if (next && next === previous) return;
    previous = next;
    listener();
  };
  window.addEventListener(NATIVE_CACHE_SCOPE_EVENT, onScope);
  return () => window.removeEventListener(NATIVE_CACHE_SCOPE_EVENT, onScope);
}

// null：このページでは使わない（SSR・ストレージなし・古いアプリ）。"" のタグ：アプリが「識別子が未確定」と言った。
function context(): Context | null {
  if (typeof window === "undefined" || !storage()) return null;
  const native = nativeHost();
  if (!native) return { kind: "browser" };
  if (typeof native.cacheScope !== "function") return null;
  try {
    const value = (native.cacheScope as () => unknown)();
    return { kind: "native", tag: typeof value === "string" ? value : "" };
  } catch {
    return { kind: "native", tag: "" };
  }
}

function hasIdentityHint() {
  try {
    return storage()?.getItem(IDENTITY_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

function readScope(): ScopeRecord | null {
  try {
    const raw = storage()?.getItem(PERSISTENT_CACHE_SCOPE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ScopeRecord>;
    if (!parsed || typeof parsed.id !== "string" || !parsed.id) return null;
    return {
      id: parsed.id,
      ...(typeof parsed.account === "string" ? { account: parsed.account } : {}),
      ...(typeof parsed.confirmedAt === "number" ? { confirmedAt: parsed.confirmedAt } : {}),
      ...(typeof parsed.native === "string" ? { native: parsed.native } : {}),
    };
  } catch {
    return null;
  }
}

function writeScope(record: ScopeRecord | null) {
  try {
    const target = storage();
    if (!target) return;
    if (record) target.setItem(PERSISTENT_CACHE_SCOPE_KEY, JSON.stringify(record));
    else target.removeItem(PERSISTENT_CACHE_SCOPE_KEY);
  } catch {
    // 目印を置けなければ読み書きしない（下の currentScope が null を返す）。
  }
}

function randomId() {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    // 下の代わりを使う。
  }
  return `${now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

// 書いてよい識別子の状態か（ブラウザは目印あり、アプリは確定済みの指紋あり）。
function identityAllows(ctx: Context) {
  return ctx.kind === "native" ? ctx.tag !== "" : hasIdentityHint();
}

function init() {
  if (initialized) return;
  initialized = true;
  const ctx = context();
  if (!ctx) {
    disabled = true;
    return;
  }
  // アプリが範囲を替えたと知らせてきたら（NATIVE_CACHE_SCOPE_EVENT）、次の読み書きを待たずに確かめて、違えば消す。
  if (ctx.kind === "native") window.addEventListener(NATIVE_CACHE_SCOPE_EVENT, () => { currentScope(); });
  if (!identityAllows(ctx)) {
    // 新しいブラウザ・消去後・ログアウト後（ブラウザ）、識別子が未確定（アプリ）：古いものは全部消し、何も出さない。
    // このページで識別子が確立したら（目印が置かれたら）、新しい範囲で書き始める（currentScope）。
    clearShared();
    return;
  }
  const record = readScope();
  if (!record) return;
  const nativeTag = ctx.kind === "native" ? ctx.tag : undefined;
  const expired = record.account?.startsWith("user:") && (record.confirmedAt ?? 0) + SIGNED_IN_CACHE_MAX_AGE_MS <= now();
  if (record.native === nativeTag && !expired) {
    adoptedScope = record.id;
    return;
  }
  // アプリの指紋が違う・ログインの期限を過ぎたかもしれない：残っているものは使わず、次に書くときに新しい範囲で始める。
  clearShared();
}

function startScope(nativeTag: string | undefined) {
  const record: ScopeRecord = {
    id: randomId(),
    ...(nativeTag !== undefined ? { native: nativeTag } : {}),
    ...(verifiedAccount ? { account: verifiedAccount.tag, confirmedAt: verifiedAccount.at } : {}),
  };
  writeScope(record);
  adoptedScope = readScope()?.id === record.id ? record.id : null;
  // 前の範囲の項目が残っていれば裏で片付ける（読まれはしない）。
  const scope = adoptedScope;
  if (scope) void enqueue(async (backend) => {
    const stale = (await backend.allMeta()).filter((meta) => meta.scope !== scope).map((meta) => meta.key);
    if (stale.length) await backend.remove(stale);
  });
}

// いま読み書きしてよい範囲の ID。このタブで消した後、別のタブが範囲を替えた（消した）後、識別子が未確定のときは null。
function currentScope(): string | null {
  init();
  if (disabled) return null;
  const ctx = context();
  if (ctx?.kind === "native" && adoptedScope && readScope()?.native !== ctx.tag) {
    // 開いたままの WebView でアプリが範囲を替えた（ログイン・ログアウト・アカウント削除・アカウントの食い違いでアプリ側を消した）：
    // 残したものをすぐ消し、取得中の応答も書かせず、まだ確かめていない表示も外す。新しい範囲では読み書きを続ける。
    epoch += 1;
    clearShared();
    for (const listener of [...wipeListeners]) listener("identity");
  }
  if (!ctx || !identityAllows(ctx)) return null;
  const nativeTag = ctx.kind === "native" ? ctx.tag : undefined;
  let record = readScope();
  if (!adoptedScope) {
    // まだ範囲が無い：同じ識別子の別のタブが作ったものがあれば使い、無ければ作る。
    if (!record) {
      startScope(nativeTag);
      record = readScope();
    } else if (record.native === nativeTag) {
      adoptedScope = record.id;
    }
  }
  if (!adoptedScope || !record || record.id !== adoptedScope || record.native !== nativeTag) return null;
  return adoptedScope;
}

// いま確立している識別子に紐づく永続スコープ ID（未確立・切替後・ストレージ不可なら null）。
export function currentIdentityScope(): string | null {
  return currentScope();
}

function clearShared() {
  writeScope(null);
  adoptedScope = null;
  enqueue((backend) => backend.clear());
}

function openIndexedDb(): Promise<CacheBackend | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(PERSISTENT_CACHE_DB, 1);
    } catch {
      resolve(null);
      return;
    }
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
      if (!db.objectStoreNames.contains("values")) db.createObjectStore("values", { keyPath: "key" });
    };
    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
    request.onsuccess = () => {
      const db = request.result;
      // 別のタブが新しい版で開こうとしたら閉じて譲る。
      db.onversionchange = () => db.close();
      resolve(indexedDbBackend(db));
    };
  });
}

function done(transaction: IDBTransaction) {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function indexedDbBackend(db: IDBDatabase): CacheBackend {
  return {
    async read(key) {
      const transaction = db.transaction(["meta", "values"], "readonly");
      const [meta, value] = await Promise.all([
        result(transaction.objectStore("meta").get(key)) as Promise<CacheMeta | undefined>,
        result(transaction.objectStore("values").get(key)) as Promise<{ key: string; json: string } | undefined>,
      ]);
      return meta && value && typeof value.json === "string" ? { meta, json: value.json } : undefined;
    },
    async readMeta(key) {
      return (await result(db.transaction("meta", "readonly").objectStore("meta").get(key))) as CacheMeta | undefined;
    },
    async write(meta, json) {
      const transaction = db.transaction(["meta", "values"], "readwrite");
      transaction.objectStore("meta").put(meta);
      transaction.objectStore("values").put({ key: meta.key, json });
      await done(transaction);
    },
    async touch(meta) {
      // 読んだ後に同じ項目が書き換わった・消えた（別の書き込み・404）なら、使った時刻だけでも古い記録で戻さない。
      const transaction = db.transaction("meta", "readwrite");
      const store = transaction.objectStore("meta");
      const request = store.get(meta.key);
      request.onsuccess = () => {
        const current = request.result as CacheMeta | undefined;
        if (current && current.scope === meta.scope && current.version === meta.version && current.bytes === meta.bytes) {
          store.put({ ...current, usedAt: meta.usedAt });
        }
      };
      await done(transaction);
    },
    async remove(keys) {
      const transaction = db.transaction(["meta", "values"], "readwrite");
      for (const key of keys) {
        transaction.objectStore("meta").delete(key);
        transaction.objectStore("values").delete(key);
      }
      await done(transaction);
    },
    async allMeta() {
      return (await result(db.transaction("meta", "readonly").objectStore("meta").getAll())) as CacheMeta[];
    },
    async clear() {
      const transaction = db.transaction(["meta", "values"], "readwrite");
      transaction.objectStore("meta").clear();
      transaction.objectStore("values").clear();
      await done(transaction);
    },
  };
}

// IndexedDB を開けなかった（プライベートモード・ブロックなど）と分かったら、以後は待たずに何もしない。
let backendMissing = false;

function backend(): Promise<CacheBackend | null> {
  if (backendOverride !== undefined) return Promise.resolve(backendOverride);
  if (!backendPromise) {
    backendPromise = openIndexedDb().catch(() => null).then((opened) => {
      if (!opened) backendMissing = true;
      return opened;
    });
  }
  return backendPromise;
}

// 書き込み・削除は 1 本の列で順に行う（後から頼んだ書き込みが先の書き込みに負けない）。失敗は無視する（キャッシュは無くても動く）。
function enqueue<T>(task: (backend: CacheBackend) => Promise<T>): Promise<T | undefined> {
  const run = chain.then(async () => {
    const target = await backend();
    if (!target) return undefined;
    try {
      return await task(target);
    } catch {
      return undefined;
    }
  });
  chain = run.catch(() => undefined);
  return run;
}

// 取得を始める前に受け取り、書くときに渡す。取得中に識別子が変わっていたら、その応答は書かない。
export function cacheToken(): CacheToken {
  init();
  return { epoch };
}

// 起動時に表示してよい（このタブで書けると判断した）状態か。
export function persistentCacheReadable() {
  if (backendMissing || backendOverride === null || (backendOverride === undefined && typeof indexedDB === "undefined")) return false;
  return currentScope() !== null;
}

// 読み出しは書き込みの列に並ばない（大きな書き込みが溜まっていても開くのを待たせない）。消した後の古い項目は範囲の ID で弾く。
export async function readCached<T>(key: string): Promise<T | null> {
  const scope = currentScope();
  if (!scope) return null;
  const startedEpoch = epoch;
  const target = await backend();
  if (!target) return null;
  let entry: { meta: CacheMeta; json: string } | undefined;
  try {
    entry = await target.read(key);
  } catch {
    return null;
  }
  if (!entry || startedEpoch !== epoch || currentScope() !== scope) return null;
  if (entry.meta.scope !== scope) {
    void enqueue((target) => target.remove([key]));
    return null;
  }
  let value: T;
  try {
    value = JSON.parse(entry.json) as T;
  } catch {
    // 壊れた項目は消す（次の取得で書き直される）。
    void enqueue((target) => target.remove([key]));
    return null;
  }
  void enqueue((target) => target.touch({ ...entry.meta, usedAt: now() }));
  return value;
}

// 端末から読んだ行の最低限の形（id のある物）。古い版のアプリが書いた・壊れた形の項目で画面を落とさない。
export function isCachedRow(value: unknown): value is { id: string } {
  return typeof value === "object" && value !== null && typeof (value as { id?: unknown }).id === "string";
}

export type WriteOptions = { version?: number };

// サーバーの応答（またはサーバーが保存を認めた内容）を残す。token は取得を始める前の cacheToken()。
export function writeCached(key: string, value: unknown, token: CacheToken, options: WriteOptions = {}): Promise<boolean> {
  if (token.epoch !== epoch) return Promise.resolve(false);
  const scope = currentScope();
  if (!scope) return Promise.resolve(false);
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return Promise.resolve(false);
  }
  if (typeof json !== "string") return Promise.resolve(false);
  const kind = kindOf(key);
  if (json.length > Math.min(MAX_ENTRY_BYTES, LIMITS[kind].bytes)) {
    void enqueue((target) => target.remove([key]));
    return Promise.resolve(false);
  }
  return enqueue(async (target) => {
    // 列で待つ間に識別子が変わった・別のタブが範囲を替えたら書かない。
    if (token.epoch !== epoch || currentScope() !== scope) return false;
    if (options.version !== undefined) {
      const existing = await target.readMeta(key);
      // ページは新しい版を古い版で戻さない（別のタブの遅れた書き込みなど）。
      if (existing && existing.scope === scope && existing.version !== undefined && existing.version > options.version) return false;
    }
    const meta: CacheMeta = { key, scope, kind, bytes: json.length, usedAt: now(), ...(options.version !== undefined ? { version: options.version } : {}) };
    await target.write(meta, json);
    await evict(target, kind, key, scope);
    return true;
  }).then((written) => written === true);
}

// 件数・大きさの上限を超えたら、最近使っていないものから消す（書いたばかりのものは残す）。
async function evict(target: CacheBackend, kind: CacheKind, keep: string, scope: string) {
  const all = await target.allMeta();
  const stale = all.filter((meta) => meta.scope !== scope).map((meta) => meta.key);
  const same = all.filter((meta) => meta.scope === scope && meta.kind === kind).sort((a, b) => a.usedAt - b.usedAt);
  const limit = LIMITS[kind];
  let count = same.length;
  let bytes = same.reduce((sum, meta) => sum + meta.bytes, 0);
  const removed: string[] = [];
  for (const meta of same) {
    if (count <= limit.entries && bytes <= limit.bytes) break;
    if (meta.key === keep) continue;
    removed.push(meta.key);
    count -= 1;
    bytes -= meta.bytes;
  }
  if (stale.length || removed.length) await target.remove([...stale, ...removed]);
}

// 消えた会話・ページ（404・ゴミ箱・削除）を外す。
export function evictCached(key: string) {
  return enqueue((target) => target.remove([key])).then(() => undefined);
}

// 別の場所（離脱保存・別のタブ）で version まで保存されたページ：端末に残した本文がそれより古いときだけ外す
// （このタブや別のタブがすでに書いた同じ版・新しい版は残す。オフラインで開き直すときに使う）。
export function evictCachedBelow(key: string, version: number) {
  return enqueue(async (target) => {
    const existing = await target.readMeta(key);
    if (!existing) return;
    if (existing.version !== undefined && existing.version >= version) return;
    await target.remove([key]);
  }).then(() => undefined);
}

// 一覧に無くなった会話の発言を外す（別の端末で消された会話を残さない）。
export function pruneCachedMessages(keepSessionIds: Iterable<string>, token: CacheToken) {
  const keep = new Set([...keepSessionIds].map(messagesCacheKey));
  return enqueue(async (target) => {
    if (token.epoch !== epoch || !currentScope()) return;
    const stale = (await target.allMeta()).filter((meta) => meta.kind === "messages" && !keep.has(meta.key)).map((meta) => meta.key);
    if (stale.length) await target.remove(stale);
  }).then(() => undefined);
}

// Redirect preparation can fail before this tab navigates. Stop disk reads and
// writes immediately, but leave live editors bound to the still-current owner.
export function prepareCacheForAuthRedirect() {
  init();
  disabled = true;
  clearShared();
}

// 識別子が変わった（このタブでログイン・ログアウト・削除、アカウントの食い違い）：
// 世代を進め（取得中の応答を書かせない）、このタブからはもう書かず、目印と IndexedDB を消す。
// shared: false は別のタブからの知らせ（消すのは知らせたタブが済ませている）で、このタブの書き込みと表示だけを止める。
export function wipePersistentCache({ shared = true, reason = "identity" }: { shared?: boolean; reason?: CacheWipeReason } = {}) {
  init();
  epoch += 1;
  disabled = true;
  if (shared) clearShared();
  else adoptedScope = null;
  for (const listener of [...wipeListeners]) listener(reason);
}

// GET /api/account の結果（accountCacheTag）。残したときのアカウントと違えば消して true を返す。
export function verifyPersistentCacheAccount(tag: string): boolean {
  init();
  verifiedAccount = { tag, at: now() };
  const scope = currentScope();
  const record = readScope();
  if (!scope || !record || record.id !== scope) return false;
  if (record.account !== undefined && record.account !== tag) {
    wipePersistentCache({ reason: "account-mismatch" });
    return true;
  }
  writeScope({ ...record, account: tag, confirmedAt: now() });
  return false;
}

// まだサーバーで確かめていない表示を画面から外すための知らせ。
export function subscribePersistentCacheWipe(listener: (reason: CacheWipeReason) => void) {
  wipeListeners.add(listener);
  return () => {
    wipeListeners.delete(listener);
  };
}

// アカウントの目印。メールなどそのものは残さず、64 ビット FNV-1a の散列にする。
export function accountCacheTag(identityKey: string) {
  if (identityKey === "guest") return "guest";
  let hash = BigInt("0xcbf29ce484222325");
  const prime = BigInt("0x100000001b3");
  const mask = BigInt("0xffffffffffffffff");
  for (const byte of new TextEncoder().encode(identityKey)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return `user:${hash.toString(16).padStart(16, "0")}`;
}

// ---- 会話の発言：手元だけの仮のもの・生成中のものが混じっていたら残さない ----

const LOCAL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type CachedMessageLike = {
  id: string;
  renderKey?: string;
  usageLimit?: unknown;
  storageLimit?: unknown;
  isGeneratingImage?: unknown;
  failed?: unknown;
  generatedImages?: { id: string; dataUrl: string }[];
  attachments?: { id: string; dataUrl?: string; previewUrl?: string }[];
};

function localUrl(value: string | undefined) {
  return typeof value === "string" && (value.startsWith("blob:") || value.startsWith("data:"));
}

// 残してよい形にした発言（表示専用の renderKey は外す）。残せないものが 1 つでもあれば null。
export function persistableMessages<T extends CachedMessageLike>(messages: readonly T[]): T[] | null {
  const out: T[] = [];
  for (const message of messages) {
    if (!message || typeof message.id !== "string" || LOCAL_ID.test(message.id)) return null;
    if (message.usageLimit || message.storageLimit || message.isGeneratingImage || message.failed) return null;
    if (message.generatedImages?.some((image) => LOCAL_ID.test(image.id) || localUrl(image.dataUrl))) return null;
    if (message.attachments?.some((file) => LOCAL_ID.test(file.id) || file.previewUrl || localUrl(file.dataUrl))) return null;
    const { renderKey: _renderKey, ...rest } = message;
    void _renderKey;
    out.push(rest as T);
  }
  return out;
}

// ---- テスト用 ----

export function resetPersistentCacheForTests(options: { backend?: CacheBackend | null; now?: () => number } = {}) {
  epoch = 0;
  disabled = false;
  initialized = false;
  adoptedScope = null;
  verifiedAccount = null;
  backendOverride = options.backend;
  backendPromise = null;
  backendMissing = false;
  chain = Promise.resolve();
  now = options.now ?? (() => Date.now());
  wipeListeners.clear();
}

export function flushPersistentCacheForTests() {
  return chain.then(() => undefined);
}

export function memoryCacheBackend(): CacheBackend & { entries: Map<string, { meta: CacheMeta; json: string }> } {
  const entries = new Map<string, { meta: CacheMeta; json: string }>();
  return {
    entries,
    async read(key) { const entry = entries.get(key); return entry ? { meta: { ...entry.meta }, json: entry.json } : undefined; },
    async readMeta(key) { const entry = entries.get(key); return entry ? { ...entry.meta } : undefined; },
    async write(meta, json) { entries.set(meta.key, { meta: { ...meta }, json }); },
    async touch(meta) {
      const entry = entries.get(meta.key);
      if (entry && entry.meta.scope === meta.scope && entry.meta.version === meta.version && entry.meta.bytes === meta.bytes) {
        entry.meta = { ...entry.meta, usedAt: meta.usedAt };
      }
    },
    async remove(keys) { for (const key of keys) entries.delete(key); },
    async allMeta() { return [...entries.values()].map((entry) => ({ ...entry.meta })); },
    async clear() { entries.clear(); },
  };
}
