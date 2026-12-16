"use client";

import { CircleUser, Settings } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { forgetLocaleChoice, useI18n } from "@/components/i18n-provider";
import { SignInButton } from "@/components/sign-in-button";
// 設定の窓は開いたときに読み込むようになったが、この CSS は設定の窓から最初に読み込まれて /app の CSS の並び順を決めていた。
// 並び順（同じ詳細度の規則の勝ち負け）を変えないよう、設定の窓を読み込んでいたこの位置で読み込んでおく（他の部品も読み込む CSS なので、最初の読み込みの量は変わらない）。
import "@/components/chat-project-settings.css";
import { UserAvatar } from "@/components/user-avatar";
import { accountActionGuard, clearSaveError, settled, useAccount } from "@/lib/account-store";
import { clearDialogCaches } from "@/lib/dialog-cache";
import { forgetAccountAppIcon, pullAppIconFromAccount, setAppIconAccount } from "@/lib/app-icon-sync";
import { msg } from "@/lib/i18n/translate";
import { LazySettingsDialog, SETTINGS_INTENT_HANDLERS } from "@/lib/lazy-dialogs";
import { localeSyncAction } from "@/lib/locale-sync";
import { notifyOtherTabsIdentityChanged } from "@/lib/web-identity";

// ログアウトを始めたら、消した言語の選択をアカウントの言語で書き戻さないように同期を止める（ページはこの後読み直される）。
let signingOutGeneration: number | null = null;
// 表示言語をアカウントに合わせる（規則は localeSyncAction）。ワークスペースに 1 つだけ置く。
// アカウントの状態が変わったときだけ動く。Cookie は他のタブとも共有なので、Cookie の変化では動かない
// （古い状態のままのタブが、他のタブでの選択やログアウトを書き戻さないように）。
export function AccountLocaleSync() {
  const { account, generation } = useAccount();
  const { preference, locale, target, setPreference } = useI18n();
  // 判断のときに読む今の値（これらの変化では同期を動かさない）。
  const current = useRef({ preference, locale, target });
  useEffect(() => { current.current = { preference, locale, target }; }, [preference, locale, target]);
  const loaded = account !== null;
  const configured = account?.configured ?? false;
  const signedIn = Boolean(account?.user);
  const saved = account?.user ? account.user.locale : null;
  useEffect(() => {
    if (signingOutGeneration === generation) return;
    const { preference, locale: active, target } = current.current;
    const action = localeSyncAction({ loaded, configured, signedIn, saved, preference, active, target });
    if (action?.kind === "switch") setPreference(action.to);
  }, [loaded, configured, signedIn, saved, setPreference, generation]);
  return null;
}

// 設定の「アイコン」をアカウントと同期する（app-icon-sync.ts）。ログインしたら（起動時を含む）アカウントの値を読む。ワークスペースに 1 つだけ置く。
export function AccountAppIconSync() {
  const { account, generation } = useAccount();
  const signedIn = Boolean(account?.user);
  const userId = account?.userId;
  useEffect(() => {
    setAppIconAccount(signedIn, userId);
    if (signedIn) void pullAppIconFromAccount();
  }, [signedIn, userId, generation]);
  return null;
}

// サイドバー下部のアカウント。ログイン前は「Sign in」（押すと Google / メールを選ぶ窓）、ログイン後は顔と名前と歯車の行で、
// 押すと設定画面（プロフィール・表示言語・カスタム指示・ログアウト）が開く。設定への入口はこの 1 つだけ。
// どのログインも未設定の環境では何も表示しない。状態はページ全体で 1 つ（account-store）。
export function AccountButton() {
  const { t, setPreference } = useI18n();
  const snapshot = useAccount();
  const { account, generation } = snapshot;
  // 設定の窓を開いた利用者の世代。別タブで利用者が変わったら（account-store.ts）、前の利用者の設定の窓は閉じたままにする
  // （新しい利用者の情報が読めたときに、前の人の窓が勝手に開き直さないように）。
  const [openFor, setOpenFor] = useState<number | null>(null);
  const settingsOpen = openFor === generation;
  const setSettingsOpen = (open: boolean) => setOpenFor(open ? generation : null);
  const user = account?.user ?? null;

  if (!account?.configured) return null;

  if (!user) {
    return (
      <SignInButton icon={<CircleUser size={15} aria-hidden="true" />} />
    );
  }

  const name = user.name ?? user.email ?? t("Account");

  // 失敗したときは理由の文を返す（設定画面に出す）。signOutOfAuth は設定画面が渡す next-auth/react の signOut（設定画面と同じ遅延読み込みの断片）。
  async function handleSignOut(signOutOfAuth: () => Promise<unknown>) {
    const isCurrent = accountActionGuard(snapshot);
    // 直前に編集した名前や写真の保存が終わってからログアウトする（ログアウト後だと 401 で取りこぼす）。
    await settled();
    if (!isCurrent()) return msg("Could not sign out. Please try again.");
    // ログアウトした後は、選んでいた言語ではなく環境の言語で表示する。
    signingOutGeneration = generation;
    forgetLocaleChoice();
    // ログアウトの後は、アイコンをこの端末だけの設定に戻す（アカウントへ送らない）。
    setAppIconAccount(false);
    clearDialogCaches();
    try {
      await signOutOfAuth();
      if (!isCurrent()) return "";
      // 別タブがチャット表示中に空き時間先読みしただけの未使用一覧を破棄させる。
      notifyOtherTabsIdentityChanged();
      // アカウントのアイコンは、次にこの端末を使う人に残さない（既定に戻す）。
      forgetAccountAppIcon();
      return "";
    } catch {
      // ログアウトできなかった。消した言語の選択を元に戻す。
      if (!isCurrent()) return "";
      signingOutGeneration = null;
      setAppIconAccount(true, account?.userId);
      if (user?.locale !== undefined) setPreference(user.locale ?? "auto");
      return msg("Could not sign out. Please try again.");
    }
  }

  return (
    <>
      <button type="button" className="notion-sidebar-action profile-row" title={user.email ?? undefined}
        aria-haspopup="dialog" aria-expanded={settingsOpen} aria-label={`${name} · ${t("Settings")}`}
        {...SETTINGS_INTENT_HANDLERS}
        onClick={() => { clearSaveError(); setSettingsOpen(true); }}>
        <UserAvatar user={user} size={24} />
        <span className="truncate">{name}</span>
        <Settings size={15} strokeWidth={1.75} className="ms-auto shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />
      </button>
      {settingsOpen && <LazySettingsDialog user={user} onClose={() => setSettingsOpen(false)} onSignOut={handleSignOut} onLazyDismiss={() => setSettingsOpen(false)} />}
    </>
  );
}
