import { useEffect, useSyncExternalStore } from "react";
import { accountIdentityKey, resetDialogCaches, syncDialogCacheIdentity } from "@/lib/dialog-cache";
import { applyProfileEdit, profileEditChanges, type AccountUser, type ProfileEdit } from "@/lib/user-profile";
import { onSiteHost } from "@/lib/hosts";
import type { LocalePreference } from "@/lib/i18n/locale";
import { msg } from "@/lib/i18n/translate";
import { accountCacheTag, verifyPersistentCacheAccount } from "@/lib/persistent-cache";
import { consumeAuthRedirectPending, getIdentityRevision, markIdentityEstablished, notifyOtherTabsIdentityChanged } from "@/lib/web-identity";

export type Account = {
  configured: boolean;
  // それぞれのログイン方法が使えるか。古いサーバーの返事には無いので、無いときは Google だけとみなす。
  google?: boolean;
  email?: boolean;
  appleWeb?: boolean;
  user: AccountUser | null;
  googleClientId?: string | null;
  // 有料プランの申し込みが使えるか（サーバーで Stripe が設定済み）。古いサーバーの返事には無い。
  billing?: boolean;
  // 無料の試用を出せる日数（初めての申し込みだけ。出せなければ 0）。古いサーバーの返事には無い。
  trialDays?: number;
};

type Snapshot = { account: Account | null; saveError: string };

// ログイン中の利用者の情報を、ページ全体で 1 か所に持つ。デスクトップ用とスマホのドロワー用に別々のサイドバーが
// 同時に作られても、同じ状態を見て（取得も 1 回だけ）、片方で変えた名前や写真がもう片方に反映されないことがないようにする。
let confirmed: Account | null = null;
// サーバーにまだ確定していない編集。画面には「確定済みの状態 + これらの編集」を見せる。
let pending: ProfileEdit[] = [];
let saveError = "";
let loadStarted = false;
// 保存はこの鎖で 1 件ずつ順番に送る。送った順に確定するので、古い返事が新しい編集を巻き戻さない。
let chain: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();
const serverSnapshot: Snapshot = { account: null, saveError: "" };
let snapshot: Snapshot = serverSnapshot;

function view(): Account | null {
  if (!confirmed?.user) return confirmed;
  return { ...confirmed, user: pending.reduce(applyProfileEdit, confirmed.user) };
}

function publish() {
  snapshot = { account: view(), saveError };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const LOAD_RETRY_MS = [2000, 6000, 15000];

export function loadAccount(attempt = 0) {
  if (loadStarted) return;
  loadStarted = true;
  // 取得できなかったときは、少し待って数回やり直す（一時的な通信エラーで、ログインボタンが出ないままにならないように）。
  const retry = () => {
    loadStarted = false;
    const delay = LOAD_RETRY_MS[attempt];
    if (delay !== undefined) setTimeout(() => loadAccount(attempt + 1), delay);
  };
  const revision = getIdentityRevision();
  fetch("/api/account", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((data: Account | null) => {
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

// 紹介ページの言語メニューで選んだ言語を、ログインしていればアカウントにも保存する（紹介ページは AccountLocaleSync を置かない）。
// このページで利用者の情報を読み終えていれば（/app から来た）、いつもの保存の列に入れて手元の状態も合わせる
// （直接送ると、/app に戻ったときに古い言語に切り戻される）。読んでいなければ直接送る（未ログインなら 401 で何もしない）。
export async function saveLocaleIfSignedIn(preference: LocalePreference): Promise<string> {
  const locale = preference === "auto" ? null : preference;
  if (confirmed) {
    if (!confirmed.user) return "";
    await saveProfile({ locale });
    return saveError;
  }
  // ホストを分けた構成の紹介サイトにはログインも API も無い（選んだ言語は共通 Domain の Cookie でワークスペースへ届く）。
  if (onSiteHost()) return "";
  // Landing pages may not have loaded the account store yet. Serialize their
  // direct patches too, so a slower earlier choice cannot win on the server.
  const run = chain.then(async () => {
    try {
      const response = await fetch("/api/account", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ locale }) });
      if (response.ok || response.status === 401 || response.status === 404) return "";
      const data = await response.json().catch(() => ({}));
      return typeof data.error === "string" ? data.error : msg("Could not save.");
    } catch { return msg("Could not save."); }
  });
  chain = run.then(() => undefined);
  return run;
}

// テスト用: 今の見え方（確定済みの状態 + 送信待ちの編集）。
export function getAccountSnapshot() {
  return snapshot;
}

export function useAccount() {
  const current = useSyncExternalStore(subscribe, () => snapshot, () => serverSnapshot);
  useEffect(() => loadAccount(), []);
  return current;
}

async function sendPatch(patch: ProfileEdit) {
  try {
    const response = await fetch("/api/account", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.user) throw new Error(typeof data.error === "string" ? data.error : msg("Could not save."));
    if (confirmed) confirmed = { ...confirmed, user: data.user as AccountUser };
    // 保存できたら、先の編集で出たエラー表示は消す。
    saveError = "";
  } catch (error) {
    // 失敗した編集だけを取り除く（あとに続く編集は残る）。
    saveError = error instanceof Error ? error.message : msg("Could not save.");
  } finally {
    pending.shift();
    publish();
  }
}

// 名前・アイコン・Google の表示に戻す、を保存する。画面へはすぐ反映し、送信は順番に行う。すでにその状態なら何もしない。
export function saveProfile(patch: ProfileEdit) {
  const current = view()?.user;
  if (!current || !profileEditChanges(current, patch)) return chain;
  pending.push(patch);
  saveError = "";
  publish();
  chain = chain.then(() => sendPatch(patch));
  return chain;
}

async function sendPhoto(photo: Blob) {
  try {
    const body = new FormData();
    body.append("file", photo, "avatar");
    const response = await fetch("/api/account/avatar", { method: "POST", body });
    const data = await response.json().catch(() => ({}));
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
  const run = chain.then(() => sendPhoto(photo));
  chain = run.then(() => undefined);
  return run;
}

// 送信中の保存がすべて終わるまで待つ（ログアウトの前に、直前の編集を取りこぼさないため）。
export function settled() {
  return chain;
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
  chain = Promise.resolve();
  snapshot = serverSnapshot;
  resetDialogCaches();
}
