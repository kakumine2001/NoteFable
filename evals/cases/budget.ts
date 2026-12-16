import { makeNotePage } from "../harness/fixtures";
import type { EvalCase, RecordedToolResult, ScriptedResponder, ScriptedTurn } from "../harness/types";

const read = (noteId: string): ScriptedTurn => ({ type: "tool_calls", calls: [{ name: "read_note", args: { noteId } }] });
const logs = [3, 4, 2, 8, 5, 3, 7, 9, 1].map((count, index, counts) => makeNotePage({
  id: `lesson-${index + 1}`,
  title: `Lesson ${index + 1}`,
  markdown: `Solved ${count} problems. ${index + 1 < counts.length ? `Next log lesson-${index + 2}.` : "End of log."}`,
}));

const followLink: ScriptedResponder = (results, { toolsDisabled }) => {
  const next = results.at(-1)?.output.match(/Next log (lesson-\d+)/)?.[1];
  if (toolsDisabled || !next) return { type: "text", text: "The chain ended early." };
  return read(next);
};

function solved(result: RecordedToolResult) {
  return Number(result.output.match(/Solved (\d+) problems/)?.[1]);
}

// Recover the actual model-visible handle after each successful replacement.
function drawing(results: readonly RecordedToolResult[]) {
  const result = results.findLast(row => row.output.startsWith('{"status":"draft"'));
  if (!result) throw new Error("The drawing was never staged.");
  const { noteId, version } = JSON.parse(result.output.split("\n")[0]);
  return { noteId, version };
}
const stroke = (version: number, end: number) => ({
  name: "propose_whiteboard_edit",
  args: { noteId: "board", version, draft: true, operations: [
    { op: "draw", elementType: "freedraw", variability: "constant", streamline: 0.6, points: [[10, 30], [end, 30]] },
  ] },
});
const preview: ScriptedResponder = results => ({
  type: "tool_calls", calls: [{ name: "preview_page", args: { noteId: drawing(results).noteId, elementIds: [] } }],
});
const replaceStroke = (version: number, end: number): ScriptedResponder => results => ({
  type: "tool_calls", calls: [
    { name: "finish_page_draft", args: { ...drawing(results), action: "discard", checks: [] } },
    stroke(version, end),
  ],
});

// These cases require a deliberately sequential or repetitive provider.
// They run offline only, through the real chat route and page tools.
export const SCRIPTED_BUDGET_CASES: EvalCase[] = [
  {
    id: "loop-recover-drawing",
    category: "loop",
    description: "Preserve the checked second drawing when a batched restart uses a stale source version.",
    panelPageId: "board", autoApply: true,
    pages: [{ id: "board", kind: "whiteboard", title: "Sketch", version: 3, blocks: [], data: { elements: [] } }],
    message: "Draw one straight horizontal pen stroke 100 pixels long.",
    checks: [
      { type: "visual_preview", min: 2 }, { type: "engine_valid" }, { type: "no_failure" },
      { type: "proposal", pageKind: "whiteboard", kind: "edit", pageId: "board", status: "APPLIED", max: 1 },
      { type: "answer_matches", regex: "^Saved one stroke" }, { type: "max_rounds", n: 8 },
    ],
    scripted: { turns: [
      read("board"), { type: "tool_calls", calls: [stroke(3, 80)] }, preview,
      replaceStroke(3, 110), preview, replaceStroke(2, 140),
      (results, { toolsDisabled }) => {
        if (toolsDisabled || !results.at(-1)?.output.includes("page changed")) return { type: "text", text: "Recovery failed." };
        return { type: "tool_calls", calls: [
          { name: "finish_page_draft", args: { ...drawing(results), action: "submit", checks: [
            { target: null, property: "count", expected: "1" },
          ] } },
        ] };
      },
      results => ({ type: "text", text: results.at(-1)?.output.includes('"applied":true') ? "Saved one stroke." : "Failed." }),
    ] },
  },
  {
    id: "loop-progressive-reads",
    category: "loop",
    description: "Follow nine links one at a time and calculate the total from all returned pages.",
    pages: logs,
    panelPageId: logs[0].id,
    message: "Starting with this lesson, follow each link to the next log. How many problems did I solve in total?",
    checks: [
      { type: "tool_called", name: "read_note", min: logs.length, max: logs.length },
      { type: "answer_matches", regex: "^42 problems" },
      { type: "no_proposal" },
      { type: "no_failure" },
    ],
    scripted: { turns: [
      read(logs[0].id),
      ...logs.slice(1).map(() => followLink),
      results => ({ type: "text", text: `${results.reduce((sum, result) => sum + solved(result), 0)} problems in total.` }),
    ] },
  },
  {
    id: "loop-repeated-read",
    category: "loop",
    description: "Stop identical reads of an unchanged page and answer with the result already available.",
    pages: [logs[0]],
    panelPageId: logs[0].id,
    message: "How many problems did I solve in this lesson?",
    checks: [
      { type: "tool_called", name: "read_note", min: 3, max: 3 },
      { type: "max_rounds", n: 4 },
      { type: "answer_matches", regex: "^3 problems" },
      { type: "no_proposal" },
      { type: "no_failure" },
    ],
    scripted: { turns: [
      read(logs[0].id), read(logs[0].id), read(logs[0].id),
      (results, { toolsDisabled }) => ({
        type: "text",
        text: toolsDisabled ? `${solved(results[0])} problems.` : "Tools are still enabled after three identical reads.",
      }),
    ] },
  },
];
