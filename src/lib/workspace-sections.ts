import type { AiGenerateKind } from "@/lib/ai-generate";
import { childrenByParent } from "@/lib/note-tree";
import { pageKindOf, type PageKind } from "@/lib/page-kinds";

// ワークスペースのサイドバーとホームの並び（#168、docs/architecture/notes-flow.md の「分区」）。
// 最上位のページのうち、プロジェクトに入っているものはプロジェクトごとに種類を混ぜて並べ、入っていないものは種類ごとの分区
// （ノート・ホワイトボード・スライド）に分ける。サブページは種類にかかわらず親の下に出る（自分の種類の分区には出ない）。
// Android（NotesUiState.sections）と iOS（NotesUiState.sections）も同じ規則。

type SectionItem = { id: string; parentId?: string | null; position?: number; createdAt: string; groupId: string | null; kind?: unknown };

// 新しいページの作り先。parentId はそのページの中（サブページ、プロジェクトは親に従う）、groupId はそのプロジェクトの最上位。
// どちらもなければプロジェクトなしの最上位（その種類の分区）。kind を省略するとノート。
export type NewPageRequest = { kind?: PageKind; parentId?: string | null; groupId?: string | null };

// ページが並ぶ分区の種類。kinds は作れる種類（creatablePageKinds）。まだ作れない種類（エディターがない）のページは、
// 見えなくならないようノートの分区に並べる。
export function sectionKindOf(page: { kind?: unknown }, kinds: readonly PageKind[]): PageKind {
  const kind = pageKindOf(page);
  return kinds.includes(kind) ? kind : "note";
}

export type WorkspaceSection<T> = {
  kind: PageKind;
  // 分区に並ぶ最上位のページ（一覧の順）。
  roots: T[];
  // サブページを含めた数（ホームの見出しの数字）。
  count: number;
};

// kinds の順に、各分区の最上位のページを返す。プロジェクトが消えて残った groupId も「プロジェクトなし」として扱う。
export function workspaceSections<T extends SectionItem>(pages: T[], groups: readonly { id: string }[], kinds: readonly PageKind[]): WorkspaceSection<T>[] {
  const known = new Set(groups.map((group) => group.id));
  const children = childrenByParent(pages);
  const loose = (children.get(null) ?? []).filter((page) => !page.groupId || !known.has(page.groupId));
  // 最上位から子をたどる（輪になった壊れたデータは最上位から届かないので、ここで止まる）。
  const size = (page: T): number => 1 + (children.get(page.id) ?? []).reduce((sum, child) => sum + size(child), 0);
  return kinds.map((kind) => {
    const roots = loose.filter((page) => sectionKindOf(page, kinds) === kind);
    return { kind, roots, count: roots.reduce((sum, page) => sum + size(page), 0) };
  });
}

// 拖動の放し先の判定（ReorderRowButton と同じ規則を純粋な関数にしたもの）。分区の見出し・分区の最上位の行（dropKind あり）には、
// 同じ分区に並ぶページだけを放せる。プロジェクトの見出し・プロジェクトの中の行・サブページの行（dropKind なし）には何でも放せる。
// 種類は作った後に変えられないので、別の種類の分区へは動かせない。
export function canDropIn(dragKind: string | undefined, dropKind: string | undefined) {
  return !dropKind || dropKind === dragKind;
}

// ホームの種別フィルターで出す新規作成カード・メニューの種類。All（null）のときは作れる全種類、特定の種類を選んでいるときはその種類だけ。
export function workspaceCreateKinds(kinds: readonly PageKind[], activeFilter: PageKind | null): PageKind[] {
  return activeFilter ? [activeFilter] : [...kinds];
}

// ホームの「＋」をタップしたときにすぐ作成する種類。All（null）のときはノート、種類タブの下ではその種類。
export function workspaceQuickCreateKind(kinds: readonly PageKind[], activeFilter: PageKind | null): PageKind {
  if (activeFilter && kinds.includes(activeFilter)) return activeFilter;
  return kinds[0] ?? "note";
}

// Markdown 取り込みはノート専用のため、All（null）と Notes のときだけ出す。
export function showsImportMarkdownForFilter(activeFilter: PageKind | null): boolean {
  return activeFilter === null || activeFilter === "note";
}

// PowerPoint 取り込みはスライド専用のため、スライドが作成可能かつ All（null）または Slides のときだけ出す。
export function showsImportPowerPointForFilter(kinds: readonly PageKind[], activeFilter: PageKind | null): boolean {
  return kinds.includes("slides") && (activeFilter === null || activeFilter === "slides");
}

// ホームの AI 入力カードで使う生成種別。種類タブの下ではその種類に固定し、All の下では最後に選んだ種類を保つ。
export function resolveAiEntryKind(
  available: readonly AiGenerateKind[],
  activeFilter: PageKind | null | undefined,
  remembered: AiGenerateKind,
): AiGenerateKind {
  if (activeFilter && available.includes(activeFilter)) return activeFilter;
  if (available.includes(remembered)) return remembered;
  return available[0] ?? "note";
}

// 種類タブで絞り込んでいるとき（または作れる種類が 1 つだけのとき）は、AI 入力カードの種別表示を固定の説明行にする。
export function aiEntryKindLocked(
  available: readonly AiGenerateKind[],
  activeFilter: PageKind | null | undefined,
): boolean {
  return available.length <= 1 || Boolean(activeFilter && available.includes(activeFilter));
}

export type WorkspaceLoadPhase = "loading" | "error" | "empty" | "ready";

// ページ一覧と共有プロジェクト一覧の両方が揃うまでは、プロジェクト内ページが欠けた部分表示や誤った空表示を出さない。
export function resolveWorkspaceLoadPhase(input: {
  pagesLoaded: boolean;
  pagesLoading: boolean;
  pagesError: string;
  pagesCount: number;
  projectsLoaded: boolean;
  projectsLoading: boolean;
  projectsError: string;
  projectsCount: number;
}): WorkspaceLoadPhase {
  if (!input.projectsLoaded) {
    if (input.projectsError || (!input.pagesLoaded && input.pagesError)) return "error";
    return "loading";
  }
  if (!input.pagesLoaded) {
    if (input.pagesError) return "error";
    return "loading";
  }
  return input.pagesCount === 0 && input.projectsCount === 0 ? "empty" : "ready";
}

export type ImportTargetDecision = "direct" | "ask" | "failed";

// Markdown 取り込み時に取り込み先ダイアログを出すかどうかの判定。
// プロジェクト一覧が未読み込みなら先に読み込み、失敗時は「プロジェクトなし」へ黙って取り込まずエラーにする。
export async function resolveImportTargetDecision(input: {
  projectsLoaded: boolean;
  projectsCount: number;
  ensureProjectsLoaded: () => Promise<readonly unknown[] | null>;
}): Promise<ImportTargetDecision> {
  if (input.projectsLoaded) {
    return input.projectsCount > 0 ? "ask" : "direct";
  }
  const loaded = await input.ensureProjectsLoaded();
  if (!loaded) return "failed";
  return loaded.length > 0 ? "ask" : "direct";
}
