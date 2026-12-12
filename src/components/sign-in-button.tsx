"use client";

import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/components/i18n-provider";
import { msg } from "@/lib/i18n/translate";
import { LazySignInDialog, SIGN_IN_INTENT_HANDLERS, useSignInEntryPresence } from "@/lib/lazy-dialogs";

// 「ログイン」ボタンと、Apple ログインに失敗して戻ってきたとき（?apple_auth_error）の受け取り。ページを開いた時点から働くので常駐させる。
// ログインの窓の本体（sign-in-dialog.tsx。next-auth/react の signIn もそこ）は、ボタンを押したときに読み込む。

let appleAuthErrorPending = false;
let appleAuthErrorChecked = false;
let appleAuthErrorOwner: string | null = null;
const appleAuthErrorListeners = new Set<() => void>();

function subscribeAppleAuthError(listener: () => void) {
  appleAuthErrorListeners.add(listener);
  return () => { appleAuthErrorListeners.delete(listener); };
}

function notifyAppleAuthError() {
  appleAuthErrorListeners.forEach((listener) => listener());
}

function claimAppleAuthError(owner: string) {
  if (typeof window === "undefined") return;
  if (!appleAuthErrorChecked) {
    appleAuthErrorChecked = true;
    const url = new URL(window.location.href);
    if (url.searchParams.has("apple_auth_error")) {
      url.searchParams.delete("apple_auth_error");
      window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      appleAuthErrorPending = true;
    }
  }
  if (appleAuthErrorPending && appleAuthErrorOwner === null) {
    appleAuthErrorOwner = owner;
    notifyAppleAuthError();
  }
}

function releaseAppleAuthErrorOwner(owner: string) {
  if (appleAuthErrorOwner === owner) {
    appleAuthErrorOwner = null;
  }
}

function dismissAppleAuthError() {
  if (!appleAuthErrorPending && appleAuthErrorOwner === null) return;
  appleAuthErrorPending = false;
  appleAuthErrorOwner = null;
  notifyAppleAuthError();
}

// 「ログイン」ボタン。押すとログイン方法を選ぶ窓が開く（主流のサービスと同じ: Google で続ける / Apple で続ける / メールで続ける）。
// onBeforeSignIn: ログインのためにページを離れる・読み直す直前に呼ぶ（送れなかった本文を預けるなど）。
export function SignInButton({ className = "", onBeforeSignIn, icon }: { className?: string; onBeforeSignIn?: () => void; icon?: ReactNode }) {
  const t = useT();
  const ownerId = useId();
  const [open, setOpen] = useState(false);
  const showAppleError = useSyncExternalStore(
    subscribeAppleAuthError,
    () => appleAuthErrorPending && appleAuthErrorOwner === ownerId,
    () => false,
  );
  // ボタンが出ている間は、空き時間の先読みでログインの窓も取っておく（lazy-dialogs.ts）。
  useSignInEntryPresence();
  useEffect(() => {
    claimAppleAuthError(ownerId);
    return () => releaseAppleAuthErrorOwner(ownerId);
  }, [ownerId]);
  const dialogOpen = open || showAppleError;
  const close = () => { setOpen(false); dismissAppleAuthError(); };
  return (
    <>
      <button type="button" className={`signin-open-button ${className}`} {...SIGN_IN_INTENT_HANDLERS} onClick={() => { dismissAppleAuthError(); setOpen(true); }}>{icon}<span>{t("Sign in")}</span></button>
      {/* 携帯ではボタンの親（PC のサイドバー）が隠れていても Apple の失敗を表示する。 */}
      {dialogOpen && createPortal(
        <LazySignInDialog
          onClose={close}
          onBeforeSignIn={onBeforeSignIn}
          initialError={showAppleError ? msg("Sign-in failed. Try again") : ""}
          onLazyDismiss={close}
        />,
        document.body,
      )}
    </>
  );
}
