// Web クライアントで「このページ読み込み内で API 応答が 1 回以上成功して識別子が確立したか（メモリ内のみ）」と、
// 別タブでのログイン・ログアウト・アカウント削除の通知を扱う。
// 新規の空き時間ページ一覧先読みだけをこのフラグで制御し、既存の初回リクエストには影響させない。

export const IDENTITY_CHANGE_STORAGE_KEY = "notefable:identity-change:v1";
export const AUTH_REDIRECT_PENDING_KEY = "notefable:auth-redirect:v1";

let established = false;
let identityRevision = 0;
let changeCounter = 0;
const readyListeners = new Set<() => void>();
const crossTabListeners = new Set<() => void>();
let storageBound = false;

function emitReady() {
  for (const listener of readyListeners) listener();
}

function onStorageEvent(event: StorageEvent) {
  if (event.key !== IDENTITY_CHANGE_STORAGE_KEY) return;
  // 別タブで認証状態が変わったため、確立済みフラグを同期的に下げて世代を進める
  // （変更前に開始していた応答が後から確立済みへ書き戻さないようにする）。
  identityRevision += 1;
  const wasReady = established;
  established = false;
  if (wasReady) emitReady();
  for (const listener of crossTabListeners) listener();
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
    crossTabListeners.size > 0 ||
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
  return established;
}

export function markIdentityEstablished(expectedRevision?: number) {
  if (expectedRevision !== undefined && expectedRevision !== identityRevision) return;
  if (established) return;
  established = true;
  emitReady();
}

// 別タブへ「ログイン・ログアウト・アカウント削除が起きた」と通知する。
// 同一タブは直後にリロード／遷移してメモリが破棄されるため、別タブ（storage イベント）だけに届ける。
export function notifyOtherTabsIdentityChanged() {
  if (typeof localStorage === "undefined") return;
  try {
    changeCounter += 1;
    localStorage.setItem(IDENTITY_CHANGE_STORAGE_KEY, `${Date.now()}:${changeCounter}`);
  } catch {
    // ストレージ不可の環境でも同一タブのリロード自体は妨げない。
  }
}

// Google / Apple の外部リダイレクト認証を開始する前に印を付け、復帰後に別タブの未使用先読み一覧を破棄させる。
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

export function subscribeCrossTabIdentityChange(listener: () => void): () => void {
  crossTabListeners.add(listener);
  ensureStorageSubscription();
  return () => {
    crossTabListeners.delete(listener);
    maybeReleaseStorageSubscription();
  };
}

export function resetWebIdentityForTests() {
  established = false;
  identityRevision = 0;
  changeCounter = 0;
  readyListeners.clear();
  crossTabListeners.clear();
  if (storageBound && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    window.removeEventListener("storage", onStorageEvent);
  }
  storageBound = false;
}
