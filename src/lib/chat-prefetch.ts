import { isDataSaverConnection, isTouchPrimaryDevice, scheduleIdleTask, type IdleTaskOptions } from "@/lib/idle-preload";
import { getIdentityRevision, hasEstablishedIdentity } from "@/lib/web-identity";
import type { Session } from "@/types/chat";

export const IDLE_CHAT_PREFETCH_LIMIT = 3;
export const CHAT_PREFETCH_HOVER_DELAY_MS = 80;
export const MAX_CONCURRENT_CHAT_PREFETCHES = 2;
export const IDLE_CHAT_PREFETCH_OPTIONS: Readonly<IdleTaskOptions> = {
  delayMs: 600,
  timeoutMs: 4000,
  fallbackDelayMs: 1200,
};

export type PrefetchableSession = Pick<Session, "id" | "pinned" | "position" | "projectId" | "updatedAt">;

export type ChatPrefetchState = {
  activeSessionId: string | null;
  cachedSessionIds: ReadonlySet<string> | Readonly<Record<string, unknown>>;
  busySessionIds: ReadonlySet<string>;
  inflightSessionIds: ReadonlySet<string>;
};

export type ChatPrefetchStartInput = ChatPrefetchState & {
  sessionIdsInList: ReadonlySet<string>;
  maxConcurrent?: number;
};

export type ChatPrefetchWriteGuardInput = {
  sessionId: string;
  startedIdentityRevision: number;
  currentIdentityRevision: number;
  sessionIdsInList: ReadonlySet<string>;
  activeSessionId: string | null;
  hasCacheEntry: boolean;
  isBusy: boolean;
};

function hasEntry(collection: ReadonlySet<string> | Readonly<Record<string, unknown>>, id: string): boolean {
  if (collection instanceof Set) return collection.has(id);
  return Object.prototype.hasOwnProperty.call(collection, id);
}

function updatedAtMs(value?: string): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

// サイドバーと同じ順（ピン留め → position 昇順 → 更新日時の新しい順、同値は元の並びを維持）。
export function orderSessionsForPrefetch<T extends PrefetchableSession>(sessions: readonly T[]): T[] {
  return [...sessions].sort(
    (a, b) =>
      Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
      (a.position ?? 0) - (b.position ?? 0) ||
      updatedAtMs(b.updatedAt) - updatedAtMs(a.updatedAt),
  );
}

// サイドバーのチャット一覧に表示される行かどうか（chat-sidebar.tsx の pinnedSessions + looseSessions と一致）。
// プロジェクト一覧の読み込み完了前は、未ピン留めかつ projectId を持つ会話を安全側に倒して除外する。
export function isSidebarVisibleSession(
  session: Pick<PrefetchableSession, "pinned" | "projectId">,
  knownProjectIds?: ReadonlySet<string> | null,
): boolean {
  if (session.pinned) return true;
  if (!session.projectId) return true;
  if (!knownProjectIds) return false;
  return !knownProjectIds.has(session.projectId);
}

// サイドバーに表示されるチャット一覧の先頭 limit 件（ピン留め行 → プロジェクト外の通常行、重複 ID を除く）。
export function selectTopChatSessionIds(
  sessions: readonly PrefetchableSession[],
  limit = IDLE_CHAT_PREFETCH_LIMIT,
  knownProjectIds?: ReadonlySet<string> | null,
): string[] {
  if (limit <= 0 || sessions.length === 0) return [];
  const ordered = orderSessionsForPrefetch(sessions);
  const top: string[] = [];
  const seen = new Set<string>();
  for (const session of ordered) {
    if (!session.id || seen.has(session.id)) continue;
    if (!isSidebarVisibleSession(session, knownProjectIds)) continue;
    seen.add(session.id);
    top.push(session.id);
    if (top.length >= limit) break;
  }
  return top;
}

// アイドル時に先読みする候補：サイドバー表示一覧の先頭 limit 件から、既にキャッシュ済み（空配列含む）・表示中・生成／送信中・取得中の会話を除外する。
export function selectIdleChatPrefetchIds(
  sessions: readonly PrefetchableSession[],
  state: ChatPrefetchState,
  limit = IDLE_CHAT_PREFETCH_LIMIT,
  knownProjectIds?: ReadonlySet<string> | null,
): string[] {
  return selectTopChatSessionIds(sessions, limit, knownProjectIds).filter(
    (id) =>
      id !== state.activeSessionId &&
      !hasEntry(state.cachedSessionIds, id) &&
      !state.busySessionIds.has(id) &&
      !state.inflightSessionIds.has(id),
  );
}

// 別タブでログイン・ログアウト・アカウント削除が起きたとき、非アクティブかつ生成／送信中でない
// 会話キャッシュ（先読み済みを含む）をメモリから即座に落とす。
export function pruneCachedMessagesOnIdentityChange<TMessage>(
  cache: Readonly<Record<string, TMessage[]>>,
  {
    activeSessionKey,
    isBusy,
  }: {
    activeSessionKey: string | null;
    isBusy: (sessionKey: string) => boolean;
  },
): Record<string, TMessage[]> {
  const next: Record<string, TMessage[]> = {};
  for (const key of Object.keys(cache)) {
    if (key === activeSessionKey || isBusy(key)) {
      next[key] = cache[key];
    }
  }
  return next;
}

export function canStartChatPrefetch(sessionId: string, state: ChatPrefetchStartInput): boolean {
  if (!sessionId) return false;
  if (!state.sessionIdsInList.has(sessionId)) return false;
  if (sessionId === state.activeSessionId) return false;
  if (hasEntry(state.cachedSessionIds, sessionId)) return false;
  if (state.busySessionIds.has(sessionId)) return false;
  if (state.inflightSessionIds.has(sessionId)) return false;
  if (state.maxConcurrent !== undefined && state.inflightSessionIds.size >= state.maxConcurrent) return false;
  return true;
}

// 先読みの結果をメモリキャッシュへ書いてよいかの判定。
// 画面には一切触れず、新しいローカル状態や別アカウントの状態を上書きしない。
export function canCommitChatPrefetch(input: ChatPrefetchWriteGuardInput): boolean {
  return (
    Boolean(input.sessionId) &&
    input.startedIdentityRevision === input.currentIdentityRevision &&
    input.sessionIdsInList.has(input.sessionId) &&
    !input.hasCacheEntry &&
    !input.isBusy &&
    input.activeSessionId !== input.sessionId
  );
}

// 進行中の先読み Promise を通常の会話読み込みから相乗りする。
// 呼び出し側（会話切り替え）の AbortSignal が中断されても、裏の先読み自体は止めずに null で抜ける。
export function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(null);
  return new Promise<T | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
}

export type ChatPrefetchFetchResult<TMessage> = TMessage[] | "missing" | null;

export type AdoptedChatPrefetchResult<TMessage> =
  | { status: "resolved"; value: ChatPrefetchFetchResult<TMessage> }
  | { status: "aborted" };

type InflightPrefetch<TMessage> = {
  identityRevision: number;
  controller: AbortController;
  promise: Promise<AdoptedChatPrefetchResult<TMessage>>;
};

export type ChatPrefetchCoordinatorDeps<TMessage> = {
  fetchMessages: (sessionId: string, signal: AbortSignal) => Promise<ChatPrefetchFetchResult<TMessage>>;
  getSessions: () => readonly PrefetchableSession[];
  getActiveSessionId: () => string | null;
  hasCacheEntry: (sessionId: string) => boolean;
  isBusy: (sessionId: string) => boolean;
  commitCache: (sessionId: string, messages: TMessage[]) => void;
  isMounted?: () => boolean;
  getIdentityRevision?: () => number;
  hasEstablishedIdentity?: () => boolean;
  isDataSaver?: () => boolean;
  isTouchPrimary?: () => boolean;
  scheduleIdle?: (task: () => void, options?: IdleTaskOptions) => () => void;
  hoverDelayMs?: number;
  maxConcurrent?: number;
  idleOptions?: IdleTaskOptions;
};

export type ChatPrefetchCoordinator<TMessage> = {
  scheduleIdle: (sessions: readonly PrefetchableSession[], knownProjectIds?: ReadonlySet<string> | null) => () => void;
  prefetchOnIntent: (sessionId: string, immediate?: boolean) => void;
  cancelHover: (sessionId?: string) => void;
  adoptInflight: (sessionId: string, signal?: AbortSignal) => Promise<AdoptedChatPrefetchResult<TMessage> | null> | null;
  cancelSession: (sessionId: string) => void;
  cancelAll: () => void;
  isInflight: (sessionId: string) => boolean;
};

export function createChatPrefetchCoordinator<TMessage>(
  deps: ChatPrefetchCoordinatorDeps<TMessage>,
): ChatPrefetchCoordinator<TMessage> {
  const inflight = new Map<string, InflightPrefetch<TMessage>>();
  let hoverTimer: { id: string; timer: ReturnType<typeof setTimeout> } | null = null;
  let cancelIdleSchedule: (() => void) | null = null;

  const isMounted = deps.isMounted ?? (() => true);
  const readIdentityRevision = deps.getIdentityRevision ?? getIdentityRevision;
  const readIdentityEstablished = deps.hasEstablishedIdentity ?? hasEstablishedIdentity;
  const readDataSaver = deps.isDataSaver ?? isDataSaverConnection;
  const readTouchPrimary = deps.isTouchPrimary ?? isTouchPrimaryDevice;
  const scheduleIdleFn = deps.scheduleIdle ?? scheduleIdleTask;
  const hoverDelayMs = deps.hoverDelayMs ?? CHAT_PREFETCH_HOVER_DELAY_MS;
  const maxConcurrent = deps.maxConcurrent ?? MAX_CONCURRENT_CHAT_PREFETCHES;
  const idleOptions = deps.idleOptions ?? IDLE_CHAT_PREFETCH_OPTIONS;

  function sessionIdsInList(): Set<string> {
    return new Set(deps.getSessions().map((session) => session.id));
  }

  function buildBusySet(ids: Iterable<string>): Set<string> {
    const busy = new Set<string>();
    for (const id of ids) {
      if (deps.isBusy(id)) busy.add(id);
    }
    return busy;
  }

  function buildCachedSet(ids: Iterable<string>): Set<string> {
    const cached = new Set<string>();
    for (const id of ids) {
      if (deps.hasCacheEntry(id)) cached.add(id);
    }
    return cached;
  }

  function cancelHover(sessionId?: string) {
    if (!hoverTimer) return;
    if (sessionId !== undefined && hoverTimer.id !== sessionId) return;
    clearTimeout(hoverTimer.timer);
    hoverTimer = null;
  }

  function startFetch(sessionId: string, limitConcurrency?: number): Promise<AdoptedChatPrefetchResult<TMessage>> | null {
    if (!isMounted() || readDataSaver() || !readIdentityEstablished()) return null;
    const listIds = sessionIdsInList();
    const canStart = canStartChatPrefetch(sessionId, {
      sessionIdsInList: listIds,
      activeSessionId: deps.getActiveSessionId(),
      cachedSessionIds: buildCachedSet([sessionId]),
      busySessionIds: buildBusySet([sessionId]),
      inflightSessionIds: new Set(inflight.keys()),
      maxConcurrent: limitConcurrency,
    });
    if (!canStart) return null;

    const startedIdentityRevision = readIdentityRevision();
    const controller = new AbortController();
    const entry: InflightPrefetch<TMessage> = {
      identityRevision: startedIdentityRevision,
      controller,
      promise: Promise.resolve({ status: "aborted" }),
    };
    inflight.set(sessionId, entry);

    const promise: Promise<AdoptedChatPrefetchResult<TMessage>> = Promise.resolve()
      .then(() => (controller.signal.aborted ? null : deps.fetchMessages(sessionId, controller.signal)))
      .then((result): AdoptedChatPrefetchResult<TMessage> => {
        if (inflight.get(sessionId) === entry) inflight.delete(sessionId);
        if (controller.signal.aborted) return { status: "aborted" };
        if (!isMounted()) return { status: "resolved", value: result };
        if (!Array.isArray(result)) return { status: "resolved", value: result };
        if (
          canCommitChatPrefetch({
            sessionId,
            startedIdentityRevision,
            currentIdentityRevision: readIdentityRevision(),
            sessionIdsInList: sessionIdsInList(),
            activeSessionId: deps.getActiveSessionId(),
            hasCacheEntry: deps.hasCacheEntry(sessionId),
            isBusy: deps.isBusy(sessionId),
          })
        ) {
          deps.commitCache(sessionId, result);
        }
        return { status: "resolved", value: result };
      })
      .catch((): AdoptedChatPrefetchResult<TMessage> => {
        if (inflight.get(sessionId) === entry) inflight.delete(sessionId);
        if (controller.signal.aborted) return { status: "aborted" };
        return { status: "resolved", value: null };
      });

    entry.promise = promise;
    return promise;
  }

  function scheduleIdle(
    sessions: readonly PrefetchableSession[],
    knownProjectIds?: ReadonlySet<string> | null,
  ): () => void {
    cancelIdleSchedule?.();
    cancelIdleSchedule = null;
    if (!isMounted() || readDataSaver() || !readIdentityEstablished() || sessions.length === 0) {
      return () => {};
    }
    const targetIds = selectTopChatSessionIds(sessions, IDLE_CHAT_PREFETCH_LIMIT, knownProjectIds);
    if (targetIds.length === 0) return () => {};

    let cancelled = false;
    const cancelTask = scheduleIdleFn(() => {
      if (cancelled || !isMounted() || readDataSaver() || !readIdentityEstablished()) return;
      void (async () => {
        for (const sessionId of targetIds) {
          if (cancelled || !isMounted() || readDataSaver() || !readIdentityEstablished()) return;
          const pending = startFetch(sessionId);
          if (pending) await pending;
        }
      })();
    }, idleOptions);

    const stop = () => {
      cancelled = true;
      cancelTask();
      if (cancelIdleSchedule === stop) cancelIdleSchedule = null;
    };
    cancelIdleSchedule = stop;
    return stop;
  }

  function prefetchOnIntent(sessionId: string, immediate = false) {
    if (!sessionId || !isMounted() || readTouchPrimary() || readDataSaver() || !readIdentityEstablished()) return;
    cancelHover();
    if (immediate) {
      void startFetch(sessionId, maxConcurrent);
      return;
    }
    const timer = setTimeout(() => {
      if (hoverTimer?.id === sessionId) hoverTimer = null;
      if (!isMounted() || readTouchPrimary() || readDataSaver() || !readIdentityEstablished()) return;
      void startFetch(sessionId, maxConcurrent);
    }, hoverDelayMs);
    hoverTimer = { id: sessionId, timer };
  }

  function adoptInflight(
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<AdoptedChatPrefetchResult<TMessage> | null> | null {
    const entry = inflight.get(sessionId);
    if (!entry) return null;
    if (entry.controller.signal.aborted || entry.identityRevision !== readIdentityRevision()) return null;
    return awaitWithAbort(entry.promise, signal);
  }

  function cancelSession(sessionId: string) {
    cancelHover(sessionId);
    const entry = inflight.get(sessionId);
    if (!entry) return;
    inflight.delete(sessionId);
    entry.controller.abort();
  }

  function cancelAll() {
    cancelHover();
    cancelIdleSchedule?.();
    cancelIdleSchedule = null;
    const entries = [...inflight.values()];
    inflight.clear();
    for (const entry of entries) entry.controller.abort();
  }

  return {
    scheduleIdle,
    prefetchOnIntent,
    cancelHover,
    adoptInflight,
    cancelSession,
    cancelAll,
    isInflight: (sessionId: string) => inflight.has(sessionId),
  };
}
