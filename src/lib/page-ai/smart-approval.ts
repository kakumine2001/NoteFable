import type { AdapterPage, EditDraft } from "./adapter";

// Check the operations accepted by the adapter, not the model's description
// or a potentially truncated/localized proposal preview. Unknown actions,
// content replacements and changes to links or assets need review.
function routineOperation(kind: AdapterPage["kind"], value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const op = value as Record<string, unknown>;
  if (typeof op.op !== "string" || op.link != null || op.pageId != null || op.boardId != null || op.attachmentId != null ||
      op.imagePrompt != null || op.locked != null || op.hidden === true) return false;
  if (Array.isArray(op.spans) && op.spans.some(span => span?.property === "link")) return false;
  const items = Array.isArray(op.items) ? op.items : [];
  for (const text of [op.markdown, op.body, op.title, op.text, ...items]) {
    if (typeof text === "string" && /(?:\]\s*\(|\[\[|https?:|mailto:|tel:|attachment:|www\.)/i.test(text)) return false;
  }
  switch (kind) {
    case "note":
      if (op.op === "edit_inline") return op.markdown == null;
      if (op.op === "update_block") return op.props == null || (Array.isArray(op.props) && !op.props.length);
      if (op.op === "edit_table") return op.action === "add_row" || op.action === "add_column";
      return ["insert_after", "insert_before", "insert_inside", "move", "duplicate", "indent", "outdent"].includes(op.op);
    case "whiteboard":
      return ["draw", "add_element", "add_frame", "connect", "add_mindmap", "add_mindmap_child",
        "add_mindmap_sibling", "group_elements", "align_elements", "distribute_elements", "arrange"].includes(op.op);
    case "slides":
      return ["add_slide", "add_element", "duplicate_slide", "reorder_slides"].includes(op.op);
  }
}

export function routineEdit(page: AdapterPage, draft: EditDraft, input: Record<string, unknown>): boolean {
  if (draft.proposed.title !== page.title || draft.proposed.icon !== undefined || draft.copiedFiles?.length ||
      draft.changes.some(change => change.op === "delete" || change.dropsMedia || change.dropsFormatting)) return false;
  const ops = page.kind === "note" ? input.edits : input.operations;
  return Array.isArray(ops) && ops.length > 0 && ops.every(op => routineOperation(page.kind, op));
}
