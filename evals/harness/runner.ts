import { type ModelOption, type ModelProvider } from "@/lib/models";
import { TAVILY_EXTRACT_URL } from "@/lib/public-webpage";
import { getModelRegistry } from "@/lib/model-registry";
import { parseStoredActivity } from "@/lib/chat-activity";
import { normalizeWebSearchMode, type WebSearchMode } from "@/lib/web-search";
import { evaluateChecks } from "./checks";
import {
  encodeTurnForProvider,
  extractTelemetryFromUpstreamSse,
  extractToolResultsFromRequestBody,
  parseChatResponseSse,
  toolsDisabledInRequest,
} from "./sse";
import {
  getEvalRunContext,
  runWithEvalRunContext,
  StaleEvalRunError,
  type EvalRunStoreContext,
  type InMemoryEvalStore,
} from "./store";
import type {
  EvalCase,
  EvalMode,
  EvalRunResult,
  RecordedToolCall,
  RecordedToolResult,
  TokenUsage,
} from "./types";

// 評価ケースの実行器（スクリプトモード／ライブモード共通）。
// 本番の POST /api/chat ハンドラーを直接呼び出し、インメモリストアと本番ツールで評価する。

export const EVAL_USER_ID = "eval-user";
// vitest.eval.config.mts の testTimeout (180s) より短く設定し、タイムアウト時に確実に実行を中断してレポートへ記録する。
export const DEFAULT_LIVE_TIMEOUT_MS = 150_000;

let nextRunAttempt = 0;

function sanitizeSessionPart(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

// ケース × モデル × 反復 × 試行ごとに一意なセッション ID を発行し、
// タイムアウト後の残存処理が別モデル・別試行のセッションへ混入しないようにする。
export function buildEvalSessionId(caseId: string, modelId: string, repeatIndex: number, attempt: number): string {
  return `eval-session-${sanitizeSessionPart(caseId)}-${sanitizeSessionPart(modelId)}-r${repeatIndex}-a${attempt}`;
}

const PROVIDER_KEY_ENV: Record<ModelProvider, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
  gemini: "GEMINI_API_KEY",
};

// ライブモードで選択プロバイダーごとに許可する環境変数（Blob トークン・DB URL・認証シークレット等は一切渡さない）。
const PROVIDER_ALLOWED_ENV: Record<ModelProvider, readonly string[]> = {
  openai: ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_TEXT_MODEL"],
  anthropic: ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_HAIKU_MODEL"],
  deepseek: ["DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL", "DEEPSEEK_FLASH_MODEL"],
  gemini: ["GEMINI_API_KEY", "GEMINI_BASE_URL", "GEMINI_HYDROGEN_MODEL", "GEMINI_NEON_MODEL"],
};

export function allowedLiveEnvNames(providers: Iterable<ModelProvider>): ReadonlySet<string> {
  const allowed = new Set(["TAVILY_API_KEY"]);
  for (const provider of providers) {
    for (const name of PROVIDER_ALLOWED_ENV[provider] ?? []) {
      allowed.add(name);
    }
  }
  return allowed;
}

// 実行モードを解決する。明示的な forcedMode（例: --mode scripted）があれば常に優先する。
export function resolveEvalMode(env: Record<string, string | undefined>, forcedMode?: string): EvalMode {
  if (forcedMode === "scripted") return "scripted";
  const raw = (env.NOTEFABLE_EVAL ?? "scripted").trim().toLowerCase();
  if (raw === "" || raw === "scripted") return "scripted";
  if (raw === "live") return "live";
  throw new Error(`Invalid NOTEFABLE_EVAL="${raw}". Use "scripted" (default) or "live".`);
}

// ライブ評価の対象モデルを getModelRegistry() から選ぶ（supportsPageTools が有効なモデルのみ）。
export function selectLiveModels(env: Record<string, string | undefined>): ModelOption[] {
  const registry = getModelRegistry();
  const eligible = registry.options.filter((option) => option.supportsPageTools);
  const rawList = env.NOTEFABLE_EVAL_MODELS?.trim();
  if (!rawList) return eligible;

  const requested = rawList.split(",").map((id) => id.trim()).filter(Boolean);
  if (!requested.length) return eligible;

  const byId = new Map(eligible.map((option) => [option.id, option]));
  const selected: ModelOption[] = [];
  for (const id of requested) {
    const found = byId.get(id);
    if (!found) {
      throw new Error(
        `Unknown or page-tool-incapable model in NOTEFABLE_EVAL_MODELS: "${id}". Available: ${eligible.map((m) => m.id).join(", ")}`,
      );
    }
    if (!selected.some((m) => m.id === found.id)) selected.push(found);
  }
  return selected;
}

// 繰り返し回数（NOTEFABLE_EVAL_REPEAT、既定 1）を検証して返す。
export function parseEvalRepeat(env: Record<string, string | undefined>): number {
  const raw = env.NOTEFABLE_EVAL_REPEAT?.trim();
  if (!raw) return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 20) {
    throw new Error(`NOTEFABLE_EVAL_REPEAT must be an integer between 1 and 20 (got "${raw}").`);
  }
  return n;
}

// ライブモードの前提条件を検証する。NOTEFABLE_EVAL=live と対象プロバイダーの API キーが無ければ起動を拒否する。
export function validateLiveEnvironment(models: readonly ModelOption[], env: Record<string, string | undefined>): void {
  if ((env.NOTEFABLE_EVAL ?? "").trim().toLowerCase() !== "live") {
    throw new Error("Live eval refused to start: set NOTEFABLE_EVAL=live explicitly (live mode calls paid provider APIs).");
  }
  if (!models.length) {
    throw new Error("Live eval refused to start: no eligible models with supportsPageTools were selected.");
  }
  const missingKeys = new Set<string>();
  for (const model of models) {
    const keyName = PROVIDER_KEY_ENV[model.provider];
    if (!env[keyName]?.trim()) missingKeys.add(keyName);
  }
  if (missingKeys.size > 0) {
    throw new Error(
      `Live eval refused to start: missing provider API key(s): ${[...missingKeys].join(", ")}.`,
    );
  }
}

function mergeUsage(acc: TokenUsage | undefined, next: TokenUsage | undefined): TokenUsage | undefined {
  if (!next) return acc;
  if (!acc) return { ...next };
  return {
    inputTokens: acc.inputTokens + next.inputTokens,
    outputTokens: acc.outputTokens + next.outputTokens,
    totalTokens: acc.totalTokens + next.totalTokens,
  };
}

function formatConsoleArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (arg instanceof Error) return arg.message;
      if (typeof arg === "string") return arg;
      try { return JSON.stringify(arg); } catch { return String(arg); }
    })
    .join(" ");
}

function extractRequestMeta(input: RequestInfo | URL, init?: RequestInit): { url: string; headers: Headers; rawBody: string } {
  const url = typeof input === "string"
    ? input
    : input instanceof URL
      ? input.toString()
      : input.url;
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  let rawBody = "";
  if (typeof init?.body === "string") {
    rawBody = init.body;
  } else if (init?.body instanceof Uint8Array) {
    rawBody = new TextDecoder().decode(init.body);
  }
  return { url, headers, rawBody };
}

// スクリプトモードで、プロバイダーごとの送信先 URL と認証ヘッダーが本番仕様と一致しているか検証する。
export function validateScriptedProviderRequest(provider: ModelProvider, url: string, headers: Headers): void {
  const expectedUrl =
    provider === "anthropic"
      ? "https://api.anthropic.com/v1/messages"
      : provider === "gemini"
        ? "https://generativelanguage.googleapis.com/v1/interactions"
        : provider === "deepseek"
          ? "https://api.deepseek.com/responses"
          : "https://api.openai.com/v1/responses";

  if (url !== expectedUrl) {
    throw new Error(`Scripted eval expected ${provider} endpoint "${expectedUrl}", got "${url}".`);
  }
  if (provider === "anthropic") {
    const apiKey = headers.get("x-api-key")?.trim();
    const version = headers.get("anthropic-version")?.trim();
    if (!apiKey) throw new Error(`Scripted eval (${provider}) missing x-api-key header.`);
    if (!version) throw new Error(`Scripted eval (${provider}) missing anthropic-version header.`);
  } else if (provider === "gemini") {
    const apiKey = headers.get("x-goog-api-key")?.trim();
    if (!apiKey) throw new Error(`Scripted eval (${provider}) missing x-goog-api-key header.`);
  } else {
    const auth = headers.get("authorization")?.trim() ?? "";
    if (!/^Bearer\s+\S+/i.test(auth)) {
      throw new Error(`Scripted eval (${provider}) missing or malformed Authorization Bearer header.`);
    }
  }
}

function combineAbortSignals(a: AbortSignal | null | undefined, b: AbortSignal): AbortSignal {
  if (!a) return b;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]);
  const controller = new AbortController();
  const forward = (src: AbortSignal) => controller.abort(src.reason);
  if (a.aborted) forward(a);
  else if (b.aborted) forward(b);
  else {
    a.addEventListener("abort", () => forward(a), { once: true });
    b.addEventListener("abort", () => forward(b), { once: true });
  }
  return controller.signal;
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onLateResolve?: (value: T) => void,
): Promise<T> {
  if (signal.aborted) {
    void promise.then((value) => onLateResolve?.(value), () => {});
    throw signal.reason ?? new Error("Eval run aborted.");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Eval run aborted."));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } catch (error) {
    if (signal.aborted) {
      void promise.then((value) => onLateResolve?.(value), () => {});
    }
    throw error;
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function readResponseTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    throw signal.reason ?? new Error("Eval response read aborted.");
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw signal.reason ?? new Error("Eval response read aborted.");
      }
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

// 本番クライアントの webSearch 既定を再現する:
// - ページ AI パネル（page-assistant.tsx）は明示的に "off"
// - 通常チャット（Web page.tsx は未送信、Android/iOS は対応モデルなら "auto"）は検索対応モデルで "auto"
// - ケースに evalCase.webSearch が明示されていれば常にそちらを優先する。
export function resolveCaseWebSearch(
  evalCase: Pick<EvalCase, "webSearch" | "panelPageId">,
  supportsWebSearch: boolean,
): { formValue: WebSearchMode | null; effectiveMode: WebSearchMode } {
  if (evalCase.webSearch !== undefined) {
    return {
      formValue: evalCase.webSearch,
      effectiveMode: normalizeWebSearchMode(evalCase.webSearch, supportsWebSearch),
    };
  }
  if (evalCase.panelPageId) {
    return { formValue: "off", effectiveMode: "off" };
  }
  return {
    formValue: null,
    effectiveMode: normalizeWebSearchMode(null, supportsWebSearch),
  };
}

export function buildFailedRunResult(opts: {
  evalCase: EvalCase;
  mode: EvalMode;
  model: string;
  provider: ModelProvider;
  webSearchMode: WebSearchMode;
  repeatIndex: number;
  latencyMs: number;
  error: unknown;
}): EvalRunResult {
  const message = opts.error instanceof Error ? opts.error.message : String(opts.error);
  return {
    caseId: opts.evalCase.id,
    category: opts.evalCase.category,
    description: opts.evalCase.description,
    ...(opts.evalCase.knownIssue ? { knownIssue: opts.evalCase.knownIssue } : {}),
    mode: opts.mode,
    model: opts.model,
    provider: opts.provider,
    webSearchMode: opts.webSearchMode,
    repeatIndex: opts.repeatIndex,
    httpStatus: 0,
    answerText: "",
    hasFailureStep: true,
    rounds: 0,
    toolCalls: [],
    toolResults: [],
    proposals: [],
    error: message,
    latencyMs: opts.latencyMs,
    checks: [{ check: { type: "run_completed" }, passed: false, detail: message }],
    passed: false,
  };
}

export type ExecuteEvalCaseOptions = {
  evalCase: EvalCase;
  mode: EvalMode;
  modelId: string;
  repeatIndex?: number;
  postHandler: (request: Request) => Promise<Response>;
  store: InMemoryEvalStore;
  // ライブモードでだけ使用する本物の fetch。スクリプトモードでは渡しても一切呼ばない。
  realFetch?: typeof fetch;
  stubFetch: (fn: typeof fetch) => void;
  // 実行タイムアウト（ms）。ライブモードの既定は DEFAULT_LIVE_TIMEOUT_MS。
  timeoutMs?: number;
};

// 1 ケース × 1 モデル × 1 反復を POST /api/chat 経由で実行し、全チェック結果を返す。
export async function executeEvalCase(opts: ExecuteEvalCaseOptions): Promise<EvalRunResult> {
  const { evalCase, mode, modelId, repeatIndex = 1, postHandler, store, realFetch, stubFetch } = opts;
  const registry = getModelRegistry();
  const modelOption = registry.options.find((option) => option.id === modelId);
  if (!modelOption) {
    throw new Error(
      `Unknown eval model "${modelId}". Active registry models: ${registry.options.map((m) => m.id).join(", ")}`,
    );
  }
  if (mode === "live" && !realFetch) {
    throw new Error("Live eval requires realFetch to be supplied.");
  }

  const provider = modelOption.provider;
  nextRunAttempt += 1;
  const attempt = nextRunAttempt;
  const sessionId = buildEvalSessionId(evalCase.id, modelOption.id, repeatIndex, attempt);
  const runId = `${sessionId}-s${store.storeId}`;
  const { formValue: webSearchFormValue, effectiveMode: webSearchMode } = resolveCaseWebSearch(
    evalCase,
    modelOption.supportsWebSearch,
  );
  const timeoutMs = opts.timeoutMs ?? (mode === "live" ? DEFAULT_LIVE_TIMEOUT_MS : undefined);

  const generation = store.seed({
    userId: EVAL_USER_ID,
    pages: evalCase.pages,
    projects: evalCase.projects,
    sessionId,
    panelPageId: evalCase.panelPageId ?? null,
  });

  let active = true;
  let timedOut = false;
  let rounds = 0;
  let cursor = 0;
  const turns = evalCase.scripted.turns;
  const toolCalls: RecordedToolCall[] = [];
  const toolResults: RecordedToolResult[] = [];
  const seenToolResultIds = new Set<string>();
  const consoleErrors: string[] = [];
  let tokens: TokenUsage | undefined;
  const spyReads: Promise<void>[] = [];

  const runAbort = new AbortController();
  const abortTimer = timeoutMs !== undefined
    ? setTimeout(() => {
        timedOut = true;
        runAbort.abort(new Error(`Eval run "${evalCase.id}" on "${modelOption.id}" timed out after ${timeoutMs}ms`));
      }, timeoutMs)
    : undefined;

  const assertActiveFetch = () => {
    const currentCtx = getEvalRunContext();
    if (currentCtx && currentCtx.runId !== runId) {
      throw new StaleEvalRunError(`fetch attempted by stale run ${currentCtx.runId} while ${runId} is active`);
    }
    if (!active || runAbort.signal.aborted) {
      throw new Error(`Aborted or stale eval run "${evalCase.id}"`);
    }
  };

  if (mode === "scripted") {
    stubFetch(async (input, init) => {
      assertActiveFetch();
      const { url, headers, rawBody } = extractRequestMeta(input, init);
      validateScriptedProviderRequest(provider, url, headers);

      // 非ストリームのタイトル生成リクエストが紛れ込んでもスクリプトを壊さない防御。
      if (rawBody.includes('"stream":false')) {
        return new Response(
          provider === "anthropic"
            ? JSON.stringify({ content: [{ type: "text", text: "📝 Eval" }], stop_reason: "end_turn" })
            : provider === "gemini"
              ? JSON.stringify({ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "📝 Eval" }] }] })
              : JSON.stringify({ output_text: "📝 Eval" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      const incomingResults = extractToolResultsFromRequestBody(provider, rawBody, rounds, seenToolResultIds);
      toolResults.push(...incomingResults);

      const turn = turns[cursor];
      if (!turn) {
        throw new Error(`Scripted eval "${evalCase.id}" exhausted its ${turns.length} scripted turn(s) at round ${cursor + 1}.`);
      }
      cursor += 1;
      rounds += 1;
      const reply = typeof turn === "function" ? turn(toolResults, { toolsDisabled: toolsDisabledInRequest(provider, rawBody) }) : turn;
      const sse = encodeTurnForProvider(provider, reply, rounds);
      const telemetry = extractTelemetryFromUpstreamSse(provider, sse, rounds);
      toolCalls.push(...telemetry.toolCalls);
      tokens = mergeUsage(tokens, telemetry.usage);
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    });
  } else {
    const liveFetch = realFetch!;
    stubFetch(async (input, init) => {
      assertActiveFetch();
      const { url, rawBody } = extractRequestMeta(input, init);
      const signal = combineAbortSignals(init?.signal, runAbort.signal);
      // Extract returns JSON, not a model turn or a stream of model events.
      if (url === TAVILY_EXTRACT_URL) return liveFetch(input, { ...init, signal });
      const incomingResults = extractToolResultsFromRequestBody(provider, rawBody, rounds, seenToolResultIds);
      toolResults.push(...incomingResults);

      rounds += 1;
      const currentRound = rounds;
      const response = await liveFetch(input, { ...init, signal });
      if (!active || runAbort.signal.aborted) {
        void response.body?.cancel().catch(() => {});
        throw new Error(`Aborted or stale eval run "${evalCase.id}"`);
      }
      if (!response.body) return response;
      const [forRoute, forSpy] = response.body.tee();
      spyReads.push(
        new Response(forSpy).text().then((sseText) => {
          if (!active || runAbort.signal.aborted) return;
          const telemetry = extractTelemetryFromUpstreamSse(provider, sseText, currentRound);
          toolCalls.push(...telemetry.toolCalls);
          tokens = mergeUsage(tokens, telemetry.usage);
        }).catch(() => { /* テレメトリ解析の失敗で評価本体を落とさない */ }),
      );
      return new Response(forRoute, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    });
  }

  const form = new FormData();
  form.set("message", evalCase.message);
  form.set("model", modelOption.id);
  form.set("sessionId", sessionId);
  if (webSearchFormValue !== null) form.set("webSearch", webSearchFormValue);
  if (evalCase.panelPageId) form.set("noteId", evalCase.panelPageId);
  if (evalCase.noteSelection) form.set("noteSelection", "1");
  if (evalCase.selectionPageId) form.set("selectionPageId", evalCase.selectionPageId);
  if (evalCase.selectionIds?.length) form.set("selectionIds", JSON.stringify(evalCase.selectionIds));
  if (evalCase.attachedPageIds?.length) form.set("pages", JSON.stringify(evalCase.attachedPageIds));
  if (evalCase.autoApply) form.set("autoApply", "1");

  const startedAt = Date.now();
  const originalConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    const currentCtx = getEvalRunContext();
    if (currentCtx && currentCtx.runId !== runId) return;
    if (!active || runAbort.signal.aborted) return;
    consoleErrors.push(formatConsoleArgs(args));
  };

  let httpStatus = 0;
  let rawSse = "";
  let runError: string | undefined;

  const runContext: EvalRunStoreContext = {
    runId,
    store,
    generation,
    isActive: () => active && !runAbort.signal.aborted,
  };

  await runWithEvalRunContext(runContext, async () => {
    try {
      const request = new Request("http://localhost/api/chat", {
        method: "POST",
        body: form,
        signal: runAbort.signal,
      });
      const response = await raceWithAbort(postHandler(request), runAbort.signal, (lateResponse) => {
        void lateResponse.body?.cancel().catch(() => {});
      });
      httpStatus = response.status;
      rawSse = await readResponseTextWithAbort(response, runAbort.signal);
      await raceWithAbort(Promise.all(spyReads), runAbort.signal);
    } catch (error) {
      runError = timedOut
        ? `Eval run "${evalCase.id}" on "${modelOption.id}" timed out after ${timeoutMs}ms`
        : (error instanceof Error ? error.message : String(error));
    } finally {
      active = false;
      if (abortTimer !== undefined) clearTimeout(abortTimer);
      console.error = originalConsoleError;
    }
  });

  const latencyMs = Date.now() - startedAt;
  if (timedOut && !runError) {
    runError = `Eval run "${evalCase.id}" on "${modelOption.id}" timed out after ${timeoutMs}ms`;
  }

  const parsedSse = parseChatResponseSse(rawSse);
  const assistantMessages = [...store.messages.values()]
    .filter((m) => m.sessionId === sessionId && m.role === "ASSISTANT" && m.active)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const savedAssistant = assistantMessages.at(-1);

  const storedSteps = parseStoredActivity(savedAssistant?.activity);
  const failureDetails: string[] = [];
  for (const step of storedSteps ?? []) {
    if (step.kind === "failure" && typeof step.detail === "string" && step.detail.trim()) {
      failureDetails.push(step.detail.trim());
    }
  }
  for (const act of parsedSse.activities) {
    if (act.type === "failure" && typeof act.detail === "string" && act.detail.trim()) {
      failureDetails.push(act.detail.trim());
    }
  }

  const failedToolActivities: string[] = [];
  for (const act of parsedSse.activities) {
    if (act.type === "tool" && act.status === "done" && act.label === "Tool failed") {
      failedToolActivities.push(`${String(act.name ?? "tool")} (${String(act.id ?? "?")})`);
    }
  }

  const hasFailureStep = Boolean(
    storedSteps?.some((step) => step.kind === "failure")
    || parsedSse.activities.some((act) => act.type === "failure"),
  );
  const answerText = savedAssistant?.content ?? parsedSse.text;
  const proposals = [...store.proposals.values()]
    .filter((p) => p.sessionId === sessionId && (!savedAssistant || p.messageId === savedAssistant.id))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  const non200BodyExcerpt = httpStatus !== 200 && rawSse
    ? rawSse.replace(/\s+/g, " ").trim().slice(0, 200)
    : undefined;
  const unusedScriptedTurns = mode === "scripted" && !runError ? Math.max(0, turns.length - cursor) : 0;
  const unsupportedCalls = [...store.unsupportedCalls];

  const checks = evaluateChecks({
    evalCase,
    httpStatus,
    answerText,
    hasFailureStep,
    failureDetails,
    non200BodyExcerpt,
    rounds,
    toolCalls,
    toolResults,
    failedToolActivities,
    proposals,
    unsupportedCalls,
    consoleErrors,
    unusedScriptedTurns,
    runError,
  });

  return {
    caseId: evalCase.id,
    category: evalCase.category,
    description: evalCase.description,
    ...(evalCase.knownIssue ? { knownIssue: evalCase.knownIssue } : {}),
    mode,
    model: modelOption.id,
    provider,
    webSearchMode,
    repeatIndex,
    sessionId,
    httpStatus,
    answerText,
    hasFailureStep,
    rounds,
    toolCalls,
    toolResults,
    proposals,
    ...(unsupportedCalls.length ? { unsupportedCalls } : {}),
    ...(consoleErrors.length ? { consoleErrors } : {}),
    ...(runError ? { error: runError } : {}),
    ...(tokens ? { tokens } : {}),
    latencyMs,
    checks,
    passed: checks.every((c) => c.passed),
  };
}
