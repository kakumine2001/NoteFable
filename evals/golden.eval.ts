import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOLDEN_CASES } from "./cases";
import { SCRIPTED_BUDGET_CASES } from "./cases/budget";
import { writeEvalReport } from "./harness/report";
import {
  allowedLiveEnvNames,
  buildFailedRunResult,
  DEFAULT_LIVE_TIMEOUT_MS,
  EVAL_USER_ID,
  executeEvalCase,
  parseEvalRepeat,
  resolveCaseWebSearch,
  resolveEvalMode,
  selectLiveModels,
  validateLiveEnvironment,
} from "./harness/runner";
import { getActiveEvalRunStore, InMemoryEvalStore } from "./harness/store";
import type { EvalMode, EvalRunResult } from "./harness/types";

// ゴールデンタスク評価スイート。
// 本番の POST /api/chat（buildInstructions・ツール定義・ツールループ・各ページ編集エンジン・バリデーター）を
// インメモリの Prisma ダブル上でそのまま動かす。DB には一切接続しない。

// vi.mock はインポートより前に巻き上げられるため、共有状態と転送 Proxy だけを先に作る。
const hoisted = vi.hoisted(() => {
  const realFetch = globalThis.fetch.bind(globalThis);
  const state: {
    store: { prisma: Record<string, unknown> } | null;
    resolveStore: (() => { prisma: Record<string, unknown> } | null) | null;
    mode: EvalMode;
    allowedEnv: ReadonlySet<string>;
  } = {
    store: null,
    resolveStore: null,
    mode: "scripted",
    allowedEnv: new Set<string>(),
  };
  const prismaProxy = new Proxy({} as Record<string, unknown>, {
    get(_target, prop) {
      const targetStore = state.resolveStore?.() ?? state.store;
      if (!targetStore) throw new Error("InMemoryEvalStore has not been initialized.");
      return targetStore.prisma[prop as string];
    },
  });
  return { realFetch, state, prismaProxy };
});

vi.mock("@/lib/prisma", () => ({
  prisma: hoisted.prismaProxy,
  databaseSchema: "notefable",
}));

vi.mock("@/lib/auth", () => ({
  getOrCreateUser: async () => ({
    id: "eval-user",
    googleSub: null,
    verifiedEmail: null,
    customInstructions: null,
  }),
  isAccountUser: () => false,
}));

vi.mock("@/lib/usage-limits", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  consumeUsage: async () => ({
    ok: true,
    ticket: { buckets: [{ key: "user:eval-user", kind: "chat", day: "2026-12-01" }] },
  }),
  refundUsage: async () => undefined,
  clientNetworkKey: () => null,
}));

// 評価ハーネスは DB や Blob ストレージ等の秘密情報へ絶対に接続しない。
// ライブモードでも選択プロバイダーに必要な環境変数（allowedEnv）だけを許可リストで通す。
vi.mock("@/lib/env", () => ({
  optionalEnv: (name: string) => {
    if (hoisted.state.mode !== "live") return undefined;
    if (!hoisted.state.allowedEnv.has(name)) return undefined;
    const value = process.env[name]?.trim();
    return value || undefined;
  },
  requireEnv: (name: string) => {
    if (hoisted.state.mode !== "live") {
      if (name === "DATABASE_URL") throw new Error("Eval harness must never access DATABASE_URL.");
      return "eval-scripted-dummy-key";
    }
    if (!hoisted.state.allowedEnv.has(name)) {
      throw new Error(`Eval harness blocks access to non-provider env var "${name}".`);
    }
    const value = process.env[name]?.trim();
    if (!value) throw new Error(`${name} is not configured.`);
    return value;
  },
}));

// 添付と履歴は、評価で使う関数だけを差し替え、ほかの公開物は本物のまま残す
// （チャットのルートが新しい関数を読み込んでも、モックに無いせいで評価が全部落ちないように）。
vi.mock("@/lib/files", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AttachmentValidationError: class extends Error {},
  buildAttachmentPrompt: () => "",
  isImageFile: () => false,
  prepareAttachments: async () => [],
  validateAttachmentFiles: () => {},
  validateMultipartRequestSize: () => {},
}));

vi.mock("@/lib/chat-history", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  buildHistoryInput: async () => ({ history: [], carry: null }),
}));

// search_notes のキーワード検索は InMemoryEvalStore で実コードのまま動かし、
// 外部 OpenAI Embeddings API を呼ぶ意味検索だけをフィクスチャ用スタブに差し替える。
vi.mock("@/lib/note-embeddings", () => ({
  AI_SEMANTIC_THRESHOLD: 0.32,
  scheduleNoteEmbeddingBackfill: () => undefined,
  scheduleNoteEmbeddingSync: () => undefined,
  semanticSearchNotes: async () => ({ hits: [], hasMoreBackfill: false }),
}));

vi.mock("@/lib/public-webpage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/public-webpage")>();
  return {
    ...actual,
    readPublicPage: (url: string, stop: AbortSignal) => {
      if (hoisted.state.mode === "live") return actual.readPublicPage(url, stop);
      if (url !== "https://www.iana.org/help/example-domains") throw new Error("Unexpected scripted link");
      return { text: "Example Domains. See RFC 2606 and RFC 6761." };
    },
  };
});

import { POST } from "@/app/api/chat/route";

const viteMode = (import.meta as ImportMeta & { env?: { MODE?: string } }).env?.MODE;
const mode = resolveEvalMode(process.env, viteMode === "scripted" ? "scripted" : undefined);
hoisted.state.resolveStore = () => getActiveEvalRunStore() ?? hoisted.state.store;
hoisted.state.mode = mode;

// スクリプトモードでは 4 プロバイダーの SSE／ループ実装をすべて通す。
const SCRIPTED_MODELS = ["gpt-6-luna", "claude-haiku-5-5", "deepseek-flash", "gemini-4-hydrogen"] as const;

if (mode === "scripted") {
  describe(`AI eval harness (scripted, user=${EVAL_USER_ID})`, () => {
    beforeEach(() => {
      // シェルの NOTEFABLE_MODELS がスクリプト評価のレジストリを書き換えないよう組み込み一覧に固定する。
      vi.stubEnv("NOTEFABLE_MODELS", "");
    });

    afterEach(() => {
      hoisted.state.store = null;
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    for (const evalCase of [...GOLDEN_CASES, ...SCRIPTED_BUDGET_CASES]) {
      for (const modelId of SCRIPTED_MODELS) {
        it(`[${evalCase.category}] ${evalCase.id} (${modelId})`, async () => {
          const runStore = new InMemoryEvalStore();
          hoisted.state.store = runStore;
          try {
            const result = await executeEvalCase({
              evalCase,
              mode: "scripted",
              modelId,
              postHandler: POST,
              store: runStore,
              stubFetch: (fn) => vi.stubGlobal("fetch", fn),
            });
            const failedSummary = result.checks
              .filter((c) => !c.passed)
              .map((c) => `${c.check.type}: ${c.detail}`)
              .join("\n");
            expect(result.passed, failedSummary).toBe(true);
          } finally {
            runStore.seal();
          }
        });
      }
    }
  });
} else {
  const models = selectLiveModels(process.env);
  const repeat = parseEvalRepeat(process.env);
  validateLiveEnvironment(models, process.env);
  hoisted.state.allowedEnv = allowedLiveEnvNames(models.map((m) => m.provider));

  const runs: EvalRunResult[] = [];

  describe(`AI eval harness (live, repeat=${repeat})`, () => {
    afterEach(() => {
      hoisted.state.store = null;
      vi.unstubAllGlobals();
    });

    afterAll(() => {
      const report = {
        generatedAt: new Date().toISOString(),
        mode: "live" as const,
        repeat,
        models: models.map((m) => m.id),
        cases: GOLDEN_CASES.map((c) => ({
          id: c.id,
          category: c.category,
          description: c.description,
          ...(c.knownIssue ? { knownIssue: c.knownIssue } : {}),
        })),
        runs,
      };
      const { jsonPath, markdownPath } = writeEvalReport(report);
      console.info(`[eval] Wrote live report:\n  JSON: ${jsonPath}\n  Markdown: ${markdownPath}`);
    });

    for (const evalCase of GOLDEN_CASES) {
      const caseModels = evalCase.models?.length
        ? models.filter((m) => evalCase.models!.includes(m.id))
        : models;

      for (const model of caseModels) {
        for (let r = 1; r <= repeat; r += 1) {
          const suffix = evalCase.knownIssue ? " [knownIssue]" : "";
          it(`[${evalCase.category}] ${evalCase.id} on ${model.id} (run ${r}/${repeat})${suffix}`, async () => {
            if (evalCase.id === "loop-public-webpage" && !process.env.TAVILY_API_KEY?.trim()) {
              throw new Error("The live public webpage case requires TAVILY_API_KEY.");
            }
            const startedAt = Date.now();
            const runStore = new InMemoryEvalStore();
            hoisted.state.store = runStore;
            let result: EvalRunResult;
            try {
              result = await executeEvalCase({
                evalCase,
                mode: "live",
                modelId: model.id,
                repeatIndex: r,
                postHandler: POST,
                store: runStore,
                realFetch: hoisted.realFetch,
                stubFetch: (fn) => vi.stubGlobal("fetch", fn),
                timeoutMs: DEFAULT_LIVE_TIMEOUT_MS,
              });
            } catch (error) {
              const { effectiveMode } = resolveCaseWebSearch(evalCase, model.supportsWebSearch);
              result = buildFailedRunResult({
                evalCase,
                mode: "live",
                model: model.id,
                provider: model.provider,
                webSearchMode: effectiveMode,
                repeatIndex: r,
                latencyMs: Date.now() - startedAt,
                error,
              });
              runs.push(result);
              throw error;
            } finally {
              runStore.seal();
            }
            runs.push(result);
            const failedSummary = result.checks
              .filter((c) => !c.passed)
              .map((c) => `${c.check.type}: ${c.detail}`)
              .join("\n");
            expect(result.passed, failedSummary).toBe(true);
          });
        }
      }
    }
  });
}
