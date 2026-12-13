"use client";

import { HardDrive, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FocusEvent, type MouseEvent, type PointerEvent } from "react";
import { AppIcon } from "@/components/app-icon";
import { SignInButton } from "@/components/sign-in-button";
import { useI18n, useT } from "@/components/i18n-provider";
import { useAccount } from "@/lib/account-store";
import { goToBilling, loadPlan } from "@/lib/billing-client";
import { getDialogCacheEpoch, getPlanMutationSeq, invalidateCachedPlan, setCachedPlan } from "@/lib/dialog-cache";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { PRO_PRICE_JPY, STORAGE_LIMITS, USAGE_LIMITS, formatStorageSize, type UsageKind, type UsageTier } from "@/lib/usage-plans";
import { isTextEntry, keepsKeyboardDown, returnFocusToOpener } from "@/lib/use-dialog-focus-return";

// 閉じた後にフォーカスを置ける要素か: 画面にあって押せる・打てる、案内の外、指で使う端末では入力欄でない（画面キーボードを出さない）。
function canTakeFocus(element: Element | null, section: HTMLElement): element is HTMLElement {
  return element instanceof HTMLElement && element !== document.body && element.isConnected && !section.contains(element)
    && element.getClientRects().length > 0 && !element.closest("[inert], [aria-hidden='true']") && !element.matches(":disabled")
    && !keepsKeyboardDown(element);
}

// 入力欄の種類の優先: 本文（ノートの本文など）→ 複数行 → 一行。ノートでは題名より本文へ戻す。
function entryRank(element: HTMLElement): number {
  return element.isContentEditable ? 0 : element.tagName === "TEXTAREA" ? 1 : 2;
}

// 案内のすぐそばの入力欄（チャットの入力欄など）。親を近い順にたどり、画面のまとまり（section・main・ダイアログ・サイドバー）の外へは出ない。
// 同じ段では種類の優先、その中では案内の後ろ（下）にある近いもの、無ければ前（上）の近いもの。
function nearbyTextEntry(section: HTMLElement): HTMLElement | null {
  for (let node = section.parentElement; node; node = node.parentElement) {
    const found = [...node.querySelectorAll("textarea, input, [contenteditable]")]
      .filter((element): element is HTMLElement => isTextEntry(element) && canTakeFocus(element, section));
    if (found.length) {
      const after = (element: HTMLElement) => Boolean(section.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING);
      const best = Math.min(...found.map(entryRank));
      const sameRank = found.filter((element) => entryRank(element) === best);
      return sameRank.find(after) ?? sameRank[sameRank.length - 1];
    }
    if (node.matches("section, main, dialog, [role='dialog'], aside, body")) break;
  }
  return null;
}

// 案内（入力欄の上に出るもの）を閉じると、押したボタンごと消えてフォーカスが <body> に落ち、キーボードの人が迷子になる。
// キーボードやマウスで閉じたら、入力していた場所へ戻す（下書きはそのまま）。戻し先は、案内に入る直前か案内が出た時点にいた入力欄、
// 無ければ案内のそばの入力欄、それも無ければ案内に入る直前・案内が出た時点にいたボタンなど。
// 指（ペン）で閉じたときは動かさない（入力欄へ戻すと画面キーボードが勝手に出る）。指で使う端末では入力欄へは戻さない（keepsKeyboardDown）。
// 閉じる前にフォーカスが案内の外（別の窓など）にあったとき、閉じた後に別の場所へ移っていたときも動かさない（returnFocusToOpener）。
function useCloseReturningFocus(onClose: () => void) {
  const section = useRef<HTMLElement | null>(null);
  const opener = useRef<Element | null>(null);
  const origin = useRef<Element | null>(null);
  const pointer = useRef("");
  // 案内が画面に出た時点（描画の確定時）のフォーカス先を覚える。案内自身はフォーカスを取らないので、送った入力欄・ボタンが残っている。
  // 描画のたびに付け直されないよう、同じ関数を使い続ける。
  const ref = useCallback((node: HTMLElement | null) => {
    if (node && node !== section.current) {
      opener.current = document.activeElement;
      origin.current = null;
    }
    section.current = node;
  }, []);
  return {
    ref,
    // React は portal（ログインの窓）の中のイベントもここへ伝えるので、DOM で案内の中のものだけ見る。
    onFocus: (event: FocusEvent<HTMLElement>) => {
      const from = event.relatedTarget;
      if (!event.currentTarget.contains(event.target as Node)) return;
      if (from instanceof Element && !event.currentTarget.contains(from)) origin.current = from;
    },
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      if (event.currentTarget.contains(event.target as Node)) pointer.current = event.pointerType;
    },
    close: (event: MouseEvent<HTMLElement>) => {
      const current = section.current;
      const byTouch = event.detail !== 0 && (pointer.current === "touch" || pointer.current === "pen");
      pointer.current = "";
      const active = document.activeElement;
      const focusWasHere = !active || active === document.body || Boolean(current?.contains(active));
      let target: HTMLElement | null = null;
      if (current && !byTouch && focusWasHere) {
        const earlier = [origin.current, opener.current].filter((element) => canTakeFocus(element, current));
        target = earlier.find(isTextEntry) ?? nearbyTextEntry(current) ?? earlier[0] ?? null;
      }
      onClose();
      if (target) requestAnimationFrame(() => returnFocusToOpener(target));
    },
  };
}

// 未ログインの利用者が 1 日の上限に達したとき、入力欄の上に出すログインの案内。
// どのログインも使えない環境（未設定）や、すでにログイン済みなら何も出さない。
// onBeforeSignIn: ログイン画面へ移る直前に、送れなかった本文を預ける。attachmentsLost: 預けられない添付があるとき注意を出す。
export function GuestLimitPrompt({ kind, onClose, onBeforeSignIn, attachmentsLost = false }: {
  kind: UsageKind;
  onClose: () => void;
  onBeforeSignIn?: () => void;
  attachmentsLost?: boolean;
}) {
  const t = useT();
  const { account } = useAccount();
  const { ref, onFocus, onPointerDown, close } = useCloseReturningFocus(onClose);

  if (!account?.configured || account.user) return null;

  const limits = USAGE_LIMITS.member;
  return (
    <section ref={ref} onFocus={onFocus} onPointerDown={onPointerDown} className="guest-limit-prompt notion-page-column mb-3" role="status" aria-live="polite">
      <span className="guest-limit-icon is-mascot" aria-hidden="true"><AppIcon size={22} /></span>
      <div className="min-w-0 flex-1">
        <p className="guest-limit-title">
          {kind === "image" ? t("You've used your free images") : t("You've used today's free messages")}
        </p>
        <p className="guest-limit-body">
          {t("Sign in to get {chat} messages a day and {image} images a month, and find your chats on any device.", { chat: limits.chat, image: limits.image })}
        </p>
        {attachmentsLost && <p className="guest-limit-body">{t("Attachments aren't kept when you sign in. Add them again afterward.")}</p>}
        <div className="guest-limit-actions">
          <SignInButton className="guest-limit-signin" onBeforeSignIn={onBeforeSignIn} />
          <button type="button" className="guest-limit-later" onClick={close}>{t("Not now")}</button>
        </div>
      </div>
      <button type="button" className="guest-limit-close" onClick={close} aria-label={t("Close")} title={t("Close")}>
        <X size={16} />
      </button>
    </section>
  );
}

// ログイン済みの無料の利用者が上限に達したとき、入力欄の上に出す有料プランの案内。
// 申し込みが使えない（Stripe 未設定）か、ログインしていなければ何も出さない。
// onBeforeUpgrade: 決済画面へ移る直前に、送れなかった本文を預ける（戻ってきたら入力欄に戻す）。
// attachmentsLost: 決済画面へ移るとページを離れるので、添付は戻らない。そのときは注意を出す。
export function UpgradePrompt({ kind, onClose, onBeforeUpgrade, attachmentsLost = false }: {
  kind: UsageKind;
  onClose: () => void;
  onBeforeUpgrade?: () => void;
  attachmentsLost?: boolean;
}) {
  const { t, tag } = useI18n();
  const { account } = useAccount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { ref, onFocus, onPointerDown, close } = useCloseReturningFocus(onClose);

  if (!account?.billing || !account.user) return null;

  async function upgrade() {
    setBusy(true); setError("");
    invalidateCachedPlan();
    onBeforeUpgrade?.();
    try {
      await goToBilling("checkout");
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : msg("Could not open the payment page. Please try again."));
      setBusy(false);
    }
  }

  const limits = USAGE_LIMITS.pro;
  const trialDays = account.trialDays ?? 0;
  return (
    <section ref={ref} onFocus={onFocus} onPointerDown={onPointerDown} className="guest-limit-prompt notion-page-column mb-3" role="status" aria-live="polite">
      <span className="guest-limit-icon is-mascot" aria-hidden="true"><AppIcon size={22} /></span>
      <div className="min-w-0 flex-1">
        <p className="guest-limit-title">
          {kind === "image" ? t("You've used your free images") : t("You've used today's free messages")}
        </p>
        <p className="guest-limit-body">
          {t("Get {chat} messages and {image} images a month with Pro for ¥{price}/month.", { chat: limits.chat.toLocaleString(tag), image: limits.image, price: PRO_PRICE_JPY })}
        </p>
        {trialDays > 0 && <p className="guest-limit-body">{t("Free for {days} days, then ¥{price}/month. Cancel before the trial ends and you won't be charged.", { days: trialDays, price: PRO_PRICE_JPY })}</p>}
        {attachmentsLost && <p className="guest-limit-body">{t("Attachments aren't kept when you go to the payment page. Add them again afterward.")}</p>}
        {error && <p role="alert" className="guest-limit-body guest-limit-error">{localizeSystemText(error, t)}</p>}
        <div className="guest-limit-actions">
          <button type="button" className="signin-open-button guest-limit-signin" disabled={busy} onClick={() => void upgrade()}>
            {busy ? t("Opening…") : trialDays > 0 ? t("Start {days}-day free trial", { days: trialDays }) : t("Upgrade to Pro")}
          </button>
          <button type="button" className="guest-limit-later" onClick={close}>{t("Not now")}</button>
        </div>
      </div>
      <button type="button" className="guest-limit-close" onClick={close} aria-label={t("Close")} title={t("Close")}>
        <X size={16} />
      </button>
    </section>
  );
}

// ファイル置き場の容量が足りず、アップロード（または画像の生成）が断られたときの案内。どの段階でも理由と使用量を出し、
// 未ログインならログイン、ログイン済みの無料ならアップグレード（申し込みが使えるとき）を勧める。Pro は不要なファイルを消すよう伝える。
// actions: false はログイン・アップグレードのボタンを出さない（アプリに埋め込んだノートの編集画面。ログインや購入はアプリ側で行う）。
export function StorageLimitPrompt({ limit, onClose, onBeforeSignIn, onBeforeUpgrade, attachmentsLost = false, actions = true, className = "notion-page-column mb-3" }: {
  limit: { tier: UsageTier; used: number; limit: number };
  onClose: () => void;
  onBeforeSignIn?: () => void;
  onBeforeUpgrade?: () => void;
  attachmentsLost?: boolean;
  actions?: boolean;
  className?: string;
}) {
  const { t, tag } = useI18n();
  const { account } = useAccount();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { ref, onFocus, onPointerDown, close } = useCloseReturningFocus(onClose);
  // 案内を出した後にログイン・ログアウトしたら、別の人（別の上限）の話なので出さない。
  if (account && (limit.tier === "guest") === Boolean(account.user)) return null;
  const canSignIn = actions && limit.tier === "guest" && Boolean(account?.configured) && !account?.user;
  const canUpgrade = actions && limit.tier === "member" && Boolean(account?.billing) && Boolean(account?.user);
  const trialDays = account?.trialDays ?? 0;

  async function startUpgrade() {
    setBusy(true); setError("");
    invalidateCachedPlan();
    onBeforeUpgrade?.();
    try {
      await goToBilling("checkout");
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : msg("Could not open the payment page. Please try again."));
      setBusy(false);
    }
  }

  return (
    <section ref={ref} onFocus={onFocus} onPointerDown={onPointerDown} className={`guest-limit-prompt ${className}`} role="status" aria-live="polite">
      <span className="guest-limit-icon" aria-hidden="true"><HardDrive size={18} strokeWidth={2.1} /></span>
      <div className="min-w-0 flex-1">
        <p className="guest-limit-title">{t("Not enough storage space")}</p>
        <p className="guest-limit-body">{t("You've used {used} of {limit}.", { used: formatStorageSize(limit.used, tag), limit: formatStorageSize(limit.limit, tag) })}</p>
        {canSignIn && <p className="guest-limit-body">{t("Sign in to get {storage} of storage.", { storage: formatStorageSize(STORAGE_LIMITS.member, tag) })}</p>}
        {canUpgrade && <p className="guest-limit-body">{t("Get {storage} of storage with Pro for ¥{price}/month.", { storage: formatStorageSize(STORAGE_LIMITS.pro, tag), price: PRO_PRICE_JPY })}</p>}
        {canUpgrade && trialDays > 0 && <p className="guest-limit-body">{t("Free for {days} days, then ¥{price}/month. Cancel before the trial ends and you won't be charged.", { days: trialDays, price: PRO_PRICE_JPY })}</p>}
        <p className="guest-limit-body">{t("Delete files you no longer need to free up space.")}</p>
        {attachmentsLost && canSignIn && <p className="guest-limit-body">{t("Attachments aren't kept when you sign in. Add them again afterward.")}</p>}
        {attachmentsLost && canUpgrade && <p className="guest-limit-body">{t("Attachments aren't kept when you go to the payment page. Add them again afterward.")}</p>}
        {error && <p role="alert" className="guest-limit-body guest-limit-error">{localizeSystemText(error, t)}</p>}
        {(canSignIn || canUpgrade) && (
          <div className="guest-limit-actions">
            {canSignIn && <SignInButton className="guest-limit-signin" onBeforeSignIn={onBeforeSignIn} />}
            {canUpgrade && (
              <button type="button" className="signin-open-button guest-limit-signin" disabled={busy} onClick={() => void startUpgrade()}>
                {busy ? t("Opening…") : trialDays > 0 ? t("Start {days}-day free trial", { days: trialDays }) : t("Upgrade to Pro")}
              </button>
            )}
            <button type="button" className="guest-limit-later" onClick={close}>{t("Not now")}</button>
          </div>
        )}
      </div>
      <button type="button" className="guest-limit-close" onClick={close} aria-label={t("Close")} title={t("Close")}>
        <X size={16} />
      </button>
    </section>
  );
}

// Stripe の画面から /app?billing=… で戻ってきたときの知らせ。申し込みが済んだら、Webhook を待たずにプランを取り直して出す。
// 表示したら地址から billing を消す（再読み込みで何度も出さない）。
export function BillingReturnNotice() {
  const { t, tag } = useI18n();
  const [state, setState] = useState<"none" | "checking" | "pro" | "pending">("none");
  const { ref, onFocus, onPointerDown, close } = useCloseReturningFocus(() => setState("none"));

  useEffect(() => {
    // 開発時の StrictMode は effect を 2 回走らせる。1 回目の片付けで取り消されたら何もしない（地址の billing を消すのは本番の 1 回だけ）。
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const url = new URL(window.location.href);
      const result = url.searchParams.get("billing");
      if (!result) return;
      url.searchParams.delete("billing");
      window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
      // Stripe 決済 / ポータルからの戻りでは前回のキャッシュ済みプランを無効化してから取り直す。
      invalidateCachedPlan();
      if (result !== "success") return;
      setState("checking");
      const epoch = getDialogCacheEpoch();
      const mutationSeq = getPlanMutationSeq();
      loadPlan({ refresh: true })
        .then((plan) => {
          setCachedPlan(plan, epoch, mutationSeq);
          setState(plan.plan === "pro" ? "pro" : "pending");
        })
        .catch(() => setState("pending"));
    });
    return () => { cancelled = true; };
  }, []);

  if (state === "none" || state === "checking") return null;
  const limits = USAGE_LIMITS.pro;
  return (
    <section ref={ref} onFocus={onFocus} onPointerDown={onPointerDown} className="guest-limit-prompt notion-page-column mb-3" role="status" aria-live="polite">
      <span className="guest-limit-icon is-mascot" aria-hidden="true"><AppIcon size={22} /></span>
      <div className="min-w-0 flex-1">
        <p className="guest-limit-title">{state === "pro" ? t("Welcome to NoteFable Pro") : t("Thanks for subscribing")}</p>
        <p className="guest-limit-body">
          {state === "pro"
            ? t("You now have {chat} messages and {image} images a month.", { chat: limits.chat.toLocaleString(tag), image: limits.image })
            : t("Your payment is being confirmed. Pro will turn on in a moment.")}
        </p>
      </div>
      <button type="button" className="guest-limit-close" onClick={close} aria-label={t("Close")} title={t("Close")}>
        <X size={16} />
      </button>
    </section>
  );
}
