// Web クライアントで「このページ読み込み内で端末またはアカウントの識別子が確立したか（メモリ内のみ）」と、
// ログイン・ログアウト・アカウント切替（他タブ含む）によるキャッシュ破棄を共有する。
//
// クライアント側 Cookie は持たない（サーバー側の notefable_device / セッション失効・ローテーションとずれないようにするため）。
// 新規・再訪を問わず、このページ読み込みで最初の API 応答（例: GET /api/sessions、GET /api/pages、ログイン済み GET /api/account）が
// 成功してから初めて空き時間の先読み・ウォームアップを実行する。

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
let identityRevision = 0;
let changeCounter = 0;
const readyListeners = new Set<() => void>();
const changeListeners = new Set<(detail: IdentityChangeDetail) => void>();
let storageBound = false;

function emitReady() {
  for (const listener of readyListeners) listener();
}

function emitIdentityChange(detail: IdentityChangeDetail) {
  for (const listener of changeListeners) listener(detail);
}

function onStorageEvent(event: StorageEvent) {
  if (event.key !== IDENTITY_CHANGE_STORAGE_KEY) return;
  // 他タブでログイン・ログアウト・アカウント切替が起きたため、確立済みフラグを同期的に下げて世代を進める
  // （変更前に開始していた応答が後から確立済みへ書き戻さないようにする）。
  identityRevision += 1;
  const wasReady = establishedInMemory;
  establishedInMemory = false;
  if (wasReady) emitReady();
  emitIdentityChange({ reloading: false });
}

function ensureStorageSubscription() {
  if (storageBound || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
  window.addEventListener("storage", onStorageEvent);
  storageBound = true;
}

function maybeReleaseStorageSubscription() {
  if (
    !storageBound ||
    readyListeners.size > 0 ||
    changeListeners.size > 0 ||
    typeof window === "undefined" ||
    typeof window.removeEventListener !== "function"
  ) {
    return;
  }
  window.removeEventListener("storage", onStorageEvent);
  storageBound = false;
}

export function getIdentityRevision(): number {
  return identityRevision;
}

export function hasEstablishedIdentity(): boolean {
  return establishedInMemory;
}

export function markIdentityEstablished(expectedRevision?: number) {
  if (expectedRevision !== undefined && expectedRevision !== identityRevision) return;
  if (establishedInMemory) return;
  establishedInMemory = true;
  emitReady();
}

export function clearIdentityEstablished() {
  identityRevision += 1;
  const wasReady = establishedInMemory;
  establishedInMemory = false;
  if (wasReady) emitReady();
}

// 同一タブおよび他タブへ「アカウント状態が変わった（先読み・メモリキャッシュを破棄すべき）」と通知する。
// reloading: true のときは現在のタブが直後にリロード/遷移するため、自タブの保存キュー・未保存警告は触らず他タブへだけリセットを伝える。
// crossTabOnly: true のときは OAuth 復帰直後など自タブがすでに最新状態のケースで、他タブのキャッシュだけ破棄させる。
export function notifyIdentityChanged({ reloading = false, crossTabOnly = false }: { reloading?: boolean; crossTabOnly?: boolean } = {}) {
  if (!crossTabOnly) emitIdentityChange({ reloading });
  if (typeof localStorage === "undefined") return;
  try {
    changeCounter += 1;
    localStorage.setItem(IDENTITY_CHANGE_STORAGE_KEY, `${Date.now()}:${changeCounter}`);
  } catch {
    // ストレージ不可の環境でも同一タブ内の通知は完了している。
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
  ensureStorageSubscription();
  return () => {
    readyListeners.delete(listener);
    maybeReleaseStorageSubscription();
  };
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
  identityRevision = 0;
  changeCounter = 0;
  readyListeners.clear();
  changeListeners.clear();
  if (storageBound && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    window.removeEventListener("storage", onStorageEvent);
  }
  storageBound = false;
}
