import type { Translate } from "@/lib/i18n/translate";
import { COLUMN_LIST, isColumnContainer } from "@/lib/note-columns";
import { blocksToMarkdown, type NoteBlock } from "@/lib/note-markdown";
import { markLabel, propertyText } from "./change-text";
import { clipWithEllipsis } from "./clip";
import { normalizeInlineNodes } from "./note-inline";
import { NOTE_INLINE_STYLES, PageEditError } from "./note-schema";
import { toTableModel } from "./note-table";

// A multi-step correction can change block numbers and revert earlier edits.
// Derive annotations from the two actual documents. Never copy draft text.
function annotations(blocks: NoteBlock[], t: Translate, offset: number) {
  const result = new Map<string, string>();
  let number = offset;
  const showNumber = offset > 0 || blocks.length > 1 || blocks.some(block => Array.isArray(block.children) && block.children.length);
  function add(key: string, description: string) {
    if (description) result.set(key, showNumber ? t("{op} · block {block}", { op: description, block: number }) : description);
  }
  function properties(props: Record<string, unknown>, keys: string[]) {
    return keys.filter(key => props[key] != null && props[key] !== "default" && !(key === "textAlignment" && props[key] === "left"))
      .map(key => propertyText(key, props[key], t)).filter(Boolean);
  }
  function runs(content: unknown, key: string, prefix: string) {
    let offset = 0;
    for (const node of normalizeInlineNodes(content)) {
      if (node.type === "mathInline" || node.type === "mention") { offset++; continue; }
      for (const run of node.type === "text" ? [node] : node.content) {
        const marks = NOTE_INLINE_STYLES.filter(mark => run.styles[mark]).map(mark => markLabel(mark, t));
        marks.push(...properties(run.styles, ["textColor", "backgroundColor"]));
        if (marks.length) {
          const snippet = clipWithEllipsis(run.text.replace(/\s+/g, " "), 48);
          add(`${key}/${offset}+${run.text.length}`, `${prefix}“${snippet}” · ${marks.join(", ")}`);
        }
        offset += run.text.length;
      }
    }
  }
  function visit(nodes: NoteBlock[], path: string) {
    for (const [index, block] of nodes.entries()) {
      const key = path + "/" + index;
      const children = Array.isArray(block.children) ? block.children as NoteBlock[] : [];
      if (!isColumnContainer(block)) number++;
      if (block.type === COLUMN_LIST) {
        const widths = children.map(col => col.props?.width ?? 1).join(" : ");
        // Containers have no number. Their first child is the anchor.
        const op = `${t("{count} columns", { count: children.length })} · ${widths}`;
        result.set(key, t("{op} · block {block}", { op, block: number + 1 }));
      }
      const props = properties(block.props ?? {}, ["textColor", "backgroundColor", "textAlignment", "previewWidth", "showPreview"]);
      if (props.length) add(key + "/props", props.join(", "));
      if (Array.isArray(block.content)) runs(block.content, key, "");
      if (block.type === "table") {
        try {
          const model = toTableModel(block.content, index + 1);
          add(key + "/headers", `${t("Header row")} · ${model.headerRows}, ${t("Header column")} · ${model.headerCols}`);
          if (model.columnWidths) add(key + "/width", `${t("Width")} · ${model.columnWidths.map(w => w ?? t("Auto")).join(" : ")}`);
          for (const row of model.grid) for (const { isOrigin, cell } of row) {
            if (!isOrigin) continue;
            const pos = `(${cell.originRow + 1},${cell.originCol + 1}) `;
            const cellKey = key + "/" + pos;
            const tags = properties(cell.props, ["textColor", "backgroundColor", "textAlignment"]);
            if (cell.colspan > 1 || cell.rowspan > 1) tags.push(`${t("Merge cells")} · ${cell.rowspan} × ${cell.colspan}`);
            if (tags.length) add(cellKey, pos + tags.join(", "));
            runs(cell.content, cellKey, pos);
          }
        } catch (error) {
          // Some old tables are readable but cannot be expanded for editing.
          if (!(error instanceof PageEditError)) throw error;
        }
      }
      if (children.length) visit(children, key);
    }
  }
  visit(blocks, "");
  return result;
}

export function noteRangePreview(removed: NoteBlock[], added: NoteBlock[], t: Translate, beforeOffset = 0, afterOffset = 0) {
  const old = annotations(removed, t, beforeOffset);
  const next = annotations(added, t, afterOffset);
  function describe(nodes: NoteBlock[], here: Map<string, string>, other: Map<string, string>) {
    const tags: string[] = [];
    for (const [key, label] of here) {
      if (label === other.get(key)) continue;
      if (tags.length === 12) { tags.push("…"); break; }
      tags.push(`[${label}]`);
    }
    return [blocksToMarkdown(nodes), ...tags].filter(Boolean).join("\n");
  }
  return {
    ...(removed.length ? { before: describe(removed, old, next) } : {}),
    ...(added.length ? { after: describe(added, next, old) } : {}),
  };
}
