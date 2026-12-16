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

// These cases require a deliberately sequential or repetitive provider.
// They run offline only, through the real chat route and page tools.
export const SCRIPTED_BUDGET_CASES: EvalCase[] = [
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
