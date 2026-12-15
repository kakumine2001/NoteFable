import { getDialogCacheEpoch, PROJECTS_CHANGED_EVENT } from "@/lib/dialog-cache";
import { announcePageListChanged, subscribeRemotePageListChanges } from "@/lib/page-list-sync";
import { NATIVE_CACHE_SCOPE_EVENT, subscribePersistentCacheWipe } from "@/lib/persistent-cache";
import { PAGES_TRASHED_EVENT } from "@/lib/page-assistant-events";
import { getIdentityRevision, subscribeCrossTabIdentityChange } from "@/lib/web-identity";
import type { NotePageSummary } from "@/types/notes";

// ワークスペースのページ一覧（GET /api/pages）を読むクライアント共用ヘルパー。
// - 時刻が重なる複数の呼び出しは 1 本の GET /api/pages に相乗りし、完了済みの応答は再利用しない（毎回サーバーへ確認する）。
// - 呼び出しごとの AbortSignal はその呼び出しだけを中断し、他の相乗り先の通信は止めない（全員が離れたときだけ止める）。
// - 取得中に識別子が変わったら（dialog-cache の世代、別タブの識別子変更、永続キャッシュの消去、アプリの cacheScope 変更）、
//   進行中の取得を破棄し、前の識別子の応答を呼び出し側へ絶対に渡さない。待っていた呼び出しは今の識別子で取り直す
//   （呼び出しごとに 2 回まで。それでも識別子が変わり続けたときだけ { status: "stale" } を返す）。
// - このクライアント自身のページ・プロジェクト変更（イベント通知および markWorkspacePageListMutated）の後に始まった読み直しは、
//   変更前に出た通信へ相乗りせず新しく取り直す。同じブラウザの別タブからの変更の知らせ（page-list-sync.ts）の後も同じ。
// - markWorkspacePageListMutated は、同じブラウザの別タブにも「一覧が変わった」と知らせる（page-list-sync.ts）。

const PAGE_LIST_URL = "/api/pages";

export type WorkspacePageListResult =
  | { status: "ok"; pages: NotePageSummary[] }
  | { status: "stale" };

export type WorkspacePageListOptions = {
  signal?: AbortSignal;
};

export class WorkspacePageListError extends Error {
  readonly status: number | null;
  readonly serverMessage: string | null;

  constructor(
    message: string,
    options: { status?: number | null; serverMessage?: string | null; cause?: unknown } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "WorkspacePageListError";
    this.status = options.status ?? null;
    this.serverMessage = options.serverMessage ?? null;
  }
}

export function workspacePageListErrorMessage(error: unknown, fallback: string | (() => string)): string {
  const resolveFallback = () => (typeof fallback === "function" ? fallback() : fallback);
  if (error instanceof WorkspacePageListError) {
    return error.serverMessage || resolveFallback();
  }
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return resolveFallback();
}

type JobOutcome =
  | { kind: "ok"; pages: NotePageSummary[] }
  | { kind: "stale" }
  | { kind: "error"; error: unknown };

type InflightJob = {
  epoch: number;
  controller: AbortController;
  waiters: number;
  finished: boolean;
  promise: Promise<JobOutcome>;
};

let epoch = 0;
let trackedDialogEpoch: number | null = null;
let trackedRevision: number | null = null;
let inflight: InflightJob | null = null;
const activeJobs = new Set<InflightJob>();

let boundWindow: Window | null = null;
let unsubscribeCrossTab: (() => void) | null = null;
let unsubscribePersistentWipe: (() => void) | null = null;
let unsubscribeRemoteChanges: (() => void) | null = null;

function abortError(signal: AbortSignal): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

function invalidateJobs() {
  epoch += 1;
  inflight = null;
  for (const job of [...activeJobs]) {
    if (!job.finished) job.controller.abort();
  }
}

function onIdentityInvalidated() {
  trackedDialogEpoch = getDialogCacheEpoch();
  trackedRevision = getIdentityRevision();
  invalidateJobs();
}

function onPageMutated() {
  // 変更前に出た進行中の取得はそのまま元の呼び出し側へ返すが、変更後の新規呼び出しは相乗りさせない。
  inflight = null;
}

function detachWindowListeners() {
  if (boundWindow && typeof boundWindow.removeEventListener === "function") {
    boundWindow.removeEventListener(NATIVE_CACHE_SCOPE_EVENT, onIdentityInvalidated);
    boundWindow.removeEventListener("notefable:page-created", onPageMutated);
    boundWindow.removeEventListener("notefable:page-updated", onPageMutated);
    boundWindow.removeEventListener("notefable:page-meta", onPageMutated);
    boundWindow.removeEventListener(PAGES_TRASHED_EVENT, onPageMutated);
    boundWindow.removeEventListener(PROJECTS_CHANGED_EVENT, onPageMutated);
  }
  boundWindow = null;
}

function bindIdentitySources() {
  if (!unsubscribePersistentWipe) {
    unsubscribePersistentWipe = subscribePersistentCacheWipe(onIdentityInvalidated);
  }
  if (typeof window === "undefined") return;
  if (!unsubscribeRemoteChanges) {
    unsubscribeRemoteChanges = subscribeRemotePageListChanges(onPageMutated);
  }
  if (boundWindow === window && unsubscribeCrossTab) return;
  detachWindowListeners();
  unsubscribeCrossTab?.();
  boundWindow = window;
  unsubscribeCrossTab = subscribeCrossTabIdentityChange(onIdentityInvalidated);
  if (typeof window.addEventListener === "function") {
    window.addEventListener(NATIVE_CACHE_SCOPE_EVENT, onIdentityInvalidated);
    window.addEventListener("notefable:page-created", onPageMutated);
    window.addEventListener("notefable:page-updated", onPageMutated);
    window.addEventListener("notefable:page-meta", onPageMutated);
    window.addEventListener(PAGES_TRASHED_EVENT, onPageMutated);
    window.addEventListener(PROJECTS_CHANGED_EVENT, onPageMutated);
  }
}

// 読み書きの前後に必ず呼ぶ。dialog-cache の世代を先に読むことで、別タブ通知の登録順も dialog-cache → 本モジュールの順になる。
function syncIdentity() {
  const nextDialogEpoch = getDialogCacheEpoch();
  const nextRevision = getIdentityRevision();
  bindIdentitySources();
  if (trackedDialogEpoch === null || trackedRevision === null) {
    trackedDialogEpoch = nextDialogEpoch;
    trackedRevision = nextRevision;
    return;
  }
  if (nextDialogEpoch !== trackedDialogEpoch || nextRevision !== trackedRevision) {
    const revisionReset = nextRevision < trackedRevision;
    trackedDialogEpoch = nextDialogEpoch;
    trackedRevision = nextRevision;
    if (revisionReset && typeof window !== "undefined") {
      unsubscribeCrossTab?.();
      unsubscribeCrossTab = subscribeCrossTabIdentityChange(onIdentityInvalidated);
    }
    invalidateJobs();
  }
}

// 識別子が変わったときに進行中のページ一覧取得を破棄する（preview-cache 側の世代更新など、dialog-cache 以外の経路向け）。
export function invalidateWorkspacePageList() {
  onIdentityInvalidated();
}

// このクライアント自身のページ・プロジェクト変更（成功・失敗を問わず応答が確定した時点）で呼ぶ。
// 変更前に始まった進行中の取得はそのまま元の呼び出し側へ返しつつ、以降の呼び出しは新しく取り直させる。
// 同じブラウザの別タブにも知らせ、表示中の一覧を読み直してもらう（page-list-sync.ts）。
export function markWorkspacePageListMutated() {
  onPageMutated();
  announcePageListChanged();
}

async function executeFetch(startedEpoch: number, signal: AbortSignal): Promise<JobOutcome> {
  try {
    const response = await fetch(PAGE_LIST_URL, { cache: "no-store", signal });
    const data: unknown = await response.json().catch(() => null);
    syncIdentity();
    if (startedEpoch !== epoch) return { kind: "stale" };
    const list = data && typeof data === "object" ? (data as { pages?: unknown }).pages : undefined;
    if (!response.ok || !Array.isArray(list)) {
      const rawError = data && typeof data === "object" ? (data as { error?: unknown }).error : undefined;
      const serverMessage = typeof rawError === "string" && rawError ? rawError : null;
      return {
        kind: "error",
        error: new WorkspacePageListError(
          serverMessage ?? "Could not load workspace pages.",
          { status: response.status, serverMessage },
        ),
      };
    }
    return { kind: "ok", pages: list as NotePageSummary[] };
  } catch (caught) {
    syncIdentity();
    if (startedEpoch !== epoch) return { kind: "stale" };
    return { kind: "error", error: caught };
  }
}

// 取得中に識別子が変わった呼び出しを、今の識別子で取り直す回数の上限。識別子が変わり続けても回り続けないようにする。
const MAX_STALE_RESTARTS = 2;

// 今の識別子で進行中の取得に相乗りする。無ければ新しく始める。
function joinCurrentJob(): InflightJob {
  let job = inflight;
  if (!job || job.epoch !== epoch) {
    const startedEpoch = epoch;
    const controller = new AbortController();
    const created: InflightJob = {
      epoch: startedEpoch,
      controller,
      waiters: 0,
      finished: false,
      promise: Promise.resolve({ kind: "stale" }),
    };
    activeJobs.add(created);
    inflight = created;
    created.promise = executeFetch(startedEpoch, controller.signal).then((outcome) => {
      created.finished = true;
      activeJobs.delete(created);
      if (inflight === created) inflight = null;
      return outcome;
    });
    job = created;
  }
  job.waiters += 1;
  return job;
}

export function fetchWorkspacePageList(options: WorkspacePageListOptions = {}): Promise<WorkspacePageListResult> {
  syncIdentity();
  const { signal } = options;
  if (signal?.aborted) {
    return Promise.reject(abortError(signal));
  }

  return new Promise<WorkspacePageListResult>((resolve, reject) => {
    let joined = joinCurrentJob();
    let restarts = 0;
    let settled = false;
    const onAbort = () => {
      if (settled || !signal) return;
      settled = true;
      joined.waiters -= 1;
      if (!joined.finished && joined.waiters === 0) {
        if (inflight === joined) inflight = null;
        joined.controller.abort();
      }
      reject(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const follow = (job: InflightJob) => {
      void job.promise.then((outcome) => {
        if (settled) return;
        if (outcome.kind === "stale" && restarts < MAX_STALE_RESTARTS) {
          // 前の識別子で出した応答は捨て、今の識別子で取り直す。呼び出し側を待たせたままにしない。
          restarts += 1;
          syncIdentity();
          joined = joinCurrentJob();
          follow(joined);
          return;
        }
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        if (outcome.kind === "ok") resolve({ status: "ok", pages: outcome.pages.slice() });
        else if (outcome.kind === "stale") resolve({ status: "stale" });
        else reject(outcome.error);
      });
    };
    follow(joined);
  });
}

export function resetWorkspacePageListForTests() {
  detachWindowListeners();
  unsubscribeCrossTab?.();
  unsubscribeCrossTab = null;
  unsubscribePersistentWipe?.();
  unsubscribePersistentWipe = null;
  unsubscribeRemoteChanges?.();
  unsubscribeRemoteChanges = null;
  trackedDialogEpoch = null;
  trackedRevision = null;
  invalidateJobs();
  activeJobs.clear();
}
