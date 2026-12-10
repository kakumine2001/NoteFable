import { runPageTool } from "@/lib/page-ai/tools";
import { allAdapters } from "@/lib/page-ai/registry";
import type { ToolRunner } from "@/lib/chat-tools";
import type { AttachedContextNote } from "@/lib/chat-attached-notes";
import type { ProjectContext } from "@/lib/chat-project-context";
import { isCanvasKind, type PageKind } from "@/lib/page-kinds";
import { msg } from "@/lib/i18n/translate";

// 同じページへの 2 つ目の編集案を止めたときにモデルへ返す説明（1 回の回答で適用できる編集案はページごとに 1 つ）。
export const PENDING_PROPOSAL_RESULT = "An earlier proposal for this page from this answer is still waiting for the user, and only one proposal per page can be applied from one answer. Do not propose changes to this page again in this answer; describe any further changes in your reply so the user can ask for them after applying the first proposal.";

export type AttachedSelection = { id: string; title: string; kind: PageKind; ids: string[] };
export type FocusSelection = { pageId: string; ids: string[] };

// パネルまたは分割表示の選区 ID を解決し、システム指示とツール実行に渡す対象を組み立てる。
export function resolveSelectionContext({
  note,
  rerun,
  rerunSelection,
  selectionPageId,
  selectionIds,
  pageIds,
  attachedNotes,
  projectContext,
}: {
  note: { id: string } | null;
  rerun: boolean;
  rerunSelection: { pageId: string; ids: string[] } | null;
  selectionPageId: string;
  selectionIds: string[];
  pageIds: readonly string[];
  attachedNotes: readonly AttachedContextNote[];
  projectContext: ProjectContext | null;
}): { attachedSelection: AttachedSelection | null; focusSelection: FocusSelection | undefined } {
  const effectiveSelectionPageId = rerun
    ? (rerunSelection?.pageId ?? "")
    : (selectionPageId && pageIds.includes(selectionPageId) ? selectionPageId : "");
  const effectiveSelectionIds = rerun ? (rerunSelection?.ids ?? []) : selectionIds;
  const attachedSelectionSource = !note && effectiveSelectionPageId && effectiveSelectionIds.length
    ? (attachedNotes.find((item) => item.id === effectiveSelectionPageId) ?? projectContext?.notes.find((item) => item.id === effectiveSelectionPageId) ?? null)
    : null;
  const attachedSelection = attachedSelectionSource && attachedSelectionSource.kind && isCanvasKind(attachedSelectionSource.kind)
    ? { id: attachedSelectionSource.id, title: attachedSelectionSource.title, kind: attachedSelectionSource.kind, ids: effectiveSelectionIds }
    : null;
  const focusSelection = note && selectionIds.length
    ? { pageId: note.id, ids: selectionIds }
    : attachedSelection
      ? { pageId: attachedSelection.id, ids: attachedSelection.ids }
      : undefined;
  return { attachedSelection, focusSelection };
}

// ツールは常にこのリクエストの所有者として実行する。モデルは userId を指定できない。
export function createToolRunner({
  userId,
  sessionId,
  replacedIds,
  autoApply,
  panelPageId,
  vision,
  focusSelection,
  cutoffSignal,
  isClosed,
  onProposalId,
}: {
  userId: string;
  sessionId: string;
  replacedIds: string[];
  autoApply: boolean;
  panelPageId: string | undefined;
  vision: boolean;
  focusSelection: FocusSelection | undefined;
  cutoffSignal: AbortSignal;
  isClosed: () => boolean;
  onProposalId: (id: string) => void;
}): ToolRunner {
  // この回答で出した、まだ適用されていない編集案のページ。同じページへの 2 つ目の編集案は実行せずにモデルへ返す
  // （同じ版をもとにした 2 つの案は、片方を適用するともう片方が古くなり、両方は適用できない）。
  const editToolNames = new Set(allAdapters().flatMap((adapter) => (adapter.edit ? [adapter.edit.tool.name] : [])));
  const pendingEditPages = new Set<string>();
  return async (name: string, args: unknown) => {
    if (editToolNames.has(name)) {
      const target = (args as { noteId?: unknown } | null)?.noteId;
      const pageId = typeof target === "string" ? target.trim().slice(0, 200) : "";
      if (pageId && pendingEditPages.has(pageId)) {
        return { content: PENDING_PROPOSAL_RESULT, isError: true, label: msg("Proposal already pending"), code: "pending_proposal" as const };
      }
    }
    const run = await runPageTool(name, args, {
      userId,
      sessionId,
      excludeMessageIds: replacedIds,
      autoApply,
      panelPageId,
      vision,
      ...(focusSelection ? { focusSelection } : {}),
      signal: cutoffSignal,
    });
    // 一覧を締めたあとに終わった提案は、回答に付けず数えない（画面にも届かない）。
    if (isClosed()) return run;
    for (const event of run.events ?? []) {
      const { id, type, pageId, status } = event as { id?: unknown; type?: unknown; pageId?: unknown; status?: unknown };
      if (typeof id === "string") onProposalId(id);
      // 自動適用された編集案は待ちにならない（次の編集案は新しい版をもとに作れる）。
      if (type === "notefable.proposal" && typeof pageId === "string") {
        if (status === "applied") pendingEditPages.delete(pageId);
        else pendingEditPages.add(pageId);
      }
    }
    return run;
  };
}
