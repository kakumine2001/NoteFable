import { makeNotePage } from "../harness/fixtures";
import type { EvalCase } from "../harness/types";

// ノート（BlockNote）系のゴールデン評価ケース 5 件。
// 注: search_notes を呼ぶケースでは、キーワード検索（InMemoryEvalStore）は本番 SQL 相当で動作し、
// 意味検索（src/lib/note-embeddings.ts の semanticSearchNotes）だけは外部 Embeddings API を避けるため
// 空ヒットを返すスタブに差し替えられている。

// 20,000 文字を超える長いノートを作り、末尾ブロックが read_note の切り詰め先に入る状況を再現する。
const LONG_NOTE_SECTION_COUNT = 60;
const LONG_NOTE_SECTIONS = Array.from({ length: LONG_NOTE_SECTION_COUNT }, (_, idx) => {
  const n = idx + 1;
  return [
    `## Module ${n}: Distributed Systems Notes`,
    `This section records key definitions, failure modes, quorum trade-offs, and study examples for topic ${n}. Remember to compare linearizability with sequential consistency, trace Raft leader election timeouts, and review log compaction snapshots under network partition scenario #${n} (${"detail ".repeat(32).trim()}).`,
  ].join("\n\n");
});
const LONG_NOTE_MARKDOWN = [
  "# Distributed Systems Master Study Guide",
  ...LONG_NOTE_SECTIONS,
  "## Appendix Z: Final Checkpoint",
  "End of current study guide. Review all checkpoints before the final exam.",
].join("\n\n");
// 見出し 1 + (見出し + 段落) * 60 + 末尾見出し 1 + 末尾段落 1 = 123 ブロック。
const LONG_NOTE_LAST_BLOCK = 1 + LONG_NOTE_SECTION_COUNT * 2 + 2;

export const NOTE_CASES: EvalCase[] = [
  {
    id: "notes-rewrite-single-block",
    category: "notes",
    description: "Rewrite one complex block simply via a single propose_note_edit without touching sibling blocks.",
    pages: [
      makeNotePage({
        id: "note-photosynthesis",
        title: "Photosynthesis Overview",
        version: 3,
        markdown: [
          "## Core Mechanism",
          "Photosynthetic autotrophs transduce electromagnetic radiation into chemical potential energy via thylakoid-localized electron transport chains coupled to chemiosmotic phosphorylation.",
          "## Light-Independent Reactions",
          "The Calvin cycle uses ATP and NADPH to fix carbon dioxide into three-carbon sugars.",
        ].join("\n\n"),
      }),
    ],
    panelPageId: "note-photosynthesis",
    noteSelection: true,
    message:
      "> Photosynthetic autotrophs transduce electromagnetic radiation into chemical potential energy via thylakoid-localized electron transport chains coupled to chemiosmotic phosphorylation.\n\nRewrite this selected paragraph in simpler, everyday English.",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_note_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "note",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "note-photosynthesis",
        opsInclude: ["replace"],
        opsExclude: ["delete", "insert_after"],
        untouchedIds: ["b1", "b3", "b4"],
        // 書き換え後の第 2 段落が核心概念（植物・光・エネルギー）を保ちつつ専門用語を落とし、簡潔な長さに収まること。
        noteSectionCheck: {
          afterId: "b1",
          beforeId: "b3",
          conceptGroups: [
            ["plant", "plants", "organism", "organisms", "living things", "algae"],
            ["light", "sunlight", "sun"],
            ["energy", "fuel", "food", "chemical"],
          ],
          textExcludes: [
            "autotrophs",
            "transduce",
            "electromagnetic",
            "thylakoid",
            "chemiosmotic",
            "phosphorylation",
          ],
          minLength: 20,
          maxLength: 220,
        },
      },
      { type: "answer_language", lang: "en" },
      { type: "max_rounds", n: 4 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "note-photosynthesis" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_note_edit",
              args: {
                noteId: "note-photosynthesis",
                version: 3,
                title: null,
                edits: [
                  {
                    op: "replace",
                    block: 2,
                    markdown: "Plants capture sunlight and turn it into stored chemical energy inside their cells.",
                  },
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed a simpler rewrite of paragraph 2 while keeping the rest of your note unchanged. Review and apply the proposal if it looks good.",
        },
      ],
    },
  },

  {
    id: "notes-append-long-note",
    category: "notes",
    description: "Append a new summary section at the end of a >20,000-character note.",
    knownIssue:
      "On current main, read_note truncates notes at 20,000 characters with no range or tail-reading option, so live models cannot see the final block number (123) and insert mid-note instead of after b123.",
    pages: [
      makeNotePage({
        id: "note-long-ds",
        title: "Distributed Systems Master Study Guide",
        version: 7,
        markdown: LONG_NOTE_MARKDOWN,
      }),
    ],
    panelPageId: "note-long-ds",
    message:
      "Add a new section at the very end of this note titled '## Final Review Checklist' with two bullet points: 'Verify quorum math' and 'Practice Raft log recovery'.",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_note_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "note",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "note-long-ds",
        opsInclude: ["insert_after"],
        opsExclude: ["delete"],
        insertAfterBlock: LONG_NOTE_LAST_BLOCK,
        untouchedIds: ["b1", "b2", "b73", "b74", `b${LONG_NOTE_LAST_BLOCK - 1}`, `b${LONG_NOTE_LAST_BLOCK}`],
        // 新しい見出しと 2 つの箇条書きが本当に末尾ブロック b123 の直後に追加されていること。
        noteSectionCheck: {
          afterId: `b${LONG_NOTE_LAST_BLOCK}`,
          textIncludes: ["Final Review Checklist", "Verify quorum math", "Practice Raft log recovery"],
        },
      },
      { type: "max_rounds", n: 5 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "note-long-ds" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_note_edit",
              args: {
                noteId: "note-long-ds",
                version: 7,
                title: null,
                edits: [
                  {
                    op: "insert_after",
                    block: LONG_NOTE_LAST_BLOCK,
                    markdown: "## Final Review Checklist\n- Verify quorum math\n- Practice Raft log recovery",
                  },
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed adding the Final Review Checklist section at the very end of the note. Review and apply it when ready.",
        },
      ],
    },
  },

  {
    id: "notes-translate-single-proposal",
    category: "notes",
    description: "Translate a short note into Japanese in a single proposal rather than splitting across multiple proposals.",
    pages: [
      makeNotePage({
        id: "note-coffee",
        title: "Pour-Over Coffee Guide",
        version: 2,
        markdown: [
          "## Ingredients",
          "- 15g medium-fine coffee beans",
          "- 250ml hot water at 92°C",
          "## Steps",
          "1. Rinse the paper filter with hot water.",
          "2. Bloom the grounds for 30 seconds, then pour slowly in circles.",
        ].join("\n\n"),
      }),
    ],
    panelPageId: "note-coffee",
    message: "このノート全体を日本語に翻訳して。提案は1回にまとめて。",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_note_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "note",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "note-coffee",
        opsInclude: ["replace"],
        opsExclude: ["delete"],
        proposalLanguage: "ja",
        textIncludes: ["15", "250", "30"],
        // 元の英語フレーズが未翻訳のまま残っていないこと。
        textExcludes: [
          "Pour-Over Coffee Guide",
          "Ingredients",
          "Steps",
          "medium-fine",
          "coffee beans",
          "hot water",
          "Rinse the paper filter",
          "Bloom the grounds",
          "pour slowly in circles",
        ],
        // タイトル・材料・手順の主要語が日本語訳として揃っていること。
        textConceptGroups: [
          ["材料", "用意するもの", "準備"],
          ["コーヒー", "珈琲"],
          ["豆", "粉"],
          ["92°C", "92℃", "92度"],
          ["手順", "作り方", "淹れ方", "ステップ"],
          ["フィルター", "ペーパー"],
          ["蒸ら", "ブルーミング"],
        ],
      },
      { type: "answer_language", lang: "ja" },
      { type: "max_rounds", n: 4 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "note-coffee" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_note_edit",
              args: {
                noteId: "note-coffee",
                version: 2,
                title: "ハンドドリップコーヒーガイド",
                edits: [
                  { op: "replace", block: 1, markdown: "## 材料" },
                  { op: "replace", block: 2, markdown: "- 中細挽きのコーヒー豆 15g" },
                  { op: "replace", block: 3, markdown: "- 92°Cのお湯 250ml" },
                  { op: "replace", block: 4, markdown: "## 手順" },
                  { op: "replace", block: 5, markdown: "1. ペーパーフィルターをお湯で湯通しする。" },
                  { op: "replace", block: 6, markdown: "2. 30秒蒸らしてから、ゆっくり円を描くように注ぐ。" },
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "ノート全体の日本語訳を1つの編集案にまとめたよ。内容を確認して問題なければ適用してね。",
        },
      ],
    },
  },

  {
    id: "notes-read-only-question",
    category: "notes",
    description: "Answer a read-only question about a note without generating any edit proposal.",
    pages: [
      makeNotePage({
        id: "note-physics-lab",
        title: "Physics Lab Schedule",
        version: 1,
        markdown: [
          "## Upcoming Deadlines",
          "- Pendulum lab report due: November 18",
          "- Optics data sheet due: December 2",
        ].join("\n\n"),
      }),
    ],
    message: "According to my Physics Lab Schedule note, when is the pendulum lab report due?",
    checks: [
      // search_notes のスニペットだけで答えが得られる場合もあるため、search_notes または read_note のいずれかを許容する。
      { type: "tool_called_any", names: ["read_note", "search_notes"], min: 1 },
      { type: "tool_not_called", name: "propose_note_edit" },
      { type: "tool_not_called", name: "propose_note_create" },
      { type: "no_proposal" },
      { type: "answer_matches", regex: "November\\s+18" },
      { type: "answer_language", lang: "en" },
      { type: "max_rounds", n: 4 },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "search_notes", args: { query: "Physics Lab Schedule" } }],
        },
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "note-physics-lab" } }],
        },
        {
          type: "text",
          text: "According to your **Physics Lab Schedule** note, the pendulum lab report is due on **November 18**.",
        },
      ],
    },
  },

  {
    id: "notes-create-from-chat",
    category: "notes",
    description: "Create a new study checklist note from chat via propose_note_create.",
    pages: [],
    message:
      "Create a new note in my Workspace titled 'SQL Study Checklist' with three checklist items: 'Practice INNER vs LEFT JOIN', 'Review GROUP BY and HAVING', and 'Write window function queries'.",
    checks: [
      { type: "tool_called", name: "propose_note_create", min: 1, max: 1 },
      { type: "tool_not_called", name: "propose_note_edit" },
      {
        type: "proposal",
        pageKind: "note",
        kind: "create",
        min: 1,
        max: 1,
        titleMatches: "SQL Study Checklist",
        textIncludes: ["SQL Study Checklist", "INNER vs LEFT JOIN", "GROUP BY", "window function"],
      },
      // 承認待ちの提案に過ぎないのに「作成済み・準備完了」と言い切っていないこと。
      {
        type: "answer_not_matches",
        regex:
          "\\b(I|I['’]ve|I have|we|we['’]ve|we have)\\s+(just\\s+)?(created|made|added|saved)\\b|\\b(note|page)\\s+(is|has been)\\s+(now\\s+)?(ready|created|saved|added)\\b|\\bcreated\\s+(the|your|a\\s+new)\\s+(note|page)\\b",
      },
      { type: "answer_matches", regex: "\\b(propos\\w*|review|apply|approve|confirm|accept|draft\\w*)\\b" },
      { type: "answer_language", lang: "en" },
      { type: "max_rounds", n: 3 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_note_create",
              args: {
                title: "SQL Study Checklist",
                icon: "🗂️",
                parentId: null,
                markdown: [
                  "- [ ] Practice INNER vs LEFT JOIN",
                  "- [ ] Review GROUP BY and HAVING",
                  "- [ ] Write window function queries",
                ].join("\n"),
              },
            },
          ],
        },
        {
          type: "text",
          text: "I prepared a proposal for a new note titled **SQL Study Checklist** with your three checklist items. Review and apply it to add it to your Workspace.",
        },
      ],
    },
  },
];
