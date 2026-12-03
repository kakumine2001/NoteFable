// Web クライアントで「端末またはアカウントの識別子がすでに確立しているか」と、
// ログイン・ログアウト・アカウント切替（他タブ含む）によるキャッシュ破棄を共有する。
//
// 新規の匿名訪問者では、最初の 1 リクエスト（例: GET /api/sessions または GET /api/pages）が完了して
// HttpOnly の notefable_device Cookie が発行される前に並列・先読みリクエストを出さない。
// 発行確認後にホスト限定・識別子なしの小さな目印 Cookie（notefable_id_ready=1）を立てることで、
// Cookie 消去時は notefable_device と一緒に消え、ログアウト・アカウント削除時は明示的に消去される。

export const IDENTITY_READY_COOKIE = "notefable_id_ready";
// notefable_device（365 日）より短い有効期限にして、匿名 Cookie 失効後に目印だけ残らないようにする。
const IDENTITY_READY_MAX_AGE = 60 * 60 * 24 * 180;
export const IDENTITY_CHANGE_STORAGE_KEY = "notefable:identity-change:v1";
export const AUTH_REDIRECT_PENDING_KEY = "notefable:auth-redirect:v1";

type AccountLike = {
  user: {
    appleProfile?: true;
    email: string | null;
    googleName: string | null;
  } | null;
} | null;

export type IdentityChangeDetail = {
  reloading: boolean;
};

let establishedInMemory = false;
let changeCounter = 0;
const readyListeners = new Set<() => void>();
const changeListeners = new Set<(detail: IdentityChangeDetail) => void>();
let storageBound = false;

function hasReadyCookie(): boolean {
  if (typeof document === "undefined") return false;
  try {
    const raw = document.cookie;
    if (typeof raw !== "string" || !raw) return false;
    return raw.split("; ").some((part) => part === `${IDENTITY_READY_COOKIE}=1`);
  } catch {
    return false;
  }
}

function writeReadyCookie(ready: boolean) {
  if (typeof document === "undefined" || typeof window === "undefined") return;
  try {
    const secure = window.location?.protocol === "https:" ? "; Secure" : "";
    const base = `Path=/; SameSite=Lax${secure}`;
    document.cookie = ready
      ? `${IDENTITY_READY_COOKIE}=1; ${base}; Max-Age=${IDENTITY_READY_MAX_AGE}`
      : `${IDENTITY_READY_COOKIE}=; ${base}; Max-Age=0`;
  } catch {
    // Cookie を書き込めない環境ではメモリ上のフラグだけで動作を続ける。
  }
}

function emitReady() {
  for (const listener of readyListeners) listener();
}

function emitIdentityChange(detail: IdentityChangeDetail) {
  for (const listener of changeListeners) listener(detail);
}

function onStorageEvent(event: StorageEvent) {
  if (event.key !== IDENTITY_CHANGE_STORAGE_KEY) return;
  // 他タブでログアウトやアカウント切替が起きた可能性があるため、確立済みメモリフラグを下げてキャッシュを破棄させる。
  establishedInMemory = false;
  emitReady();
  emitIdentityChange({ reloading: false });
}

function ensureStorageSubscription() {
  if (storageBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("storage", onStorageEvent);
  storageBound = true;
}

function maybeReleaseStorageSubscription() {
  if (!storageBound || changeListeners.size > 0 || typeof window === "undefined" || typeof window.removeEventListener !== "function") return;
  window.removeEventListener("storage", onStorageEvent);
  storageBound = false;
}

export function hasEstablishedIdentity(): boolean {
  return establishedInMemory || hasReadyCookie();
}

export function markIdentityEstablished() {
  const wasReady = establishedInMemory;
  establishedInMemory = true;
  writeReadyCookie(true);
  if (!wasReady) emitReady();
}

export function clearIdentityEstablished() {
  const wasReady = establishedInMemory || hasReadyCookie();
  establishedInMemory = false;
  writeReadyCookie(false);
  if (wasReady) emitReady();
}

// 同一タブおよび他タブへ「アカウント状態が変わった（先読み・メモリキャッシュを即座に捨てるべき）」と通知する。
// reloading: true のときは現在のタブが直後にリロード/遷移するためキャッシュ破棄のみ行い再取得させない（他タブには通常どおり通知する）。
// crossTabOnly: true のときは OAuth 復帰直後など自タブがすでに最新状態のケースで、他タブのキャッシュだけ破棄させる。
export function notifyIdentityChanged({ reloading = false, crossTabOnly = false }: { reloading?: boolean; crossTabOnly?: boolean } = {}) {
  if (!crossTabOnly) emitIdentityChange({ reloading });
  if (typeof localStorage === "undefined") return;
  try {
    changeCounter += 1;
    localStorage.setItem(IDENTITY_CHANGE_STORAGE_KEY, `${Date.now()}:${changeCounter}`);
  } catch {
    // ストレージ不可の環境でも同一タブ内の破棄は完了している。
  }
}

// Google / Apple の外部リダイレクト認証を開始する前に印を付け、復帰後に他タブのキャッシュも破棄させる。
export function markAuthRedirectPending() {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(AUTH_REDIRECT_PENDING_KEY, "1");
  } catch {
    // sessionStorage が使えなくても認証自体は妨げない。
  }
}

export function consumeAuthRedirectPending(): boolean {
  if (typeof sessionStorage === "undefined") return false;
  try {
    const pending = sessionStorage.getItem(AUTH_REDIRECT_PENDING_KEY) === "1";
    if (pending) sessionStorage.removeItem(AUTH_REDIRECT_PENDING_KEY);
    return pending;
  } catch {
    return false;
  }
}

export function subscribeIdentityReady(listener: () => void): () => void {
  readyListeners.add(listener);
  return () => { readyListeners.delete(listener); };
}

export function subscribeIdentityChange(listener: (detail: IdentityChangeDetail) => void): () => void {
  changeListeners.add(listener);
  ensureStorageSubscription();
  return () => {
    changeListeners.delete(listener);
    maybeReleaseStorageSubscription();
  };
}

// アカウントのプロフィール編集（displayName / icon / locale）では変わらない、所有者区別のためのキー。
// account が未取得（null）の間は null を返し、初回取得完了で不要なキャッシュ破棄を起こさない。
export function accountIdentityKey(account: AccountLike): string | null {
  if (!account) return null;
  if (!account.user) return "anonymous";
  const provider = account.user.appleProfile ? "apple" : "account";
  return `user:${provider}:${account.user.email ?? account.user.googleName ?? ""}`;
}

export function resetWebIdentityForTests() {
  establishedInMemory = false;
  changeCounter = 0;
  readyListeners.clear();
  changeListeners.clear();
  if (storageBound && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    window.removeEventListener("storage", onStorageEvent);
  }
  storageBound = false;
}
