import { normalizeAppIcon, readAppIcon, saveAppIcon } from "@/lib/app-icon";
import { msg } from "@/lib/i18n/translate";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";

// 設定の「アイコン」をアカウントと同期する（ログイン中だけ。未ログインの端末は app-icon.ts のとおりこの端末だけ）。
// Android data/AppIconSync.kt、iOS Core/Support/AppIconSync.swift も同じ規則。
// - 読む（pullAppIconFromAccount）: 起動時と設定を開いたとき。サーバーに値があればそれを優先してこの端末に保存する。
//   サーバーにまだ値がなく（updatedAt が null）、この端末が既定以外を選んでいれば、それを一度だけ送る。
// - 書く（pushAppIconToAccount）: 設定で選んだとき。先にこの端末へ保存してから送る（通信できなくても端末の値は残る）。
// 送信は選んだ順に 1 件ずつ送り、古い返事が新しい選択を巻き戻さないようにする。読む途中で選び直したら、読んだ値は捨てる。
//
// 端末にはアイコンと一緒に次の 2 つを覚える（localStorage。タブ間で共有）:
// - 持ち主（OWNER_KEY）: 手元のアイコンがどのアカウントのものか（サーバーが返す不透明な鍵）。未ログインで選んだものは無し。
//   別のアカウントのものだったら、新しいアカウントへは送らずに既定へ戻す（前の人の画像を別のアカウントに入れない）。
// - 送信待ち（PENDING_KEY）: ログイン中に選んだのに、まだアカウントに届いていない。立っている間は、読んだときに
//   アカウントの古い値で上書きせず、手元の値を送り直す（オフラインで選んだものが次の読み込みで巻き戻らないように）。
// 明示的にログアウト・アカウント削除したときは、アカウントのアイコンを既定に戻す（forgetAccountAppIcon）。
const ENDPOINT = "/api/app-icon";
const OWNER_KEY = "notefable:app-icon-owner";
const PENDING_KEY = "notefable:app-icon-pending";

let signedIn = false;
// いまログインしているアカウントの鍵（このページでサーバーから受け取ったもの）。まだ分からなければ null。
let currentAccount: string | null = null;
// この端末で選んだ回数。読む途中に選び直されたかの判定と、最後の送信の結果だけを画面に返すのに使う。
let edits = 0;
// ログアウトや切り替えで増やす。前の利用者の選択を送ったり、遅い返事で持ち主や送信待ちを書き換えたりしない。
let generation = 0;
let accountRevision = 0;
// 読んだ回数。読みが重なったとき、最後に始めた読みの結果だけを使う（先に始めた読みの遅い返事で新しい値を巻き戻さない）。
let pulls = 0;
let chain: Promise<unknown> = Promise.resolve();

function readOwner(): string | null {
  try {
    return window.localStorage.getItem(OWNER_KEY) || null;
  } catch {
    return null;
  }
}

function readPending() {
  try {
    return window.localStorage.getItem(PENDING_KEY) === "1";
  } catch {
    return false;
  }
}

// 持ち主と送信待ちを書く。書けない環境（プライベートブラウズなど）では覚えない（同期は今までどおり動く）。
function remember(owner: string | null, pending: boolean) {
  try {
    if (owner) window.localStorage.setItem(OWNER_KEY, owner);
    else window.localStorage.removeItem(OWNER_KEY);
    if (pending) window.localStorage.setItem(PENDING_KEY, "1");
    else window.localStorage.removeItem(PENDING_KEY);
  } catch {
    // 覚えられなくても、アイコンそのものは app-icon.ts が保存している。
  }
}

// 持ち主の分からない送信待ちも、未ログインでの選択とは区別して、新しい利用者には引き継がない。
function clearOtherOwner(account: string) {
  const owner = readOwner();
  if (owner ? owner !== account : readPending()) {
    saveAppIcon(null);
    remember(null, false);
  }
}

// 新しいアカウントの読み書きは、前のアカウントの通信が終わるのを待たない。
export function setAppIconAccount(value: boolean, userId?: string) {
  const revision = getIdentityRevision();
  if (!value || revision !== accountRevision || (userId && userId !== currentAccount)) {
    generation += 1;
    chain = Promise.resolve();
    currentAccount = null;
  }
  accountRevision = revision;
  signedIn = value;
  if (value && userId && isIdentityCurrent(revision)) {
    currentAccount = userId;
    clearOtherOwner(userId);
  }
}

function isCurrent(mine: number) {
  return signedIn && mine === generation && isIdentityCurrent(accountRevision);
}

function accountOf(data: unknown) {
  const account = data && typeof data === "object" ? (data as { account?: unknown }).account : undefined;
  return typeof account === "string" && account ? account : null;
}

async function send(icon: string | null, mine: number, edit: number): Promise<string> {
  if (!isCurrent(mine)) return "";
  const failed = msg("Could not save your icon. Please try again.");
  try {
    const response = await fetch(ENDPOINT, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ icon, expectedUserId: currentAccount ?? undefined }),
    });
    const data: unknown = await response.json().catch(() => null);
    if (!isCurrent(mine)) return "";
    if (response.ok) {
      const account = accountOf(data);
      if (account && currentAccount && account !== currentAccount) return failed;
      if (account) currentAccount = account;
      if (edit === edits) remember(currentAccount, false);
      return "";
    }
    // 401 は途中でログアウトした場合。この端末の値はもう保存済みなので何も言わない。
    if (response.status === 401) return "";
    const error = data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
    return typeof error === "string" && error ? error : failed;
  } catch {
    return isCurrent(mine) ? failed : "";
  }
}

function enqueue(icon: string | null, markPending: boolean) {
  const mine = generation;
  const edit = edits;
  // 他の送信を待つ間も、この端末に書いたアイコンの持ち主を残す。ゲストの選択を最初に送るときは印を付けない。
  if (markPending) remember(currentAccount ?? readOwner(), true);
  const run = chain.then(() => send(icon, mine, edit));
  chain = run;
  return run;
}

// 設定で選んだ値をアカウントへ送る。失敗したときは理由の文（英語の原文）、成功・未ログイン・後に選び直したときは ""。
// 未ログインで選んだ値は誰のものでもない（持ち主なし、送信待ちなし）。
export function pushAppIconToAccount(icon: string | null): Promise<string> {
  if (!signedIn) {
    remember(null, false);
    return Promise.resolve("");
  }
  if (!isIdentityCurrent(accountRevision)) return Promise.resolve("");
  const mine = ++edits;
  return enqueue(icon, true).then((error) => (mine === edits ? error : ""));
}

// アカウントの値を読んでこの端末に反映する。読めないとき（通信できない・未ログイン）は端末の値のまま。
export async function pullAppIconFromAccount(): Promise<void> {
  if (!signedIn) return;
  const before = edits;
  const started = generation;
  const mine = ++pulls;
  // 送信待ちの選択があれば、それが届いてから読む。
  await chain;
  if (!isCurrent(started)) return;
  let data: { icon?: unknown; updatedAt?: unknown };
  try {
    const response = await fetch(ENDPOINT, { cache: "no-store" });
    if (!response.ok) return;
    data = await response.json();
  } catch {
    return;
  }
  if (!isCurrent(started) || edits !== before || mine !== pulls || !data || typeof data !== "object") return;
  const account = accountOf(data);
  if (!account || (currentAccount && account !== currentAccount)) return;
  currentAccount = account;
  clearOtherOwner(account);
  if (readPending()) {
    // まだ届いていない選択がある: アカウントの古い値で上書きせず、手元の値を送り直す（届かなければ送信待ちのまま）。
    await enqueue(readAppIcon(), true);
    return;
  }
  if (typeof data.updatedAt === "string" && data.updatedAt) {
    const icon = normalizeAppIcon(data.icon);
    if (icon !== readAppIcon()) saveAppIcon(icon);
    remember(account, false);
    return;
  }
  // まだどの端末からも保存していない: この端末の選択（未ログインで選んだものか、このアカウントのもの）を最初の値にする。
  const local = readAppIcon();
  if (local !== null) await enqueue(local, false);
}

// 明示的にログアウト・アカウントを削除したとき。手元のアイコンがアカウントのもの（持ち主あり、または送信待ち）なら既定に戻す
// （次にこの端末を使う人に、前のアカウントの画像を残さない）。未ログインで選んだものはそのまま。
export function forgetAccountAppIcon() {
  setAppIconAccount(false);
  if (readOwner() !== null || readPending()) saveAppIcon(null);
  remember(null, false);
}
