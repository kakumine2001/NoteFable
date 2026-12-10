"use client";

import { LoaderCircle, X } from "lucide-react";
import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import { useT } from "@/components/i18n-provider";
import { useBackToClose } from "@/lib/use-back-to-close";

// 遅延読み込みダイアログで、読み込み中インジケーターを出すまでの猶予（速い読み込みでは何も出さない）。
export const LAZY_UI_INDICATOR_DELAY_MS = 150;

export type LazyUiKind = "dialog" | "inline";

export type LazyUiOptions = {
  /** 読み込み中表示を出すまでの待ち時間（既定 150ms）。 */
  delayMs?: number;
  /** "dialog" は <dialog> の中央表示（背景・Esc・戻る・フォーカス復帰付き）。"inline" は本文領域内。 */
  kind?: LazyUiKind;
};

export type LazyUiControlProps = {
  /** 未読み込み中・読み込み失敗時に閉じる（Esc・戻る・背景クリック・閉じるボタン）。読み込み済みの本体には渡さない。 */
  onLazyDismiss?: () => boolean | void;
  /** 未読み込み中・読み込み失敗の仮表示が生きている間だけ true を知らせる（ネイティブ「戻る」の調整用）。 */
  onLazyPendingChange?: (pending: boolean) => void;
};

export type LazyModule<M> = {
  load: () => Promise<M>;
  preload: () => Promise<M | null>;
  peek: () => M | null;
};

export type LazyUiComponent<P extends object> = ComponentType<P & LazyUiControlProps> & {
  preload: () => Promise<ComponentType<P> | null>;
  peek: () => ComponentType<P> | null;
};

// 1 つの動的 import() を複数コンポーネント（および先読みと実開）で共有するためのモジュールキャッシュ。
// 失敗した Promise は記憶せず、次の呼び出しで必ず取り直す。
export function createLazyModule<M>(loader: () => Promise<M>): LazyModule<M> {
  let cached: M | null = null;
  let inflight: Promise<M> | null = null;

  function load(): Promise<M> {
    if (cached !== null) return Promise.resolve(cached);
    if (inflight) return inflight;
    let raw: Promise<M>;
    try {
      raw = loader();
    } catch (error) {
      return Promise.reject(error);
    }
    const promise = raw.then(
      (mod) => {
        cached = mod;
        if (inflight === promise) inflight = null;
        return mod;
      },
      (error) => {
        if (inflight === promise) inflight = null;
        throw error;
      },
    );
    inflight = promise;
    return promise;
  }

  function preload(): Promise<M | null> {
    if (typeof window === "undefined") return Promise.resolve(null);
    if (cached !== null) return Promise.resolve(cached);
    return load().catch(() => null);
  }

  function peek(): M | null {
    return cached;
  }

  return { load, preload, peek };
}

type Phase<P extends object> =
  | { kind: "ready"; Component: ComponentType<P> }
  | { kind: "waiting"; attempt: number }
  | { kind: "loading"; attempt: number }
  | { kind: "error"; attempt: number; showReload: boolean };

function isBrowserOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function LazyDialogFallback({
  mode,
  showReload,
  onRetry,
  onDismiss,
}: {
  mode: "loading" | "error";
  showReload: boolean;
  onRetry: () => void;
  onDismiss?: () => void;
}) {
  const t = useT();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
  }, []);

  useEffect(() => {
    if (mode === "error") {
      (retryRef.current ?? closeRef.current ?? dialogRef.current)?.focus({ preventScroll: true });
    } else {
      (closeRef.current ?? dialogRef.current)?.focus({ preventScroll: true });
    }
  }, [mode]);

  return (
    <dialog
      ref={dialogRef}
      translate="no"
      tabIndex={-1}
      className={mode === "loading" ? "notes-dialog lazy-dialog-loading" : "notes-dialog lazy-dialog-error"}
      aria-label={mode === "loading" ? t("Loading…") : undefined}
      aria-labelledby={mode === "error" ? titleId : undefined}
      aria-busy={mode === "loading" ? true : undefined}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss?.();
      }}
      onClick={(event) => {
        if (!onDismiss || event.target !== event.currentTarget) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
          onDismiss();
        }
      }}
    >
      {mode === "loading" ? (
        <div className="lazy-dialog-loading-row">
          <p role="status" className="lazy-dialog-status">
            <LoaderCircle size={17} className="shrink-0 animate-spin" aria-hidden="true" />
            <span>{t("Loading…")}</span>
          </p>
          {onDismiss && (
            <button
              ref={closeRef}
              type="button"
              className="notion-icon-button grid shrink-0"
              aria-label={t("Close")}
              title={t("Close")}
              onClick={onDismiss}
            >
              <X size={16} />
            </button>
          )}
        </div>
      ) : (
        <>
          <h2 id={titleId}>{t("Something went wrong")}</h2>
          <p role="alert">
            {showReload
              ? t("This screen ran into a problem and stopped. Try again, or reload the page.")
              : t("Check your connection and try again.")}
          </p>
          <div className="app-error-actions">
            {onDismiss && (
              <button ref={closeRef} type="button" className="notion-button" onClick={onDismiss}>
                {t("Close")}
              </button>
            )}
            {showReload && (
              <button type="button" className="notion-button" onClick={() => window.location.reload()}>
                {t("Reload page")}
              </button>
            )}
            <button ref={retryRef} type="button" className="notion-button notion-button-primary" onClick={onRetry}>
              {t("Try again")}
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}

function LazyInlineFallback({
  mode,
  showReload,
  onRetry,
}: {
  mode: "loading" | "error";
  showReload: boolean;
  onRetry: () => void;
}) {
  const t = useT();
  const retryRef = useRef<HTMLButtonElement>(null);

  // 再試行でボタンが一度消えた後に再度失敗したとき、フォーカスが body へ落ちないよう再試行ボタンへ戻す。
  useEffect(() => {
    if (mode !== "error") return;
    if (!document.activeElement || document.activeElement === document.body) {
      retryRef.current?.focus({ preventScroll: true });
    }
  }, [mode]);

  if (mode === "loading") {
    return (
      <div className="notes-column pt-24">
        <p role="status" className="notes-loading lazy-inline-status">
          <LoaderCircle size={16} className="shrink-0 animate-spin" aria-hidden="true" />
          <span>{t("Loading…")}</span>
        </p>
      </div>
    );
  }
  return (
    <div className="notes-column pt-12">
      <div className="notion-error flex flex-wrap items-center gap-2" role="alert">
        <span className="min-w-0 flex-1">
          {showReload
            ? t("This screen ran into a problem and stopped. Try again, or reload the page.")
            : t("Check your connection and try again.")}
        </span>
        {showReload && (
          <button type="button" className="notion-button" onClick={() => window.location.reload()}>
            {t("Reload page")}
          </button>
        )}
        <button ref={retryRef} type="button" className="notion-button notion-button-primary" onClick={onRetry}>
          {t("Try again")}
        </button>
      </div>
    </div>
  );
}

// React Suspense の 300ms フォールバック滞留を避けるため、自前の状態機械で動的 import() を扱う共通ラッパー。
// ・読み込み済みなら初回コミットで本体をそのまま同期描画する（仮枠・遅延・二重履歴なし）。
// ・未読み込み時は 150ms 何も出さず、超えたら中央の軽量インジケーターを出す。
// ・失敗は記憶せず、その場で「もう一度試す」（オンラインで再試行も失敗したら「ページを再読み込み」）と閉じるを出す。
// ・サーバー描画（SSR）では常に何も描かない。
export function createLazyUi<P extends object, M>(
  source: LazyModule<M>,
  pick: (mod: M) => ComponentType<P>,
  options?: LazyUiOptions,
): LazyUiComponent<P>;
export function createLazyUi<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> } | ComponentType<P>>,
  options?: LazyUiOptions,
): LazyUiComponent<P>;
export function createLazyUi<P extends object, M = { default: ComponentType<P> } | ComponentType<P>>(
  sourceOrLoader: LazyModule<M> | (() => Promise<M>),
  pickOrOptions?: ((mod: M) => ComponentType<P>) | LazyUiOptions,
  maybeOptions?: LazyUiOptions,
): LazyUiComponent<P> {
  const source: LazyModule<M> = typeof sourceOrLoader === "function"
    ? createLazyModule(sourceOrLoader)
    : sourceOrLoader;
  const pick: (mod: M) => ComponentType<P> = typeof pickOrOptions === "function"
    ? pickOrOptions
    : (mod: M) => (typeof mod === "function" ? (mod as unknown as ComponentType<P>) : (mod as { default: ComponentType<P> }).default);
  const options: LazyUiOptions = typeof pickOrOptions === "function" ? (maybeOptions ?? {}) : (pickOrOptions ?? {});
  const delayMs = options.delayMs ?? LAZY_UI_INDICATOR_DELAY_MS;
  const isDialog = (options.kind ?? "dialog") === "dialog";

  function readCached(): ComponentType<P> | null {
    const mod = source.peek();
    return mod !== null ? pick(mod) : null;
  }

  function LazyUi(props: P & LazyUiControlProps): ReactNode {
    const { onLazyDismiss, onLazyPendingChange, ...rest } = props;
    const componentProps = rest as P;
    const isClient = typeof window !== "undefined";
    const cachedNow = isClient ? readCached() : null;
    const [initialCached] = useState(() => Boolean(cachedNow));
    const [phase, setPhase] = useState<Phase<P>>(
      () => (cachedNow ? { kind: "ready", Component: cachedNow } : { kind: "waiting", attempt: 0 }),
    );

    const readyComponent = isClient
      ? (phase.kind === "ready" ? phase.Component : cachedNow)
      : null;
    const pending = isClient && readyComponent === null;

    const phaseRef = useRef<Phase<P>["kind"]>(readyComponent ? "ready" : phase.kind);
    const shownFallbackRef = useRef(false);
    const openerRef = useRef<HTMLElement | null>(null);
    const dismissRef = useRef(onLazyDismiss);
    const pendingChangeRef = useRef(onLazyPendingChange);

    useEffect(() => {
      dismissRef.current = onLazyDismiss;
    }, [onLazyDismiss]);

    useEffect(() => {
      pendingChangeRef.current = onLazyPendingChange;
    }, [onLazyPendingChange]);

    useEffect(() => {
      const nextKind: Phase<P>["kind"] = readyComponent ? "ready" : phase.kind;
      phaseRef.current = nextKind;
      if (nextKind === "loading" || nextKind === "error") {
        shownFallbackRef.current = true;
      }
    }, [readyComponent, phase.kind]);

    // 未読み込み中・失敗時の表示が消えた（閉じた）ときに元の操作元へフォーカスを戻す。
    // 開く前に閉じた AnswerMenu の後始末（useLayoutEffect）より後に activeElement を控えるため useEffect を使う。
    useEffect(() => {
      if (!isClient || !isDialog || initialCached) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body) {
        openerRef.current = active;
      }
      return () => {
        const opener = openerRef.current;
        if (!opener || !opener.isConnected) return;
        if (
          phaseRef.current !== "ready"
          || (shownFallbackRef.current && (!document.activeElement || document.activeElement === document.body))
        ) {
          opener.focus({ preventScroll: true });
        }
      };
    }, [isClient, initialCached]);

    // 読み込み前・読み込み中・失敗中の間だけ 1 件分の履歴目印を持つ。
    // 本体へ切り替わる同じコミットでこちらが外れて本体の useBackToClose が載るため、履歴は二重にならない。
    const handleDismiss = useCallback(() => dismissRef.current?.(), []);
    const hasDismiss = Boolean(onLazyDismiss);
    useBackToClose(pending && isDialog && hasDismiss, handleDismiss);

    useEffect(() => {
      if (!pending || !pendingChangeRef.current) return;
      pendingChangeRef.current(true);
      return () => {
        pendingChangeRef.current?.(false);
      };
    }, [pending]);

    const loadAttempt = pending && (phase.kind === "waiting" || phase.kind === "loading") ? phase.attempt : null;
    useEffect(() => {
      if (loadAttempt === null) return;
      let cancelled = false;
      const timer = loadAttempt === 0
        ? setTimeout(() => {
            if (!cancelled) {
              setPhase((current) => (
                current.kind === "waiting" && current.attempt === loadAttempt
                  ? { kind: "loading", attempt: loadAttempt }
                  : current
              ));
            }
          }, delayMs)
        : null;

      source.load().then(
        (mod) => {
          if (timer !== null) clearTimeout(timer);
          if (cancelled) return;
          setPhase({ kind: "ready", Component: pick(mod) });
        },
        () => {
          if (timer !== null) clearTimeout(timer);
          if (cancelled) return;
          setPhase({
            kind: "error",
            attempt: loadAttempt,
            showReload: loadAttempt > 0 && isBrowserOnline(),
          });
        },
      );

      return () => {
        cancelled = true;
        if (timer !== null) clearTimeout(timer);
      };
    }, [loadAttempt]);

    const retry = useCallback(() => {
      setPhase((current) => ({
        kind: "loading",
        attempt: (current.kind === "ready" ? 0 : current.attempt) + 1,
      }));
    }, []);

    if (!isClient) return null;
    if (readyComponent) return createElement(readyComponent, componentProps);
    if (phase.kind === "waiting") return null;

    if (!isDialog) {
      return (
        <LazyInlineFallback
          mode={phase.kind === "error" ? "error" : "loading"}
          showReload={phase.kind === "error" && phase.showReload}
          onRetry={retry}
        />
      );
    }

    return (
      <LazyDialogFallback
        mode={phase.kind === "error" ? "error" : "loading"}
        showReload={phase.kind === "error" && phase.showReload}
        onRetry={retry}
        onDismiss={hasDismiss ? () => { handleDismiss(); } : undefined}
      />
    );
  }

  const wrapped = LazyUi as LazyUiComponent<P>;
  wrapped.preload = () => source.preload().then((mod) => (mod !== null ? pick(mod) : null));
  wrapped.peek = readCached;
  return wrapped;
}
