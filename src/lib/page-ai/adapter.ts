import type { Prisma } from "@/generated/prisma/client";
import type { CanvasData, CanvasSegment } from "@/lib/canvas-document";
import type { ToolDefinition, ToolImage } from "@/lib/chat-tools";
import type { Translate } from "@/lib/i18n/translate";
import type { PageKind } from "@/lib/page-kinds";
import type { ProposalChange } from "@/lib/page-ai/types";
import type { WhiteboardMetaMap } from "@/lib/whiteboard/frames";

// AI 操控底座（docs/architecture/chat-flow.md の「AI 操控底座」）の、ページの種類ごとのアダプター。
// 枠組み（tools.ts・proposals.ts）は種類を知らず、読む・操作を提案にする・新しいページを提案する・適用する・画像にするを
// アダプターに任せる。下書き中も同じ処理を使い、保存と自動適用は提出時だけ行う。

export type Tx = Prisma.TransactionClient;

// read_note が 1 回に返す本文の上限（文字数）。超えた分は枠・スライド・末尾の区切りで切る。
export const MAX_READ_CHARS = 20_000;
// read_note の ids（先に読むスライド・枠・要素の ID）の上限。
export const MAX_READ_IDS = 30;

// 枠組みがアダプターに渡すページ（持ち主を確かめ、ゴミ箱のものは除いたもの）。
export type AdapterPage = {
  id: string;
  kind: PageKind;
  title: string;
  icon: string | null;
  version: number;
  updatedAt: Date;
  // ノートの本文（BlockNote のブロック）。ホワイトボード・スライドは空配列。
  blocks: unknown;
  // ホワイトボード・スライドの本体（needsData のアダプターにだけ読む）と、保存時に取り出した文字。
  data?: CanvasData | null;
  segments?: CanvasSegment[];
  // ページの「ロック」（誤って変えないための画面の保護）。AI パネルの「自動適用」は、ロックしたページには書かない。
  locked?: boolean;
  // 所属する統一プロジェクトの名前と ID（read_note の見出しに添える。プロジェクトなしは null / 未設定）。
  projectName?: string | null;
  projectId?: string | null;
  // 先に載せる要素・スライド・枠の ID：今回のターンで利用者が選んだものと、read_note の ids。
  // 大きなボード・スライドで出力上限に達するとき、これらを優先して載せる。
  focusIds?: readonly string[];
  // read_note の fromSlide（1 から）。スライドだけが使う：その枚目から全文を出し、それより前は索引だけにする。
  fromSlide?: number;
  // ノートの続き。ブロック番号は 1 から、長いブロック内の文字位置は 0 から。
  fromBlock?: number;
  fromChar?: number;
  // ノートに埋め込まれたホワイトボード（生きている自分のホワイトボードのみ）の題名と枠名。read_note で人間が読める名前を出す。
  embeddedWhiteboards?: WhiteboardMetaMap;
};

// ツールを実行するときの文脈。userId はサーバーのセッションのもので、モデルの入力からは決して取らない。
// excludeMessageIds は再生成で置き換えられる発言（チャットの添付を扱うときに外す）。
export type AdapterContext = {
  userId: string;
  sessionId: string;
  excludeMessageIds: string[];
  // この発言で利用者が書いた依頼だけ。選区の引用・添付・過去の発言は含めない。
  userRequest?: string;
  // For generated change descriptions only. Do not translate user content
  // or the machine-facing operation names and validation feedback.
  t?: Translate;
  signal?: AbortSignal;
  // For corrections, compare the result with the saved original. A new
  // page being drafted has no original (null). Absent on the first edit.
  draftBase?: AdapterPage | null;
};

// 同じ回答ではツールを呼ぶたびに前の結果も送り直す。並列の読み取りを含めて画像の残量を共有する。
export function createPageImageBudget(availableBytes = Infinity, availableImages = Infinity) {
  return {
    remainingBytes: Math.max(0, Math.min(10 * 1024 * 1024, availableBytes)),
    maxImages: Math.max(0, Math.min(50, availableImages)),
    sent: new Map<string, string>(),
    // Oriented dimensions of owned rasters decoded in this answer. A later
    // crop must pass bounds checks even if its rounded pixels were sent.
    imageSizes: new Map<string, { width: number; height: number }>(),
    failed: new Set<string>(),
    reported: new Set<string>(),
  };
}
export type PageImageBudget = ReturnType<typeof createPageImageBudget>;
export type PageImageContext = { userId: string; budget: PageImageBudget; signal?: AbortSignal };

// 提案が書く内容。ノートは blocks、ホワイトボード・スライドは data（本体）。icon を持たない（undefined の）提案はアイコンを変えない。
export type ProposedContent = { title: string; icon?: string | null; blocks?: unknown[]; data?: CanvasData };

// 保存と同じ検証を通した、書ける内容。size と filePaths はホワイトボード・スライドの本体の大きさと参照しているファイル。
export type ValidatedContent = { title: string; icon?: string | null; blocks: unknown[]; data?: CanvasData; size?: number; filePaths?: string[] };

// 履歴（NoteRevision）に残す内容。
export type PageSnapshot = { title: string; icon: string | null; blocks: unknown; data?: unknown };

// 提案に付ける縮小画像（改前・改後）。change は changes の位置。画像は提案の中に保存し、画面には URL で渡す。
export type ProposalImage = { change: number; side: "before" | "after"; mimeType: ToolImage["mimeType"]; base64: string };

type DraftFiles = {
  // Held copies and their warnings stay local to the draft. Only the final
  // referenced files are handed off when the proposal has been saved.
  copiedFiles?: string[];
  fileWarnings?: { path: string; message: string }[];
};

export type EditDraft = DraftFiles & {
  // Server-only verdict. Missing never grants smart approval.
  smartSafe?: boolean;
  title?: { before: string; after: string };
  changes: ProposalChange[];
  // Internal only. A single conversion can lose formatting in several
  // disjoint blocks, even after another step changes their block numbers.
  formattingLossIds?: string[];
  proposed: ProposedContent;
  images?: ProposalImage[];
  // 変更した要素・スライドの ID（改前/改後プレビューで対象箇所を示すため。画面の提案一覧には載せず content API だけで返す）。
  focusIds?: string[];
  // 内容の変わらない編集案。モデルに作り直させる。
  unchanged?: boolean;
  // ツールの結果でモデルに返す構造の要約（新しいスライドの ID・枚数・注意など。カードには出さない）。小さな JSON に保つ。
  summary?: Record<string, unknown>;
};

export type CreateDraft = DraftFiles & {
  title: string;
  icon: string | null;
  // カードに出す本文（ノートは Markdown、ほかは読める文字）。
  content: string;
  parentId?: string | null;
  projectId?: string | null;
  changes?: ProposalChange[];
  proposed: ProposedContent;
  images?: ProposalImage[];
  focusIds?: string[];
  // ツールの結果でモデルに返す構造の要約（EditDraft と同じ）。
  summary?: Record<string, unknown>;
};

// モデルが直せる誤り（引数の誤り・番号の範囲外など）。ツールのエラー結果としてモデルに返す。label は途中経過の表示。
// meta はログのためだけ（observability.ts）：code はエラーの種類、opIndex は何番目の操作で断ったか、counts はページの大きさ（スライドの枚数など）。
// モデルへの文には出さない。
export class AdapterError extends Error {
  constructor(message: string, readonly label?: string, readonly meta?: { code?: string; opIndex?: number; counts?: Record<string, number> }) {
    super(message);
  }
}

export const CREATE_PLACEMENT = "Use projectId from project context or list_projects for a top-level page in a project. Use parentId for a sub-page, which inherits its parent's project (pass projectId: null). Pass both as null for the Workspace root.";

export const CREATE_PROJECT_ID = {
  type: ["string", "null"],
  description: "Project ID from project context or list_projects for a top-level page in that project. Pass null for the Workspace root or when parentId is set (the parent determines the project).",
};

// 古いツール呼び出しには配置先のキーが無いこともある。
export function parseOptionalId(value: unknown, field: "parentId" | "projectId", label: string): string | null {
  if (value == null) return null;
  if (typeof value !== "string") {
    throw new AdapterError(field === "parentId" ? "parentId must be a page ID or null." : "projectId must be a project ID or null.", label);
  }
  return value.trim().slice(0, 200) || null;
}

// 画像にする範囲。スライドは slideId の 1 枚、ホワイトボードは elementIds の要素を囲む範囲（空なら全体）。
export type PreviewTarget = { slideId: string | null; elementIds: string[]; fromBlock?: number };

export interface PageAdapter {
  readonly kind: PageKind;
  // read_note・操作の提案のときに本体（NoteCanvas.data）を読む必要があるか。
  readonly needsData?: boolean;

  // 読む：read_note の本文（共通の見出しの後ろ）。安定した ID（ノートはブロック番号、ほかは要素・スライドの ID）と内容。
  read(page: AdapterPage, budget?: number): string;
  // 対象の実際の寸法・属性など。下書きの検査にも使う。保存先やファイル URL は含めない。
  inspect?(page: AdapterPage, budget: number): string;
  // 複数回直した下書きのカード。途中の案を出さず、元のページ（新規なら null）と最終結果を比べる。
  reconcile?(base: AdapterPage | null, page: AdapterPage, steps: { formattingLossIds?: string[]; changes?: ProposalChange[] }[], t?: Translate): {
    changes: ProposalChange[]; content?: string; summary?: Record<string, unknown>;
  };
  // read_note に添える画像と本文中の要素との対応。画像を読めるモデルだけに渡す。
  readImages?(page: AdapterPage, ctx: PageImageContext): Promise<{ text: string; images: ToolImage[] } | null>;
  // read_note の最後に添える一文（例：このページは読むだけ）。
  readNote?(page: AdapterPage): string | undefined;

  // 操作：操作のツールと、その引数を提案にする処理。無い種類は AI からは読むだけ。
  // 版の確認は枠組みがする（引数の noteId と version）。
  readonly edit?: { tool: ToolDefinition; propose(ctx: AdapterContext, page: AdapterPage, args: unknown): Promise<EditDraft> };
  // 新しいページ：ツールと、その引数を提案にする処理。direct は確認なしに作る（ゴミ箱へ移して取り消せる）。
  readonly create?: { tool: ToolDefinition; direct?: boolean; propose(ctx: AdapterContext, args: unknown): Promise<CreateDraft> };

  // 適用：保存と同じ検証（題名・本文・アイコン・ファイルの持ち主）をして、書ける内容にする。失敗は NoteValidationError。
  validate(userId: string, content: ProposedContent): ValidatedContent;
  // 適用：参照するファイル（アイコン・画像など）を使用中にする。履歴を書く前に呼ぶ（手動の保存と同じロックの順序：ファイルの行 → ページの行）。
  claim(tx: Tx, userId: string, content: ValidatedContent, options?: { allowExistingWhiteboards?: Iterable<string> }): Promise<void>;
  // 適用：トランザクションの中で、版が target.version のときだけ書いて版を 1 進める。書けなければ false。先に claim を呼ぶ。
  // ai は AI の書き込み（ページの aiUpdatedAt を進める）。元に戻す（履歴の内容を書く）ときは false。
  // requireUnlocked が true のときは locked: false も原子的に条件へ含める（自動適用とロック操作の競合を防ぐ）。
  write(tx: Tx, target: { id: string; userId: string; version: number }, content: ValidatedContent, options: { ai: boolean; requireUnlocked?: boolean }): Promise<boolean>;
  // 適用（新規）：トランザクションの中でページを作る。parentId はサブページの親。
  createPage(tx: Tx, userId: string, content: ValidatedContent, parentId: string | null, projectId?: string | null): Promise<{ id: string; version: number }>;
  // 履歴に残す、いまの内容（トランザクションの中で読む）。
  snapshot(tx: Tx, page: { id: string; title: string; icon: string | null; blocks: unknown }): Promise<PageSnapshot>;
  // 履歴の内容を、元に戻すときに書ける形にする。
  fromSnapshot(snapshot: { title: string; icon: string | null; blocks: unknown; data: unknown }): ProposedContent;

  // 予覧：ページ（の一部）を画像にする（画像を読めるモデルの preview_page で使う）。描けなければ null。
  preview?(page: AdapterPage, target: PreviewTarget, context: Pick<AdapterContext, "userId" | "signal">): Promise<ToolImage | null>;
}
