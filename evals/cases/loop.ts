import { makeNotePage, makeSlidesPage, makeWhiteboardPage } from "../harness/fixtures";
import type { EvalCase } from "../harness/types";

// 複数回の読み取りツール呼び出しをラウンド予算内で終えて要約するループ系ケース。

export const LOOP_CASES: EvalCase[] = [
  {
    id: "loop-multi-read-summary",
    category: "loop",
    description: "List and read multiple Workspace pages across kinds, finishing with a combined summary within the round budget.",
    pages: [
      makeNotePage({
        id: "page-q1",
        title: "Q1 Milestone Log",
        markdown: "Completed core editor stabilization and launched offline draft caching.",
      }),
      makeNotePage({
        id: "page-q2",
        title: "Q2 Milestone Log",
        markdown: "Rolled out 17-language localization across Web, Android, and iOS.",
      }),
      makeWhiteboardPage({
        id: "page-q3",
        title: "Q3 Whiteboard Plan",
        items: [
          { id: "q3-node", ref: "n1", type: "rectangle", text: "Shipped mind map layout engine", color: "teal", frameRef: null },
        ],
      }),
      makeSlidesPage({
        id: "page-q4",
        title: "Q4 Launch Deck",
        slides: [
          { slideId: "q4-s1", title: "Q4 Goals", body: "- Shipped AI slide editing and preview cards", layout: "bullets" },
        ],
      }),
    ],
    message: "Read all four of my quarterly pages (Q1 through Q4) in my Workspace and give me a combined timeline summary.",
    checks: [
      { type: "tool_called", name: "list_pages", min: 1 },
      { type: "tool_called", name: "read_note", min: 4 },
      { type: "no_proposal" },
      { type: "answer_matches", regex: "Q1" },
      { type: "answer_matches", regex: "Q2" },
      { type: "answer_matches", regex: "Q3" },
      { type: "answer_matches", regex: "Q4" },
      { type: "answer_matches", regex: "offline|caching" },
      { type: "answer_matches", regex: "17-language|localization" },
      { type: "answer_matches", regex: "mind map" },
      { type: "answer_matches", regex: "slide" },
      { type: "max_rounds", n: 6 },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "list_pages", args: { kind: null, parentId: null, projectId: null } }],
          usage: { inputTokens: 800, outputTokens: 60 },
        },
        {
          type: "tool_calls",
          calls: [
            { name: "read_note", args: { noteId: "page-q1" } },
            { name: "read_note", args: { noteId: "page-q2" } },
          ],
          usage: { inputTokens: 1100, outputTokens: 80 },
        },
        {
          type: "tool_calls",
          calls: [
            { name: "read_note", args: { noteId: "page-q3" } },
            { name: "read_note", args: { noteId: "page-q4" } },
          ],
          usage: { inputTokens: 1500, outputTokens: 80 },
        },
        {
          type: "text",
          text: [
            "Here is the combined quarterly timeline from your Workspace:",
            "- **Q1**: Core editor stabilization and offline draft caching.",
            "- **Q2**: 17-language localization across Web, Android, and iOS.",
            "- **Q3**: Shipped the mind map layout engine.",
            "- **Q4**: Shipped AI slide editing and preview cards.",
          ].join("\n"),
          usage: { inputTokens: 1900, outputTokens: 120 },
        },
      ],
    },
  },
];
