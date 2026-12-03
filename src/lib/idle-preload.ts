import { pageKindFeatures, pageKindOf, type PageKind } from "@/lib/page-kinds";
import type { NotePageSummary } from "@/types/notes";

type NetworkInformationLike = {
  saveData?: boolean;
  effectiveType?: string;
};

type NavigatorLike = {
  onLine?: boolean;
  connection?: NetworkInformationLike;
};

type IdleWindowLike = {
  requestAnimationFrame?: (callback: FrameRequestCallback) => number;
  cancelAnimationFrame?: (handle: number) => void;
  requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
  matchMedia?: (query: string) => { matches: boolean };
};

export type IdleTaskOptions = {
  delayMs?: number;
  timeoutMs?: number;
  fallbackDelayMs?: number;
};

export type StaggeredIdleTaskOptions = IdleTaskOptions & {
  staggerMs?: number;
};

// 省データ設定・低速回線（2G / slow-2g）・オフライン時は、空き時間の先読みをすべて見送る。
export function isDataSaverConnection(
  nav: NavigatorLike | undefined = typeof navigator === "undefined"
    ? undefined
    : (navigator as unknown as NavigatorLike),
): boolean {
  if (!nav) return false;
  if (nav.onLine === false) return true;
  const connection = nav.connection;
  if (!connection) return false;
  return (
    connection.saveData === true ||
    connection.effectiveType === "slow-2g" ||
    connection.effectiveType === "2g"
  );
}

// スマホ・タブレットなどポインターのホバーが無いタッチ主体の端末か。
export function isTouchPrimaryDevice(
  win: Pick<IdleWindowLike, "matchMedia"> | undefined = typeof window === "undefined" ? undefined : window,
): boolean {
  if (!win || typeof win.matchMedia !== "function") return false;
  return win.matchMedia("(hover: none), (pointer: coarse)").matches;
}

// 初回描画（first paint）を邪魔しないよう、1 フレーム描画後 + 任意の待機 + ブラウザのアイドル枠で処理を実行する。
// 省データ回線では何もしない。返り値で予約をすべて取り消せる。
export function scheduleIdleTask(
  task: () => void,
  { delayMs = 0, timeoutMs = 4000, fallbackDelayMs = 800 }: IdleTaskOptions = {},
): () => void {
  if (typeof window === "undefined" || isDataSaverConnection()) return () => {};
  const win = window as unknown as IdleWindowLike;
  let cancelled = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let idleId: number | null = null;

  const run = () => {
    if (cancelled || isDataSaverConnection()) return;
    task();
  };

  const scheduleIdle = () => {
    if (cancelled || isDataSaverConnection()) return;
    if (typeof win.requestIdleCallback === "function") {
      idleId = win.requestIdleCallback(() => {
        idleId = null;
        run();
      }, { timeout: timeoutMs });
      return;
    }
    timerId = setTimeout(() => {
      timerId = null;
      run();
    }, fallbackDelayMs);
  };

  const afterPaint = () => {
    if (cancelled || isDataSaverConnection()) return;
    timerId = setTimeout(() => {
      timerId = null;
      scheduleIdle();
    }, delayMs);
  };

  if (typeof win.requestAnimationFrame === "function") {
    rafId = win.requestAnimationFrame(() => {
      rafId = null;
      afterPaint();
    });
  } else {
    afterPaint();
  }

  return () => {
    cancelled = true;
    if (rafId !== null && typeof win.cancelAnimationFrame === "function") {
      win.cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (idleId !== null && typeof win.cancelIdleCallback === "function") {
      win.cancelIdleCallback(idleId);
      idleId = null;
    }
  };
}

// 複数の軽い先読み（例: タッチ端末での各エディターチャンク）を 1 件ずつ間隔を空けてアイドル枠に並べる。
export function scheduleStaggeredIdleTasks(
  tasks: readonly (() => void)[],
  { delayMs = 0, staggerMs = 1200, timeoutMs = 4000, fallbackDelayMs = 800 }: StaggeredIdleTaskOptions = {},
): () => void {
  if (!tasks.length || typeof window === "undefined" || isDataSaverConnection()) return () => {};
  let cancelled = false;
  let cancelCurrent: (() => void) | null = null;

  const scheduleAt = (index: number) => {
    if (cancelled || index >= tasks.length || isDataSaverConnection()) return;
    cancelCurrent = scheduleIdleTask(
      () => {
        cancelCurrent = null;
        if (cancelled) return;
        tasks[index]();
        scheduleAt(index + 1);
      },
      {
        delayMs: index === 0 ? delayMs : staggerMs,
        timeoutMs,
        fallbackDelayMs,
      },
    );
  };

  scheduleAt(0);
  return () => {
    cancelled = true;
    cancelCurrent?.();
    cancelCurrent = null;
  };
}

// タッチ端末でワークスペースを開いているときに、どの種類のエディターを優先して温めるかを決める。
// 絞り込み中（Whiteboards / Slides / Notes）はその種類だけ。
// それ以外は、ユーザーのページから最近更新された順に存在する種類を重複なく並べる（空なら軽量な note のみ）。
export function planTouchEditorWarmupKinds(
  pages: readonly Pick<NotePageSummary, "kind" | "updatedAt">[],
  activeFilter?: PageKind | null,
): PageKind[] {
  if (activeFilter) {
    return pageKindFeatures(activeFilter).editor ? [activeFilter] : [];
  }
  const ordered: PageKind[] = [];
  const seen = new Set<PageKind>();
  const byRecent = [...pages].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const page of byRecent) {
    const kind = pageKindOf(page);
    if (seen.has(kind) || !pageKindFeatures(kind).editor) continue;
    seen.add(kind);
    ordered.push(kind);
  }
  if (!ordered.length && pageKindFeatures("note").editor) ordered.push("note");
  return ordered;
}
