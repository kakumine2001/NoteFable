// 画面初期表示と不正値フォールバックで使う標準モデル。
export const DEFAULT_MODEL = "gpt-6-luna";

// "auto" is a picker preference. It is never an upstream model or a stored answer.
export const AUTO_MODEL = "auto";
export const AUTO_ROLES = ["general", "fast", "visual", "advanced", "writing", "manual"] as const;
export type AutoRole = (typeof AUTO_ROLES)[number];

// Server-side image choices, independent of the chat model picker.
export const IMAGE_MODELS = {
  flare: "gpt-image-2.6-flare",
  sunburst: "gpt-image-2.6-sunburst",
  nano_banana: "gemini-nano-banana-3",
} as const;
export type ImageModel = keyof typeof IMAGE_MODELS;
export const DEFAULT_IMAGE_MODEL = IMAGE_MODELS.sunburst;

// UI と API が受け付ける推論強度の一覧。as const にして型にも利用する。
export const REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
// モデルをどの上流 API へ送るかを表す分類。
export type ModelProvider = "openai" | "deepseek" | "anthropic" | "gemini";

// Claude Models API: max_input_tokens / max_tokens (decimal token counts).
export const ANTHROPIC_HAIKU_LIMITS = { contextWindow: 1_000_000, maxOutputTokens: 128_000 } as const;
// Claude Haiku 5.5 の圧縮（compact_20260112）を始める入力トークン数。API の既定は 150,000、最小は 50,000。
// Haiku 5.5 の料金は入力の長さで 2 段階あり、100K トークン以下なら $0.10 / $0.50、超えると $0.50 / $2.50（入力 / 出力、
// 100 万トークンあたり。Claude API の Haiku 5.5 の移行ガイド「Pricing has two rate cards, chosen by prompt length」）。
// 既定の 150K まで待つと長い会話の要求が高い方の料金になるので、1 ラウンド分（ページの読み込みなど）の増加を見込んで 75K で圧縮する。
export const HAIKU_COMPACT_AT = 75_000;
// DeepSeek-V4.1-Flash（deepseek-flash）のコンテキスト長と最大出力（DeepSeek API ドキュメントのモデルと料金の表）。
// 圧縮が無いので、履歴が収まらないときは古い方から外す（src/lib/context-budget.ts）。
export const DEEPSEEK_FLASH_LIMITS = { contextWindow: 1_000_000, maxOutputTokens: 384_000 } as const;
// Gemini 4（gemini-4-hydrogen / gemini-4-neon）の統一コンテキスト長と同期呼び出し時の既定最大出力（公式仕様）。
// 圧縮が無いので、履歴が収まらないときは古い方から外す（src/lib/context-budget.ts）。
export const GEMINI_4_LIMITS = { contextWindow: 1_048_576, maxOutputTokens: 65_536 } as const;

export type ModelOption = {
  // フロントエンドと API 間でやり取りする内部 ID。
  id: string;
  // UI に表示するモデル名。
  label: string;
  // 実際に呼び出すプロバイダー。ストリーム解析の分岐にも使う。
  provider: ModelProvider;
  // 上流 API へ実際に渡すモデル名。未指定なら id と同じ（組み込みモデルは従来の環境変数でも差し替えできる）。
  upstreamModel?: string;
  // Routing policy stays on the server. Custom entries default to general.
  autoRole?: AutoRole;
  // 画像添付をモデル入力として扱えるかどうか。
  supportsImageInput: boolean;
  // 実際に利用できるプロバイダーの検索機能だけを有効にする。
  supportsWebSearch: boolean;
  supportsCompaction: boolean;
  // ユーザーの Notes を読む自前ツール（search_notes / read_note）を使えるかどうか。
  supportsPageTools: boolean;
  // このモデルで選べる推論強度。
  reasoningEfforts: readonly ReasoningEffort[];
  // 推論強度が未指定または非対応値だった場合の初期値。
  defaultReasoning: ReasoningEffort;
  // サーバーだけが使うトークンの上限（GET /api/models・ネイティブには出さない）。compactAt は Claude の圧縮を始める入力トークン数。
  tokenLimits?: { contextWindow: number; maxOutputTokens: number; compactAt?: number };
};

// NoteFable で選択可能なモデル定義。UI 表示と API 側の検証で同じ配列を使う。
// 表示名はここに固定で書き、環境変数では上書きしない。
export const MODEL_OPTIONS: readonly ModelOption[] = [
  {
    id: "gemini-4-hydrogen",
    autoRole: "visual",
    label: "Gemini 4 Hydrogen",
    provider: "gemini",
    supportsImageInput: true,
    supportsWebSearch: true,
    supportsCompaction: false,
    supportsPageTools: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoning: "medium",
    tokenLimits: GEMINI_4_LIMITS,
  },
  {
    id: "gemini-4-neon",
    autoRole: "advanced",
    label: "Gemini 4 Neon",
    provider: "gemini",
    supportsImageInput: true,
    supportsWebSearch: true,
    supportsCompaction: false,
    supportsPageTools: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoning: "medium",
    tokenLimits: GEMINI_4_LIMITS,
  },
  {
    id: "gpt-6-luna",
    autoRole: "general",
    label: "GPT-6 Luna",
    provider: "openai",
    supportsImageInput: true,
    supportsWebSearch: true,
    supportsCompaction: true,
    supportsPageTools: true,
    reasoningEfforts: ["none", "low", "medium", "high", "xhigh", "max"],
    defaultReasoning: "medium",
  },
  {
    id: "claude-haiku-5-5",
    autoRole: "manual",
    label: "Claude Haiku 5.5",
    provider: "anthropic",
    supportsImageInput: true,
    supportsWebSearch: true,
    supportsCompaction: true,
    supportsPageTools: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
    defaultReasoning: "medium",
    tokenLimits: { ...ANTHROPIC_HAIKU_LIMITS, compactAt: HAIKU_COMPACT_AT },
  },
  {
    // DeepSeek の現行モデル名。上流も同じ名前を受け付ける。
    id: "deepseek-flash",
    autoRole: "fast",
    label: "DeepSeek-V4.1-Flash",
    provider: "deepseek",
    supportsImageInput: true,
    // DeepSeek-V4.1-Flash は Responses API のサーバー検索ツール deepseek_web_search に対応する。
    supportsWebSearch: true,
    supportsCompaction: false,
    supportsPageTools: true,
    // 推論強度は low / high / max に対応し、既定値は high。
    reasoningEfforts: ["low", "high", "max"],
    defaultReasoning: "high",
    tokenLimits: DEEPSEEK_FLASH_LIMITS,
  },
] as const;

// サーバーが決めた「今使えるモデル」の一覧とその既定。環境変数 NOTEFABLE_MODELS で組み込みの一覧を上書きでき
// （src/lib/model-registry.ts）、画面側は自分で持たずサーバーから受け取る（src/components/models-provider.tsx）。
export type ModelRegistry = { options: readonly ModelOption[]; defaultModel: string };

export const BUILTIN_REGISTRY: ModelRegistry = { options: MODEL_OPTIONS, defaultModel: DEFAULT_MODEL };

export function getModelOption(
  model: string,
  options: readonly ModelOption[] = MODEL_OPTIONS,
  fallbackModel?: string,
) {
  // 未知のモデル ID が来た場合は既定モデルへ倒し、呼び出し側の undefined 分岐を減らす。
  const fallbackId = fallbackModel ?? (options === MODEL_OPTIONS ? DEFAULT_MODEL : undefined);
  return (
    options.find((option) => option.id === model)
    ?? (fallbackId ? options.find((option) => option.id === fallbackId) : undefined)
    ?? options[0]
  );
}

export function autoOptions(registry: ModelRegistry) {
  return registry.options.filter(option => option.autoRole !== "manual");
}

export function isAutoRequest(value: unknown, registry: ModelRegistry) {
  return value === AUTO_MODEL && !registry.options.some(option => option.id === AUTO_MODEL) && autoOptions(registry).length > 0;
}

export function normalizeModel(value: FormDataEntryValue | null, registry: ModelRegistry = BUILTIN_REGISTRY) {
  // FormData から来る値は File の可能性もあるため、文字列だけをモデル ID として扱う。
  const model = typeof value === "string" ? value : registry.defaultModel;
  return registry.options.some((option) => option.id === model) ? model : registry.defaultModel;
}

export function normalizeReasoning(
  value: FormDataEntryValue | null,
  model = DEFAULT_MODEL,
  options: readonly ModelOption[] = MODEL_OPTIONS,
) {
  // 推論強度はモデルごとに対応範囲が違うため、先にモデル設定を取得する。
  const option = getModelOption(model, options);
  // 未指定ならそのモデルのデフォルト推論強度を使う。
  const effort = typeof value === "string" ? value : option.defaultReasoning;
  return option.reasoningEfforts.includes(effort as ReasoningEffort)
    ? (effort as ReasoningEffort)
    : option.defaultReasoning;
}

export function toDbReasoning(effort: ReasoningEffort) {
  // Prisma の enum は大文字なので、UI/API の小文字表現から変換する。
  return effort.toUpperCase() as "NONE" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH" | "MAX";
}
