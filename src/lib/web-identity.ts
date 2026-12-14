// Web クライアントで「このページ読み込み内で API 応答が 1 回以上成功して識別子が確立したか（メモリ内のみ）」と、
// 別タブでのログイン・ログアウト・アカウント削除の通知を扱う。
// 新規の空き時間ページ一覧先読みだけをこのフラグで制御し、既存の初回リクエストには影響させない。
//
// もう 1 つ、識別子を発行しうる起動時の要求（セッション・プロジェクト・ページ一覧・最近のページ）を identityFetch で通す閂を持つ
// （Android / iOS の IdentityGate と同じ考え）。識別子が確立するまでは 1 本だけを先に送り、残りはその応答（Set-Cookie 適用済み）を
// 待ってから送る。最初の 1 本は /app の HTML が先に始めた GET /api/sessions（early-workspace.ts）。以前このブラウザで
// 識別子を確立した目印（IDENTITY_HINT_KEY）があれば最初から並行に送る。ログイン・ログアウト・削除（この・別のタブ）で閂を閉じ直し、目印も消す。

import { discardEarlyWorkspace, earlyIdentityRequest, IDENTITY_HINT_KEY, takeEarlyWorkspaceResponse } from "@/lib/early-workspace";
import { wipePersistentCache } from "@/lib/persistent-cache";

export const IDENTITY_CHANGE_STORAGE_KEY = "notefable:identity-change:v1";
export const AUTH_REDIRECT_PENDING_KEY = "notefable:auth-redirect:v1";

let established = false;
let identityRevision = 0;
let changeCounter = 0;
const readyListeners = new Set<() => void>();
const crossTabListeners = new Set<() => void>();
const localChangeListeners = new Set<() => void>();
let storageBound = false;

// 起動時の要求の閂（identityFetch）。gateEpoch は閉じ直すたびに進め、閉じる前に出た 1 本の応答で開かないようにする。
let gateStarted = false;
let gateSettled = false;
let gateEpoch = 0;
let gateRunning: Promise<void> | null = null;

function readIdentityHint() {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(IDENTITY_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

function writeIdentityHint(on: boolean) {
  if (typeof localStorage === "undefined") return;
  try {
    if (on) localStorage.setItem(IDENTITY_HINT_KEY, "1");
    else localStorage.removeItem(IDENTITY_HINT_KEY);
  } catch {
    // ストレージが使えなければ、毎回 1 本目を待つだけ（安全側）。
  }
}

// 1 本だけ先に送った要求を閂に登録する。成功した応答が届けば識別子は確立済み（Set-Cookie も適用済み）なので開き、
// 次回の読み込み用に目印を残す。通信エラーや失敗の応答（利用者の行を作る前に DB が落ちた 5xx など、Cookie が
// 発行されていないかもしれない）では開かない：待っていた要求のうち 1 本が、また 1 本だけで行く。
function trackAlone(response: Promise<Response | null>) {
  const epoch = gateEpoch;
  const done: Promise<void> = response
    .then((result) => {
      if (!result?.ok || epoch !== gateEpoch) return;
      gateSettled = true;
      writeIdentityHint(true);
    }, () => undefined)
    .finally(() => {
      if (gateRunning === done) gateRunning = null;
    });
  gateRunning = done;
}

function startGate() {
  if (gateStarted) return;
  gateStarted = true;
  if (readIdentityHint()) gateSettled = true;
  const early = earlyIdentityRequest();
  if (early) trackAlone(early);
}

// 識別子が変わった（ログイン・ログアウト・削除）：次の起動時の要求はまた 1 本だけで行き、次回の読み込みも目印なしで始める。
function closeGate() {
  gateEpoch += 1;
  gateSettled = false;
  writeIdentityHint(false);
  discardEarlyWorkspace();
}

function abortError(signal: AbortSignal) {
  return signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
}

// 識別子を発行しうる要求に使う fetch。GET なら HTML が先に始めた同じ URL の応答を 1 回だけ返す（GET 以外は先取りを見ない）。
// 識別子の確立前は、GET でも POST でも 1 本ずつ送る（上の説明。チャットの送信や会話の作成も識別子を発行しうる）。
// 確立後・1 本目は fetch の Promise をそのまま返す（待ち合わせのための余計な非同期の段を挟まない）。
export function identityFetch(url: string, init: RequestInit = {}): Promise<Response> {
  startGate();
  if ((init.method ?? "GET").toUpperCase() === "GET") {
    const early = takeEarlyWorkspaceResponse(url);
    if (early) {
      return early.then((response) => {
        if (!response) return gatedFetch(url, init);
        if (init.signal?.aborted) throw abortError(init.signal);
        return response;
      });
    }
  }
  return gatedFetch(url, init);
}

function gatedFetch(url: string, init: RequestInit): Promise<Response> {
  if (gateSettled) return fetch(url, init);
  // 1 本目の応答を待ってから判断し直す（1 本目が通信エラーなら、待っていたうちの 1 本が次の 1 本目になる）。
  if (gateRunning) return gateRunning.then(() => gatedFetch(url, init));
  const request = fetch(url, init);
  trackAlone(request.then((response) => response, () => null));
  return request;
}

export function isIdentityGateSettled() {
  return gateSettled;
}

function emitReady() {
  for (const listener of readyListeners) listener();
}

function onStorageEvent(event: StorageEvent) {
  if (event.key !== IDENTITY_CHANGE_STORAGE_KEY) return;
  // 別タブで認証状態が変わったため、確立済みフラグを同期的に下げて世代を進める
  // （変更前に開始していた応答が後から確立済みへ書き戻さないようにする）。
  identityRevision += 1;
  closeGate();
  // 残しておいた一覧・会話・ページ（persistent-cache.ts）は知らせたタブが消している。このタブは書くのをやめ、まだ確かめていない表示を外す。
  wipePersistentCache({ shared: false });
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
// thisTabIsCurrent: このタブはもう新しい識別子で読み込み済み（Google / Apple のリダイレクト認証から戻った直後）。
// このタブの閂と先取りした応答はそのまま使い、別タブにだけ知らせる。
export function notifyOtherTabsIdentityChanged(options: { thisTabIsCurrent?: boolean } = {}) {
  // ふつうは、このタブも次に識別子を発行しうる要求を 1 本だけで送る（目印も消すので、次の読み込みも 1 本目を待つ）。
  // 残しておいた一覧・会話・ページ（persistent-cache.ts）も消す。
  if (!options.thisTabIsCurrent) {
    closeGate();
    for (const listener of localChangeListeners) listener();
    wipePersistentCache();
  }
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
  // 戻ってきたときは別の識別子：残しておいた一覧・会話・ページ（persistent-cache.ts）を出る前に消す。
  wipePersistentCache();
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

// Sensitive work such as microphone capture must also stop before this tab reloads.
export function subscribeIdentityChange(listener: () => void): () => void {
  localChangeListeners.add(listener);
  const unsubscribe = subscribeCrossTabIdentityChange(listener);
  return () => {
    localChangeListeners.delete(listener);
    unsubscribe();
  };
}

export function resetWebIdentityForTests() {
  established = false;
  identityRevision = 0;
  changeCounter = 0;
  gateStarted = false;
  gateSettled = false;
  gateEpoch = 0;
  gateRunning = null;
  readyListeners.clear();
  crossTabListeners.clear();
  localChangeListeners.clear();
  if (storageBound && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
    window.removeEventListener("storage", onStorageEvent);
  }
  storageBound = false;
}
