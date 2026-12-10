import { onSiteHost } from "@/lib/hosts";
import type { Locale, LocalePreference } from "@/lib/i18n/locale";
import { msg } from "@/lib/i18n/translate";

export type AccountLocaleDelegate = {
  saveLocale: (locale: Locale | null) => Promise<string> | null;
  enqueue: <T>(task: () => Promise<T>) => Promise<T>;
};

let delegate: AccountLocaleDelegate | null = null;
let directChain: Promise<void> = Promise.resolve();

// account-store が読み込まれたときだけ委譲先を登録する（紹介ページだけの訪問ではワークスペース用キャッシュを読み込まない）。
export function registerAccountLocaleDelegate(next: AccountLocaleDelegate | null) {
  delegate = next;
}

// account-store の初期化時に、紹介ページで送信中だった言語変更の直列化を引き継ぐ。
export function takeDirectLocaleChain(): Promise<void> {
  const current = directChain;
  directChain = Promise.resolve();
  return current;
}

export function resetDirectLocaleChain() {
  directChain = Promise.resolve();
}

// 紹介ページの言語メニューで選んだ言語を、ログインしていればアカウントにも保存する（紹介ページは AccountLocaleSync を置かない）。
// このページで利用者の情報を読み終えていれば（/app から来た）、いつもの保存の列に入れて手元の状態も合わせる
// （直接送ると、/app に戻ったときに古い言語に切り戻される）。読んでいなければ直接送る（未ログインなら 401 で何もしない）。
export async function saveLocaleIfSignedIn(preference: LocalePreference): Promise<string> {
  const locale = preference === "auto" ? null : preference;
  if (delegate) {
    const delegated = delegate.saveLocale(locale);
    if (delegated !== null) return delegated;
  }
  // ホストを分けた構成の紹介サイトにはログインも API も無い（選んだ言語は共通 Domain の Cookie でワークスペースへ届く）。
  if (onSiteHost()) return "";
  // Landing pages may not have loaded the account store yet. Serialize their
  // direct patches too, so a slower earlier choice cannot win on the server.
  const patch = async () => {
    try {
      const response = await fetch("/api/account", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locale }),
      });
      if (response.ok || response.status === 401 || response.status === 404) return "";
      const data = await response.json().catch(() => ({}));
      return typeof data.error === "string" ? data.error : msg("Could not save.");
    } catch {
      return msg("Could not save.");
    }
  };
  if (delegate) return delegate.enqueue(patch);
  const run = directChain.then(patch);
  directChain = run.then(() => undefined);
  return run;
}
