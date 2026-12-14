"use client";

import { LoaderCircle, WifiOff, X } from "lucide-react";
import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
  type RefObject,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useT } from "@/components/i18n-provider";
import { reloadPage } from "@/lib/chunk-load-error";
import { NETWORK_FAILURE_MESSAGE } from "@/lib/i18n/translate";
import { isDataSaverConnection } from "@/lib/idle-preload";
import { keepDraftsForReload } from "@/lib/pending-draft";
import { useBackToClose } from "@/lib/use-back-to-close";

// 遅延読み込みダイアログで、読み込み中インジケーターを出すまでの猶予（速い読み込みでは何も出さない）。
export const LAZY_UI_INDICATOR_DELAY_MS = 150;

export type LazyUiKind = "dialog" | "inline" | "frame";

export type LazyUiFallbackMode = "loading" | "error";

export type LazyUiOptions<P extends object = object> = {
  /** 読み込み中表示を出すまでの待ち時間（既定 150ms）。 */
  delayMs?: number;
  /**
   * "dialog" は <dialog> の中央表示（背景・Esc・戻る・フォーカス復帰付き）。"inline" は本文領域内。
   * "frame" は呼び出し側の枠（サイドパネル・スマホのシートなど）の中に renderFallback で描く。閉じる・戻る・Esc・フォーカスは呼び出し側が持つ。
   */
  kind?: LazyUiKind;
  /**
   * "dialog" の仮表示（読み込み中・失敗）を document.body に出す。本体が自分で body へ portal するダイアログ用で、
   * 仮表示も本体と同じ場所に置く（幅によって隠れるサイドバーや入力欄の中に置くと、親が隠れたときに一緒に見えなくなる）。
   */
  portal?: boolean;
  /**
   * キーボードで開いてすぐ打ち込む "dialog"（検索）用。未読み込みで開いたら、すぐ元の入力欄からフォーカスを外し（打った文字が下書きやタイトルに入らない）、
   * 読み込み中・失敗の仮表示では「閉じる」ではなく小窓そのものにフォーカスを置く（打ち続けた Space・Enter で閉じない）。閉じたらフォーカスは元へ戻す。
   */
  captureFocus?: boolean;
  /** kind "frame" の仮表示（読み込み中・失敗）。本体に渡すのと同じ props を受け取る。null を返せば何も出さない（閉じている間など）。 */
  renderFallback?: (mode: LazyUiFallbackMode, props: P) => ReactNode;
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
// ここでは失敗した Promise を覚えないが、バンドラーの実行時は一度失敗した断片（チャンク）を覚えたままにする
// （Turbopack は失敗した断片の Promise をそのまま返し、通信をやり直さない）。同じページの中での取り直しは効かない。
// だから失敗したら「ページを再読み込み」を出し（下の仮表示）、先読みは失敗しやすいとき（オフライン・省データ・低速回線）には始めない。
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
    // 先読みは見込みで行うもの。オフライン中に始めると失敗を覚えさせてしまい、つながった後も開けなくなるので見送る。
    if (isDataSaverConnection()) return Promise.resolve(null);
    return load().catch(() => null);
  }

  function peek(): M | null {
    return cached;
  }

  return { load, preload, peek };
}

function subscribeOnline(onChange: () => void) {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
  };
}

// 読み込み中の表示で使う、いまオフラインか（サーバー描画とオンラインは false）。
// オフラインの間はチャンクのやり直しが接続を待つ（chunk-retry.ts）ので、読み込み中のまま止まって見える。
// その間は「読み込み中」の代わりに接続の案内を出し、つながればそのまま読み込み中に戻って本体が開く（再読み込みは要らない）。
export function useOffline() {
  return useSyncExternalStore(subscribeOnline, () => navigator.onLine === false, () => false);
}

// 読み込み中の状態の行（中央の小窓・呼び出し側の枠・本文領域で共通）。オフラインなら接続の案内に替える。
function LazyLoadingStatus({ className, iconSize }: { className: string; iconSize: number }) {
  const t = useT();
  const offline = useOffline();
  return (
    <p role="status" className={className}>
      {offline
        ? <WifiOff size={iconSize} className="shrink-0" aria-hidden="true" />
        : <LoaderCircle size={iconSize} className="shrink-0 animate-spin" aria-hidden="true" />}
      <span>{t(offline ? NETWORK_FAILURE_MESSAGE : "Loading…")}</span>
    </p>
  );
}

type Phase<P extends object> =
  | { kind: "ready"; Component: ComponentType<P> }
  | { kind: "waiting" }
  | { kind: "loading" }
  | { kind: "error" };

function LazyDialogFallback({
  mode,
  onDismiss,
  focusDialog = false,
}: {
  mode: "loading" | "error";
  onDismiss?: () => void;
  focusDialog?: boolean;
}) {
  const t = useT();
  const offline = useOffline();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open && typeof dialog.showModal === "function") dialog.showModal();
    // showModal は最初のボタン（閉じる）にフォーカスを置くので、同じコミットのうちに小窓そのものへ移す（captureFocus）。
    if (focusDialog) dialog.focus({ preventScroll: true });
    return () => {
      if (dialog.open && typeof dialog.close === "function") dialog.close();
    };
    // focusDialog は 1 つのラッパーの中で変わらない（createLazyUi の options から決まる）ので、開くのはマウント時の 1 回だけ。
  }, [focusDialog]);

  useEffect(() => {
    if (mode === "error") keepDraftsForReload();
    if (focusDialog) {
      // Tab で移った「閉じる」は失敗表示への切り替えで外れるので、あらためて小窓へ戻す。
      dialogRef.current?.focus({ preventScroll: true });
      return;
    }
    if (mode === "error") {
      // 最初のフォーカスは一番安全な「閉じる」に置く。再読み込みはオフラインだとアプリごと失い、入力途中の内容も消えるため、Enter 一つでは起こさない。
      (closeRef.current ?? reloadRef.current ?? dialogRef.current)?.focus({ preventScroll: true });
    } else {
      (closeRef.current ?? dialogRef.current)?.focus({ preventScroll: true });
    }
  }, [mode, focusDialog]);

  return (
    <dialog
      ref={dialogRef}
      translate="no"
      tabIndex={-1}
      className={mode === "loading" ? "notes-dialog lazy-dialog-loading" : "notes-dialog lazy-dialog-error"}
      aria-label={mode === "loading" ? t(offline ? NETWORK_FAILURE_MESSAGE : "Loading…") : undefined}
      aria-labelledby={mode === "error" ? titleId : undefined}
      aria-busy={mode === "loading" && !offline ? true : undefined}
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
      <LazyFallbackContent mode={mode} onDismiss={onDismiss} titleId={titleId} closeRef={closeRef} reloadRef={reloadRef} />
    </dialog>
  );
}

// 読み込み中（状態の表示と閉じる）・失敗（ページを再読み込みと閉じる）の中身。中央のダイアログと呼び出し側の枠で共通。
function LazyFallbackContent({
  mode,
  onDismiss,
  titleId,
  closeRef,
  reloadRef,
}: {
  mode: LazyUiFallbackMode;
  onDismiss?: () => void;
  titleId: string;
  closeRef: RefObject<HTMLButtonElement | null>;
  reloadRef: RefObject<HTMLButtonElement | null>;
}) {
  const t = useT();
  if (mode === "loading") {
    return (
      <div className="lazy-dialog-loading-row">
        <LazyLoadingStatus className="lazy-dialog-status" iconSize={17} />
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
    );
  }
  return (
    <>
      <h2 id={titleId}>{t("Something went wrong")}</h2>
      <p role="alert">{t("Check your connection, then reload the page.")}</p>
      <div className="app-error-actions">
        {onDismiss && (
          <button ref={closeRef} type="button" className="notion-button" onClick={onDismiss}>
            {t("Close")}
          </button>
        )}
        {/* 取り直しはページを読み直さないと効かない（createLazyModule の説明）。効かない「もう一度試す」は置かない。 */}
        <button ref={reloadRef} type="button" className="notion-button notion-button-primary" onClick={reloadPage}>
          {t("Reload page")}
        </button>
      </div>
    </>
  );
}

// kind "frame" の呼び出し側が、自分の枠（サイドパネル・シート）の中に置く共通の仮表示。文言とボタンは中央のダイアログと同じ。
// autoFocus のときは閉じるボタン（失敗時も一番安全な「閉じる」）へフォーカスを置く。スマホのシートなど、開いただけでフォーカスを動かさない枠では false にする。
export function LazyFrameFallback({
  mode,
  onDismiss,
  autoFocus = true,
}: {
  mode: LazyUiFallbackMode;
  onDismiss?: () => void;
  autoFocus?: boolean;
}) {
  const offline = useOffline();
  const closeRef = useRef<HTMLButtonElement>(null);
  const reloadRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  useEffect(() => {
    if (mode === "error") keepDraftsForReload();
    if (!autoFocus) return;
    (closeRef.current ?? reloadRef.current)?.focus({ preventScroll: true });
  }, [mode, autoFocus]);

  return (
    <div
      translate="no"
      className={mode === "loading" ? "lazy-frame-fallback is-loading" : "lazy-frame-fallback is-error"}
      role={mode === "error" ? "group" : undefined}
      aria-busy={mode === "loading" && !offline ? true : undefined}
      aria-labelledby={mode === "error" ? titleId : undefined}
    >
      <LazyFallbackContent mode={mode} onDismiss={onDismiss} titleId={titleId} closeRef={closeRef} reloadRef={reloadRef} />
    </div>
  );
}

function LazyInlineFallback({ mode }: { mode: "loading" | "error" }) {
  const t = useT();
  // 再読み込みを勧めたので、ブラウザの再読み込みでも入力欄の本文を預ける（pending-draft.ts）。
  useEffect(() => {
    if (mode === "error") keepDraftsForReload();
  }, [mode]);

  if (mode === "loading") {
    return (
      <div className="notes-column pt-24">
        <LazyLoadingStatus className="notes-loading lazy-inline-status" iconSize={16} />
      </div>
    );
  }
  return (
    <div className="notes-column pt-12">
      <div className="notion-error flex flex-wrap items-center gap-2" role="alert">
        <span className="min-w-0 flex-1">{t("Check your connection, then reload the page.")}</span>
        <button type="button" className="notion-button notion-button-primary" onClick={reloadPage}>
          {t("Reload page")}
        </button>
      </div>
    </div>
  );
}

// React Suspense の 300ms フォールバック滞留を避けるため、自前の状態機械で動的 import() を扱う共通ラッパー。
// ・読み込み済みなら初回コミットで本体をそのまま同期描画する（仮枠・遅延・二重履歴なし）。
// ・未読み込み時は 150ms 何も出さず、超えたら中央の軽量インジケーターを出す。
// ・失敗したら、その場で「ページを再読み込み」と閉じるを出す（同じページの中では取り直せないため。createLazyModule の説明）。
// ・kind "frame" は仮表示を呼び出し側の枠に任せる（履歴・フォーカスには触れない）。
// ・サーバー描画（SSR）では常に何も描かない。
export function createLazyUi<P extends object, M>(
  source: LazyModule<M>,
  pick: (mod: M) => ComponentType<P>,
  options?: LazyUiOptions<P>,
): LazyUiComponent<P>;
export function createLazyUi<P extends object>(
  loader: () => Promise<{ default: ComponentType<P> } | ComponentType<P>>,
  options?: LazyUiOptions<P>,
): LazyUiComponent<P>;
export function createLazyUi<P extends object, M = { default: ComponentType<P> } | ComponentType<P>>(
  sourceOrLoader: LazyModule<M> | (() => Promise<M>),
  pickOrOptions?: ((mod: M) => ComponentType<P>) | LazyUiOptions<P>,
  maybeOptions?: LazyUiOptions<P>,
): LazyUiComponent<P> {
  const source: LazyModule<M> = typeof sourceOrLoader === "function"
    ? createLazyModule(sourceOrLoader)
    : sourceOrLoader;
  const pick: (mod: M) => ComponentType<P> = typeof pickOrOptions === "function"
    ? pickOrOptions
    : (mod: M) => (typeof mod === "function" ? (mod as unknown as ComponentType<P>) : (mod as { default: ComponentType<P> }).default);
  const options: LazyUiOptions<P> = typeof pickOrOptions === "function" ? (maybeOptions ?? {}) : (pickOrOptions ?? {});
  const delayMs = options.delayMs ?? LAZY_UI_INDICATOR_DELAY_MS;
  const isDialog = (options.kind ?? "dialog") === "dialog";
  const portalFallback = isDialog && options.portal === true;
  const captureFocus = isDialog && options.captureFocus === true;
  const isFrame = options.kind === "frame";
  const renderFallback = options.renderFallback;

  function readCached(): ComponentType<P> | null {
    const mod = source.peek();
    return mod !== null ? pick(mod) : null;
  }

  function LazyUi(props: P & LazyUiControlProps): ReactNode {
    const { onLazyDismiss, onLazyPendingChange, ...rest } = props;
    const componentProps = rest as P;
    const isClient = typeof window !== "undefined";
    const cachedNow = isClient ? readCached() : null;
    const [initialCached] = useState(Boolean(cachedNow));
    const [phase, setPhase] = useState<Phase<P>>(
      cachedNow ? { kind: "ready", Component: cachedNow } : { kind: "waiting" },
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
        if (captureFocus) {
          active.blur();
          // 自分でフォーカスを外したので、仮表示を出す前に本体へ替わったときも、閉じたら元へ戻す。
          shownFallbackRef.current = true;
        }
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

    // 待機中 → 読み込み中の表示切り替えでは取り直さない（どちらも同じ 1 回の読み込み）。
    const loadPending = pending && (phase.kind === "waiting" || phase.kind === "loading");
    useEffect(() => {
      if (!loadPending) return;
      let cancelled = false;
      const timer = setTimeout(() => {
        if (!cancelled) {
          setPhase((current) => (current.kind === "waiting" ? { kind: "loading" } : current));
        }
      }, delayMs);

      source.load().then(
        (mod) => {
          clearTimeout(timer);
          if (cancelled) return;
          setPhase({ kind: "ready", Component: pick(mod) });
        },
        () => {
          clearTimeout(timer);
          if (cancelled) return;
          setPhase({ kind: "error" });
        },
      );

      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }, [loadPending]);

    if (!isClient) return null;
    if (readyComponent) return createElement(readyComponent, componentProps);
    if (phase.kind === "waiting") return null;

    if (isFrame) {
      return renderFallback ? renderFallback(phase.kind === "error" ? "error" : "loading", componentProps) : null;
    }

    if (!isDialog) {
      return <LazyInlineFallback mode={phase.kind === "error" ? "error" : "loading"} />;
    }

    const fallback = (
      <LazyDialogFallback
        mode={phase.kind === "error" ? "error" : "loading"}
        onDismiss={hasDismiss ? () => { handleDismiss(); } : undefined}
        focusDialog={captureFocus}
      />
    );
    return portalFallback ? createPortal(fallback, document.body) : fallback;
  }

  const wrapped = LazyUi as LazyUiComponent<P>;
  wrapped.preload = () => source.preload().then((mod) => (mod !== null ? pick(mod) : null));
  wrapped.peek = readCached;
  return wrapped;
}
