import { makeNotePage } from "../harness/fixtures";
import type { EvalCase, RecordedToolResult, ScriptedTurn } from "../harness/types";

// Follow the actual temporary handle returned by the server, including the
// new revision after a correction. No test-only identifiers in the product.
function latestDraft(results: readonly RecordedToolResult[]) {
  const raw = results.findLast(item => item.output.startsWith('{"status":"draft"'))?.output;
  if (!raw) throw new Error("No draft returned to this provider");
  const { noteId, version } = JSON.parse(raw.split("\n")[0]);
  if (typeof noteId !== "string" || !Number.isSafeInteger(version)) throw new Error("Invalid draft handle");
  return { noteId, version };
}

const call = (name: string, args: Record<string, unknown>): ScriptedTurn => ({ type: "tool_calls", calls: [{ name, args }] });

export const EDITOR_CASES: EvalCase[] = [
  {
    id: "whiteboard-unlabelled-square", category: "whiteboard",
    description: "Draw a literal square even when the provider supplies a rounded 150×64 diagram node labeled 正方形.",
    message: "正方形", panelPageId: "board", autoApply: true,
    pages: [{ id: "board", kind: "whiteboard", title: "白板", version: 3, blocks: [], data: { elements: [] } }],
    checks: [
      { type: "proposal", pageKind: "whiteboard", kind: "edit", pageId: "board", status: "APPLIED", max: 1, singleShape: "square" },
      { type: "engine_valid" }, { type: "no_failure" }, { type: "max_rounds", n: 4 },
    ],
    scripted: { turns: [
      call("read_note", { noteId: "board" }),
      call("propose_whiteboard_edit", {
        noteId: "board", version: 3, operations: [{ op: "add_element", elementType: "rectangle", text: "正方形", width: 150, height: 64, roundness: "round" }],
      }),
      { type: "text", text: "已画好一个正方形。" },
    ] },
  },
  {
    id: "notes-format-without-rewriting", category: "notes",
    description: "Underline a phrase while preserving existing bold and untouched blocks.",
    message: "保留粗体，只给「能量」加下划线，其他内容不动。", panelPageId: "law",
    pages: [makeNotePage({ id: "law", title: "物理", markdown: "## 笔记\n**能量**守恒\n原文保留", version: 9 })],
    checks: [
      { type: "proposal", pageKind: "note", kind: "edit", pageId: "law", max: 1, status: "PENDING", untouchedIds: ["b1", "b3"],
        inlineStyle: { block: 2, text: "能量", styles: { bold: true, underline: true } } },
      { type: "engine_valid" }, { type: "no_failure" },
    ],
    scripted: { turns: [
      call("read_note", { noteId: "law", ids: ["2"] }),
      call("propose_note_edit", { draft: true, noteId: "law", version: 9, edits: [{ op: "edit_inline", block: 2, match: "能量", addStyles: ["underline"] }] }),
      results => call("finish_page_draft", { ...latestDraft(results), action: "submit", checks: [
        { target: "2", property: "bold", match: "能量", expected: "true" },
        { target: "2", property: "underline", match: "能量", expected: "true" },
      ] }),
      { type: "text", text: "已提议给「能量」加下划线，原有粗体保留。" },
    ] },
  },
  {
    id: "slides-visual-draft-correction", category: "slides",
    description: "Inspect and correct one precise slide element before submitting a single proposal.",
    panelPageId: "geometry", message: "Move the blue rectangle to x 80 y 50 and make it 180 × 180. Check the draft visually before submitting it.",
    pages: [{ id: "geometry", kind: "slides", title: "Geometry", version: 7, blocks: [], data: {
      format: 1, theme: { id: "simple", mode: "light" }, slides: [{ id: "intro", layout: "blank", elements: [
        { id: "box", type: "shape", shape: "rect", fill: "#1971c2", x: 60, y: 60, w: 120, h: 75, rotation: 0 },
      ] }],
    } }],
    checks: [
      { type: "visual_preview" },
      { type: "proposal", pageKind: "slides", kind: "edit", pageId: "geometry", status: "PENDING", max: 1,
        slideBox: { id: "box", x: 80, y: 50, w: 180, h: 180 }, slideCount: { min: 1, max: 1 } },
      { type: "engine_valid" }, { type: "no_failure" }, { type: "max_rounds", n: 8 },
    ],
    scripted: { turns: [
      call("read_note", { noteId: "geometry" }),
      call("propose_slides_edit", { draft: true, noteId: "geometry", version: 7,
        operations: [{ op: "update_element", slideId: "intro", elementId: "box", x: 80, y: 50, w: 180, h: 75 }] }),
      results => ({ type: "tool_calls", calls: [
        { name: "read_note", args: { noteId: latestDraft(results).noteId, ids: ["box"] } },
        { name: "preview_page", args: { noteId: latestDraft(results).noteId, slideId: "intro", elementIds: [] } },
      ] }),
      results => call("propose_slides_edit", { ...latestDraft(results), draft: true,
        operations: [{ op: "update_element", slideId: "intro", elementId: "box", h: 180 }] }),
      results => call("preview_page", { noteId: latestDraft(results).noteId, slideId: "intro", elementIds: [] }),
      results => call("finish_page_draft", { ...latestDraft(results), action: "submit", checks: [
        { target: "box", property: "width", expected: "180" }, { target: "box", property: "equalSides", expected: "true" },
        { target: "box", property: "shape", expected: "rect" }, { target: "box", property: "fill", expected: "#1971c2" },
      ] }),
      { type: "text", text: "I checked the layout and proposed the resized square for review." },
    ] },
  },
  {
    id: "loop-note-to-board-and-deck", category: "loop",
    description: "Turn a source note into two editable pages while keeping the source and both approvals independent.",
    panelPageId: "source", message: "Make a whiteboard and a new slide deck from this note. Use the two step names exactly. Leave the note alone.",
    pages: [makeNotePage({ id: "source", title: "Study routine", markdown: "1. Recall facts\n2. Check evidence" })],
    checks: [
      { type: "tool_called", name: "read_note" }, { type: "tool_not_called", name: "propose_note_edit" },
      { type: "proposal", kind: "create", pageKind: "whiteboard", max: 1, status: "PENDING",
        whiteboardElements: [{ textIncludes: "Recall facts" }, { textIncludes: "Check evidence" }] },
      { type: "proposal", kind: "create", pageKind: "slides", max: 1, status: "PENDING", textIncludes: ["Recall facts", "Check evidence"] },
      { type: "engine_valid" }, { type: "no_failure" },
    ],
    scripted: { turns: [
      call("read_note", { noteId: "source" }),
      { type: "tool_calls", calls: [
        { name: "propose_whiteboard_create", args: { title: "Study routine", items: [
          { type: "rectangle", text: "Recall facts", ref: "a" }, { type: "rectangle", text: "Check evidence", ref: "b" },
        ], connections: [{ fromRef: "a", toRef: "b" }] } },
        { name: "propose_slides_create", args: { title: "Study routine", slides: [
          { title: "Study routine", layout: "bullets", body: "- Recall facts\n- Check evidence" },
        ] } },
      ] },
      { type: "text", text: "Review the two proposed pages. I left the source note unchanged." },
    ] },
  },
];
