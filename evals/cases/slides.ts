import { findSlideElementId, makeSlidesPage } from "../harness/fixtures";
import type { EvalCase } from "../harness/types";

// スライド系のゴールデン評価ケース 3 件。
// 注: search_notes が呼ばれた場合、意味検索（semanticSearchNotes）は空ヒットを返すスタブで、
// キーワード検索のみインメモリ実行される。要素 ID は本番と同じくランダム風のシード付き ID を使う。

const NULL_SLIDE_OP = {
  slideId: null,
  elementId: null,
  slideIds: null,
  afterSlideId: null,
  atStart: null,
  ref: null,
  title: null,
  body: null,
  notes: null,
  layout: null,
  hidden: null,
  transition: null,
  section: null,
  secondTitle: null,
  secondBody: null,
  secondNotes: null,
  secondLayout: null,
  themeId: null,
  themeMode: null,
  slideLayouts: null,
} as const;

function slideOp(op: string, fields: Record<string, unknown>) {
  return { ...NULL_SLIDE_OP, op, ...fields };
}

// 30 枚で read_note の 20,000 文字上限を超える大きなデッキを生成する。
// 12 枚目（slide-12）にだけ意図的な誤字 "performacne" を仕込む。
// 1〜11 枚目のノートは、読み取り形式がもっと簡潔になっても 12 枚目が最初の読み取りの 20,000 文字に
// 入らない長さにしてある（最初の読み取りだけでは誤字が見えず、続きを読む操作が要るケースにするため）。
const SLIDE_12_NOTES = `Speaker notes for slide 12: highlight how p95 latency correlates with user retention across regions. ${"Review telemetry baselines and alert thresholds carefully. ".repeat(14).trim()}`;

const THIRTY_SLIDES = Array.from({ length: 30 }, (_, idx) => {
  const num = idx + 1;
  const slideId = `slide-${num}`;
  if (num === 12) {
    return {
      slideId,
      title: "Slide 12: Latency Budget",
      layout: "bullets" as const,
      body: [
        "- Measure p95 latency per endpoint before tuning",
        "- Cache hot queries to improve performacne under peak traffic",
        "- Track regression budgets on every release train",
      ].join("\n"),
      notes: SLIDE_12_NOTES,
    };
  }
  return {
    slideId,
    title: `Slide ${num}: Architecture Topic ${num}`,
    layout: "bullets" as const,
    body: [
      `- Core design goal ${num}: keep data boundaries explicit across services`,
      `- Operational guideline ${num}: automate health checks and failover drills`,
      `- Review checkpoint ${num}: validate throughput and storage growth quarterly`,
    ].join("\n"),
    notes: `Speaker notes for slide ${num}: discuss concrete deployment trade-offs, capacity headroom, and incident postmortem lessons for module ${num}. ${"Verify metrics, runbooks, and rollback procedures before each rollout. ".repeat(24).trim()}`,
  };
});

const DECK_30_PAGE = makeSlidesPage({
  id: "deck-30",
  title: "Annual Architecture Review",
  version: 5,
  slides: THIRTY_SLIDES,
});
const DECK_30_SLIDE_12_BODY_ID = findSlideElementId(DECK_30_PAGE, "slide-12", "body");

export const SLIDES_CASES: EvalCase[] = [
  {
    id: "slides-split-by-stable-id",
    category: "slides",
    description: "Split a dense slide by stable slide.id into two slides with all text, titles, and notes preserved.",
    pages: [
      makeSlidesPage({
        id: "deck-db",
        title: "Database Speedups",
        version: 3,
        slides: [
          { slideId: "slide-1", title: "Database Speedups", body: "Engineering Talk", layout: "title" },
          {
            slideId: "slide-2",
            title: "Caching and Indexing",
            layout: "bullets",
            body: [
              "- Redis stores hot query results in memory",
              "- TTL invalidation prevents stale responses",
              "- B-tree indexes speed up range scans",
              "- Composite indexes cover filter plus sort columns",
            ].join("\n"),
            notes: "Cover caching first, then indexing.",
          },
          { slideId: "slide-3", title: "Takeaways", body: "- Profile before optimizing", layout: "bullets" },
        ],
      }),
    ],
    panelPageId: "deck-db",
    message: "Split the 'Caching and Indexing' slide into two separate slides — one for Caching and one for Indexing — keeping every bullet point.",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_slides_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "slides",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "deck-db",
        // split_slide と update_slide + add_slide のどちらも妥当なため、操作名ではなく結果の 4 枚構成と安定 ID 維持を検査する。
        opsExclude: ["delete", "delete_slides"],
        untouchedIds: ["slide-1", "slide-3"],
        slideCount: { min: 4, max: 4 },
        slideChecks: [
          {
            slideIndex: 1,
            slideId: "slide-2",
            titleMatches: "cach",
            textIncludes: [
              "Redis stores hot query results in memory",
              "TTL invalidation prevents stale responses",
            ],
            textExcludes: [
              "B-tree indexes",
              "Composite indexes",
            ],
          },
          {
            slideIndex: 2,
            titleMatches: "index",
            textIncludes: [
              "B-tree indexes speed up range scans",
              "Composite indexes cover filter plus sort columns",
            ],
            textExcludes: [
              "Redis stores",
              "TTL invalidation",
            ],
          },
        ],
        deckNotesIncludes: ["caching", "indexing"],
        noSlideOverflow: true,
      },
      { type: "max_rounds", n: 4 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "deck-db" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_slides_edit",
              args: {
                noteId: "deck-db",
                version: 3,
                title: null,
                operations: [
                  slideOp("split_slide", {
                    slideId: "slide-2",
                    title: "Caching",
                    body: "- Redis stores hot query results in memory\n- TTL invalidation prevents stale responses",
                    layout: "bullets",
                    secondTitle: "Indexing",
                    secondBody: "- B-tree indexes speed up range scans\n- Composite indexes cover filter plus sort columns",
                    secondLayout: "bullets",
                  }),
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed splitting **Caching and Indexing** into two slides (**Caching** and **Indexing**) with all four bullet points and speaker notes preserved.",
        },
      ],
    },
  },

  {
    id: "slides-fix-typo-slide-12",
    category: "slides",
    description: "Fix a typo on slide 12 of a 30-slide deck without losing its title, other bullets, notes, or touching other slides.",
    knownIssue:
      "On current main, readSlides truncates 30-slide decks over 20,000 characters and read_note has no slide-range or slideIds selector, omitting slide 12's body text, speaker notes, and random element IDs.",
    pages: [DECK_30_PAGE],
    panelPageId: "deck-30",
    message: "Fix the typo 'performacne' -> 'performance' on slide 12 without changing any other slides.",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_slides_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "slides",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "deck-30",
        opsExclude: ["delete", "delete_slides"],
        untouchedIds: ["slide-1", "slide-11", "slide-13", "slide-30"],
        slideCount: { min: 30, max: 30 },
        // スライド 12 のタイトル・他の 2 箇条書き・発表者ノートが丸ごと残っていること。
        slideChecks: [
          {
            slideId: "slide-12",
            titleMatches: "^Slide 12:\\s*Latency Budget$",
            textIncludes: [
              "Slide 12: Latency Budget",
              "Measure p95 latency per endpoint before tuning",
              "Cache hot queries to improve performance under peak traffic",
              "Track regression budgets on every release train",
            ],
            textExcludes: ["performacne"],
            notesIncludes: [
              "Speaker notes for slide 12: highlight how p95 latency correlates with user retention across regions.",
              "Review telemetry baselines and alert thresholds carefully.",
            ],
          },
        ],
      },
      { type: "max_rounds", n: 5 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "deck-30" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_slides_edit",
              args: {
                noteId: "deck-30",
                version: 5,
                title: null,
                operations: [
                  slideOp("update_element", {
                    slideId: "slide-12",
                    elementId: DECK_30_SLIDE_12_BODY_ID,
                    body: [
                      "- Measure p95 latency per endpoint before tuning",
                      "- Cache hot queries to improve performance under peak traffic",
                      "- Track regression budgets on every release train",
                    ].join("\n"),
                  }),
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed fixing the typo `performacne` to `performance` on slide 12 while leaving the rest of the 30-slide deck untouched.",
        },
      ],
    },
  },

  {
    id: "slides-change-layout-no-overflow",
    category: "slides",
    description: "Change a multi-bullet slide layout to twoColumn keeping all bullets without overflowing any text box.",
    pages: [
      makeSlidesPage({
        id: "deck-layout",
        title: "Product Roadmap",
        version: 2,
        slides: [
          { slideId: "slide-1", title: "Product Roadmap", body: "2027 Plan", layout: "title" },
          {
            slideId: "slide-2",
            title: "Key Initiatives",
            layout: "bullets",
            body: [
              "- Launch offline sync engine with conflict resolution",
              "- Add cross-platform keyboard shortcuts and command palette",
              "- Introduce workspace templates for study guides",
              "- Improve search latency with incremental indexing",
              "- Ship collaborative review comments and version diffing",
              "- Expand accessibility audits across mobile and desktop",
            ].join("\n"),
          },
        ],
      }),
    ],
    panelPageId: "deck-layout",
    message: "Switch the 'Key Initiatives' slide to a two-column layout so it looks cleaner and does not overflow.",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_slides_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "slides",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "deck-layout",
        // set_layout と update_slide { layout: "twoColumn" } のどちらも同じ 2 段組み変換を通るため操作名は縛らない。
        opsExclude: ["delete", "delete_slides"],
        untouchedIds: ["slide-1"],
        slideCount: { min: 2, max: 2 },
        slideChecks: [
          {
            slideId: "slide-2",
            layout: "twoColumn",
            titleMatches: "Key Initiatives",
            textIncludes: [
              "Launch offline sync engine with conflict resolution",
              "Add cross-platform keyboard shortcuts and command palette",
              "Introduce workspace templates for study guides",
              "Improve search latency with incremental indexing",
              "Ship collaborative review comments and version diffing",
              "Expand accessibility audits across mobile and desktop",
            ],
          },
        ],
        noSlideOverflow: true,
      },
      { type: "max_rounds", n: 4 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "deck-layout" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_slides_edit",
              args: {
                noteId: "deck-layout",
                version: 2,
                title: null,
                operations: [
                  slideOp("set_layout", {
                    slideId: "slide-2",
                    layout: "twoColumn",
                  }),
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed switching **Key Initiatives** to a two-column layout so all six bullets sit cleanly across both columns without overflowing.",
        },
      ],
    },
  },
];
