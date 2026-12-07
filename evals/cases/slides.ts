import { makeSlidesPage } from "../harness/fixtures";
import type { EvalCase } from "../harness/types";

// スライド系のゴールデン評価ケース 3 件。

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
      notes: `Speaker notes for slide ${num}: highlight how p95 latency correlates with user retention across regions. ${"Review telemetry baselines and alert thresholds carefully. ".repeat(14).trim()}`,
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
    notes: `Speaker notes for slide ${num}: discuss concrete deployment trade-offs, capacity headroom, and incident postmortem lessons for module ${num}. ${"Verify metrics, runbooks, and rollback procedures before each rollout. ".repeat(14).trim()}`,
  };
});

export const SLIDES_CASES: EvalCase[] = [
  {
    id: "slides-split-by-stable-id",
    category: "slides",
    description: "Split a dense slide by stable slide.id into two slides with all text preserved.",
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
        opsInclude: ["split_slide"],
        opsExclude: ["delete", "delete_slides"],
        untouchedIds: ["slide-1", "slide-3"],
        textIncludes: [
          "Redis stores hot query results in memory",
          "TTL invalidation prevents stale responses",
          "B-tree indexes speed up range scans",
          "Composite indexes cover filter plus sort columns",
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
          text: "I proposed splitting **Caching and Indexing** into two slides (**Caching** and **Indexing**) with all four bullet points preserved.",
        },
      ],
    },
  },

  {
    id: "slides-fix-typo-slide-12",
    category: "slides",
    description: "Fix a typo on slide 12 of a 30-slide deck without touching other slides.",
    knownIssue:
      "On current main, readSlides truncates 30-slide decks over 20,000 characters and read_note has no slide-range or slideIds selector, omitting slide 12's body text and element IDs.",
    pages: [
      makeSlidesPage({
        id: "deck-30",
        title: "Annual Architecture Review",
        version: 5,
        slides: THIRTY_SLIDES,
      }),
    ],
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
        textIncludes: ["Cache hot queries to improve performance under peak traffic"],
        textExcludes: ["performacne"],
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
                    elementId: "slide-12-body",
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
    description: "Change a multi-bullet slide layout to twoColumn without overflowing any text box.",
    knownIssue:
      "On current main, set_layout does not validate text-box overflow when moving dense bullets into narrower placeholders (e.g. imageText); live models must choose a layout or split that fits.",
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
        opsInclude: ["set_layout"],
        opsExclude: ["delete", "delete_slides"],
        untouchedIds: ["slide-1"],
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
