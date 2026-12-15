import { createAttachmentResolver } from "@/lib/note-attachments";
import { NoteValidationError, validateNoteContent } from "@/lib/note-document";
import { isEmojiIcon } from "@/lib/emoji-icon";
import { assertNoteFilesOwner, noteFilePaths } from "@/lib/note-files";
import { blocksToMarkdown, flattenBlocks, type NoteBlock } from "@/lib/note-markdown";
import { assertNoteWhiteboardsOwner } from "@/lib/note-whiteboards";
import { applyPageEdits, MAX_EDITS, PageEditError, parseNewPageMarkdown } from "@/lib/page-edit";
import { prisma } from "@/lib/prisma";
import { sameJson } from "@/lib/same-json";
import { discardStoredFiles } from "@/lib/stored-files";
import { extractNoteWhiteboardPageIds } from "@/lib/whiteboard/frames";
import { msg } from "@/lib/i18n/translate";
import { AdapterError, parseOptionalId, type AdapterContext, type PageAdapter } from "@/lib/page-ai/adapter";
import { buildNoteCreateTool, buildNoteEditTool } from "@/lib/page-ai/note-schema";
import { opIndexOf } from "@/lib/page-ai/observability";
import { PAGE_STORAGE } from "@/lib/page-ai/storage";
import { inspectNote, readNoteWindow } from "./inspect";
import { noteExcerpt } from "./note-excerpt";
import { newNotePreview, reconcileNote } from "./draft-changes";

// ノート（BlockNote の本文）のアダプター。モデルは Markdown と非破壊の構造/書式操作で編集し、read_note の [n] 番号で場所を指す。
// ツール名（propose_note_edit・propose_note_create）は会話の履歴に残っているので、変えない。

const EDIT_TOOL = buildNoteEditTool(MAX_EDITS);
const CREATE_TOOL = buildNoteCreateTool(MAX_EDITS);

// ブロック Markdown として画像行 ![caption](attachment:ID) を受け付ける編集操作。
const BLOCK_MARKDOWN_OPS = new Set(["replace", "insert_after", "insert_before", "insert_inside"]);
const MAX_SLOT_MARKDOWN_CHARS = 60_000;

// 編集配列の中のブロック Markdown（replace/insert_* の markdown、columns create の items[]）をまとめて添付解決する。
async function resolveEditAttachments(
  rawEdits: unknown,
  resolve: (markdowns: string[]) => Promise<string[]>,
  prefixMarkdown?: string,
): Promise<{ markdown?: string; edits: unknown }> {
  const slots: string[] = [];
  let prefixSlot = -1;
  if (typeof prefixMarkdown === "string" && prefixMarkdown.length <= MAX_SLOT_MARKDOWN_CHARS) {
    prefixSlot = slots.length;
    slots.push(prefixMarkdown);
  }

  type EditSlot =
    | { kind: "markdown"; editIndex: number; slotIndex: number }
    | { kind: "item"; editIndex: number; itemIndex: number; slotIndex: number };

  const mappings: EditSlot[] = [];
  const entries = Array.isArray(rawEdits)
    ? rawEdits.map((edit: unknown) => (edit && typeof edit === "object" && !Array.isArray(edit) ? { ...(edit as Record<string, unknown>) } : edit))
    : null;

  if (entries) {
    entries.forEach((entry, editIndex) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const obj = entry as Record<string, unknown>;
      if (typeof obj.op === "string" && BLOCK_MARKDOWN_OPS.has(obj.op) && typeof obj.markdown === "string" && obj.markdown.length <= MAX_SLOT_MARKDOWN_CHARS) {
        mappings.push({ kind: "markdown", editIndex, slotIndex: slots.length });
        slots.push(obj.markdown);
      } else if (obj.op === "columns" && obj.action === "create" && Array.isArray(obj.items)) {
        const nextItems = [...obj.items];
        obj.items = nextItems;
        nextItems.forEach((item, itemIndex) => {
          if (typeof item === "string" && item.length <= MAX_SLOT_MARKDOWN_CHARS) {
            mappings.push({ kind: "item", editIndex, itemIndex, slotIndex: slots.length });
            slots.push(item);
          }
        });
      }
    });
  }

  if (!slots.length) return { markdown: prefixMarkdown, edits: rawEdits };

  const resolved = await resolve(slots);
  if (entries) {
    for (const mapping of mappings) {
      const obj = entries[mapping.editIndex] as Record<string, unknown>;
      if (mapping.kind === "markdown") obj.markdown = resolved[mapping.slotIndex];
      else (obj.items as unknown[])[mapping.itemIndex] = resolved[mapping.slotIndex];
    }
  }
  return {
    markdown: prefixSlot >= 0 ? resolved[prefixSlot] : prefixMarkdown,
    edits: entries ?? rawEdits,
  };
}

// チャットの画像（attachment:ID）をノートのファイルに写してから提案を作る。提案を作れなかったら、写したファイルを消す
// （容量を占めたままにしない）。作れた場合も、最終のブロックで使われなかったコピーはここで消す。
async function withAttachments<T extends object>(
  ctx: AdapterContext,
  label: string,
  blockCount: number | undefined,
  work: (resolve: (markdowns: string[]) => Promise<string[]>) => Promise<{ draft: T; blocks: unknown[] }>,
): Promise<T & { copiedFiles: string[] }> {
  const resolver = createAttachmentResolver(ctx.userId, ctx.sessionId, ctx.excludeMessageIds);
  try {
    const { draft, blocks } = await work(resolver);
    if (!resolver.copied.length) return { ...draft, copiedFiles: [] };
    const used = new Set(noteFilePaths(blocks));
    const kept: string[] = [];
    const unused: string[] = [];
    for (const path of resolver.copied) (used.has(path) ? kept : unused).push(path);
    if (unused.length) await discardStoredFiles(unused);
    return { ...draft, copiedFiles: kept };
  } catch (error) {
    await discardStoredFiles(resolver.copied);
    if (error instanceof PageEditError || error instanceof NoteValidationError) {
      throw new AdapterError(error.message, label, {
        code: error instanceof PageEditError ? "note_edit" : "validation",
        opIndex: opIndexOf(error),
        ...(blockCount !== undefined ? { counts: { blocks: blockCount } } : {}),
      });
    }
    throw error;
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export const noteAdapter: PageAdapter = {
  kind: "note",
  ...PAGE_STORAGE.note,

  read: readNoteWindow,
  inspect: inspectNote,
  reconcile: reconcileNote,
  async preview(page, { fromBlock }, context) {
    const { renderPagePreview } = await import("./visual-preview");
    return renderPagePreview(page, { fromBlock }, context);
  },

  readNote() {
    return "Keep the [n] block prefixes, noteId, and version header above internal per your system instructions (only quote the note's own text).";
  },

  edit: {
    tool: EDIT_TOOL,
    async propose(ctx, page, args) {
      const value = object(args);
      const label = msg("Edit proposal rejected");
      if (value.title !== null && value.title !== undefined && typeof value.title !== "string") {
        throw new AdapterError("title must be a string or null.", label);
      }
      const existingCount = flattenBlocks(page.blocks).length;
      return withAttachments(ctx, label, existingCount, async (resolve) => {
        // 添付画像の参照は、すべての edit をまとめて検証・コピーしてから URL に置き換える（順番に処理し、並列にはしない）。
        const { edits } = await resolveEditAttachments(value.edits, resolve);
        const { blocks, changes, focusIds, formattingLossIds } = applyPageEdits(page.blocks as NoteBlock[], edits, ctx.t);
        const requested = typeof value.title === "string" ? value.title.trim() : "";
        const content = validateNoteContent({ title: requested || page.title, blocks });
        assertNoteFilesOwner(content.blocks, ctx.userId);
        await assertNoteWhiteboardsOwner(prisma, content.blocks, ctx.userId, { allowExistingIds: extractNoteWhiteboardPageIds(page.blocks) });
        const titleChanged = content.title !== page.title;
        const blocksUnchanged = !changes.length || sameJson(page.blocks, content.blocks);
        return {
          draft: {
            ...(titleChanged ? { title: { before: page.title, after: content.title } } : {}),
            changes, focusIds,
            ...(formattingLossIds ? { formattingLossIds } : {}),
            proposed: { title: content.title, blocks: content.blocks },
            unchanged: blocksUnchanged && !titleChanged,
            summary: { blockCount: flattenBlocks(content.blocks).length },
          },
          blocks: content.blocks,
        };
      });
    },
  },

  create: {
    tool: CREATE_TOOL,
    async propose(ctx, args) {
      const value = object(args);
      const label = msg("Note proposal rejected");
      const title = typeof value.title === "string" ? value.title.trim() : "";
      if (!title) throw new AdapterError("title must be a non-empty string.", label);
      if (value.icon !== null && value.icon !== undefined && typeof value.icon !== "string") throw new AdapterError("icon must be a single emoji or null.", label);
      const icon = typeof value.icon === "string" && value.icon.trim() ? value.icon.trim() : null;
      if (icon !== null && !isEmojiIcon(icon)) throw new AdapterError("icon must be a single emoji or null.", label);
      const parentId = parseOptionalId(value.parentId, "parentId", label);
      const projectId = parseOptionalId(value.projectId, "projectId", label);
      if (value.edits !== null && value.edits !== undefined && !Array.isArray(value.edits)) {
        throw new AdapterError("edits must be an array or null.", label);
      }
      return withAttachments(ctx, label, undefined, async (resolve) => {
        const hasEdits = Array.isArray(value.edits) && value.edits.length > 0;
        const rawMarkdown = typeof value.markdown === "string" ? value.markdown : undefined;
        const resolved = await resolveEditAttachments(hasEdits ? value.edits : undefined, resolve, rawMarkdown);
        const blocks = parseNewPageMarkdown(rawMarkdown !== undefined ? resolved.markdown : value.markdown);
        const edited = hasEdits ? applyPageEdits(blocks, resolved.edits, ctx.t) : undefined;
        const content = validateNoteContent({ title, icon, blocks: edited?.blocks ?? blocks });
        assertNoteFilesOwner(content.blocks, ctx.userId);
        await assertNoteWhiteboardsOwner(prisma, content.blocks, ctx.userId);
        return {
          draft: {
            title: content.title,
            icon: content.icon,
            // There is no saved page to compare against on creation. Only
            // show what the user will receive, never the model's working text.
            content: hasEdits ? newNotePreview(content.blocks as NoteBlock[], ctx.t) : noteExcerpt(blocksToMarkdown(content.blocks)),
            parentId, projectId,
            proposed: { title: content.title, icon: content.icon, blocks: content.blocks },
            ...(edited ? { focusIds: edited.focusIds, summary: { blockCount: flattenBlocks(content.blocks).length } } : {}),
          },
          blocks: content.blocks,
        };
      });
    },
  },
};
