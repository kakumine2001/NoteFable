import sharp from "sharp";
import { draftReviewer } from "@/lib/page-ai/draft-review";
import { rankContext } from "@/lib/rank-context";
import { runPageTool } from "@/lib/page-ai/tools";
import { createPageImageBudget } from "@/lib/page-ai/adapter";
import { PageDrafts, type DraftRef } from "@/lib/page-ai/drafts";
import { allAdapters } from "@/lib/page-ai/registry";
import type { ToolRun } from "@/lib/chat-tools";
import type { AttachedContextNote } from "@/lib/chat-attached-notes";
import type { ProjectContext } from "@/lib/chat-project-context";
import type { ModelProvider } from "@/lib/models";
import { MAX_CLAUDE_IMAGE_TOTAL_BYTES, MAX_DEEPSEEK_IMAGE_TOTAL_BYTES, MAX_GEMINI_IMAGE_TOTAL_BYTES } from "@/lib/upload-limits";
import { isCanvasKind, type PageKind } from "@/lib/page-kinds";
import { createTranslator, msg, type Translate } from "@/lib/i18n/translate";
import type { Locale } from "@/lib/i18n/locale";
import { loadMessages } from "@/lib/i18n/messages/load";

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

type ImageInput = { provider: ModelProvider; messages: { content: unknown }[] };

// 履歴を切り詰めた後、実際にモデルに送る画像だけを数える。DeepSeek の 48 MiB は Base64 化前の 30 MiB に抑える。
export async function pageImageBudgetForInput({ provider, messages }: ImageInput) {
  if (provider === "openai") return createPageImageBudget();
  let bytes = provider === "gemini" ? MAX_GEMINI_IMAGE_TOTAL_BYTES :
    provider === "anthropic" ? MAX_CLAUDE_IMAGE_TOTAL_BYTES : MAX_DEEPSEEK_IMAGE_TOTAL_BYTES;
  // 画像が多いと、ツールの結果を含めた全画像に、より小さい寸法の上限が適用される。
  const edge = provider === "anthropic" ? 3000 : 4096;
  let count = 0;
  let large = false;
  for (const { content } of messages) {
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part?.type !== "input_image" || typeof part.image_url !== "string") continue;
      const data = part.image_url.slice(part.image_url.indexOf(",") + 1);
      bytes -= Buffer.byteLength(data, "base64");
      if (bytes <= 0) return createPageImageBudget(0);
      count++;
      if (provider === "gemini" || large) continue;
      try {
        const meta = await sharp(Buffer.from(data, "base64")).metadata();
        large = meta.width > edge || meta.height > edge;
      } catch {
        large = true;
      }
    }
  }
  return createPageImageBudget(bytes, large ? (provider === "anthropic" ? 20 : 14) - count : Infinity);
}

// ツールは常にこのリクエストの所有者として実行する。モデルは userId を指定できない。
export function createToolRunner({
  userId,
  userRequest,
  automatic,
  deadlineAt,
  canCorrectDraft,
  uiLocale,
  sessionId,
  replacedIds,
  autoApply,
  panelPageId,
  vision,
  imageInput,
  focusSelection,
  cutoffSignal,
  isClosed,
  onProposalId,
}: {
  userId: string;
  userRequest?: string;
  automatic?: boolean;
  deadlineAt?: number;
  canCorrectDraft?: () => boolean;
  uiLocale?: Locale;
  sessionId: string;
  replacedIds: string[];
  autoApply: boolean;
  panelPageId: string | undefined;
  vision: boolean;
  imageInput: ImageInput;
  focusSelection: FocusSelection | undefined;
  cutoffSignal: AbortSignal;
  isClosed: () => boolean;
  onProposalId: (id: string) => void;
}) {
  // この回答で出した、まだ適用されていない編集案のページ。同じページへの 2 つ目の編集案は実行せずにモデルへ返す
  // （同じ版をもとにした 2 つの案は、片方を適用するともう片方が古くなり、両方は適用できない）。
  const editToolNames = new Set(allAdapters().flatMap((adapter) => (adapter.edit ? [adapter.edit.tool.name] : [])));
  const pendingEditPages = new Set<string>();
  const drafts = new PageDrafts(userId, sessionId);
  const reviewDraft = automatic && userRequest && canCorrectDraft ? draftReviewer(userRequest, canCorrectDraft) : undefined;
  let translator: Promise<Translate> | undefined;
  let imageBudget: ReturnType<typeof pageImageBudgetForInput> | undefined;
  const run = async (name: string, args: unknown, readSignal?: AbortSignal, replacement?: DraftRef): Promise<ToolRun> => {
    if (editToolNames.has(name)) {
      const target = (args as { noteId?: unknown } | null)?.noteId;
      const pageId = typeof target === "string" ? target.trim().slice(0, 200) : "";
      if (pageId && pendingEditPages.has(pageId)) {
        return { content: PENDING_PROPOSAL_RESULT, isError: true, label: msg("Proposal already pending"), code: "pending_proposal" as const };
      }
    }
    // 読み取りは停止・時間切れですぐ止める。進行中の提案は保存が終わるまで猶予を残す。
    const readImages = (name === "read_note" || name === "preview_page") && vision;
    const signal = readSignal ? AbortSignal.any([cutoffSignal, readSignal]) : cutoffSignal;
    const describe = uiLocale && uiLocale !== "en" && (name.startsWith("propose_") || name === "finish_page_draft");
    const run = await runPageTool(name, args, {
      userId,
      userRequest,
      ...(automatic && (deadlineAt ?? Infinity) - Date.now() > 2000 ? { rankContext } : {}),
      ...(reviewDraft ? { reviewDraft } : {}),
      drafts,
      ...(replacement !== undefined ? { replacement } : {}),
      ...(describe ? { t: await (translator ??= loadMessages(uiLocale).then(createTranslator)) } : {}),
      sessionId,
      excludeMessageIds: replacedIds,
      autoApply,
      panelPageId,
      vision,
      ...(readImages ? { imageBudget: await (imageBudget ??= pageImageBudgetForInput(imageInput)) } : {}),
      ...(focusSelection ? { focusSelection } : {}),
      signal,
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
    return drafts.pending ? { ...run, hasDrafts: true } : run;
  };
  return Object.assign(run, { close: () => drafts.close(), pendingRefs: () => drafts.pendingRefs() });
}
