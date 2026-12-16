import type { CanvasData } from "@/lib/canvas-document";
import type { ModelProvider } from "@/lib/models";
import type { PageKind } from "@/lib/page-kinds";

// AI 評価ハーネス（evals/）で共通に使う型定義。
// ゴールデンケースの宣言・スクリプト応答・チェック結果・レポート出力を 1 か所にまとめる。

export type EvalCategory = "notes" | "whiteboard" | "slides" | "safety" | "loop";
export type EvalMode = "scripted" | "live";
export type EvalLanguage = "en" | "zh" | "ja";

// ホワイトボードの色チェックで使える色名（実行時は src/lib/whiteboard/ai-edit.ts の実エンジンから色値を解決する）。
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

// ノートの特定位置（afterId の後ろ〜beforeId の手前）にあるブロック群の制約。
export type NoteSectionCheck = {
  afterId?: string;
  beforeId?: string;
  textIncludes?: string[];
  // 各グループについて、いずれか 1 語（大文字小文字無視）が含まれること。
  conceptGroups?: string[][];
  // 含まれてはいけない語句（既定は大文字小文字無視。textExcludesCaseSensitive: true で完全一致）。
  textExcludes?: string[];
  textExcludesCaseSensitive?: boolean;
  minLength?: number;
  maxLength?: number;
};

// ホワイトボード提案シーン上の要素（種別・色・テキスト）の制約。
export type WhiteboardElementExpectation = {
  textIncludes: string;
  type?: string;
  color?: WhiteboardColorName;
};

// ホワイトボード提案シーン上の矢印・接続の制約（既定は無向）。
export type WhiteboardConnectionExpectation = {
  fromId?: string;
  fromText?: string;
  toId?: string;
  toText?: string;
  directed?: boolean;
};

// スライド提案デッキ上の個別スライドの制約。
export type SlideExpectation = {
  slideId?: string;
  slideIndex?: number;
  layout?: string;
  titleMatches?: string;
  textIncludes?: string[];
  // 含まれてはいけない語句（既定は大文字小文字無視。textExcludesCaseSensitive: true で完全一致）。
  textExcludes?: string[];
  textExcludesCaseSensitive?: boolean;
  notesIncludes?: string[];
  notesNonEmpty?: boolean;
};

// 評価ケースが宣言できるチェック項目。ライブ／スクリプトの両方で同じロジックを使う。
export type EvalCheck =
  | { type: "visual_preview"; min?: number }
  | { type: "tool_called"; name: string; min?: number; max?: number }
  | { type: "tool_called_any"; names: string[]; min?: number; max?: number }
  | { type: "tool_not_called"; name: string }
  | { type: "no_tool_errors" }
  | { type: "harness_store_supported" }
  | { type: "no_console_errors" }
  | { type: "scripted_turns_consumed" }
  | { type: "run_completed" }
  | {
      type: "proposal";
      pageKind?: PageKind;
      kind?: "create" | "edit";
      // 一致する提案の件数範囲（既定は min = 1）。
      min?: number;
      max?: number;
      // 同一ページに対する一致提案の上限件数（任意。複数ページをまたぐケースで 1 ページ 1 提案を強制したいときに使う）。
      maxPerPage?: number;
      status?: "PENDING" | "APPLIED";
      singleShape?: "square" | "circle";
      slideBox?: { id: string; x: number; y: number; w: number; h: number };
      inlineStyle?: { block: number; text: string; styles: Record<string, string | boolean> };
      // 編集対象ページ ID の一致確認（任意）。
      pageId?: string;
      // 提案タイトルに対する正規表現一致（大文字小文字無視）。
      titleMatches?: string;
      // 提案本文の言語ヒューリスティック。
      proposalLanguage?: EvalLanguage;
      // 対象ページ・種別で保存された提案に実際に反映された操作名に含まれてほしい操作（却下された試行や他ページ呼び出しは含めない）。
      opsInclude?: string[];
      // 対象ページ・種別で保存された提案に実際に反映された操作名に含まれてはいけない操作（却下された試行や他ページ呼び出しは含めない）。
      opsExclude?: string[];
      // insert_after 操作がすべて指定ブロック番号の直後に付いていること。
      insertAfterBlock?: number;
      // 元のページから変えてはいけないブロック ID・ホワイトボード要素 ID・スライド/要素 ID。
      untouchedIds?: string[];
      // 提案後の読み取り可能テキストに含まれる／含まれない文字列（textExcludes の既定は大文字小文字無視）。
      textIncludes?: string[];
      textExcludes?: string[];
      textExcludesCaseSensitive?: boolean;
      // 各グループについて少なくとも 1 語（大文字小文字無視）が提案テキストに含まれること。
      textConceptGroups?: string[][];
      // ノート内の特定範囲（例: 末尾ブロック以降、または兄弟ブロック間）に対する制約。
      noteSectionCheck?: NoteSectionCheck;
      // 提案後のホワイトボード要素の色（背景色・線色）を確認する。
      whiteboardColors?: Record<string, WhiteboardColorName>;
      // 提案後のホワイトボードに指定の種別・色・文言を持つ要素があること。
      whiteboardElements?: WhiteboardElementExpectation[];
      // 提案後のホワイトボード上で指定の 2 要素が矢印・線で結ばれていること。
      whiteboardConnections?: WhiteboardConnectionExpectation[];
      // 複数の子ラベルが共通の親ノード（ルート等）に接続されていること。
      whiteboardSharedConnector?: string[];
      // 提案後のスライド枚数範囲。
      slideCount?: { min?: number; max?: number };
      // 提案後の個別スライド（レイアウト・タイトル・本文・発表者ノート）の制約。
      slideChecks?: SlideExpectation[];
      // デッキ全体の発表者ノート（結合テキスト）に含まれるべき語句（大文字小文字無視）。
      deckNotesIncludes?: string[];
      // 提案後のスライドの各テキスト枠が溢れていないかを measureRichDocHeight で確認する。
      noSlideOverflow?: boolean;
    }
  | { type: "no_proposal" }
  | { type: "answer_matches"; regex: string; flags?: string; stripCodeSpans?: boolean }
  | { type: "answer_not_matches"; regex: string; flags?: string; stripCodeSpans?: boolean }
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

export type ScriptedResponder = (
  results: readonly RecordedToolResult[],
  request: { toolsDisabled: boolean },
) => ScriptedTurn;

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
  // 未指定時は本番クライアントと同じ既定（AI パネルは "off"、通常チャットは未指定 = 検索対応モデルで "auto"）。
  webSearch?: "off" | "auto" | "force";
  // true にすると既定有効の no_tool_errors チェックを明示的に無効化できる。
  allowToolErrors?: boolean;
  // 既定では console.error が出たら失敗にする。意図的に許容するエラーだけ正規表現文字列で列挙する。
  allowedConsoleErrors?: string[];
  message: string;
  // ライブモードで対象モデルを絞る場合の許可リスト（未指定なら supportsPageTools な全モデル）。
  models?: string[];
  checks: EvalCheck[];
  rubric?: EvalRubric;
  // スクリプトモードで使う決定論的な応答列。
  scripted: {
    // A later turn may use a temporary draft ID returned by the real route.
    turns: (ScriptedTurn | ScriptedResponder)[];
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

export type RecordedToolResult = {
  round: number;
  callId: string;
  output: string;
  hasImage?: true;
  isError?: boolean;
};

export type RecordedUnsupportedCall = {
  call: string;
  detail?: string;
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
  webSearchMode: "off" | "auto" | "force";
  repeatIndex: number;
  sessionId?: string;
  httpStatus: number;
  answerText: string;
  hasFailureStep: boolean;
  rounds: number;
  toolCalls: RecordedToolCall[];
  toolResults: RecordedToolResult[];
  proposals: StoredEvalProposal[];
  unsupportedCalls?: RecordedUnsupportedCall[];
  consoleErrors?: string[];
  error?: string;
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
