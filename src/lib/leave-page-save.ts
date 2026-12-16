import type { NotePage, NotePageSummary } from "@/types/notes";

// ブラウザの fetch(..., { keepalive: true }) はオリジン全体で 64 KiB 上限があるため、
// ヘッダー分と余裕を見て 60 KiB 以下だけ keepalive を使う。超過時は Service Worker 経由で送る。
export const KEEPALIVE_MAX_BYTES = 60 * 1024;

export type LeaveSaveDoneMessage = {
  type: "notefable:leave-save-done";
  pageId: string;
  draftKey?: string;
  draftFingerprint?: string;
  supersededFingerprint?: string;
  savedVersion?: number;
  page?: NotePageSummary | null;
};

export type LeavePageSaveRequest = {
  pageId: string;
  url: string;
  body: string;
  inFlightBody?: string;
  prefer?: "return=minimal";
  draftKey: string;
  draftFingerprint?: string;
  supersededFingerprint?: string;
  // pagehide の event.persisted === true（BFCache 突入時）。
  // Chromium では BFCache 突入時の ServiceWorker.postMessage が凍結されるため、
  // 60 KiB 以下は keepalive fetch、超過時は BroadcastChannel 経由で SW へ渡す。
  persisted?: boolean;
};

export type LeavePageSaveOutcome =
  | { ok: true; status: number; version?: number; page?: Partial<NotePage> | null }
  | { ok: false; status?: number; error?: string; latest?: NotePage };

export type LeavePageSaveDispatch = {
  transport: "sw" | "sw-bc" | "keepalive" | "fetch";
  promise: Promise<LeavePageSaveOutcome>;
};

// 下書き文字列の軽量な同期指紋（長さ + 独立した 2 本の 32 bit ハッシュ）。
// 離脱保存の完了通知で「送った時点と同一の下書き」だけを安全に消すために使う。
export function draftFingerprint(raw: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) ^ (h2 >>> 13);
  }
  return `${raw.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

export function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(value).byteLength;
  }
  return value.length * 3;
}

type DoneListener = (message: LeaveSaveDoneMessage) => void;

let bridgeInstalled = false;
let verifiedController: ServiceWorker | null = null;
let probedController: ServiceWorker | null = null;
const doneListeners = new Set<DoneListener>();

function emitDone(message: LeaveSaveDoneMessage) {
  for (const listener of [...doneListeners]) {
    if (doneListeners.has(listener)) listener(message);
  }
}

function probeController(controller: ServiceWorker | null | undefined) {
  if (!controller) {
    verifiedController = null;
    probedController = null;
    return;
  }
  if (controller === verifiedController || controller === probedController) return;
  if (typeof MessageChannel === "undefined") return;
  probedController = controller;
  try {
    const channel = new MessageChannel();
    channel.port1.onmessage = (event: MessageEvent) => {
      const data = event.data as { type?: unknown; capabilities?: unknown; recentDone?: unknown } | null;
      if (
        data &&
        data.type === "notefable:pong" &&
        Array.isArray(data.capabilities) &&
        data.capabilities.includes("leave-save")
      ) {
        if (navigator.serviceWorker?.controller === controller) {
          verifiedController = controller;
        }
        // 新しい文書が起動する前に完了していた離脱保存の通知をここで受け取り、確定済み下書きを掃除する。
        if (Array.isArray(data.recentDone)) {
          for (const item of data.recentDone) {
            const done = item as LeaveSaveDoneMessage | null;
            if (done && done.type === "notefable:leave-save-done" && typeof done.pageId === "string") {
              emitDone(done);
            }
          }
        }
      }
      channel.port1.close();
    };
    controller.postMessage({ type: "notefable:ping" }, [channel.port2]);
  } catch {
    if (probedController === controller) probedController = null;
  }
}

function handleControllerChange() {
  verifiedController = null;
  probedController = null;
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    probeController(navigator.serviceWorker.controller);
  }
}

function handleSwMessage(event: MessageEvent) {
  const data = event.data as LeaveSaveDoneMessage | null;
  if (!data || data.type !== "notefable:leave-save-done" || typeof data.pageId !== "string") return;
  emitDone(data);
}

// Service Worker との離脱保存ブリッジを初期化し、完了通知の購読を登録する。
export function initLeaveSaveBridge(onDone: DoneListener): () => void {
  doneListeners.add(onDone);
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator && navigator.serviceWorker) {
    if (!bridgeInstalled) {
      bridgeInstalled = true;
      navigator.serviceWorker.addEventListener("controllerchange", handleControllerChange);
      navigator.serviceWorker.addEventListener("message", handleSwMessage);
    }
    probeController(navigator.serviceWorker.controller);
  }
  return () => {
    doneListeners.delete(onDone);
  };
}

// Service Worker は何もしないと 30 秒ほどで止まり、止まっている間に BroadcastChannel へ送ったものは受け取れない
// （BFCache へ入るときの長い離脱保存はこの経路しか無い）。未保存の編集がある間はときどき message を送って起こしておく。
export const LEAVE_SAVE_WARM_INTERVAL_MS = 10_000;
let lastWarmAt = Number.NEGATIVE_INFINITY;

export function warmLeaveSaveWorker(now = Date.now()) {
  if (now - lastWarmAt < LEAVE_SAVE_WARM_INTERVAL_MS) return;
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
  const controller = navigator.serviceWorker?.controller;
  if (!controller || controller !== verifiedController) return;
  lastWarmAt = now;
  try {
    controller.postMessage({ type: "notefable:warm" });
  } catch {
    lastWarmAt = Number.NEGATIVE_INFINITY;
  }
}

function buildHeaders(prefer?: "return=minimal"): Record<string, string> {
  return prefer === "return=minimal"
    ? { "Content-Type": "application/json", Prefer: "return=minimal" }
    : { "Content-Type": "application/json" };
}

async function parseOutcome(response: Response): Promise<LeavePageSaveOutcome> {
  let data: { version?: unknown; page?: NotePage; error?: unknown } | null = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (response.ok) {
    const version = typeof data?.version === "number" ? data.version : data?.page?.version;
    return { ok: true, status: response.status, version, page: data?.page ?? null };
  }
  return {
    ok: false,
    status: response.status,
    error: typeof data?.error === "string" ? data.error : undefined,
    latest: data?.page,
  };
}

async function sendDirectLeaveSave(
  request: LeavePageSaveRequest,
  useKeepalive: boolean,
): Promise<LeavePageSaveOutcome> {
  const headers = buildHeaders(request.prefer);
  const runFetch = (body: string, keepalive: boolean) =>
    fetch(request.url, {
      method: "PATCH",
      cache: "no-store",
      credentials: "same-origin",
      headers,
      body,
      ...(keepalive ? { keepalive: true } : {}),
    });
  try {
    const first = await runFetch(request.body, useKeepalive);
    const firstOutcome = await parseOutcome(first);
    if (firstOutcome.ok || firstOutcome.status !== 409 || typeof request.inFlightBody !== "string") {
      return firstOutcome;
    }
    // 進行中だった直前の保存が先に確定したのか、別タブが書き換えたのかをサーバーの alreadySaved 判定で確かめる。
    const probeKeepalive = useKeepalive && utf8ByteLength(request.inFlightBody) <= KEEPALIVE_MAX_BYTES;
    const probe = await runFetch(request.inFlightBody, probeKeepalive);
    const probeOutcome = await parseOutcome(probe);
    if (!probeOutcome.ok || typeof probeOutcome.version !== "number") {
      // probe が 404 または最新ページ付きの 409 を返した場合だけそちらを優先し、
      // 400（古い送信中本文の検証エラー）や 5xx では元の 409 と latest を失わない。
      if (!probeOutcome.ok && (probeOutcome.status === 404 || (probeOutcome.status === 409 && probeOutcome.latest))) {
        return probeOutcome;
      }
      return firstOutcome;
    }
    const nextPayload = JSON.parse(request.body) as Record<string, unknown>;
    const originalVersion = typeof nextPayload.version === "number" ? nextPayload.version : -1;
    if (probeOutcome.version <= originalVersion) {
      return firstOutcome;
    }
    nextPayload.version = probeOutcome.version;
    const retryBody = JSON.stringify(nextPayload);
    const retryKeepalive = useKeepalive && utf8ByteLength(retryBody) <= KEEPALIVE_MAX_BYTES;
    const retry = await runFetch(retryBody, retryKeepalive);
    return await parseOutcome(retry);
  } catch {
    return { ok: false };
  }
}

// ページ離脱時（pagehide / visibilitychange）の保存を送信する。
// 対応済みの Service Worker が制御中ならサイズ無制限の SW 経路を使い、未準備時は 60 KiB 以下で keepalive fetch を使う。
export function dispatchLeavePageSave(
  request: LeavePageSaveRequest,
  remainingKeepaliveBytes?: { value: number },
): LeavePageSaveDispatch {
  const controller =
    typeof navigator !== "undefined" && "serviceWorker" in navigator
      ? navigator.serviceWorker?.controller ?? null
      : null;
  const swReady = Boolean(controller && controller === verifiedController);
  const swPayload = {
    type: "notefable:leave-save" as const,
    pageId: request.pageId,
    url: request.url,
    body: request.body,
    ...(request.inFlightBody !== undefined ? { inFlightBody: request.inFlightBody } : {}),
    ...(request.prefer ? { prefer: request.prefer } : {}),
    draftKey: request.draftKey,
    ...(request.draftFingerprint ? { draftFingerprint: request.draftFingerprint } : {}),
    ...(request.supersededFingerprint ? { supersededFingerprint: request.supersededFingerprint } : {}),
  };

  const bytes = utf8ByteLength(request.body);
  const budget = remainingKeepaliveBytes ? remainingKeepaliveBytes.value : KEEPALIVE_MAX_BYTES;
  const fitsKeepalive = bytes <= budget;

  if (request.persisted) {
    // BFCache 突入時: 60 KiB 以下は keepalive fetch が凍結されず即座に届く。
    if (fitsKeepalive) {
      if (remainingKeepaliveBytes) remainingKeepaliveBytes.value = Math.max(0, remainingKeepaliveBytes.value - bytes);
      return { transport: "keepalive", promise: sendDirectLeaveSave(request, true) };
    }
    // 60 KiB 超: BroadcastChannel は BFCache 突入時でも凍結されず SW へ届く。
    if (swReady && typeof BroadcastChannel !== "undefined") {
      try {
        const channel = new BroadcastChannel("notefable:leave-save");
        channel.postMessage(swPayload);
        channel.close();
        return { transport: "sw-bc", promise: Promise.resolve({ ok: false }) };
      } catch {
        // BroadcastChannel が使えない場合は下の直接送信へフォールバックする。
      }
    }
  }

  if (!request.persisted && swReady && controller && typeof MessageChannel !== "undefined") {
    try {
      const channel = new MessageChannel();
      const promise = new Promise<LeavePageSaveOutcome>((resolve) => {
        channel.port1.onmessage = (event: MessageEvent) => {
          const outcome = event.data as LeavePageSaveOutcome | null;
          channel.port1.close();
          resolve(outcome && typeof outcome.ok === "boolean" ? outcome : { ok: false });
        };
      });
      controller.postMessage(swPayload, [channel.port2]);
      return { transport: "sw", promise };
    } catch {
      // Service Worker への転送に失敗した場合は下の直接送信へフォールバックする。
    }
  }

  const useKeepalive = fitsKeepalive;
  if (useKeepalive && remainingKeepaliveBytes) {
    remainingKeepaliveBytes.value = Math.max(0, remainingKeepaliveBytes.value - bytes);
  }
  return {
    transport: useKeepalive ? "keepalive" : "fetch",
    promise: sendDirectLeaveSave(request, useKeepalive),
  };
}

// テスト用: モジュール内の Service Worker 接続状態を初期化する。
export function resetLeaveSaveBridgeForTests() {
  if (bridgeInstalled && typeof navigator !== "undefined" && "serviceWorker" in navigator && navigator.serviceWorker) {
    navigator.serviceWorker.removeEventListener("controllerchange", handleControllerChange);
    navigator.serviceWorker.removeEventListener("message", handleSwMessage);
  }
  bridgeInstalled = false;
  lastWarmAt = Number.NEGATIVE_INFINITY;
  verifiedController = null;
  probedController = null;
  doneListeners.clear();
}
