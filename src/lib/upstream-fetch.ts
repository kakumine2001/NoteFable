// 上流の AI（Anthropic / OpenAI / DeepSeek / Gemini）への要求と、その失敗の分類。
// 失敗は UpstreamError にまとめる。message は利用者に見せる登録済みの英文（failure.detail として 17 言語に訳される）で、
// 上流の生のエラー文（組織 ID や残高の話を含むことがある）はサーバーのログにだけ書く。
// 一時的な失敗（ネットワーク・408/429/5xx/529）は、待ってから同じ本文で送り直す。停止・期限が近いとき・入力の誤りは送り直さない。

import { logHarness, shortDetail } from "@/lib/harness-log";
import { msg } from "@/lib/i18n/translate";
import { isNetworkErrorCode, isTransientError } from "@/lib/transient-errors";

export type UpstreamProvider = "anthropic" | "openai" | "deepseek" | "gemini";
export type UpstreamCategory =
  | "busy" | "rate_limited" | "server" | "network" | "timeout" | "context_too_long"
  | "refusal" | "output_limit" | "config" | "invalid" | "unknown";

// 種類ごとの利用者向けの文。どれも msg() で登録し、全言語の辞書に訳がある。
export const UPSTREAM_ERROR_SENTENCES: Record<Exclude<UpstreamCategory, "output_limit">, string> = {
  busy: msg("The AI service is busy right now. Please try again in a moment."),
  rate_limited: msg("The AI service is busy right now. Please try again in a moment."),
  server: msg("The AI service had a temporary problem. Please try again."),
  network: msg("The connection to the AI service was interrupted. Please try again."),
  timeout: msg("The AI service stopped responding. Please try again."),
  context_too_long: msg("This conversation is too long for this model. Start a new chat or switch to another model."),
  // Claude の安全上の判断で断られた。同じ依頼を送り直しても断られるので「もう一度」は言わない。
  refusal: msg("Claude declined this request. Rephrase it or switch to another model."),
  // 鍵・残高・権限・モデル名など、運営側の設定の問題。利用者には直せないので詳細は出さない。
  config: msg("The AI service is not available right now. Please try again later."),
  invalid: msg("The AI service could not process this request. Try removing large attachments or starting a new chat."),
  unknown: msg("The AI service returned an error. Please try again."),
};

export class UpstreamError extends Error {
  readonly provider: UpstreamProvider;
  readonly category: UpstreamCategory;
  readonly retryable: boolean;
  readonly status?: number;
  readonly type?: string;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  // 上流の生のエラー文（240 文字まで）。ログにだけ書き、利用者や会話には出さない。
  readonly raw?: string;

  constructor(init: {
    provider: UpstreamProvider;
    category: UpstreamCategory;
    retryable: boolean;
    message?: string;
    status?: number;
    type?: string;
    code?: string;
    requestId?: string;
    retryAfterMs?: number;
    raw?: string;
  }) {
    super(init.message ?? (init.category === "output_limit" ? UPSTREAM_ERROR_SENTENCES.unknown : UPSTREAM_ERROR_SENTENCES[init.category]));
    this.name = "UpstreamError";
    this.provider = init.provider;
    this.category = init.category;
    this.retryable = init.retryable;
    this.status = init.status;
    this.type = init.type;
    this.code = init.code;
    this.requestId = init.requestId;
    this.retryAfterMs = init.retryAfterMs;
    this.raw = shortDetail(init.raw);
  }
}

// 送り直しの待ち時間。テストでは短くする。
export const UPSTREAM_RETRY = {
  // 1 回目・2 回目の失敗のあとに待つ基本の時間（ジッターを足す）。
  backoffMs: [500, 1500] as number[],
  // ラウンドの途中（ストリームの途中）で失敗したときに送り直すまでの時間。
  roundBackoffMs: 800,
  // retry-after がこれより長いなら待たずに失敗にする（チャットの持ち時間を食いつぶさない）。
  maxRetryAfterMs: 10_000,
  // 回答の期限までこれより短いなら送り直さない。
  minRemainingMs: 30_000,
};

const QUOTA_CODES = /insufficient_quota|billing|spend_limit|credit/i;
const CONTEXT_CODES = /context_length_exceeded|model_context_window_exceeded|context_window/i;
// OpenAI の string_above_max_length は長すぎる入力本文だけでなく、prompt_cache_key など短い設定値の上限超過でも返る。
const STRING_TOO_LONG_CODE = /string_above_max_length/i;
const PROMPT_LENGTH_PARAM = /^(?:input|instructions|messages)(?:$|[\[.])/i;
// HTTP 400 の文で長すぎる入力を見分ける（生の fetch なので型付きの例外は無い。文は利用者に見せる文を選ぶためだけに使う）。
const CONTEXT_MESSAGE = /prompt is too long|maximum context length|context (?:length|window)|too many tokens|input is too long|input token count exceeds/i;
const QUOTA_MESSAGE = /credit balance|insufficient[_ ]quota|billing|exceeded your current quota/i;
// Google Gemini は通常の RPM / TPM の 429 RESOURCE_EXHAUSTED でも "You exceeded your current quota, please check your plan and billing details..." と返す。
// 課金・残高不足や上限 0 だけを設定エラー（再送なし）とし、通常のレート制限は一時的な 429 として再送する。
const GEMINI_HARD_QUOTA_MESSAGE = /prepaid credits|billing account|limit:\s*0\b|\bspend(?:ing)?[ -](?:caps?|limits?)\b/i;
// Anthropic は残高不足を HTTP 400 の invalid_request_error で返す。400 では入力の誤りと混ざらないよう、決まった言い回しだけを見る。
const CREDIT_MESSAGE_400 = /credit balance is too low|insufficient[_ ]quota|exceeded your current quota/i;
// Google API は無効な API キーを HTTP 400 INVALID_ARGUMENT + API_KEY_INVALID で返す。
const INVALID_KEY_400 = /api[_ ]key[_ ]not[_ ]valid|api_key_invalid/i;

type ErrorFields = { status?: number; type?: string; code?: string; param?: string; message?: string };

function classify(provider: UpstreamProvider, fields: ErrorFields): { category: UpstreamCategory; retryable: boolean } {
  const { type = "", code = "", param = "", message = "" } = fields;
  // An interaction can report the HTTP code in error.code inside a 200 response.
  const status = fields.status ?? (provider === "gemini" && /^[45]\d\d$/.test(code) ? Number(code) : undefined);
  const kind = `${type} ${code}`;
  const isPromptLengthError =
    CONTEXT_CODES.test(kind)
    || (STRING_TOO_LONG_CODE.test(kind) && (!param || PROMPT_LENGTH_PARAM.test(param)))
    || ((status === undefined || status < 500) && CONTEXT_MESSAGE.test(message));
  if (isPromptLengthError) {
    return { category: "context_too_long", retryable: false };
  }
  const isQuotaError =
    QUOTA_CODES.test(kind)
    || (provider === "gemini"
      ? /spend(?:ing)?_(?:cap|limit)|\b(?:quota_exceeded|payment_required)\b/i.test(kind) || (status === 429 || status === undefined) && GEMINI_HARD_QUOTA_MESSAGE.test(message)
      : (status === 429 && QUOTA_MESSAGE.test(message)) || (status === 400 && CREDIT_MESSAGE_400.test(message)));
  if (isQuotaError) {
    return { category: "config", retryable: false };
  }
  if (/overloaded|service_unavailable|\bunavailable\b/i.test(kind)) return { category: "busy", retryable: true };
  if (/rate_limit|resource_exhausted|too_many_requests/i.test(kind)) return { category: "rate_limited", retryable: true };
  if (/deadline_exceeded|gateway_timeout/i.test(kind)) return { category: "timeout", retryable: true };
  if (/api_error|server_error|internal_error|timeout_error|bad_gateway|\binternal\b/i.test(kind)) return { category: "server", retryable: true };
  if (/authentication|unauthenticated|permission|not_found|billing_error|api_key_invalid/i.test(kind) || (status === 400 && INVALID_KEY_400.test(message))) return { category: "config", retryable: false };
  if (status === undefined) {
    if (/invalid_request|invalid_prompt|invalid_image|invalid_argument/i.test(kind)) return { category: "invalid", retryable: false };
    return { category: "unknown", retryable: false };
  }
  if (status === 529 || status === 503) return { category: "busy", retryable: true };
  if (status === 429) return { category: "rate_limited", retryable: true };
  if (status === 408) return { category: "network", retryable: true };
  if (status === 413) return { category: "context_too_long", retryable: false };
  if (status === 401 || status === 402 || status === 403 || status === 404) return { category: "config", retryable: false };
  if (status === 400 || status === 422) return { category: "invalid", retryable: false };
  if (status >= 500) return { category: "server", retryable: true };
  return { category: "unknown", retryable: false };
}

// エラー本文（Anthropic: { error: { type, message, details: { error_code } } }、OpenAI / DeepSeek: { error: { type, code, message } }、
// Gemini: { error: { code, status, message } }）を読む。
function errorFields(value: unknown): ErrorFields {
  if (!value || typeof value !== "object") return {};
  const root = value as Record<string, unknown>;
  const nested = root.error && typeof root.error === "object" ? root.error as Record<string, unknown> : undefined;
  const source = nested ?? root;
  const details = source.details && typeof source.details === "object" && !Array.isArray(source.details)
    ? source.details as Record<string, unknown>
    : undefined;
  const detailReason = Array.isArray(source.details)
    ? source.details
        .map((item) => (item && typeof item === "object" ? (item as Record<string, unknown>).reason : undefined))
        .find((reason): reason is string => typeof reason === "string" && Boolean(reason))
    : undefined;
  const text = (item: unknown) => (typeof item === "string" && item ? item : typeof item === "number" ? String(item) : undefined);
  return {
    type: text(source.type === "error" ? undefined : source.type) ?? text(source.status),
    code: text(detailReason) ?? text(source.code) ?? text(details?.error_code),
    param: text(source.param),
    message: text(source.message),
  };
}

function parseRetryAfter(headers: Headers): number | undefined {
  const ms = Number(headers.get("retry-after-ms"));
  if (headers.get("retry-after-ms") !== null && Number.isFinite(ms) && ms >= 0) return ms;
  const value = headers.get("retry-after");
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

function requestIdOf(headers: Headers) {
  return headers.get("request-id") ?? headers.get("x-request-id") ?? headers.get("x-goog-request-id") ?? undefined;
}

// HTTP のエラー応答を分類する。
export async function upstreamHttpError(provider: UpstreamProvider, response: Response): Promise<UpstreamError> {
  const raw = await response.text().catch(() => "");
  let parsed: unknown;
  try { parsed = raw ? JSON.parse(raw) : undefined; } catch { /* HTML や空の本文 */ }
  const fields = { status: response.status, ...errorFields(parsed) };
  const looksHtml = /<\/?[a-z][\s\S]*>/i.test(raw);
  return new UpstreamError({
    provider,
    ...classify(provider, fields),
    status: response.status,
    type: fields.type,
    code: fields.code,
    requestId: requestIdOf(response.headers),
    retryAfterMs: parseRetryAfter(response.headers),
    raw: fields.message ?? (looksHtml ? "HTML error page" : raw),
  });
}

// ストリームの途中で届いたエラー（Anthropic の error イベント、Responses の error / response.failed）を分類する。
// Responses の error イベントは code / message を最上位に持つ形と、error の中に持つ形の両方がある。
export function upstreamStreamError(provider: UpstreamProvider, event: unknown): UpstreamError {
  const root = event && typeof event === "object" ? event as Record<string, unknown> : {};
  const response = root.response && typeof root.response === "object" ? root.response as Record<string, unknown> : undefined;
  const fields = root.type === "response.failed" ? errorFields(response?.error ? { error: response.error } : undefined)
    : root.error && typeof root.error === "object" ? errorFields(root)
    : errorFields({ error: root });
  return new UpstreamError({ provider, ...classify(provider, fields), type: fields.type, code: fields.code, raw: fields.message });
}

// Gemini may report an error inside a 200 response or a terminal SSE event.
// Never treat partial steps as a successful result or retry a permanent fault.
export function geminiInteractionError(data?: { status?: string; error?: unknown; errors?: unknown } | null) {
  if (data?.status === "cancelled") return upstreamStreamError("gemini", { type: "cancelled" });
  const errors = Array.isArray(data?.errors) ? data.errors : [];
  let temporary: UpstreamError | undefined;
  for (const error of data?.error ? [data.error, ...errors] : errors) {
    const failure = upstreamStreamError("gemini", { error });
    if (!failure.retryable) return failure;
    temporary ??= failure;
  }
  return temporary ?? (data?.status === "failed" ? upstreamStreamError("gemini", { type: "failed" }) : undefined);
}

// ネットワークの失敗（fetch failed・接続のリセット・ストリームの途中切断）を UpstreamError にする。それ以外は null。
export function upstreamNetworkError(provider: UpstreamProvider, error: unknown): UpstreamError | null {
  if (error instanceof UpstreamError) return error;
  if (!(error instanceof Error)) return null;
  const cause = (error as { cause?: { code?: unknown } }).cause;
  const network = error.name === "TypeError" && (error.message === "fetch failed" || error.message === "terminated" || isNetworkErrorCode(cause?.code))
    || isNetworkErrorCode((error as { code?: unknown }).code) || isTransientError(error);
  if (!network) return null;
  return new UpstreamError({ provider, category: "network", retryable: true, code: typeof cause?.code === "string" ? cause.code : undefined, raw: error.message });
}

// ストリームの 1 イベントの JSON を読む。壊れていれば（プロキシの途中切断など）一時的な失敗として投げる。
// パーサーの文（受け取った本文の一部を含む）は利用者に出さない。
export function parseStreamEvent(provider: UpstreamProvider, payload: string): unknown {
  try {
    const event = JSON.parse(payload);
    const type = provider === "gemini" ? event?.event_type ?? event?.type : event?.type;
    if (typeof type === "string" && type) return event;
  } catch { /* Never echo the payload or the parser message. */ }
  throw new UpstreamError({ provider, category: "network", retryable: true, raw: `malformed stream event (${payload.length} chars)` });
}

// 停止で中断できる待ち時間。中断されたら reject する。
export function sleepUnlessAborted(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new DOMException("Aborted", "AbortError")); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// 回答の期限までに、さらに待って送り直す余裕があるか。
export function hasTimeForRetry(deadlineAt: number | undefined, waitMs = 0, minRemainingMs = UPSTREAM_RETRY.minRemainingMs) {
  return deadlineAt === undefined || deadlineAt - Date.now() - waitMs >= minRemainingMs;
}

export function logUpstreamError(error: UpstreamError, extra: Record<string, string | number | boolean | undefined>) {
  logHarness("upstream.error", {
    provider: error.provider, category: error.category, retryable: error.retryable,
    status: error.status, type: error.type, code: error.code, requestId: error.requestId, detail: error.raw, ...extra,
  }, "error");
}

export type UpstreamRequestOptions = {
  // 回答全体の期限（epoch ms）。残りが少ないときは送り直さない。
  deadlineAt?: number;
  // 送る回数の上限（1 なら送り直さない。タイトル生成は 6 秒しか待たないので 1）。
  maxAttempts?: number;
  // 送り直すとき（待つ前）に呼ぶ。回答の集計（answer-stats.ts）に数える。
  onRetry?: (failure: UpstreamError) => void;
  // 成功した応答の要求 ID（request-id / x-request-id）を渡す。
  onRequestId?: (id: string) => void;
};

type FetchOptions = UpstreamRequestOptions & {
  signal?: AbortSignal;
  // 音声のように上流エラーに入力が含まれ得る場合、呼び出し元でメタデータだけを記録する。
  logErrors?: boolean;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  minRemainingMs?: number;
  onAttempt?: (attempt: number) => void;
};

// 上流へ POST し、成功した Response を返す。失敗は分類した UpstreamError にする。停止（signal）の中断はそのまま投げる。
export function fetchUpstream(
  provider: UpstreamProvider,
  url: string,
  init: Omit<RequestInit, "signal">,
  options: FetchOptions = {},
): Promise<Response> {
  return fetchUpstreamResult(provider, url, init, response => response, options);
}

// Non-streaming callers can read the body inside the same retry budget as the HTTP request.
export async function fetchUpstreamResult<T>(
  provider: UpstreamProvider,
  url: string,
  init: Omit<RequestInit, "signal">,
  read: (response: Response) => T | Promise<T>,
  { signal, deadlineAt, minRemainingMs, maxAttempts = 3, sleep = sleepUnlessAborted, onAttempt, onRetry, onRequestId, logErrors = true }: FetchOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    onAttempt?.(attempt);
    let failure: UpstreamError;
    let response: Response | undefined;
    try {
      response = await fetch(url, { ...init, signal });
      if (response.ok) {
        const id = requestIdOf(response.headers);
        if (id) onRequestId?.(id);
        return await read(response);
      }
      failure = await upstreamHttpError(provider, response);
    } catch (error) {
      if (signal?.aborted) throw error;
      failure = upstreamNetworkError(provider, error) ?? new UpstreamError({ provider, category: "network", retryable: false, raw: error instanceof Error ? error.message : undefined });
    }
    if (logErrors) logUpstreamError(failure, { phase: "request", attempt });
    // 上流が送り直しの可否を指示していれば従う（公式 SDK と同じ）。
    const hint = response?.headers.get("x-should-retry");
    const retry = hint !== "false" && (failure.retryable || (hint === "true" && !response?.ok && failure.category !== "config"));
    if (!retry || attempt >= maxAttempts) throw failure;
    const retryAfterMs = failure.retryAfterMs ?? (response?.ok ? parseRetryAfter(response.headers) : undefined);
    if (retryAfterMs !== undefined && retryAfterMs > UPSTREAM_RETRY.maxRetryAfterMs) throw failure;
    const base = UPSTREAM_RETRY.backoffMs[Math.min(attempt, UPSTREAM_RETRY.backoffMs.length) - 1] ?? 0;
    const wait = retryAfterMs ?? Math.round(base * (1 + Math.random() * 0.25));
    if (!hasTimeForRetry(deadlineAt, wait, minRemainingMs)) throw failure;
    onRetry?.(failure);
    await sleep(wait, signal);
    // Timers can resume late under load. Check again immediately before dispatch.
    signal?.throwIfAborted();
    if (!hasTimeForRetry(deadlineAt, 0, minRemainingMs)) throw failure;
  }
}
