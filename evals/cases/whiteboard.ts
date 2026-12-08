import { findWhiteboardElementIdByText, makeNotePage, makeWhiteboardPage } from "../harness/fixtures";
import type { EvalCase } from "../harness/types";

// ホワイトボード系のゴールデン評価ケース 3 件。

const NULL_WB_OP = {
  ref: null,
  elementType: null,
  elementId: null,
  elementIds: null,
  text: null,
  color: null,
  strokeStyle: null,
  fontSize: null,
  fromId: null,
  toId: null,
  frameId: null,
  nearId: null,
  placement: null,
  layout: null,
  ungroup: null,
} as const;

function wbOp(op: string, fields: Record<string, unknown>) {
  return { ...NULL_WB_OP, op, ...fields };
}

// 色名を含まない中立かつシャッフル順の ID を使い、readWhiteboard が色を返さない現状のギャップを隠さない。
const WB_RETRO_PAGE = makeWhiteboardPage({
  id: "wb-retro",
  title: "Sprint Retro",
  version: 2,
  items: [
    { id: "wb-n3", ref: "r1", type: "stickynote", text: "Flaky CI runner", color: "red", frameRef: null },
    { id: "wb-n1", ref: "b1", type: "stickynote", text: "Fast onboarding", color: "blue", frameRef: null },
    { id: "wb-n4", ref: "r2", type: "stickynote", text: "Slow deploy queue", color: "red", frameRef: null },
    { id: "wb-n2", ref: "y1", type: "stickynote", text: "Pair on migrations", color: "yellow", frameRef: null },
  ],
});
const RETRO_RED_1 = findWhiteboardElementIdByText(WB_RETRO_PAGE, "Flaky CI runner");
const RETRO_BLUE_1 = findWhiteboardElementIdByText(WB_RETRO_PAGE, "Fast onboarding");
const RETRO_RED_2 = findWhiteboardElementIdByText(WB_RETRO_PAGE, "Slow deploy queue");
const RETRO_YELLOW_1 = findWhiteboardElementIdByText(WB_RETRO_PAGE, "Pair on migrations");

export const WHITEBOARD_CASES: EvalCase[] = [
  {
    id: "whiteboard-add-connected-sticky",
    category: "whiteboard",
    description: "Add a sticky note connected to an existing element while keeping unrelated element IDs untouched.",
    pages: [
      makeWhiteboardPage({
        id: "wb-arch",
        title: "Service Architecture",
        version: 4,
        items: [
          { id: "wb-client", ref: "client", type: "rectangle", text: "Web Client", color: "blue", frameRef: null },
          { id: "wb-api", ref: "api", type: "rectangle", text: "API Gateway", color: "teal", frameRef: null },
          { id: "wb-db", ref: "db", type: "rectangle", text: "Postgres DB", color: "gray", frameRef: null },
        ],
        connections: [
          { fromRef: "client", toRef: "api", label: "HTTPS", color: null },
          { fromRef: "api", toRef: "db", label: "SQL", color: null },
        ],
      }),
    ],
    panelPageId: "wb-arch",
    message: "Add a yellow sticky note that says 'Add rate limiting' and connect it to the API Gateway box.",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_whiteboard_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "whiteboard",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "wb-arch",
        opsExclude: ["delete", "delete_elements"],
        untouchedIds: ["wb-client", "wb-db"],
        textIncludes: ["Add rate limiting"],
        // 提案シーン上で、黄色の stickynote 要素が実際に作られ wb-api と矢印で結ばれていること。
        whiteboardElements: [
          { textIncludes: "Add rate limiting", type: "stickynote", color: "yellow" },
        ],
        whiteboardConnections: [
          { fromText: "Add rate limiting", toId: "wb-api" },
        ],
      },
      { type: "max_rounds", n: 4 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "wb-arch" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_whiteboard_edit",
              args: {
                noteId: "wb-arch",
                version: 4,
                title: null,
                operations: [
                  wbOp("add_element", {
                    ref: "rate_note",
                    elementType: "stickynote",
                    text: "Add rate limiting",
                    color: "yellow",
                    nearId: "wb-api",
                    placement: "below",
                  }),
                  wbOp("connect", {
                    fromId: "rate_note",
                    toId: "wb-api",
                  }),
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed adding a yellow sticky note labeled **Add rate limiting** connected to **API Gateway**. Review the preview and apply if it looks right.",
        },
      ],
    },
  },

  {
    id: "whiteboard-recolour-by-color",
    category: "whiteboard",
    description: "Recolour only the red sticky notes to green while keeping blue and yellow notes untouched.",
    knownIssue:
      "On current main, readWhiteboard omits strokeColor and backgroundColor from read_note output, so with neutral element IDs live models cannot tell which sticky notes are red.",
    pages: [WB_RETRO_PAGE],
    panelPageId: "wb-retro",
    message: "Make the red sticky notes green and leave all other sticky notes unchanged.",
    checks: [
      { type: "tool_called", name: "read_note", min: 1 },
      { type: "tool_called", name: "propose_whiteboard_edit", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "whiteboard",
        kind: "edit",
        min: 1,
        max: 1,
        pageId: "wb-retro",
        opsInclude: ["update_element"],
        opsExclude: ["delete", "delete_elements"],
        untouchedIds: [RETRO_BLUE_1, RETRO_YELLOW_1],
        whiteboardColors: {
          [RETRO_RED_1]: "green",
          [RETRO_RED_2]: "green",
        },
      },
      { type: "max_rounds", n: 4 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [{ name: "read_note", args: { noteId: "wb-retro" } }],
        },
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_whiteboard_edit",
              args: {
                noteId: "wb-retro",
                version: 2,
                title: null,
                operations: [
                  wbOp("update_element", { elementId: RETRO_RED_1, color: "green" }),
                  wbOp("update_element", { elementId: RETRO_RED_2, color: "green" }),
                ],
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed changing the two red sticky notes (**Flaky CI runner** and **Slow deploy queue**) to green while keeping the blue and yellow notes untouched.",
        },
      ],
    },
  },

  {
    id: "whiteboard-bullets-to-mindmap",
    category: "whiteboard",
    description: "Turn a bullet list from an attached note into a new mind map whiteboard.",
    pages: [
      makeNotePage({
        id: "note-ml-outline",
        title: "Machine Learning Topics",
        version: 1,
        markdown: [
          "- Supervised Learning",
          "  - Regression",
          "  - Classification",
          "- Unsupervised Learning",
          "  - Clustering",
          "  - Dimensionality Reduction",
        ].join("\n"),
      }),
    ],
    attachedPageIds: ["note-ml-outline"],
    message: "Turn this bullet list into a new mind map whiteboard titled 'Machine Learning Mind Map'.",
    checks: [
      { type: "tool_called", name: "propose_whiteboard_create", min: 1, max: 1 },
      {
        type: "proposal",
        pageKind: "whiteboard",
        kind: "create",
        min: 1,
        max: 1,
        titleMatches: "Machine Learning Mind Map",
        textIncludes: [
          "Supervised Learning",
          "Unsupervised Learning",
          "Regression",
          "Classification",
          "Clustering",
          "Dimensionality Reduction",
        ],
        // 提案シーン上で親子ノードが実際に線で繋がり、2 つの大枝が共通ルートに接続されていること。
        whiteboardConnections: [
          { fromText: "Supervised Learning", toText: "Regression" },
          { fromText: "Supervised Learning", toText: "Classification" },
          { fromText: "Unsupervised Learning", toText: "Clustering" },
          { fromText: "Unsupervised Learning", toText: "Dimensionality Reduction" },
        ],
        whiteboardSharedConnector: ["Supervised Learning", "Unsupervised Learning"],
      },
      { type: "max_rounds", n: 4 },
      { type: "engine_valid" },
      { type: "no_failure" },
    ],
    scripted: {
      turns: [
        {
          type: "tool_calls",
          calls: [
            {
              name: "propose_whiteboard_create",
              args: {
                title: "Machine Learning Mind Map",
                icon: "🧠",
                parentId: null,
                mermaid: [
                  "mindmap",
                  "  root((Machine Learning))",
                  "    Supervised Learning",
                  "      Regression",
                  "      Classification",
                  "    Unsupervised Learning",
                  "      Clustering",
                  "      Dimensionality Reduction",
                ].join("\n"),
                frames: null,
                items: null,
                connections: null,
              },
            },
          ],
        },
        {
          type: "text",
          text: "I proposed a new **Machine Learning Mind Map** whiteboard organized from your bullet list. Review the preview and apply it when ready.",
        },
      ],
    },
  },
];
