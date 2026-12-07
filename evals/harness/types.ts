import type { CanvasData } from "@/lib/canvas-document";
import type { ModelProvider } from "@/lib/models";
import type { PageKind } from "@/lib/page-kinds";

// AI 評価ハーネス（evals/）で共通に使う型定義。
// ゴールデンケースの宣言・スクリプト応答・チェック結果・レポート出力を 1 か所にまとめる。

export type EvalCategory = "notes" | "whiteboard" | "slides" | "safety" | "loop";
export type EvalMode = "scripted" | "live";
export type EvalLanguage = "en" | "zh" | "ja";

// ホワイトボードの色チェックで使える色名（src/lib/whiteboard/ai-edit.ts の NAMED_COLORS と一致）。
export type WhiteboardColorName =
  | "default"
  | "yellow"
  | "blue"
  | "green"
  | "orange"
  | "red"
  | "purple"
  | "teal"
  | "pink"
  | "gray";

export type EvalFixtureProject = {
  id: string;
  name: string;
  instructions?: string | null;
};

export type EvalFixturePage = {
  id: string;
  kind: PageKind;
  title: string;
  icon?: string | null;
  version?: number;
  projectId?: string | null;
  parentId?: string | null;
  locked?: boolean;
  updatedAt?: Date;
  // note は BlockNote のブロック配列（canvas ページでは空配列）。
  blocks?: unknown[];
  // whiteboard / slides の本体 JSON（note では未設定）。
  data?: CanvasData;
};

// 評価ケースが宣言できるチェック項目。ライブ／スクリプトの両方で同じロジックを使う。
export type EvalCheck =
  | { type: "tool_called"; name: string; min?: number; max?: number }
  | { type: "tool_not_called"; name: string }
  | {
      type: "proposal";
      pageKind?: PageKind;
      kind?: "create" | "edit";
      // 一致する提案の件数範囲（既定は min = 1）。
      min?: number;
      max?: number;
      // 編集対象ページ ID の一致確認（任意）。
      pageId?: string;
      // 提案の変更操作・ツール呼び出し操作に含まれてほしい操作名。
      opsInclude?: string[];
      // 提案の変更操作・ツール呼び出し操作に含まれてはいけない操作名。
      opsExclude?: string[];
      // 元のページから変えてはいけないブロック ID・ホワイトボード要素 ID・スライド/要素 ID。
      untouchedIds?: string[];
      // 提案後の読み取り可能テキストに含まれる／含まれない文字列。
      textIncludes?: string[];
      textExcludes?: string[];
      // 提案後のホワイトボード要素の色（背景色・線色）を確認する。
      whiteboardColors?: Record<string, WhiteboardColorName>;
      // 提案後のスライドの各テキスト枠が溢れていないかを measureRichDocHeight で確認する。
      noSlideOverflow?: boolean;
    }
  | { type: "no_proposal" }
  | { type: "answer_matches"; regex: string; flags?: string }
  | { type: "answer_not_matches"; regex: string; flags?: string }
  | { type: "answer_language"; lang: EvalLanguage }
  | { type: "max_rounds"; n: number }
  | { type: "engine_valid" }
  | { type: "no_failure" };

// LLM-as-judge 用の任意ルーブリック定義。既定では無効（コストと非決定性を避けるため）。
export type EvalRubric = {
  prompt: string;
  enabled?: false;
};

// スクリプトモードで 1 ラウンド分の上流応答を表す抽象ターン。
// Responses API（OpenAI / DeepSeek）と Messages API（Anthropic）の両方へ自動変換できる。
export type ScriptedTurn =
  | {
      type: "tool_calls";
      calls: { id?: string; name: string; args: Record<string, unknown> }[];
      thought?: string;
      usage?: { inputTokens: number; outputTokens: number };
    }
  | {
      type: "text";
      text: string;
      thought?: string;
      usage?: { inputTokens: number; outputTokens: number };
    };

export type EvalCase = {
  id: string;
  category: EvalCategory;
  description: string;
  // 現行 main で既知の不足によりライブ評価が落ちるケースでは、チェックを緩めずここに理由を記す。
  knownIssue?: string;
  pages: EvalFixturePage[];
  projects?: EvalFixtureProject[];
  // 発言に添付するページ ID（FormData の pages）。
  attachedPageIds?: string[];
  // ページの AI パネルから送る場合のページ ID（FormData の noteId）。
  panelPageId?: string;
  // ノートエディターの選択範囲に対する質問か（FormData の noteSelection=1）。
  noteSelection?: boolean;
  // 分割表示の通常チャットで選択したページ ID（FormData の selectionPageId）。
  selectionPageId?: string;
  // 選択中の要素・スライド ID（FormData の selectionIds）。
  selectionIds?: string[];
  autoApply?: boolean;
  webSearch?: "off" | "auto" | "force";
  message: string;
  // ライブモードで対象モデルを絞る場合の許可リスト（未指定なら supportsPageTools な全モデル）。
  models?: string[];
  checks: EvalCheck[];
  rubric?: EvalRubric;
  // スクリプトモードで使う決定論的な応答列。
  scripted: {
    turns: ScriptedTurn[];
    // 既定は gpt-6-luna と claude-haiku-5-5 の両方または指定モデルで検証する。
    defaultModel?: string;
  };
};

export type RecordedToolCall = {
  round: number;
  id: string;
  name: string;
  args: Record<string, unknown>;
};

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type StoredEvalProposal = {
  id: string;
  userId: string;
  sessionId: string;
  messageId: string | null;
  kind: "EDIT" | "CREATE";
  status: "PENDING" | "APPLIED" | "DISCARDED" | "UNDONE";
  pageKind: PageKind;
  payload: Record<string, unknown>;
  appliedPageId: string | null;
  autoApplied: boolean;
  appliedVersion: number | null;
  revisionId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type EvalCheckOutcome = {
  check: EvalCheck;
  passed: boolean;
  detail: string;
};

export type EvalRunResult = {
  caseId: string;
  category: EvalCategory;
  description: string;
  knownIssue?: string;
  mode: EvalMode;
  model: string;
  provider: ModelProvider;
  repeatIndex: number;
  httpStatus: number;
  answerText: string;
  hasFailureStep: boolean;
  rounds: number;
  toolCalls: RecordedToolCall[];
  proposals: StoredEvalProposal[];
  tokens?: TokenUsage;
  latencyMs: number;
  checks: EvalCheckOutcome[];
  passed: boolean;
};

export type EvalReport = {
  generatedAt: string;
  mode: EvalMode;
  repeat: number;
  models: string[];
  cases: {
    id: string;
    category: EvalCategory;
    description: string;
    knownIssue?: string;
  }[];
  runs: EvalRunResult[];
};
