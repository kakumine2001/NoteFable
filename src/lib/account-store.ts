import { useEffect, useSyncExternalStore } from "react";
import { registerAccountLocaleDelegate, resetDirectLocaleChain, saveLocaleIfSignedIn, takeDirectLocaleChain } from "@/lib/account-locale-save";
import { accountIdentityKey, resetDialogCaches, syncDialogCacheIdentity } from "@/lib/dialog-cache";
import { applyProfileEdit, profileEditChanges, type AccountUser, type ProfileEdit } from "@/lib/user-profile";
import { msg } from "@/lib/i18n/translate";
import { accountCacheTag, verifyPersistentCacheAccount } from "@/lib/persistent-cache";
import { consumeAuthRedirectPending, getIdentityRevision, isIdentityCurrent, markIdentityEstablished, notifyOtherTabsIdentityChanged, subscribeCrossTabIdentityChange } from "@/lib/web-identity";

export { saveLocaleIfSignedIn };

export type Account = {
  configured: boolean;
  // それぞれのログイン方法が使えるか。古いサーバーの返事には無いので、無いときは Google だけとみなす。
  google?: boolean;
  email?: boolean;
  appleWeb?: boolean;
  user: AccountUser | null;
  // 本人確認用の不透明なキー。古いサーバーや本人の行を確定できないときは返らない。
  userId?: string;
  googleClientId?: string | null;
  // 有料プランの申し込みが使えるか（サーバーで Stripe が設定済み）。古いサーバーの返事には無い。
  billing?: boolean;
  // 無料の試用を出せる日数（初めての申し込みだけ。出せなければ 0）。古いサーバーの返事には無い。
  trialDays?: number;
};

// generation: 別タブでのログイン・ログアウト・アカウント削除・切り替えのたびに進む（このタブが見ている利用者の世代）。
// 世代が変わったら、開いていた設定の窓などの前の利用者の画面は閉じる。
type Snapshot = { account: Account | null; saveError: string; generation: number };

// ログイン中の利用者の情報を、ページ全体で 1 か所に持つ。デスクトップ用とスマホのドロワー用に別々のサイドバーが
// 同時に作られても、同じ状態を見て（取得も 1 回だけ）、片方で変えた名前や写真がもう片方に反映されないことがないようにする。
let confirmed: Account | null = null;
// サーバーにまだ確定していない編集。画面には「確定済みの状態 + これらの編集」を見せる。
let pending: ProfileEdit[] = [];
let saveError = "";
// 読み込み中か、この世代の情報を読み終えた（どちらでもないときだけ読みに行く）。
let loadStarted = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
// 利用者の世代。別タブで識別子が変わると進め、それより前に始めた読み込み・保存の返事は捨てる（前の利用者の名前や写真を書き戻さない）。
let generation = 0;
let unsubscribeIdentity: (() => void) | null = null;
let unsubscribeRecovery: (() => void) | null = null;
// 保存はこの鎖で 1 件ずつ順番に送る。送った順に確定するので、古い返事が新しい編集を巻き戻さない。
let chain: Promise<void> = takeDirectLocaleChain();
const listeners = new Set<() => void>();
const serverSnapshot: Snapshot = { account: null, saveError: "", generation: 0 };
let snapshot: Snapshot = serverSnapshot;

function view(): Account | null {
  if (!confirmed?.user) return confirmed;
  return { ...confirmed, user: pending.reduce(applyProfileEdit, confirmed.user) };
}

function publish() {
  snapshot = { account: view(), saveError, generation };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const LOAD_RETRY_MS = [2000, 6000, 15000];

// 別タブでログイン・ログアウト・アカウント削除・アカウントの切り替えがあった（web-identity.ts の storage の知らせ）。
// このタブはページを読み直さないので、サイドバーの名前・写真・設定の入口が前の利用者のままにならないよう、
// 前の利用者の情報と送信待ちの編集をすぐ外し（読み込み中と同じ表示。ログインボタンは出さない）、GET /api/account を 1 回読み直す。
// 前の世代で始めた読み込み・保存の返事は捨てる。知らせは利用者の操作のたびに 1 回だけで、定期的には読まない。
function onCrossTabIdentityChange() {
  generation += 1;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  loadStarted = false;
  confirmed = null;
  // 前の利用者の送信待ちの編集は、新しい利用者へは送らない（sendPatch / sendPhoto が世代を見て送らずに捨てる）。
  pending = [];
  saveError = "";
  publish();
  loadAccount();
}

// 読み込みに失敗したまま（試し直しも尽きた）なら、タブへ戻ったときやネットワークが戻ったときに 1 回だけ読み直す。
function recoverIfFailed() {
  if (loadStarted || retryTimer || confirmed) return;
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
  loadAccount();
}

function watchIdentity() {
  if (typeof window === "undefined") return;
  unsubscribeIdentity ??= subscribeCrossTabIdentityChange(onCrossTabIdentityChange);
  if (unsubscribeRecovery || typeof window.addEventListener !== "function") return;
  window.addEventListener("online", recoverIfFailed);
  window.addEventListener("focus", recoverIfFailed);
  document.addEventListener("visibilitychange", recoverIfFailed);
  unsubscribeRecovery = () => {
    window.removeEventListener("online", recoverIfFailed);
    window.removeEventListener("focus", recoverIfFailed);
    document.removeEventListener("visibilitychange", recoverIfFailed);
  };
}

export function loadAccount(attempt = 0) {
  watchIdentity();
  if (loadStarted) return;
  loadStarted = true;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  const mine = generation;
  // 取得できなかったときは、少し待って数回やり直す（一時的な通信エラーで、ログインボタンが出ないままにならないように）。
  const retry = () => {
    if (mine !== generation) return;
    loadStarted = false;
    const delay = LOAD_RETRY_MS[attempt];
    if (delay === undefined) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (mine === generation) loadAccount(attempt + 1);
    }, delay);
  };
  const revision = getIdentityRevision();
  fetch("/api/account", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((data: Account | null) => {
      // 読んでいる間に別タブで識別子が変わった：前の利用者の返事なので使わない（新しい世代の読み込みが別に動いている）。
      if (mine !== generation) return;
      if (!data) return retry();
      syncDialogCacheIdentity(accountIdentityKey(data.user));
      // 残しておいた一覧・会話・ページ（persistent-cache.ts）が別のアカウントのもの（Cookie の期限切れ、別の端末での削除・
      // 切り替え）なら、すぐ消して画面からも外す。
      verifyPersistentCacheAccount(accountCacheTag(accountIdentityKey(data.user)));
      confirmed = data;
      // ログイン済みの応答なら Auth.js セッションが確定しているため、空き時間の先読みを有効にできる。
      // 未ログインの GET /api/account は匿名 Cookie を発行しないため、ここでは立てない。
      if (data.user) markIdentityEstablished(revision);
      if (consumeAuthRedirectPending() && data.user) notifyOtherTabsIdentityChanged({ thisTabIsCurrent: true });
      publish();
    })
    .catch(retry);
}

registerAccountLocaleDelegate({
  saveLocale(locale) {
    if (!confirmed) return null;
    if (!confirmed.user) return Promise.resolve("");
    return saveProfile({ locale }).then(() => saveError);
  },
  enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = chain.then(task);
    chain = run.then(() => undefined);
    return run;
  },
});

// テスト用: 今の見え方（確定済みの状態 + 送信待ちの編集）。
export function getAccountSnapshot() {
  return snapshot;
}

export function useAccount() {
  const current = useSyncExternalStore(subscribe, () => snapshot, () => serverSnapshot);
  useEffect(() => loadAccount(), []);
  return current;
}

async function sendPatch(patch: ProfileEdit, isCurrent: () => boolean) {
  // 待っている間に別タブで利用者が変わった：Cookie はもう新しい利用者のものなので、前の利用者の編集は送らずに捨てる。
  if (!isCurrent()) return;
  try {
    const response = await fetch("/api/account", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await response.json().catch(() => ({}));
    if (!isCurrent()) return;
    if (!response.ok || !data.user) throw new Error(typeof data.error === "string" ? data.error : msg("Could not save."));
    if (confirmed) confirmed = { ...confirmed, user: data.user as AccountUser };
    // 保存できたら、先の編集で出たエラー表示は消す。
    saveError = "";
  } catch (error) {
    if (!isCurrent()) return;
    // 失敗した編集だけを取り除く（あとに続く編集は残る）。
    saveError = error instanceof Error ? error.message : msg("Could not save.");
  } finally {
    // 世代が変わったときは送信待ちごと外してあるので、表示も書き換えない。
    if (isCurrent()) {
      const index = pending.indexOf(patch);
      if (index >= 0) pending.splice(index, 1);
      publish();
    }
  }
}

// 名前・アイコン・Google の表示に戻す、を保存する。画面へはすぐ反映し、送信は順番に行う。すでにその状態なら何もしない。
export function saveProfile(patch: ProfileEdit) {
  const current = view()?.user;
  if (!current || !profileEditChanges(current, patch)) return chain;
  const isCurrent = accountActionGuard(snapshot);
  pending.push(patch);
  saveError = "";
  publish();
  chain = chain.then(() => sendPatch(patch, isCurrent));
  return chain;
}

async function sendPhoto(photo: Blob, isCurrent: () => boolean) {
  if (!isCurrent()) return msg("Could not upload that photo. Try again.");
  try {
    const body = new FormData();
    body.append("file", photo, "avatar");
    const response = await fetch("/api/account/avatar", { method: "POST", body });
    const data = await response.json().catch(() => ({}));
    if (!isCurrent()) return "";
    if (!response.ok || !data.user) return typeof data.error === "string" ? data.error : msg("Could not upload that photo. Try again.");
    if (confirmed) confirmed = { ...confirmed, user: data.user as AccountUser };
    saveError = "";
    publish();
    return "";
  } catch {
    return msg("Could not upload that photo. Check your connection and try again.");
  }
}

// 切り抜いた写真を保存する。名前などの保存と同じ順番に並べて送る。失敗したときは理由の文を返し、成功したら空文字を返す。
export function uploadPhoto(photo: Blob): Promise<string> {
  const isCurrent = accountActionGuard(snapshot);
  const run = chain.then(() => sendPhoto(photo, isCurrent));
  chain = run.then(() => undefined);
  return run;
}

// 送信中の保存がすべて終わるまで待つ（ログアウトの前に、直前の編集を取りこぼさないため）。
export function settled() {
  return chain;
}

// 操作した画面の利用者と、保存待ち・通信の後の利用者が同じか。名前や写真の保存では世代もキーも変わらない。
export function accountActionGuard(started: Snapshot) {
  const revision = getIdentityRevision();
  return () => !!started.account?.user && started.generation === generation && isIdentityCurrent(revision)
    && !!confirmed?.user && started.account?.userId === confirmed.userId;
}

export function clearSaveError() {
  if (!saveError) return;
  saveError = "";
  publish();
}

// テスト用: 状態を最初に戻す。
export function resetAccountStore() {
  confirmed = null;
  pending = [];
  saveError = "";
  loadStarted = false;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  generation = 0;
  unsubscribeIdentity?.();
  unsubscribeIdentity = null;
  unsubscribeRecovery?.();
  unsubscribeRecovery = null;
  chain = Promise.resolve();
  resetDirectLocaleChain();
  snapshot = serverSnapshot;
  resetDialogCaches();
}
