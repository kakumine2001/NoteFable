import { getModelOption, type ModelOption, type ModelProvider } from "@/lib/models";
import { getModelRegistry } from "@/lib/model-registry";
import { parseStoredActivity } from "@/lib/chat-activity";
import { evaluateChecks } from "./checks";
import { encodeTurnForProvider, extractTelemetryFromUpstreamSse, parseChatResponseSse } from "./sse";
import type { InMemoryEvalStore } from "./store";
import type { EvalCase, EvalMode, EvalRunResult, RecordedToolCall, TokenUsage } from "./types";

// 評価ケースの実行器（スクリプトモード／ライブモード共通）。
// 本番の POST /api/chat ハンドラーを直接呼び出し、インメモリストアと本番ツールで評価する。

export const EVAL_USER_ID = "eval-user";

const PROVIDER_KEY_ENV: Record<ModelProvider, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  deepseek: "DEEPSEEK_API_KEY",
};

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
};

// 1 ケース × 1 モデル × 1 反復を POST /api/chat 経由で実行し、全チェック結果を返す。
export async function executeEvalCase(opts: ExecuteEvalCaseOptions): Promise<EvalRunResult> {
  const { evalCase, mode, modelId, repeatIndex = 1, postHandler, store, realFetch, stubFetch } = opts;
  const registry = getModelRegistry();
  const modelOption = getModelOption(modelId, registry.options);
  const provider = modelOption.provider;
  const sessionId = `eval-session-${evalCase.id}-${repeatIndex}`;

  store.seed({
    userId: EVAL_USER_ID,
    pages: evalCase.pages,
    projects: evalCase.projects,
    sessionId,
    panelPageId: evalCase.panelPageId ?? null,
  });

  let rounds = 0;
  const toolCalls: RecordedToolCall[] = [];
  let tokens: TokenUsage | undefined;
  const spyReads: Promise<void>[] = [];

  if (mode === "scripted") {
    let cursor = 0;
    const turns = evalCase.scripted.turns;
    stubFetch(async (_input, init) => {
      // 非ストリームのタイトル生成リクエストが紛れ込んでもスクリプトを壊さない防御。
      const rawBody = typeof init?.body === "string" ? init.body : "";
      if (rawBody.includes('"stream":false')) {
        return new Response(
          provider === "anthropic"
            ? JSON.stringify({ content: [{ type: "text", text: "📝 Eval" }], stop_reason: "end_turn" })
            : JSON.stringify({ output_text: "📝 Eval" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const turn = turns[cursor];
      if (!turn) {
        throw new Error(`Scripted eval "${evalCase.id}" exhausted its ${turns.length} scripted turn(s) at round ${cursor + 1}.`);
      }
      cursor += 1;
      rounds += 1;
      const sse = encodeTurnForProvider(provider, turn, rounds);
      const telemetry = extractTelemetryFromUpstreamSse(provider, sse, rounds);
      toolCalls.push(...telemetry.toolCalls);
      tokens = mergeUsage(tokens, telemetry.usage);
      return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
    });
  } else {
    if (!realFetch) {
      throw new Error("Live eval requires realFetch to be supplied.");
    }
    stubFetch(async (input, init) => {
      rounds += 1;
      const currentRound = rounds;
      const response = await realFetch(input, init);
      if (!response.body) return response;
      const [forRoute, forSpy] = response.body.tee();
      spyReads.push(
        new Response(forSpy).text().then((sseText) => {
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
  form.set("webSearch", evalCase.webSearch ?? "off");
  if (evalCase.panelPageId) form.set("noteId", evalCase.panelPageId);
  if (evalCase.noteSelection) form.set("noteSelection", "1");
  if (evalCase.selectionPageId) form.set("selectionPageId", evalCase.selectionPageId);
  if (evalCase.selectionIds?.length) form.set("selectionIds", JSON.stringify(evalCase.selectionIds));
  if (evalCase.attachedPageIds?.length) form.set("pages", JSON.stringify(evalCase.attachedPageIds));
  if (evalCase.autoApply) form.set("autoApply", "1");

  const startedAt = Date.now();
  const response = await postHandler(new Request("http://localhost/api/chat", { method: "POST", body: form }));
  const rawSse = await response.text();
  await Promise.all(spyReads);
  const latencyMs = Date.now() - startedAt;

  const parsedSse = parseChatResponseSse(rawSse);
  const assistantMessages = [...store.messages.values()]
    .filter((m) => m.sessionId === sessionId && m.role === "ASSISTANT" && m.active)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const savedAssistant = assistantMessages.at(-1);

  const storedSteps = parseStoredActivity(savedAssistant?.activity);
  const hasFailureStep = Boolean(
    storedSteps?.some((step) => step.kind === "failure")
    || parsedSse.activities.some((act) => act.type === "failure"),
  );
  const answerText = savedAssistant?.content ?? parsedSse.text;
  const proposals = [...store.proposals.values()]
    .filter((p) => p.sessionId === sessionId && (!savedAssistant || p.messageId === savedAssistant.id))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  const checks = evaluateChecks({
    evalCase,
    httpStatus: response.status,
    answerText,
    hasFailureStep,
    rounds,
    toolCalls,
    proposals,
  });

  return {
    caseId: evalCase.id,
    category: evalCase.category,
    description: evalCase.description,
    ...(evalCase.knownIssue ? { knownIssue: evalCase.knownIssue } : {}),
    mode,
    model: modelOption.id,
    provider,
    repeatIndex,
    httpStatus: response.status,
    answerText,
    hasFailureStep,
    rounds,
    toolCalls,
    proposals,
    ...(tokens ? { tokens } : {}),
    latencyMs,
    checks,
    passed: checks.every((c) => c.passed),
  };
}
