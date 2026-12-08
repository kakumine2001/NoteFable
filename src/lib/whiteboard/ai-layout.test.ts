import { getStickyNoteLayout } from "@excalidraw/element";
import { describe, expect, it, vi } from "vitest";
import { ensureTextMetrics, FREE_TEXT_MAX_WIDTH } from "@/lib/whiteboard/ai-label";
import { applyWhiteboardEdits, buildStructuredWhiteboard, elementBounds, WhiteboardEditError } from "@/lib/whiteboard/ai-edit";
import { boxesOverlap, buildScopeIndex, buildUnitIndex, clusterBoxes, intersects, LayoutSession } from "@/lib/whiteboard/ai-layout";
import * as aiLayoutModule from "@/lib/whiteboard/ai-layout";
import { diagramToWhiteboard } from "@/lib/whiteboard/diagram";
import type { StoredWhiteboard, WhiteboardElement } from "@/lib/whiteboard/scene";
import { withServerDom } from "@/lib/whiteboard/server-dom";

// AI の編集のあとの配置（枠からはみ出さない・新しく重ならない・矢印の形・グループと手書きの形）の回帰テスト。
// 監査のときの再現（scratchpad の wbv / wbh）をそのままテストにしたもの。

type Box = { x: number; y: number; width: number; height: number };

function seq(prefix: string) {
  let n = 1;
  return () => `${prefix}_${n++}`;
}

// 1px を超えて重なるか（接しているだけは重ならない）。
const overlap = (a: Box, b: Box) =>
  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1;
const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;

const live = (data: StoredWhiteboard) => data.elements.filter((el) => el.isDeleted !== true);
const byId = (data: StoredWhiteboard, id: string) => live(data).find((el) => el.id === id)!;
const labelOf = (data: StoredWhiteboard, id: string) => live(data).find((el) => el.containerId === id)?.originalText as string | undefined;
const shapeWithLabel = (data: StoredWhiteboard, text: string) => {
  const label = live(data).find((el) => el.type === "text" && typeof el.originalText === "string" && el.originalText === text)!;
  return byId(data, label.containerId as string);
};
const frames = (data: StoredWhiteboard) => live(data).filter((el) => el.type === "frame");
const frameNamed = (data: StoredWhiteboard, name: string) => frames(data).find((el) => el.name === name)!;

// 枠の中身が全部枠の中にあること。
function expectMembersInside(data: StoredWhiteboard) {
  for (const el of live(data)) {
    if (typeof el.frameId !== "string") continue;
    const frame = byId(data, el.frameId);
    if (!frame) continue;
    expect(inside(elementBounds(el), elementBounds(frame)), `${el.type} ${el.id} inside frame ${String(frame.name)}`).toBe(true);
  }
}

function expectNoOverlap(data: StoredWhiteboard, list: readonly WhiteboardElement[]) {
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      expect(overlap(elementBounds(list[i]), elementBounds(list[j])), `${list[i].id} x ${list[j].id}`).toBe(false);
    }
  }
}

// 3 枠の格子（2 列：「Done」が「To do」の下に来る。下の枠を押し出す場面を作るため）。
const kanban = () => buildStructuredWhiteboard({
  frameLayout: "grid",
  frames: [
    { ref: "todo", name: "To do", layout: "column" },
    { ref: "doing", name: "Doing", layout: "column" },
    { ref: "done", name: "Done", layout: "column" },
  ],
  items: [
    { ref: "t1", type: "stickynote", text: "Write spec", color: null, frameRef: "todo" },
    { ref: "t2", type: "stickynote", text: "Design review", color: null, frameRef: "todo" },
    { ref: "d1", type: "stickynote", text: "Build API", color: null, frameRef: "doing" },
    { ref: "x1", type: "stickynote", text: "Kickoff", color: null, frameRef: "done" },
  ],
}, seq("k")).data;

describe("AI whiteboard layout: frames", () => {
  const brainstorm = () => buildStructuredWhiteboard({
    frames: [{ ref: "f", name: "Brainstorm", layout: "row" }],
    items: Array.from({ length: 9 }, (_, i) => ({ ref: `s${i}`, type: "stickynote" as const, text: `Idea ${i + 1}`, color: null, frameRef: "f" })),
  }, seq("a")).data;

  it("keeps a frame's members inside it however the arrange is asked for", () => {
    const board = brainstorm();
    const frame = frames(board)[0];
    const stickies = live(board).filter((el) => el.type === "stickynote");
    const variants = [
      { op: "arrange", elementIds: [frame.id], layout: "grid" },
      { op: "arrange", elementIds: stickies.map((s) => s.id), layout: "grid" },
      { op: "arrange", elementIds: stickies.map((s) => s.id), layout: "grid", frameId: frame.id },
      { op: "arrange", elementIds: [frame.id], layout: "grid", frameId: frame.id },
      { op: "arrange", elementIds: [frame.id], layout: "column" },
      { op: "arrange", elementIds: stickies.slice(2, 5).map((s) => s.id), layout: "column" },
    ];
    for (const op of variants) {
      const out = applyWhiteboardEdits(board, [op], seq("b")).data;
      const after = live(out).filter((el) => el.type === "stickynote");
      expect(after.every((s) => s.frameId === frame.id)).toBe(true);
      expectMembersInside(out);
      expectNoOverlap(out, after);
    }
  });

  it("moves arranged frames rigidly with their members and never mixes their contents", () => {
    const board = kanban();
    const list = frames(board);
    const offsets = new Map(live(board).filter((el) => el.type === "stickynote").map((s) => {
      const f = elementBounds(byId(board, s.frameId as string));
      return [s.id, { dx: Number(s.x) - f.x, dy: Number(s.y) - f.y }];
    }));
    const out = applyWhiteboardEdits(board, [{ op: "arrange", elementIds: list.map((f) => f.id), layout: "row" }], seq("b"));
    const after = frames(out.data);
    expectNoOverlap(out.data, after);
    // 1 行に並ぶ。
    expect(new Set(after.map((f) => Math.round(Number(f.y)))).size).toBe(1);
    for (const s of live(out.data).filter((el) => el.type === "stickynote")) {
      const f = elementBounds(byId(out.data, s.frameId as string));
      expect({ dx: Number(s.x) - f.x, dy: Number(s.y) - f.y }).toEqual(offsets.get(s.id));
    }
    expect(out.changes.map((c) => c.after)).toEqual(["Arrange 3 elements in row"]);
  });

  it("adds to a frame in the direction its members flow and pushes the frame below out of the way", () => {
    const board = kanban();
    const todo = frameNamed(board, "To do");
    const out = applyWhiteboardEdits(board, [{ op: "add_element", elementType: "stickynote", text: "Write tests", frameId: todo.id }], seq("b")).data;
    const added = shapeWithLabel(out, "Write tests");
    const last = shapeWithLabel(out, "Design review");
    // 1 列の枠なので、いちばん下の付箋の下に続ける。
    expect(Number(added.x)).toBe(Number(last.x));
    expect(Number(added.y)).toBeGreaterThan(Number(last.y) + Number(last.height));
    expect(added.frameId).toBe(todo.id);
    expectMembersInside(out);
    expectNoOverlap(out, frames(out));
    // 下にあった枠は中身ごと下へずれる。
    const doneBefore = frameNamed(board, "Done");
    const doneAfter = frameNamed(out, "Done");
    expect(Number(doneAfter.y)).toBeGreaterThan(Number(doneBefore.y));
    expect(Number(doneAfter.x)).toBe(Number(doneBefore.x));
    const kickoff = shapeWithLabel(out, "Kickoff");
    expect(Number(kickoff.y) - Number(doneAfter.y)).toBe(Number(shapeWithLabel(board, "Kickoff").y) - Number(doneBefore.y));
  });

  it("puts an element added next to a framed element into the same frame", () => {
    const board = kanban();
    const anchor = shapeWithLabel(board, "Write spec");
    const out = applyWhiteboardEdits(board, [{ op: "add_element", elementType: "stickynote", text: "Idea", nearId: anchor.id, placement: "right" }], seq("b")).data;
    const added = shapeWithLabel(out, "Idea");
    expect(added.frameId).toBe(anchor.frameId);
    expect(Number(added.x)).toBeGreaterThan(Number(anchor.x) + Number(anchor.width));
    expectMembersInside(out);
    expectNoOverlap(out, frames(out));
  });

  it("explains how to proceed instead of pushing a locked frame", () => {
    const board = kanban();
    const done = frameNamed(board, "Done");
    done.locked = true;
    const todo = frameNamed(board, "To do");
    // 枠は名前ではなく ID で指す（白板の文字をエラーの文に入れない）。
    expect(() => applyWhiteboardEdits(board, [{ op: "add_element", elementType: "stickynote", text: "Write tests", frameId: todo.id }], seq("b")))
      .toThrow(new RegExp(`Frame "${todo.id}" has to grow.*frame "${done.id}".*locked.*Unlock it`));
  });

  it("appends to a frame that already has members when arranging into it", () => {
    const board = buildStructuredWhiteboard({
      frames: [{ ref: "f", name: "Ideas", layout: "row" }],
      items: [
        { ref: "e1", type: "stickynote", text: "Existing 1", color: null, frameRef: "f" },
        { ref: "e2", type: "stickynote", text: "Existing 2", color: null, frameRef: "f" },
        { ref: "o1", type: "stickynote", text: "Outside 1", color: null, frameRef: null },
        { ref: "o2", type: "stickynote", text: "Outside 2", color: null, frameRef: null },
      ],
    }, seq("a")).data;
    const frame = frames(board)[0];
    const outside = live(board).filter((el) => el.type === "stickynote" && !el.frameId);
    for (const op of [
      { op: "arrange", elementIds: outside.map((el) => el.id), layout: "row", frameId: frame.id },
      { op: "set_frame", elementIds: outside.map((el) => el.id), frameId: frame.id },
    ]) {
      const out = applyWhiteboardEdits(board, [op], seq("b")).data;
      const stickies = live(out).filter((el) => el.type === "stickynote");
      expect(stickies.every((s) => s.frameId === frame.id)).toBe(true);
      expectNoOverlap(out, stickies);
      expectMembersInside(out);
      // 前からの中身は動かない。
      for (const text of ["Existing 1", "Existing 2"]) {
        expect(elementBounds(shapeWithLabel(out, text))).toEqual(elementBounds(shapeWithLabel(board, text)));
      }
    }
  });

  it("moves elements taken out of a frame off it", () => {
    const board = kanban();
    const spec = shapeWithLabel(board, "Write spec");
    const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: [spec.id], frameId: null }], seq("b")).data;
    const moved = byId(out, spec.id);
    expect(moved.frameId ?? null).toBeNull();
    for (const frame of frames(out)) expect(overlap(elementBounds(moved), elementBounds(frame))).toBe(false);
    expect(labelOf(out, spec.id)).toBe("Write spec");
    expect(byId(out, live(out).find((el) => el.containerId === spec.id)!.id).frameId ?? null).toBeNull();
  });

  it("frames elements of another frame by moving them out instead of nesting frames", () => {
    const board = kanban();
    const a = shapeWithLabel(board, "Write spec");
    const out = applyWhiteboardEdits(board, [{ op: "add_frame", text: "Next", elementIds: [a.id] }], seq("b")).data;
    const next = frameNamed(out, "Next");
    expect(byId(out, a.id).frameId).toBe(next.id);
    expectMembersInside(out);
    expectNoOverlap(out, frames(out));
  });

  it("places regrouped clusters side by side from the original top-left without overlaps", () => {
    const texts = ["Budget", "Venue", "Catering", "Sponsors", "Speakers", "Agenda", "Tickets", "Marketing", "Volunteers"];
    const board = buildStructuredWhiteboard({
      items: texts.map((text, i) => ({ ref: `s${i}`, type: "stickynote" as const, text, color: null, frameRef: null })),
    }, seq("a")).data;
    const id = (text: string) => shapeWithLabel(board, text).id;
    const out = applyWhiteboardEdits(board, [
      { op: "arrange", elementIds: [id("Budget"), id("Sponsors"), id("Tickets")], layout: "column", text: "Money" },
      { op: "arrange", elementIds: [id("Venue"), id("Catering"), id("Volunteers")], layout: "column", text: "Logistics" },
      { op: "arrange", elementIds: [id("Speakers"), id("Agenda"), id("Marketing")], layout: "column", text: "Program" },
    ], seq("b")).data;
    const list = frames(out);
    expect(list.map((f) => f.name)).toEqual(["Money", "Logistics", "Program"]);
    expectNoOverlap(out, list);
    expectNoOverlap(out, live(out).filter((el) => el.type === "stickynote"));
    expectMembersInside(out);
    const union = { x: Math.min(...list.map((f) => Number(f.x))), y: Math.min(...list.map((f) => Number(f.y))) };
    expect(union).toEqual({ x: 80, y: 80 });
    expect(new Set(list.map((f) => Number(f.y))).size).toBe(1);
  });
});

describe("AI whiteboard layout: growing labels", () => {
  it("grows a relabelled shape downwards in place and pushes the shapes below it", async () => {
    const { data } = await diagramToWhiteboard("flowchart TD\n  A[Sign up] --> B[Verify]\n  B --> C[Onboarding]\n  B --> D[Retry]\n  C --> E[Dashboard]");
    const verify = shapeWithLabel(data, "Verify");
    const out = applyWhiteboardEdits(data, [{ op: "update_element", elementId: verify.id, text: "Verify the email address and the phone number" }], seq("n")).data;
    const after = byId(out, verify.id);
    expect([after.x, after.y, after.width]).toEqual([verify.x, verify.y, verify.width]);
    expect(Number(after.height)).toBeGreaterThan(Number(verify.height));
    const shapes = live(out).filter((el) => el.type === "rectangle" || el.type === "ellipse" || el.type === "diamond");
    expectNoOverlap(out, shapes);
    // 下の段は同じだけ下がり、段の間隔は変わらない。
    const before = (text: string) => elementBounds(shapeWithLabel(data, text));
    const now = (text: string) => elementBounds(shapeWithLabel(out, text));
    expect(now("Onboarding").y).toBeGreaterThan(before("Onboarding").y);
    expect(now("Retry").y).toBe(now("Onboarding").y);
    expect(now("Dashboard").y - now("Onboarding").y).toBeCloseTo(before("Dashboard").y - before("Onboarding").y, 0);
    expect(now("Sign up")).toEqual(before("Sign up"));
    // 矢印は両端に付いたまま、端は図形の辺のそばにある。
    for (const arrow of live(out).filter((el) => el.type === "arrow")) {
      const start = byId(out, (arrow.startBinding as { elementId: string }).elementId);
      const end = byId(out, (arrow.endBinding as { elementId: string }).elementId);
      const points = arrow.points as [number, number][];
      const first = { x: Number(arrow.x) + points[0][0], y: Number(arrow.y) + points[0][1] };
      const last = { x: Number(arrow.x) + points[points.length - 1][0], y: Number(arrow.y) + points[points.length - 1][1] };
      expect(distance(first, elementBounds(start))).toBeLessThan(16);
      expect(distance(last, elementBounds(end))).toBeLessThan(16);
    }
  });

  it("keeps the bend of a curved arrow when only one of its shapes grows", () => {
    const board = buildStructuredWhiteboard({
      items: [
        { ref: "a", type: "rectangle", text: "Sign up", color: null, frameRef: null },
        { ref: "b", type: "rectangle", text: "Verify", color: null, frameRef: null },
      ],
      connections: [{ fromRef: "a", toRef: "b", label: null, color: null }],
    }, seq("a")).data;
    const arrow = live(board).find((el) => el.type === "arrow")!;
    const [p0, p1] = arrow.points as [number, number][];
    arrow.points = [p0, [p1[0] / 2, -80], p1];
    const absolute = (el: WhiteboardElement) => (el.points as [number, number][]).map(([x, y]) => [Number(el.x) + x, Number(el.y) + y]);
    const signUp = shapeWithLabel(board, "Sign up");
    const colored = applyWhiteboardEdits(board, [{ op: "update_element", elementId: signUp.id, color: "blue" }], seq("c")).data;
    expect(byId(colored, arrow.id).points).toEqual(arrow.points);
    const grown = applyWhiteboardEdits(board, [{ op: "update_element", elementId: signUp.id, text: "Sign up with email or Google account" }], seq("d")).data;
    const before = absolute(arrow);
    const after = absolute(byId(grown, arrow.id));
    expect(after).toHaveLength(3);
    // 曲がり目と、動いていない側の端はそのまま。
    expect(after[1]).toEqual(before[1]);
    expect(after[2]).toEqual(before[2]);
  });

  it("keeps an elbow arrow square when the shape at one end moves", () => {
    const board = buildStructuredWhiteboard({
      items: [
        { ref: "a", type: "rectangle", text: "Start", color: null, frameRef: null },
        { ref: "b", type: "rectangle", text: "End", color: null, frameRef: null },
      ],
      connections: [{ fromRef: "a", toRef: "b", label: null, color: null }],
    }, seq("a")).data;
    const arrow = live(board).find((el) => el.type === "arrow")!;
    const [, p1] = arrow.points as [number, number][];
    arrow.elbowed = true;
    arrow.points = [[0, 0], [p1[0] / 2, 0], [p1[0] / 2, p1[1]], p1];
    const end = shapeWithLabel(board, "End");
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: end.id, text: "End of the whole process for everyone involved" }], seq("b")).data;
    const after = byId(out, arrow.id);
    const points = after.points as [number, number][];
    expect(points).toHaveLength(4);
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1];
      const [bx, by] = points[i];
      expect(Math.abs(ax - bx) < 0.5 || Math.abs(ay - by) < 0.5, `segment ${i} is straight`).toBe(true);
    }
    expect([after.x, after.y]).toEqual([arrow.x, arrow.y]);
  });

  it("bends a two-point elbow arrow instead of leaving it diagonal when one end moves", () => {
    const board = buildStructuredWhiteboard({
      items: [
        { ref: "a", type: "rectangle", text: "Start", color: null, frameRef: null },
        { ref: "b", type: "rectangle", text: "End", color: null, frameRef: null },
      ],
      connections: [{ fromRef: "a", toRef: "b", label: null, color: null }],
    }, seq("a")).data;
    const arrow = live(board).find((el) => el.type === "arrow")!;
    arrow.elbowed = true;
    expect(arrow.points).toHaveLength(2);
    const start = shapeWithLabel(board, "Start");
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: start.id, text: "Start the whole process with every single stakeholder in the room today" }], seq("b")).data;
    const points = byId(out, arrow.id).points as [number, number][];
    expect(points.length).toBeGreaterThan(2);
    for (let i = 1; i < points.length; i++) {
      const [ax, ay] = points[i - 1];
      const [bx, by] = points[i];
      expect(Math.abs(ax - bx) < 0.5 || Math.abs(ay - by) < 0.5, `segment ${i} is straight`).toBe(true);
    }
  });

  it("keeps an arrow's label centred when the label is added or resized in the same call as the arrow moves", () => {
    const pair = buildStructuredWhiteboard({
      items: [
        { ref: "a", type: "rectangle", text: "Start", color: null, frameRef: null },
        { ref: "b", type: "rectangle", text: "End", color: null, frameRef: null },
      ],
    }, seq("p")).data;
    const start = shapeWithLabel(pair, "Start");
    const end = shapeWithLabel(pair, "End");
    const expectCentred = (data: StoredWhiteboard) => {
      const arrow = live(data).find((el) => el.type === "arrow")!;
      const label = live(data).find((el) => el.containerId === arrow.id)!;
      const points = (arrow.points as [number, number][]).map(([px, py]) => [Number(arrow.x) + px, Number(arrow.y) + py]);
      const xs = points.map((p) => p[0]);
      const ys = points.map((p) => p[1]);
      expect(Number(label.x) + Number(label.width) / 2).toBeCloseTo((Math.min(...xs) + Math.max(...xs)) / 2, -0.5);
      expect(Number(label.y) + Number(label.height) / 2).toBeCloseTo((Math.min(...ys) + Math.max(...ys)) / 2, -0.5);
    };
    // 付けたあとで端の図形が大きくなっても、文字は矢印について行く。
    expectCentred(applyWhiteboardEdits(pair, [
      { op: "connect", ref: "arr", fromId: start.id, toId: end.id },
      { op: "update_element", elementId: "arr", text: "go" },
      { op: "update_element", elementId: start.id, text: "Start the whole process with every single stakeholder in the room today" },
    ], seq("n")).data);
    // 長くした文字は、短かったときの位置へ戻らない。
    expectCentred(applyWhiteboardEdits(pair, [
      { op: "connect", ref: "arr", fromId: start.id, toId: end.id, text: "go" },
      { op: "update_element", elementId: "arr", text: "a much longer label for this arrow" },
    ], seq("m")).data);
  });

  it("keeps a framed shape inside its frame when its label grows", () => {
    const board = buildStructuredWhiteboard({
      frames: [{ ref: "f", name: "Pipeline", layout: "row" }],
      items: [
        { ref: "a", type: "rectangle", text: "Ingest", color: null, frameRef: "f" },
        { ref: "b", type: "rectangle", text: "Clean", color: null, frameRef: "f" },
        { ref: "c", type: "rectangle", text: "Train", color: null, frameRef: "f" },
      ],
      connections: [{ fromRef: "a", toRef: "b", label: null, color: null }, { fromRef: "b", toRef: "c", label: null, color: null }],
    }, seq("p")).data;
    const clean = shapeWithLabel(board, "Clean");
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: clean.id, text: "Clean, deduplicate and normalize all raw records" }], seq("u")).data;
    expectMembersInside(out);
    expect([byId(out, clean.id).x, byId(out, clean.id).y]).toEqual([clean.x, clean.y]);
  });

  it("sets the sticky note's base font size with an explicit size and grows the note to fit it", () => {
    const board = buildStructuredWhiteboard({ items: [{ ref: "s", type: "stickynote", text: "Ship the new onboarding flow this week", color: null, frameRef: null }] }, seq("a")).data;
    const sticky = live(board).find((el) => el.type === "stickynote")!;
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: sticky.id, fontSize: "xl" }], seq("b")).data;
    const note = byId(out, sticky.id);
    const label = live(out).find((el) => el.containerId === sticky.id)!;
    expect(label.fontSize).toBe(36);
    expect(label.baseFontSize).toBe(36);
    expect(note.width).toBe(sticky.width);
    expect([note.x, note.y]).toEqual([sticky.x, sticky.y]);
    expect(Number(note.height)).toBeGreaterThan(Number(sticky.height));
    expect(Number(note.baseHeight)).toBe(Number(note.height));
    // Excalidraw が付箋を並べ直しても、大きさは戻らない。
    ensureTextMetrics();
    const relaid = withServerDom(() => getStickyNoteLayout(note as never, label as never));
    expect(relaid.text?.fontSize).toBe(36);
    expect(relaid.container.height).toBe(note.height);
  });
});

describe("AI whiteboard layout: locked arrows", () => {
  // 「Sign up」→「Verify」の矢印（文字「next」付き）と、つながっていない「Top」。
  const pair = () => buildStructuredWhiteboard({
    items: [
      { ref: "a", type: "rectangle", text: "Sign up", color: null, frameRef: null },
      { ref: "b", type: "rectangle", text: "Verify", color: null, frameRef: null },
      { ref: "c", type: "rectangle", text: "Top", color: null, frameRef: null },
    ],
    connections: [{ fromRef: "a", toRef: "b", label: "next", color: null }],
  }, seq("l")).data;
  const arrowOf = (data: StoredWhiteboard) => live(data).find((el) => el.type === "arrow")!;
  const arrowLabelOf = (data: StoredWhiteboard) => live(data).find((el) => el.containerId === arrowOf(data).id)!;
  const geometry = (el: WhiteboardElement) => JSON.stringify([el.x, el.y, el.width, el.height, el.points ?? null]);

  it("rejects moving or resizing a shape when that would move a locked arrow, naming the arrow only by ID", () => {
    for (const lock of ["arrow", "label"] as const) {
      const board = pair();
      (lock === "arrow" ? arrowOf(board) : arrowLabelOf(board)).locked = true;
      const a = shapeWithLabel(board, "Sign up");
      const b = shapeWithLabel(board, "Verify");
      for (const ops of [
        [{ op: "arrange", elementIds: [a.id, b.id], layout: "column" }],
        [{ op: "update_element", elementId: a.id, text: "Sign up with email, Google, Apple or a one-time code sent to the phone" }],
        [{ op: "arrange", elementIds: [a.id], layout: "row", text: "Flow" }],
      ]) {
        let message = "";
        try {
          applyWhiteboardEdits(board, ops, seq("m"));
        } catch (error) {
          expect(error).toBeInstanceOf(WhiteboardEditError);
          message = (error as Error).message;
        }
        expect(message, `${lock}: ${JSON.stringify(ops)}`).toContain(JSON.stringify(arrowOf(board).id));
        expect(message).toMatch(/locked/);
        for (const text of ["Sign up", "Verify", "next"]) expect(message).not.toContain(text);
      }
      // 何も動かない変更はそのまま通り、矢印は元のまま。
      const colored = applyWhiteboardEdits(board, [{ op: "update_element", elementId: a.id, color: "blue" }], seq("n")).data;
      expect(geometry(arrowOf(colored))).toBe(geometry(arrowOf(board)));
      expect(geometry(arrowLabelOf(colored))).toBe(geometry(arrowLabelOf(board)));
    }
  });

  it("does not push a shape held by a locked arrow out of the way of a growing label", () => {
    const board = pair();
    arrowOf(board).locked = true;
    const a = shapeWithLabel(board, "Sign up");
    const top = shapeWithLabel(board, "Top");
    // 「Top」を「Sign up」の真上に置く（名前を長くすると下へ伸びて「Sign up」に重なる）。
    const dx = Number(a.x) - Number(top.x);
    const dy = Number(a.y) - 30 - Number(top.height) - Number(top.y);
    for (const el of live(board)) {
      if (el.id !== top.id && el.containerId !== top.id) continue;
      el.x = Number(el.x) + dx;
      el.y = Number(el.y) + dy;
    }
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: top.id, text: "Top of the funnel: every visitor who lands on the pricing page from an ad" }], seq("p")).data;
    expect(elementBounds(byId(out, a.id))).toEqual(elementBounds(a));
    expect(geometry(arrowOf(out))).toBe(geometry(arrowOf(board)));
    expect(geometry(arrowLabelOf(out))).toBe(geometry(arrowLabelOf(board)));
  });

  it("never writes to locked arrows or locked labels on sub-0.5px shifts, non-zero points[0], rebind, or rehoming", () => {
    // 1. 0.5px 未満の移動（+0.4px）でも、鍵付き矢印（または鍵付きラベル）を黙って動かさずに断る。
    for (const lockTarget of ["arrow", "label"] as const) {
      const subPxBoard: StoredWhiteboard = {
        elements: [
          { id: "s1", type: "rectangle", x: 0, y: 0, width: 150, height: 34.2, boundElements: [{ id: "st1", type: "text" }, { id: "ar1", type: "arrow" }] },
          { id: "st1", type: "text", containerId: "s1", x: 10, y: 5, width: 130, height: 24, text: "Hi", originalText: "Hi", fontSize: 20 },
          { id: "s2", type: "rectangle", x: 250, y: 0, width: 150, height: 35, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", locked: lockTarget === "arrow", x: 154, y: 17.1, width: 92, height: 0.4, points: [[0, 0], [92, 0.4]], startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" }, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", containerId: "ar1", locked: lockTarget === "label", x: 190, y: 7, width: 20, height: 20, text: "k", originalText: "k", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      expect(() => applyWhiteboardEdits(subPxBoard, [{ op: "update_element", elementId: "s1", text: "Hello" }], seq("sub")), lockTarget)
        .toThrow(new RegExp(`"ar1".*locked`));
    }

    // 2. 端点が動かないとき（ds = [0, 0]）は、points[0] が非ゼロでも鍵付き矢印や鍵付きラベルに一切書き込まない。
    for (const lockTarget of ["arrow", "label"] as const) {
      const nonZeroBoard: StoredWhiteboard = {
        elements: [
          { id: "s1", type: "rectangle", x: 50, y: 0, width: 150, height: 60, boundElements: [{ id: "st1", type: "text" }, { id: "ar1", type: "arrow" }] },
          { id: "st1", type: "text", containerId: "s1", x: 60, y: 18, width: 130, height: 24, text: "Hi", originalText: "Hi", fontSize: 20 },
          { id: "ar1", type: "arrow", locked: lockTarget === "arrow", x: 100, y: -5, width: 100, height: 0, points: [[4, 0], [96, 0]], startBinding: { elementId: "s1", fixedPoint: [0.5, 0], mode: "inside" }, endBinding: null, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", containerId: "ar1", locked: lockTarget === "label", x: 140, y: -15, width: 20, height: 20, text: "k", originalText: "k", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      const beforeArrow = structuredClone(byId(nonZeroBoard, "ar1"));
      const beforeLabel = structuredClone(byId(nonZeroBoard, "al1"));
      const out = applyWhiteboardEdits(nonZeroBoard, [{ op: "update_element", elementId: "s1", text: "Line 1\nLine 2\nLine 3\nLine 4" }], seq("nz")).data;
      expect(byId(out, "ar1"), `${lockTarget}: arrow`).toEqual(beforeArrow);
      expect(byId(out, "al1"), `${lockTarget}: label`).toEqual(beforeLabel);
    }

    // 3. rebind 経路で計算結果が現在位置と一致しても、鍵付き矢印の startBinding / endBinding や座標を書き換えない（0.3px ずれる場合は拒否する）。
    {
      const customStart = { elementId: "s1", fixedPoint: [0.8, 0.5], mode: "inside" };
      const customEnd = { elementId: "s2", fixedPoint: [0.2, 0.5], mode: "inside" };
      // s1 は update_element で高さ 34 -> 35 に +1px 増え、computeArrowGeometry が (156, 17.5) -> (244, 17.5) を返す（EDGE_GAP = 6）。
      // ar1 はあらかじめ (156, 17.5) -> (244, 17.5) にあり、ds = [0, 0.51] で rebind=true になる。
      const rebindBoard: StoredWhiteboard = {
        elements: [
          { id: "s1", type: "rectangle", x: 0, y: 0, width: 150, height: 34, boundElements: [{ id: "st1", type: "text" }, { id: "ar1", type: "arrow" }] },
          { id: "st1", type: "text", containerId: "s1", x: 10, y: 5, width: 130, height: 24, text: "Hi", originalText: "Hi", fontSize: 20 },
          { id: "s2", type: "rectangle", x: 250, y: 0, width: 150, height: 35, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", locked: true, x: 156, y: 17.5, width: 88, height: 0, points: [[0, 0], [88, 0]], startBinding: customStart, endBinding: customEnd },
        ] as WhiteboardElement[],
      };
      const beforeArrow = structuredClone(byId(rebindBoard, "ar1"));
      const out = applyWhiteboardEdits(rebindBoard, [{ op: "update_element", elementId: "s1", text: "Hello" }], seq("rb")).data;
      expect(byId(out, "ar1")).toEqual(beforeArrow);

      // rebind の計算先が現在位置から 0.3px ずれる場合は、黙って上書きせずにエラーにする。
      const rebindDrift = structuredClone(rebindBoard);
      byId(rebindDrift, "ar1").y = 17.8;
      expect(() => applyWhiteboardEdits(rebindDrift, [{ op: "update_element", elementId: "s1", text: "Hello" }], seq("rb2")))
        .toThrow(new RegExp(`"ar1".*locked`));
    }

    // 4. rehomeConnectors でも鍵付き矢印・鍵付きラベルの frameId を書き換えない。
    for (const lockTarget of ["arrow", "label"] as const) {
      const rehomeBoard: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F", x: 0, y: 0, width: 400, height: 200 },
          { id: "e1", type: "rectangle", frameId: null, x: 40, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "e2", type: "rectangle", frameId: "f1", x: 240, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: null, locked: lockTarget === "arrow", x: 144, y: 90, width: 92, height: 0, points: [[0, 0], [92, 0]], startBinding: { elementId: "e1" }, endBinding: { elementId: "e2" }, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", frameId: null, containerId: "ar1", locked: lockTarget === "label", x: 180, y: 80, width: 20, height: 20, text: "k", originalText: "k", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      const beforeArrow = structuredClone(byId(rehomeBoard, "ar1"));
      const beforeLabel = structuredClone(byId(rehomeBoard, "al1"));
      const out = applyWhiteboardEdits(rehomeBoard, [{ op: "set_frame", elementIds: ["e1"], frameId: "f1" }], seq("rh")).data;
      expect(byId(out, "ar1"), `${lockTarget}: arrow`).toEqual(beforeArrow);
      expect(byId(out, "al1"), `${lockTarget}: label`).toEqual(beforeLabel);
    }
  });
});

describe("AI whiteboard layout: stored text", () => {
  it("stores labels without the line breaks it wraps them with", () => {
    const long = "Customer onboarding process with identity verification and welcome email";
    const built = buildStructuredWhiteboard({
      items: [
        { ref: "a", type: "rectangle", text: long, color: null, frameRef: null },
        { ref: "s", type: "stickynote", text: long, color: null, frameRef: null },
        { ref: "t", type: "text", text: `${long} and a few more words for the free text`, color: null, frameRef: null },
      ],
    }, seq("a")).data;
    const added = applyWhiteboardEdits(built, [
      { op: "add_element", elementType: "rectangle", text: "Quarterly planning review meeting with all department heads" },
      { op: "add_element", elementType: "text", text: "A free text note that is long enough to be wrapped by the measure function for sure" },
      { op: "update_element", elementId: "a_1", text: `${long} (v2)` },
    ], seq("b")).data;
    const texts = live(added).filter((el) => el.type === "text");
    expect(texts.length).toBe(5);
    for (const text of texts) {
      expect(String(text.originalText)).not.toContain("\n");
      // 表示用の文だけ折り返す。
      expect(String(text.text).replace(/\n/g, " ")).toBe(String(text.originalText));
    }
    const free = texts.filter((el) => !el.containerId);
    for (const text of free) {
      expect(text.autoResize).toBe(false);
      expect(text.width).toBe(FREE_TEXT_MAX_WIDTH);
      expect(String(text.text)).toContain("\n");
    }
  });

  it("rewraps fixed-width free text at its width when the text changes", () => {
    const base = applyWhiteboardEdits({ elements: [] }, [
      { op: "add_element", ref: "t", elementType: "text", text: "A free text note that is long enough to be wrapped by the measure function for sure" },
    ], seq("a")).data;
    const text = live(base).find((el) => el.type === "text")!;
    const out = applyWhiteboardEdits(base, [{ op: "update_element", elementId: text.id, text: "Short and long words mixed together so that the line wraps again at the same width" }], seq("b")).data;
    const after = byId(out, text.id);
    expect(after.width).toBe(text.width);
    expect(after.autoResize).toBe(false);
    expect(String(after.originalText)).not.toContain("\n");
  });
});

describe("AI whiteboard layout: rigid units", () => {
  it("moves grouped shapes together with their captions", () => {
    const base = applyWhiteboardEdits({ elements: [] }, [
      { op: "add_element", ref: "r1", elementType: "rectangle", text: "Alpha" },
      { op: "add_element", ref: "c1", elementType: "text", text: "owner: Ann", nearId: "r1", placement: "below" },
      { op: "add_element", ref: "r2", elementType: "rectangle", text: "Beta", nearId: "r1", placement: "right" },
      { op: "add_element", ref: "c2", elementType: "text", text: "owner: Bob", nearId: "r2", placement: "below" },
      { op: "add_element", ref: "r3", elementType: "rectangle", text: "Gamma", nearId: "r2", placement: "right" },
      { op: "add_element", ref: "c3", elementType: "text", text: "owner: Cy", nearId: "r3", placement: "below" },
      { op: "group_elements", elementIds: ["r1", "c1"] },
      { op: "group_elements", elementIds: ["r2", "c2"] },
      { op: "group_elements", elementIds: ["r3", "c3"] },
    ], seq("g")).data;
    const rects = live(base).filter((el) => el.type === "rectangle");
    const captionOf = (data: StoredWhiteboard, rect: WhiteboardElement) => live(data).find((el) => el.type === "text" && !el.containerId && (el.groupIds as string[])[0] === (rect.groupIds as string[])[0])!;
    const out = applyWhiteboardEdits(base, [{ op: "arrange", elementIds: rects.map((el) => el.id), layout: "column" }], seq("h")).data;
    for (const rect of rects) {
      const before = { dx: Number(captionOf(base, rect).x) - Number(rect.x), dy: Number(captionOf(base, rect).y) - Number(rect.y) };
      const moved = byId(out, rect.id);
      expect({ dx: Number(captionOf(out, moved).x) - Number(moved.x), dy: Number(captionOf(out, moved).y) - Number(moved.y) }).toEqual(before);
    }
    const groups = rects.map((rect) => unionOf(live(out).filter((el) => (el.groupIds as string[] | undefined)?.[0] === (rect.groupIds as string[])[0])));
    for (let i = 0; i < groups.length; i++) for (let j = i + 1; j < groups.length; j++) expect(overlap(groups[i], groups[j])).toBe(false);
  });

  it("keeps a pen drawing in one piece when its frame is arranged", () => {
    const built = buildStructuredWhiteboard({
      frames: [{ ref: "f", name: "Sketch", layout: "row" }],
      items: [
        { ref: "s1", type: "stickynote", text: "Note A", color: null, frameRef: "f" },
        { ref: "s2", type: "stickynote", text: "Note B", color: null, frameRef: "f" },
      ],
    }, seq("a")).data;
    const frame = frames(built)[0];
    frame.height = Number(frame.height) + 160;
    const strokes = Array.from({ length: 20 }, (_, i) => stroke(`stroke_${i}`, Number(frame.x) + 60 + (i % 5) * 12, Number(frame.y) + Number(frame.height) - 140 + Math.floor(i / 5) * 10, frame.id));
    const board = { ...built, elements: [...built.elements, ...strokes] };
    const before = unionOf(strokes);
    const offsets = strokes.map((s) => [Number(s.x) - before.x, Number(s.y) - before.y]);
    const out = applyWhiteboardEdits(board, [{ op: "arrange", elementIds: [frame.id], layout: "grid" }], seq("b"));
    const after = live(out.data).filter((el) => el.type === "freedraw");
    const box = unionOf(after);
    expect([box.width, box.height]).toEqual([before.width, before.height]);
    expect(after.map((s) => [Number(s.x) - box.x, Number(s.y) - box.y])).toEqual(offsets);
    expect(out.changes[0].after).toBe('Arrange 3 elements in grid inside frame "Sketch"');
    expectMembersInside(out.data);
  });

  it("moves every pen drawing on an image with the image, even drawings far apart", () => {
    // 枠 F の画像（PDF のページなど）の上と下に、離れた 2 つの書き込み。右に空の枠 G。
    const scene = () => {
      const els = [
        { id: "F", type: "frame", name: "Page", x: 0, y: 0, width: 700, height: 920 },
        { id: "img", type: "image", frameId: "F", x: 40, y: 60, width: 600, height: 800 },
        ...[0, 1, 2].map((i) => stroke(`top_${i}`, 100 + i * 20, 100 + i * 6, "F")),
        ...[0, 1, 2].map((i) => stroke(`bottom_${i}`, 300 + i * 20, 760 + i * 6, "F")),
        { id: "G", type: "frame", name: "Other", x: 900, y: 0, width: 400, height: 300 },
      ] as WhiteboardElement[];
      return { type: "excalidraw", version: 2, elements: els, appState: {}, files: {} } as StoredWhiteboard;
    };
    const board = scene();
    const index = buildUnitIndex(board.elements);
    const unit = index.unitOf("img")!;
    expect([...unit.ids].sort()).toEqual(["bottom_0", "bottom_1", "bottom_2", "img", "top_0", "top_1", "top_2"]);
    const locked = scene();
    locked.elements.find((el) => el.id === "img")!.locked = true;
    expect(buildUnitIndex(locked.elements).unitOf("bottom_0")!.locked).toBe(true);

    const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: ["img"], frameId: "G" }], seq("p")).data;
    const offset = (data: StoredWhiteboard, id: string) => [Number(byId(data, id).x) - Number(byId(data, "img").x), Number(byId(data, id).y) - Number(byId(data, "img").y)];
    for (const id of unit.ids) {
      expect(offset(out, id), id).toEqual(offset(board, id));
      expect(byId(out, id).frameId, id).toBe("G");
    }
    expectMembersInside(out);
  });

  it("keeps a pen stroke longer than the clustering grid in one drawing with the strokes at its far end", () => {
    // 20,000px の線（いちばん細かい升目よりずっと長い）と、その右端に重ねた短い線。
    const long = { ...stroke("long", 0, 0, null), width: 20_000, height: 8, points: [[0, 0], [20_000, 8]] } as WhiteboardElement;
    const elements = [long, stroke("tip", 19_990, 0, null), stroke("far", 30_000, 0, null)];
    const index = buildUnitIndex(elements);
    expect([...index.unitOf("tip")!.ids].sort()).toEqual(["long", "tip"]);
    expect([...index.unitOf("far")!.ids]).toEqual(["far"]);
  });

  // 縦横とも gap まで近ければつなぐ（inclusive はちょうど gap 離れたものも、gap が負ならその分だけ食い込んだものだけ）。
  const near = (gap: number, inclusive = false) => (p: Box, q: Box) => inclusive
    ? p.x <= q.x + q.width + gap && q.x <= p.x + p.width + gap && p.y <= q.y + q.height + gap && q.y <= p.y + p.height + gap
    : p.x < q.x + q.width + gap && q.x < p.x + p.width + gap && p.y < q.y + q.height + gap && q.y < p.y + p.height + gap;
  // clusterBoxes を、linked を呼んだ回数と一緒に返す。
  const clusterCounting = (boxes: readonly Box[], reach: number, linked: (p: Box, q: Box) => boolean) => {
    let calls = 0;
    const groups = clusterBoxes(boxes, (box) => box, reach, (p, q) => {
      calls++;
      return linked(p, q);
    });
    return { groups, calls };
  };

  it("clusters boxes exactly like comparing every pair", () => {
    // 決まった乱数（毎回同じ盤面）。
    let state = 12345;
    const random = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const pick = <V,>(list: readonly V[]) => list[Math.floor(random() * list.length)];
    const bruteForce = (boxes: readonly Box[], linked: (p: Box, q: Box) => boolean) => {
      const parent = boxes.map((_, i) => i);
      const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) if (linked(boxes[i], boxes[j])) parent[find(i)] = find(j);
      const groups = new Map<number, number[]>();
      boxes.forEach((_, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), i]));
      return [...groups.values()];
    };
    // 前の箱から、ちょうど d だけ右（または下）に離れた箱。
    const besides = (prev: Box, d: number, width: number, height: number): Box => random() < 0.5
      ? { x: prev.x + prev.width + d, y: prev.y, width, height }
      : { x: prev.x, y: prev.y + prev.height + d, width, height };
    const families: Record<string, (boxes: readonly Box[], round: number) => Box> = {
      // 小さな箱・ちょうど gap 離れた箱・格子より大きな箱・負の座標。
      mixed: (boxes, round) => {
        const spread = round % 3 === 0 ? 600 : round % 3 === 1 ? 6000 : 40_000;
        const kind = random();
        const x = Math.round((random() - 0.3) * spread);
        const y = Math.round((random() - 0.3) * spread);
        if (kind < 0.05) return { x, y, width: 17_000 + Math.round(random() * 9000), height: Math.round(random() * 40) };
        if (kind < 0.25 && boxes.length) return besides(pick(boxes), pick([24, 80, 0, -1]), 30, 8);
        return { x, y, width: Math.round(random() * 80), height: Math.round(random() * 80) };
      },
      // 長い線（横と縦）。前の線と平行に少しずらして並べたもの（つながるものもつながらないものも）と、交わるもの。
      thin: (boxes) => {
        if (boxes.length && random() < 0.6) {
          const prev = pick(boxes);
          const d = pick([24, 25, 80, 81, 0, 1, -1, 300]);
          return prev.width >= prev.height
            ? { x: prev.x + (random() - 0.5) * 2000, y: prev.y + prev.height + d, width: prev.width, height: prev.height }
            : { x: prev.x + prev.width + d, y: prev.y + (random() - 0.5) * 2000, width: prev.width, height: prev.height };
        }
        const long = 10_000 + random() * 1_000_000;
        const across = random() * 3;
        const x = (random() - 0.5) * 2_000_000;
        const y = (random() - 0.5) * 2_000_000;
        return random() < 0.5 ? { x, y, width: long, height: across } : { x, y, width: across, height: long };
      },
      // 大きな箱ばかり（重なるもの・ちょうど gap 離れたものも）。
      large: (boxes) => {
        const size = () => 15_000 + random() * 60_000;
        if (boxes.length && random() < 0.3) return besides(pick(boxes), pick([24, 80, 0, -1]), size(), size());
        return { x: (random() - 0.5) * 600_000, y: (random() - 0.5) * 600_000, width: size(), height: size() };
      },
      // 整数を正しく数えられない（2^53 を超える）遠さの座標、足すと無限大になる箱、無限大や数でない箱。
      huge: () => {
        const base = pick([3e18, -(2 ** 61 + 1024), 2 ** 61, 2 ** 53 - 1, -(2 ** 53), 1e300, -1e300, Number.MAX_VALUE / 2, Number.MAX_VALUE]);
        const kind = random();
        if (kind < 0.04) return { x: base, y: 0, width: Infinity, height: 10 };
        if (kind < 0.08) return { x: Number.NaN, y: 0, width: 10, height: 10 };
        const size = pick([0, 8, 300, 1024, Math.abs(base) / 1e3, Math.abs(base)]);
        return { x: base + pick([0, 30, 512, 1024, -512, 4096]), y: pick([0, 40, base]), width: size, height: pick([0, 8, size]) };
      },
      // 半端な座標と大きさ（升目の境 256 の前後）、幅や高さが負の箱。
      fractional: (boxes) => {
        if (boxes.length && random() < 0.2) return besides(pick(boxes), pick([24, 80, 0, -1, 0.5]), 0.5, 1.25);
        const at = () => pick([255.5, 256, 255.75, 511.5, -0.5, -256.5, 0]) + Math.round((random() - 0.5) * 3000) / pick([1, 2, 4, 10]);
        const size = () => (random() < 0.15 ? -1 : 1) * Math.round(random() * 600) / pick([1, 2, 4]);
        return { x: at(), y: at(), width: size(), height: size() };
      },
    };
    // reach と、それより離れた箱は決してつながない linked の組。
    const rules: [number, (p: Box, q: Box) => boolean][] = [
      [24, near(24)], [24, near(24, true)], [24, near(-1)], [80, near(80, true)], [0, near(0)], [0, near(0, true)], [-1, near(-1)], [-1, near(-1, true)],
    ];
    for (const [family, make] of Object.entries(families)) {
      let merged = 0;
      for (let round = 0; round < 24; round++) {
        const boxes: Box[] = [];
        for (let i = 0; i < 120; i++) boxes.push(make(boxes, round));
        for (const [reach, linked] of rules) {
          const expected = bruteForce(boxes, linked);
          expect(clusterBoxes(boxes, (box) => box, reach, linked), `${family} round ${round} reach ${reach}`).toEqual(expected);
          merged += boxes.length - expected.length;
        }
      }
      // どの盤面でも、つながる箱とつながらない箱の両方を試している。
      expect(merged, family).toBeGreaterThan(0);
    }
  });

  it("clusters boxes past the safe-integer range without looping forever", () => {
    // 2^53 を超えると升目の番号に 1 を足しても変わらず、以前は抜けられなかった（3e18 の手書き 1 本で止まった）。
    const boxes: Box[] = [
      { x: 3e18, y: 0, width: 20, height: 8 },
      { x: 3e18 + 30, y: 4, width: 20, height: 8 },
      { x: 2 ** 61, y: 0, width: 20, height: 8 },
      { x: -(2 ** 61 + 1024), y: 0, width: 20, height: 8 },
      { x: 0, y: 0, width: 20, height: 8 },
    ];
    // この遠さでは 3e18 + 30 も 3e18 になり、ちょうど触れる箱になる（ちょうど gap 離れたものも含む近さでつながる）。
    expect(clusterBoxes(boxes, (box) => box, 24, near(24, true))).toEqual([[0, 1], [2], [3], [4]]);
    const index = buildUnitIndex([stroke("far", 3e18, 0, null), stroke("home", 0, 0, null)]);
    expect([...index.unitOf("far")!.ids]).toEqual(["far"]);
    expect([...index.unitOf("home")!.ids]).toEqual(["home"]);
  });

  it("finds overlaps when reach is negative or a box has a negative size", () => {
    // 以前は負の reach で箱を縮めて升目を選び、升目の境（256）をまたぐ 1px の箱、幅が負の箱がどの升目にも入らなかった。
    expect(clusterBoxes([{ x: 0, y: 0, width: 500, height: 10 }, { x: 255.5, y: 0, width: 1, height: 10 }], (box) => box, -1, near(-1))).toEqual([[0, 1]]);
    expect(clusterBoxes([{ x: 0, y: 0, width: 500, height: 10 }, { x: 300, y: 0, width: -100, height: 10 }], (box) => box, 0, near(0, true))).toEqual([[0, 1]]);
  });

  it("keeps the clustering grid small for many big boxes far apart", () => {
    // 以前は大きな箱を細かい升目すべて（1 つで 62×62 升）に入れ、1,000 個で数秒かかった。今は数ミリ秒（余裕を見た上限）。
    const boxes = Array.from({ length: 1000 }, (_, i) => ({ x: i * 20_000, y: 0, width: 15_800, height: 15_800 }));
    const started = performance.now();
    const { groups } = clusterCounting(boxes, 24, near(24));
    expect(performance.now() - started).toBeLessThan(500);
    expect(groups).toHaveLength(1000);
  });

  it("compares long strokes in parallel or crossing about linearly", () => {
    // 以前は大きな箱をほかのすべてと比べ、線の数の 2 乗だけ比べた。
    const n = 3000;
    // 横に長い線を 100px おき、1,000,000px の線を 25px おき（縦にも横にも）。どれもつながらない。
    const stacked = Array.from({ length: n }, (_, i) => ({ x: 0, y: i * 100, width: 17_000, height: 1 }));
    const rows = Array.from({ length: n }, (_, i) => ({ x: 0, y: i * 25, width: 1_000_000, height: 1 }));
    const columns = rows.map((row) => ({ x: row.y, y: row.x, width: row.height, height: row.width }));
    for (const boxes of [stacked, rows, columns]) {
      const { groups, calls } = clusterCounting(boxes, 24, near(24));
      expect(groups).toHaveLength(n);
      expect(calls).toBeLessThan(n * 10);
    }
    // 交わる線は 1 つにまとまる。
    const mesh = clusterCounting([...rows.slice(0, n / 2), ...columns.slice(0, n / 2)], 24, near(24));
    expect(mesh.groups).toHaveLength(1);
    expect(mesh.calls).toBeLessThan(n * 10);
  });

  it("compares a dense pen drawing about linearly", () => {
    // 2 万本が 1 か所に重なった手書き（readWhiteboard と同じ箱と近さ：80px 以内、ちょうど 80 も含む）。
    const n = 20_000;
    const boxes = Array.from({ length: n }, (_, i) => elementBounds({
      id: `s${i}`, type: "freedraw", x: (i * 7) % 400, y: (i * 13) % 400, width: 30, height: 30, points: [[0, 0], [30, 30]],
    } as WhiteboardElement));
    const { groups, calls } = clusterCounting(boxes, 80, near(80, true));
    expect(groups).toEqual([boxes.map((_, i) => i)]);
    expect(calls).toBeLessThan(n * 5);
  });

  it("avoids quadratic work on wide-plus-small, multi-scale huge-coordinate, and non-crossing H+V shapes", () => {
    // 時間ではなく仕事量（linked 呼び出し回数と内部探索回数）を縮小サイズ n と倍の 2n で測り、2 次増加しないことを確かめる。
    const clusterChecks = () => {
      const fn = (aiLayoutModule as { __clusterChecksForTest?: () => number }).__clusterChecksForTest;
      return typeof fn === "function" ? fn() : null;
    };

    // 1. ログ F4 の形：小箱 n 個 + 離れた横長の箱 n 個（reach 80 / 24 の両方）。2 次なら 2n で 4 倍かつ数十万回になる。
    for (const [reach, inclusive, step, wideY] of [[80, true, 82, 170], [24, false, 26, 200]] as const) {
      const run = (n: number) => {
        const boxes: Box[] = [
          ...Array.from({ length: n }, (_, i) => ({ x: i * step, y: 0, width: 1, height: 1 })),
          ...Array.from({ length: n }, () => ({ x: 0, y: wideY, width: n * step + 200, height: 1 })),
        ];
        const res = clusterCounting(boxes, reach, near(reach, inclusive));
        return { ...res, checks: clusterChecks() };
      };
      const small = run(400);
      const large = run(800);
      expect(small.groups, `F4 reach=${reach} n=400`).toHaveLength(401);
      expect(large.groups, `F4 reach=${reach} n=800`).toHaveLength(801);
      expect(small.calls, `F4 reach=${reach} n=400 calls`).toBeLessThan(400 * 4);
      expect(large.calls, `F4 reach=${reach} n=800 calls`).toBeLessThan(800 * 4);
      expect(large.calls / Math.max(1, small.calls), `F4 reach=${reach} ratio`).toBeLessThan(2.5);
      if (small.checks !== null && large.checks !== null) {
        expect(large.checks, `F4 reach=${reach} checks`).toBeLessThan(800 * 80);
        expect(large.checks / Math.max(1, small.checks), `F4 reach=${reach} checks ratio`).toBeLessThan(2.6);
      }
    }

    // 2. ログ F3 の多段スケール（通常 n 個 + 幅 256 * 4^k の横長 240 個）：旧格子では copies 展開と走査で O(n * levels) になった。
    for (const [reach, inclusive] of [[80, true], [24, false]] as const) {
      const run = (n: number) => {
        const boxes: Box[] = [
          ...Array.from({ length: n }, (_, i) => ({ x: i * 100, y: 0, width: 1, height: 1 })),
          ...Array.from({ length: 240 }, (_, k) => ({ x: 0, y: 170, width: 256 * 4 ** k, height: 1 })),
        ];
        const res = clusterCounting(boxes, reach, near(reach, inclusive));
        return { ...res, checks: clusterChecks() };
      };
      const small = run(400);
      const large = run(800);
      expect(small.groups, `F3-wide reach=${reach} n=400`).toHaveLength(401);
      expect(large.groups, `F3-wide reach=${reach} n=800`).toHaveLength(801);
      expect(small.calls, `F3-wide reach=${reach} n=400 calls`).toBeLessThan((400 + 240) * 4);
      expect(large.calls, `F3-wide reach=${reach} n=800 calls`).toBeLessThan((800 + 240) * 4);
      if (small.checks !== null && large.checks !== null) {
        expect(large.checks, `F3-wide reach=${reach} checks`).toBeLessThan((800 + 240) * 60);
      }
    }

    // 3. ログ F3 の巨大座標（通常 n 個 + 2^61 * 4^k を 480 個）と、交わらない横長 + 縦長（n + n 個）。
    {
      const runHuge = (n: number) => {
        const boxes: Box[] = [
          ...Array.from({ length: n }, (_, i) => ({ x: i * 100, y: 0, width: 1, height: 1 })),
          ...Array.from({ length: 480 }, (_, k) => ({ x: 2 ** 61 * 4 ** k, y: 0, width: 1, height: 1 })),
        ];
        const res = clusterCounting(boxes, 80, near(80, true));
        return { ...res, checks: clusterChecks() };
      };
      const s = runHuge(400);
      const l = runHuge(800);
      expect(s.groups).toHaveLength(880);
      expect(l.groups).toHaveLength(1280);
      expect(s.calls).toBe(0);
      expect(l.calls).toBe(0);
      if (l.checks !== null) expect(l.checks).toBe(0);

      const nonCross = (n: number) => {
        const boxes: Box[] = [
          ...Array.from({ length: n }, (_, i) => ({ x: 0, y: i * 100, width: 1_000_000, height: 1 })),
          ...Array.from({ length: n }, (_, i) => ({ x: i * 100, y: n * 100 + 1000, width: 1, height: 1_000_000 })),
        ];
        const res = clusterCounting(boxes, 24, near(24));
        return { ...res, checks: clusterChecks() };
      };
      const nc = nonCross(800);
      expect(nc.groups).toHaveLength(1600);
      expect(nc.calls).toBe(0);
      if (nc.checks !== null) expect(nc.checks).toBe(0);
    }
  });

  it("clusters the full-size F3, F4, boundary-gap, and overlapping-image board inputs accurately", () => {
    // 1. ログ F3 フルサイズ（18,000 通常 + 480 巨大座標）。
    const f3Els = [
      ...Array.from({ length: 18_000 }, (_, i) => ({
        id: `s${i}`, type: "freedraw", x: i * 100, y: 0, width: 1, height: 1, points: [[0, 0], [1, 1]], frameId: null,
      }) as WhiteboardElement),
      ...Array.from({ length: 480 }, (_, k) => ({
        id: `h${k}`, type: "freedraw", x: 2 ** 61 * 4 ** k, y: 0, width: 1, height: 1, points: [[0, 0], [1, 1]], frameId: null,
      }) as WhiteboardElement),
    ];
    expect(clusterBoxes(f3Els, elementBounds, 80, (a, b) => near(80, true)(elementBounds(a), elementBounds(b)))).toHaveLength(18_480);
    expect(buildUnitIndex(f3Els).units.size).toBe(18_480);

    // 2. ログ F4 フルサイズ（9,000 小 + 9,000 横長、reach 80 / 24 と buildUnitIndex）。
    const f4Boxes80: Box[] = [
      ...Array.from({ length: 9_000 }, (_, i) => ({ x: i * 82, y: 0, width: 1, height: 1 })),
      ...Array.from({ length: 9_000 }, () => ({ x: 0, y: 170, width: 740_000, height: 1 })),
    ];
    expect(clusterBoxes(f4Boxes80, (b) => b, 80, near(80, true))).toHaveLength(9_001);

    const f4Els24 = [
      ...Array.from({ length: 9_000 }, (_, i) => ({
        id: `s${i}`, type: "freedraw", x: i * 26, y: 0, width: 1, height: 1, points: [[0, 0], [1, 1]], frameId: null,
      }) as WhiteboardElement),
      ...Array.from({ length: 9_000 }, (_, i) => ({
        id: `w${i}`, type: "freedraw", x: 0, y: 200, width: 240_000, height: 1, points: [[0, 0], [240_000, 1]], frameId: null,
      }) as WhiteboardElement),
    ];
    expect(buildUnitIndex(f4Els24).units.size).toBe(9_001);

    // 3. ちょうど SKETCH_GAP（24px）離れた境界（厳密不等号でつながらない）と、重なる画像多数 + 離れた手書き。
    const boundaryEls = [
      ...Array.from({ length: 4_000 }, (_, i) => ({
        id: `b${i}`, type: "freedraw", x: i * 26, y: 0, width: 1, height: 1, points: [[0, 0], [1, 1]], frameId: null,
      }) as WhiteboardElement),
      ...Array.from({ length: 4_000 }, (_, i) => ({
        id: `bw${i}`, type: "freedraw", x: 0, y: 25, width: 120_000, height: 1, points: [[0, 0], [120_000, 1]], frameId: null,
      }) as WhiteboardElement),
    ];
    expect(buildUnitIndex(boundaryEls).units.size).toBe(4_001);

    const manyImages = [
      ...Array.from({ length: 5_000 }, (_, i) => ({
        id: `img${i}`, type: "image", x: 0, y: 0, width: 100, height: 100, frameId: null,
      }) as WhiteboardElement),
      { id: "far_s", type: "freedraw", x: 1000, y: 1000, width: 10, height: 10, points: [[0, 0], [10, 10]], frameId: null } as WhiteboardElement,
    ];
    expect(buildUnitIndex(manyImages).units.size).toBe(5_001);
  });

  it("clusters strokes and images exactly like comparing every pair, including sub-pixel, negative, huge, and equal coordinates", () => {
    let state = 54321;
    const random = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const pick = <V,>(list: readonly V[]) => list[Math.floor(random() * list.length)];
    let totalMerges = 0;

    for (let round = 0; round < 300; round++) {
      const mode = round % 6;
      const nStrokes = 1 + Math.floor(random() * 20);
      const nImages = 1 + Math.floor(random() * 20);
      const mkBox = (): Box => {
        if (mode === 0) {
          // 0..1 px の極小幅・極小高さと通常の箱の混在（x1 <= x0 / y1 <= y0 の反転区間を含む）。
          return {
            x: Math.round(random() * 40) / 4,
            y: Math.round(random() * 40) / 4,
            width: random() < 0.6 ? random() * 1.2 : random() * 20,
            height: random() < 0.6 ? random() * 1.2 : random() * 20,
          };
        }
        if (mode === 1) {
          // ちょうど 1px だけ重なる境界（intersects が false になる臨界値）と 1px 超の重なり。
          return {
            x: pick([0, 1, 9, 9.5, 10, 10.5, 11, 20]),
            y: pick([0, 1, 9, 9.5, 10, 10.5, 11, 20]),
            width: pick([0, 0.25, 0.5, 0.99, 1, 1.01, 10, 20]),
            height: pick([0, 0.25, 0.5, 0.99, 1, 1.01, 10, 20]),
          };
        }
        if (mode === 2) {
          // 巨大座標（1e16・2^53・2^61）。
          const base = pick([1e16, -1e16, 2 ** 53, -(2 ** 53), 2 ** 61, 0]);
          return {
            x: base + pick([0, 0.5, 1, 2, 10, 100]),
            y: pick([0, 1, 2, base]),
            width: pick([0, 0.5, 1, 2, 10, 100]),
            height: pick([0, 0.5, 1, 2, 10, 100]),
          };
        }
        if (mode === 3) {
          // 負の幅・高さや NaN・Infinity の混在。
          if (random() < 0.15) return { x: random() * 30, y: random() * 30, width: -random() * 10, height: random() * 10 };
          if (random() < 0.05) return { x: Number.NaN, y: 0, width: 10, height: 10 };
          if (random() < 0.05) return { x: 0, y: 0, width: Infinity, height: 10 };
          return { x: random() * 50, y: random() * 50, width: random() * 15, height: random() * 15 };
        }
        if (mode === 4) {
          // 同一座標に重なる極小〜通常の箱。
          return {
            x: pick([0, 5, 10]),
            y: pick([0, 5, 10]),
            width: pick([0, 0.1, 0.5, 1, 5, 10]),
            height: pick([0, 0.1, 0.5, 1, 5, 10]),
          };
        }
        return {
          x: (random() - 0.5) * 100,
          y: (random() - 0.5) * 100,
          width: random() < 0.3 ? random() * 1.5 : random() < 0.6 ? random() * 200 : random() * 10,
          height: random() < 0.3 ? random() * 1.5 : random() < 0.6 ? random() * 200 : random() * 10,
        };
      };
      const els: WhiteboardElement[] = [
        ...Array.from({ length: nStrokes }, (_, i) => ({ id: `s${i}`, type: "freedraw", ...mkBox(), frameId: null }) as WhiteboardElement),
        ...Array.from({ length: nImages }, (_, i) => ({ id: `im${i}`, type: "image", ...mkBox(), frameId: null }) as WhiteboardElement),
      ];
      const idx = buildUnitIndex(els);
      const actual = [...idx.units.values()].map((u) => [...u.ids].sort()).sort((a, b) => a[0].localeCompare(b[0]));

      const boxes = els.map(elementBounds);
      const parent = els.map((_, i) => i);
      const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      for (let i = 0; i < els.length; i++) {
        for (let j = i + 1; j < els.length; j++) {
          const si = els[i].type !== "image";
          const sj = els[j].type !== "image";
          if (si && sj ? boxesOverlap(boxes[i], boxes[j], 24) : si !== sj && intersects(boxes[i], boxes[j])) {
            parent[find(i)] = find(j);
          }
        }
      }
      const groups = new Map<number, string[]>();
      for (let i = 0; i < els.length; i++) groups.set(find(i), [...(groups.get(find(i)) ?? []), els[i].id]);
      const expected = [...groups.values()].map((g) => g.sort()).sort((a, b) => a[0].localeCompare(b[0]));
      totalMerges += els.length - expected.length;
      expect(actual, `round ${round} mode ${mode}`).toEqual(expected);
    }
    expect(totalMerges).toBeGreaterThan(500);
  });

  it("avoids quadratic work on 1px-overlapping and sub-pixel stroke-image boards and stays accurate at full size", () => {
    const clusterChecks = () => {
      const fn = (aiLayoutModule as { __clusterChecksForTest?: () => number }).__clusterChecksForTest;
      return typeof fn === "function" ? fn() : null;
    };

    const makeInput1 = (n: number): WhiteboardElement[] => [
      ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "freedraw", x: 0, y: i * 30, width: 10, height: 1, points: [[0, 0], [10, 1]], frameId: null }) as WhiteboardElement),
      ...Array.from({ length: n }, (_, i) => ({ id: `im${i}`, type: "image", x: 9, y: 0, width: 100, height: n * 30, frameId: null }) as WhiteboardElement),
    ];
    const makeInput2 = (n: number): WhiteboardElement[] => [
      ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "freedraw", x: 0, y: i * 30, width: 1, height: 1, points: [[0, 0], [1, 1]], frameId: null }) as WhiteboardElement),
      ...Array.from({ length: n }, (_, i) => ({ id: `im${i}`, type: "image", x: 0, y: 0, width: 100, height: n * 30, frameId: null }) as WhiteboardElement),
    ];
    const makeInput3 = (n: number): WhiteboardElement[] => [
      ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "freedraw", x: i * 40, y: 0, width: 10, height: 10, points: [[0, 0], [10, 10]], frameId: null }) as WhiteboardElement),
      ...Array.from({ length: n }, (_, i) => ({ id: `im${i}`, type: "image", x: 0, y: 9, width: n * 40, height: 100, frameId: null }) as WhiteboardElement),
    ];
    const makeInput4 = (n: number): WhiteboardElement[] => [
      ...Array.from({ length: n }, (_, i) => ({ id: `im${i}`, type: "image", x: 0, y: i * 30, width: 10, height: 10, frameId: null }) as WhiteboardElement),
      ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "freedraw", x: 9, y: 0, width: 10, height: n * 30, points: [[0, 0], [10, n * 30]], frameId: null }) as WhiteboardElement),
    ];
    // 極小幅（0 / 0.5px）の画像が 1px 未満だけ重なる意地悪な盤面（分割統治が 2 次にならないことも確認）。
    // 手書き間隔は SKETCH_GAP（24px）超の 40px にして手書き同士の結合を避け、手書き-画像パスの仕事量だけを見る。
    const makeSubPixel = (n: number): WhiteboardElement[] => [
      ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "freedraw", x: 0, y: i * 40, width: 10.5, height: 10, frameId: null }) as WhiteboardElement),
      ...Array.from({ length: n }, (_, i) => ({ id: `im${i}`, type: "image", x: 10 + (i % 5) * 0.01, y: 0, width: 0, height: n * 40, frameId: null }) as WhiteboardElement),
    ];

    // 縮小サイズ n=400 と倍の 2n=800 で仕事量（壁時計ではない）を確認：2 次なら 4 倍かつ数十万〜百万回になる。
    for (const [label, make, expectedUnits] of [
      ["input1", makeInput1, (n: number) => 2 * n],
      ["input2", makeInput2, (n: number) => 2 * n],
      ["input3", makeInput3, (n: number) => 2 * n],
      ["subPixel", makeSubPixel, (n: number) => 2 * n],
    ] as const) {
      const smallIdx = buildUnitIndex(make(400));
      const smallChecks = clusterChecks();
      const largeIdx = buildUnitIndex(make(800));
      const largeChecks = clusterChecks();
      expect(smallIdx.units.size, `${label} n=400`).toBe(expectedUnits(400));
      expect(largeIdx.units.size, `${label} n=800`).toBe(expectedUnits(800));
      if (smallChecks !== null && largeChecks !== null) {
        expect(smallChecks, `${label} smallChecks`).toBe(0);
        expect(largeChecks, `${label} largeChecks`).toBe(0);
      }
    }
    // input4 は 9,000 本の縦長手書き同士が互いに重なるため手書き同士のパスで O(n log n) 回の探索が走るが、
    // 手書き-画像パスは 0 回で 2 次にならない。
    {
      const smallIdx = buildUnitIndex(makeInput4(400));
      const smallChecks = clusterChecks();
      const largeIdx = buildUnitIndex(makeInput4(800));
      const largeChecks = clusterChecks();
      expect(smallIdx.units.size).toBe(401);
      expect(largeIdx.units.size).toBe(801);
      if (smallChecks !== null && largeChecks !== null) {
        expect(largeChecks).toBeLessThan(800 * 40);
        expect(largeChecks / Math.max(1, smallChecks)).toBeLessThan(2.6);
      }
    }

    // 幅 0.5px の手書きがすべて違う X にあり、どの画像とも X が重なる盤面：分割統治が実際に木を作って引く。
    // 仕事量（分けた・並べた・木に入れた箱の延べ数）は n log n で、n を倍にしても 4 倍にならない。
    // apart は Y が離れていてどれもつながらない、joined は Y が重なって全部が 1 つになる。
    const clusterSteps = () => (aiLayoutModule as { __clusterStepsForTest?: () => number }).__clusterStepsForTest?.() ?? null;
    for (const [label, strokeY, expectedUnits] of [
      ["apart", 500, (n: number) => 2 * n],
      ["joined", 2, () => 1],
    ] as const) {
      const make = (n: number): WhiteboardElement[] => [
        ...Array.from({ length: n }, (_, i) => ({ id: `im${i}`, type: "image", x: 0, y: 0, width: 1e7, height: 10, frameId: null }) as WhiteboardElement),
        ...Array.from({ length: n }, (_, i) => ({ id: `s${i}`, type: "freedraw", x: 100 + i * 100, y: strokeY, width: 0.5, height: 10, frameId: null }) as WhiteboardElement),
      ];
      const smallIdx = buildUnitIndex(make(400));
      const smallSteps = clusterSteps();
      const largeIdx = buildUnitIndex(make(800));
      const largeSteps = clusterSteps();
      expect(smallIdx.units.size, `${label} n=400`).toBe(expectedUnits(400));
      expect(largeIdx.units.size, `${label} n=800`).toBe(expectedUnits(800));
      expect(smallSteps, `${label}: the divide-and-conquer path is counted`).not.toBeNull();
      if (label === "apart") expect(smallSteps!, `${label} smallSteps`).toBeGreaterThan(400 * 4);
      expect(largeSteps!, `${label} largeSteps`).toBeLessThan(800 * 60);
      expect(largeSteps! / Math.max(1, smallSteps!), `${label} growth`).toBeLessThan(2.6);
    }

    // ログの 4 入力をフルサイズ（各 18,000 要素）で正確にクラスタリングできること。
    expect(buildUnitIndex(makeInput1(9_000)).units.size).toBe(18_000);
    expect(buildUnitIndex(makeInput2(9_000)).units.size).toBe(18_000);
    expect(buildUnitIndex(makeInput3(9_000)).units.size).toBe(18_000);
    expect(buildUnitIndex(makeInput4(9_000)).units.size).toBe(9_001);
  });

  it("moves a frame with the labels of its members, and a stale label only with its own shape", () => {
    const scene = () => ({
      type: "excalidraw", version: 2, appState: {}, files: {},
      elements: [
        { id: "F", type: "frame", name: "F", x: 0, y: 0, width: 300, height: 200 },
        { id: "A", type: "rectangle", frameId: "F", x: 40, y: 60, width: 150, height: 64, boundElements: [{ id: "tA", type: "text" }] },
        // A の文字だけが枠の外の扱い（frameId が null）。
        { id: "tA", type: "text", frameId: null, containerId: "A", x: 50, y: 80, width: 130, height: 24, text: "a", originalText: "a" },
        { id: "G", type: "frame", name: "G", x: 0, y: 400, width: 300, height: 200 },
        { id: "C", type: "rectangle", frameId: "G", x: 40, y: 460, width: 150, height: 64 },
        // B は枠の外なのに、B の文字だけが F の中の扱い。
        { id: "B", type: "rectangle", frameId: null, x: 600, y: 0, width: 150, height: 64, boundElements: [{ id: "tB", type: "text" }] },
        { id: "tB", type: "text", frameId: "F", containerId: "B", x: 610, y: 20, width: 130, height: 24, text: "b", originalText: "b" },
      ] as WhiteboardElement[],
    } as StoredWhiteboard);
    const board = scene();
    const frameUnit = buildUnitIndex(board.elements).unitOf("F")!;
    expect(frameUnit.ids).toContain("tA");
    expect(frameUnit.ids).not.toContain("tB");

    const offset = (data: StoredWhiteboard, id: string, of: string) => [Number(byId(data, id).x) - Number(byId(data, of).x), Number(byId(data, id).y) - Number(byId(data, of).y)];
    const frames2 = applyWhiteboardEdits(board, [{ op: "arrange", elementIds: ["G", "F"], layout: "row" }], seq("q")).data;
    expect(offset(frames2, "tA", "A")).toEqual(offset(board, "tA", "A"));
    expect([byId(frames2, "F").width, byId(frames2, "F").height]).toEqual([300, 200]);

    const mixed = applyWhiteboardEdits(scene(), [{ op: "arrange", elementIds: ["B", "F"], layout: "column" }], seq("r")).data;
    expect(offset(mixed, "tB", "B")).toEqual(offset(board, "tB", "B"));
  });

  it("keeps an arrow inside a group in a frame in the frame's unit when only the full board is indexed", () => {
    const elements = [
      { id: "F", type: "frame", x: 0, y: 0, width: 600, height: 300 },
      { id: "A", type: "rectangle", frameId: "F", groupIds: ["g"], x: 40, y: 60, width: 120, height: 60 },
      { id: "C", type: "rectangle", frameId: "F", groupIds: ["g"], x: 300, y: 60, width: 120, height: 60 },
      { id: "arr", type: "arrow", frameId: null, locked: true, x: 160, y: 90, width: 140, height: 0, points: [[0, 0], [140, 0]], startBinding: { elementId: "A" }, endBinding: { elementId: "C" } },
    ] as WhiteboardElement[];
    const full = buildUnitIndex(elements);
    expect(full.unitOf("F")!.ids).toContain("arr");
    expect(full.unitOf("F")!.locked).toBe(true);
    const scoped = buildScopeIndex(elements, "F").inScope("F").map((unit) => [unit.key, [...unit.ids].sort(), unit.locked]);
    expect(scoped).toEqual(full.inScope("F").map((unit) => [unit.key, [...unit.ids].sort(), unit.locked]));
  });

  it("indexes a frame's mind map the same way with an arrow between two branches that spilled out of the frame", async () => {
    const { data } = await diagramToWhiteboard("mindmap\n  root((Plan))\n    Goals\n    Risks");
    const mark = (el: WhiteboardElement) => (el.customData as { notefableMindmap?: { role?: string; parent?: string | null } } | undefined)?.notefableMindmap;
    const nodes = live(data).filter((el) => mark(el)?.role === "node");
    const branches = nodes.filter((el) => mark(el)?.parent !== null);
    // 根だけが枠 F の中、2 つの枝（と枝への線・文字）は枠の外。枝どうしを鍵の掛かった矢印でつなぐ。
    const spilled = new Set(branches.map((el) => el.id));
    for (const el of live(data)) {
      const child = (el.customData as { notefableMindmap?: { child?: string } } | undefined)?.notefableMindmap?.child;
      el.frameId = spilled.has(el.id) || spilled.has(el.containerId as string) || (child && spilled.has(child)) ? null : "F";
    }
    const arrow = { id: "arr", type: "arrow", frameId: null, locked: true, x: 0, y: 0, width: 10, height: 10, points: [[0, 0], [10, 10]], startBinding: { elementId: branches[0].id }, endBinding: { elementId: branches[1].id } };
    const elements = [{ id: "F", type: "frame", x: -2000, y: -2000, width: 5000, height: 5000 }, ...live(data), arrow] as WhiteboardElement[];
    const full = buildUnitIndex(elements);
    expect(full.unitOf("arr")!.mindmap).toBe(true);
    expect(full.unitOf("arr")!.scope).toBe("F");
    const view = (units: readonly { key: string; ids: string[]; locked: boolean; box: unknown }[]) => units.map((unit) => [unit.key, [...unit.ids].sort(), unit.locked, unit.box]);
    expect(view(buildScopeIndex(elements, "F").inScope("F"))).toEqual(view(full.inScope("F")));
  });

  it("moves a mind map with a branch that spilled out of its frame as one piece when a frame above grows", async () => {
    const { data } = await diagramToWhiteboard("mindmap\n  root((Plan))\n    Goals\n    Risks");
    const mark = (el: WhiteboardElement) => (el.customData as { notefableMindmap?: { role?: string; parent?: string | null; child?: string } } | undefined)?.notefableMindmap;
    const nodes = live(data).filter((el) => mark(el)?.role === "node");
    const root = nodes.find((el) => mark(el)?.parent === null)!;
    const risks = shapeWithLabel(data, "Risks");
    const edge = live(data).find((el) => mark(el)?.role === "edge" && mark(el)?.child === risks.id)!;
    // F2 は根と「Goals」だけを囲み、「Risks」とその線は枠の外（エディターが枠に入りきらない節を外したときの形）。
    const spilled = (el: WhiteboardElement) => el.id === risks.id || el.containerId === risks.id || el.id === edge.id || el.containerId === edge.id;
    const inner = unionOf(live(data).filter((el) => !spilled(el)));
    const f2 = { id: "F2", type: "frame", name: "Map", x: inner.x - 44, y: inner.y - 52, width: inner.width + 88, height: inner.height + 96 };
    for (const el of live(data)) el.frameId = spilled(el) ? null : "F2";
    // F2 の真上の、余白の無い F1（中の「A」の名前を長くすると F1 が下へ伸びて F2 に重なる）。
    const f1 = { id: "F1", type: "frame", name: "Top", x: f2.x, y: f2.y - 40 - 160, width: 300, height: 160 };
    const a = { id: "A", type: "rectangle", frameId: "F1", x: f1.x + 44, y: f1.y + 52, width: 150, height: 64 };
    const board = { ...data, elements: [f1, a, f2, ...data.elements] as WhiteboardElement[] };
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "A", text: "A long description of the first step that wraps over several lines and grows the shape" }], seq("s")).data;
    expect(Number(byId(out, "F2").y)).toBeGreaterThan(f2.y);
    const offset = (d: StoredWhiteboard, id: string) => [Number(byId(d, id).x) - Number(byId(d, root.id).x), Number(byId(d, id).y) - Number(byId(d, root.id).y)].map((v) => Math.round(v));
    for (const id of [risks.id, edge.id, live(data).find((el) => el.containerId === risks.id)!.id]) expect(offset(out, id), id).toEqual(offset(board, id));
  });
});

describe("AI whiteboard layout: new structured boards", () => {
  const columns = (frameLayout: "row" | "column" | "grid" | null, names: string[], perFrame: (name: string, index: number) => number) =>
    buildStructuredWhiteboard({
      frameLayout,
      frames: names.map((name, index) => ({ ref: `f${index}`, name, layout: "column" as const })),
      items: names.flatMap((name, index) => Array.from({ length: perFrame(name, index) }, (_, k) => ({
        ref: `i${index}_${k}`, type: "stickynote" as const, text: `${name} card ${k + 1}`, color: null, frameRef: `f${index}`,
      }))),
    }, seq("n")).data;

  it("puts up to five frames side by side with aligned tops and equal heights by default", () => {
    const board = columns(null, ["To do", "Doing", "Review", "Done"], (_, index) => [3, 1, 2, 0][index]);
    const list = ["To do", "Doing", "Review", "Done"].map((name) => elementBounds(frameNamed(board, name)));
    for (const box of list) {
      expect(box.y).toBe(list[0].y);
      expect(box.height).toBe(list[0].height);
    }
    for (let i = 1; i < list.length; i++) expect(list[i].x).toBeGreaterThan(list[i - 1].x + list[i - 1].width);
    expectMembersInside(board);
    expectNoOverlap(board, frames(board));
  });

  it("uses a grid of equal cells when asked (or for more than five frames), and stacks frames for column", () => {
    const swot = columns("grid", ["Strengths", "Weaknesses", "Opportunities", "Threats"], (_, index) => index + 1);
    const [s, w, o, t] = ["Strengths", "Weaknesses", "Opportunities", "Threats"].map((name) => elementBounds(frameNamed(swot, name)));
    expect([w.y, o.x, t.x, t.y]).toEqual([s.y, s.x, w.x, o.y]);
    for (const box of [w, o, t]) expect([box.width, box.height]).toEqual([s.width, s.height]);
    expectMembersInside(swot);
    expectNoOverlap(swot, frames(swot));

    const many = columns(null, ["A", "B", "C", "D", "E", "F"], () => 1);
    const rows = new Set(frames(many).map((frame) => Number(frame.y)));
    expect(rows.size).toBe(2);

    const stacked = columns("column", ["Top", "Middle", "Bottom"], (_, index) => index + 1);
    const [top, middle, bottom] = ["Top", "Middle", "Bottom"].map((name) => elementBounds(frameNamed(stacked, name)));
    expect([middle.x, bottom.x, middle.width, bottom.width]).toEqual([top.x, top.x, top.width, top.width]);
    expect(middle.y).toBeGreaterThan(top.y + top.height);
    expect(bottom.y).toBeGreaterThan(middle.y + middle.height);
  });

  it("lays connected items out in left-to-right layers so arrows do not cross other items", () => {
    const spokes = ["Marketing", "Sales", "Support", "Product", "Finance", "Legal"];
    const board = buildStructuredWhiteboard({
      items: [
        { ref: "hub", type: "ellipse", text: "Company", color: null, frameRef: null },
        ...spokes.map((text, index) => ({ ref: `s${index}`, type: "rectangle" as const, text, color: null, frameRef: null })),
        { ref: "loose", type: "stickynote", text: "Unrelated note", color: null, frameRef: null },
      ],
      connections: spokes.map((_, index) => ({ fromRef: "hub", toRef: `s${index}`, label: null, color: null })),
    }, seq("h")).data;
    const hub = shapeWithLabel(board, "Company");
    const spokeEls = spokes.map((text) => shapeWithLabel(board, text));
    for (const spoke of spokeEls) {
      expect(Number(spoke.x)).toBeGreaterThan(Number(hub.x) + Number(hub.width));
      expect(Number(spoke.x)).toBe(Number(spokeEls[0].x));
    }
    const shapes = [hub, ...spokeEls, shapeWithLabel(board, "Unrelated note")];
    expectNoOverlap(board, shapes);
    for (const arrow of live(board).filter((el) => el.type === "arrow")) {
      const ends = new Set([(arrow.startBinding as { elementId: string }).elementId, (arrow.endBinding as { elementId: string }).elementId]);
      const points = (arrow.points as [number, number][]).map(([px, py]) => ({ x: Number(arrow.x) + px, y: Number(arrow.y) + py }));
      for (const shape of shapes) {
        if (ends.has(shape.id)) continue;
        expect(segmentHitsBox(points[0], points[points.length - 1], elementBounds(shape)), `${arrow.id} crosses ${labelOf(board, shape.id)}`).toBe(false);
      }
    }
  });

  it("follows the arrows of a chain from left to right", () => {
    const steps = ["Idea", "Draft", "Review", "Publish"];
    const board = buildStructuredWhiteboard({
      items: steps.map((text, index) => ({ ref: `p${index}`, type: "rectangle" as const, text, color: null, frameRef: null })).reverse(),
      connections: steps.slice(1).map((_, index) => ({ fromRef: `p${index}`, toRef: `p${index + 1}`, label: "then", color: null })),
    }, seq("c")).data;
    const xs = steps.map((text) => Number(shapeWithLabel(board, text).x));
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    expect(new Set(xs).size).toBe(steps.length);
  });

  it("puts an item that only points into a cycle left of it instead of in the same column", () => {
    const names = ["M", "N", "O", "X", "P", "Q"];
    const board = buildStructuredWhiteboard({
      items: names.map((text) => ({ ref: text, type: "rectangle" as const, text, color: null, frameRef: null })),
      connections: [["M", "N"], ["N", "O"], ["O", "M"], ["X", "M"], ["X", "P"], ["P", "Q"], ["Q", "X"]]
        .map(([fromRef, toRef]) => ({ fromRef, toRef, label: null, color: null })),
    }, seq("y")).data;
    const x = (text: string) => Number(shapeWithLabel(board, text).x);
    expect(x("X")).toBeLessThan(x("M"));
    expect(x("M")).toBeLessThan(x("N"));
    expect(x("N")).toBeLessThan(x("O"));
    expect(x("X")).toBeLessThan(x("P"));
    expect(x("P")).toBeLessThan(x("Q"));
  });
});

describe("AI whiteboard layout: mind maps", () => {
  it("pushes loose elements away when a renamed node makes its tree grow", async () => {
    const { data } = await diagramToWhiteboard("mindmap\n  root((Science))\n    Physics\n    Chemistry\n    Biology");
    const nodes = live(data).filter((el) => (el.customData as { notefableMindmap?: { role?: string } } | undefined)?.notefableMindmap?.role === "node");
    const chemistry = shapeWithLabel(data, "Chemistry");
    const placed = applyWhiteboardEdits(data, [
      { op: "add_element", ref: "n", elementType: "stickynote", text: "Loose note", nearId: chemistry.id, placement: "right" },
    ], seq("x")).data;
    const out = applyWhiteboardEdits(placed, [
      { op: "update_element", elementId: chemistry.id, text: "Chemistry, including organic, inorganic and physical chemistry with labs" },
    ], seq("y")).data;
    const after = live(out).filter((el) => (el.customData as { notefableMindmap?: { role?: string } } | undefined)?.notefableMindmap?.role === "node");
    expect(after).toHaveLength(nodes.length);
    const note = shapeWithLabel(out, "Loose note");
    for (const node of after) expect(overlap(elementBounds(node), elementBounds(note)), String(labelOf(out, node.id))).toBe(false);
  });

  it("rejects moving mind-map nodes one by one", async () => {
    const { data } = await diagramToWhiteboard("mindmap\n  root((Science))\n    Physics\n    Chemistry");
    const physics = shapeWithLabel(data, "Physics");
    expect(() => applyWhiteboardEdits(data, [{ op: "arrange", elementIds: [physics.id], layout: "row" }], seq("z"))).toThrow(WhiteboardEditError);
  });
});

describe("AI whiteboard layout: fitting frames", () => {
  const isNode = (el: WhiteboardElement) => (el.customData as { notefableMindmap?: { role?: string } } | undefined)?.notefableMindmap?.role === "node";
  // エディターの「選択範囲を枠で囲む」と同じく 16px の余白で囲む。
  const wrapTight = (data: StoredWhiteboard, frame: WhiteboardElement, padding = 16) => {
    const box = unionOf(live(data).filter((el) => el.frameId === frame.id));
    Object.assign(frame, { x: box.x - padding, y: box.y - padding, width: box.width + padding * 2, height: box.height + padding * 2 });
  };
  // 狭く囲んだ枠「Ideas」と、その 20px 右の枠「Neighbour」。
  const tightBoard = () => {
    const data = buildStructuredWhiteboard({
      frames: [{ ref: "f", name: "Ideas", layout: "row" }, { ref: "g", name: "Neighbour", layout: "row" }],
      items: [
        { ref: "s1", type: "stickynote", text: "Alpha", color: null, frameRef: "f" },
        { ref: "s2", type: "stickynote", text: "Beta", color: null, frameRef: "f" },
        { ref: "n1", type: "stickynote", text: "Gamma", color: null, frameRef: "g" },
      ],
    }, seq("t")).data;
    const f = frameNamed(data, "Ideas");
    wrapTight(data, f);
    const g = frameNamed(data, "Neighbour");
    const dx = Number(f.x) + Number(f.width) + 20 - Number(g.x);
    const dy = Number(f.y) - Number(g.y);
    for (const el of live(data)) {
      if (el.id !== g.id && el.frameId !== g.id) continue;
      el.x = Number(el.x) + dx;
      el.y = Number(el.y) + dy;
    }
    return data;
  };
  const relabelAlpha = (data: StoredWhiteboard) =>
    applyWhiteboardEdits(data, [{ op: "update_element", elementId: shapeWithLabel(data, "Alpha").id, text: "Delta" }], seq("u")).data;

  it("leaves a tightly wrapped frame and its neighbour alone when a relabel does not change any size", () => {
    const board = tightBoard();
    const f = frameNamed(board, "Ideas");
    const g = frameNamed(board, "Neighbour");
    const out = relabelAlpha(board);
    expect(elementBounds(byId(out, f.id))).toEqual(elementBounds(f));
    expect(elementBounds(byId(out, g.id))).toEqual(elementBounds(g));
    const lockedNeighbour = tightBoard();
    frameNamed(lockedNeighbour, "Neighbour").locked = true;
    expect(() => relabelAlpha(lockedNeighbour)).not.toThrow();
  });

  it("never resizes a locked frame and rejects only content this edit puts outside it", () => {
    const board = tightBoard();
    frameNamed(board, "Ideas").locked = true;
    expect(() => relabelAlpha(board)).not.toThrow();

    // 触っていない付箋が前から枠の外へはみ出ていても、ほかの付箋の名前は変えられる。
    const spill = buildStructuredWhiteboard({
      frames: [{ ref: "f", name: "Ideas", layout: "row" }],
      items: [
        { ref: "s1", type: "stickynote", text: "Alpha", color: null, frameRef: "f" },
        { ref: "s2", type: "stickynote", text: "Beta", color: null, frameRef: "f" },
      ],
    }, seq("t")).data;
    const f = frameNamed(spill, "Ideas");
    f.locked = true;
    const beta = shapeWithLabel(spill, "Beta");
    const dx = Number(f.x) + Number(f.width) + 30 - (Number(beta.x) + Number(beta.width));
    for (const el of live(spill)) if (el.id === beta.id || el.containerId === beta.id) el.x = Number(el.x) + dx;
    const out = relabelAlpha(spill);
    expect(elementBounds(byId(out, f.id))).toEqual(elementBounds(f));

    // 新しく足す中身は鍵の掛かった枠からはみ出るので、エラーにする。
    expect(() => applyWhiteboardEdits(spill, [{ op: "add_element", elementType: "stickynote", text: "New", frameId: f.id }], seq("v")))
      .toThrow(/is locked, so it cannot be resized/);
  });

  it("arranges a roomy locked frame without resizing it", () => {
    const board = buildStructuredWhiteboard({
      frames: [{ ref: "f", name: "Ideas", layout: "column" }],
      items: ["One", "Two", "Three"].map((text, i) => ({ ref: `s${i}`, type: "stickynote" as const, text, color: null, frameRef: "f" })),
    }, seq("t")).data;
    const f = frameNamed(board, "Ideas");
    f.width = Number(f.width) + 1000;
    f.height = Number(f.height) + 200;
    f.locked = true;
    const out = applyWhiteboardEdits(board, [{ op: "arrange", elementIds: [f.id], layout: "row" }], seq("u")).data;
    expect(elementBounds(byId(out, f.id))).toEqual(elementBounds(f));
    expectMembersInside(out);
  });

  it("adds a topic to a mind map inside a locked frame without resizing the frame", async () => {
    for (const padding of [16, null]) {
      const { data } = await diagramToWhiteboard("mindmap\n  root((Science))\n    Physics\n      Mechanics\n    Chemistry\n    Biology");
      const nodeIds = live(data).filter(isNode).map((el) => el.id);
      const framed = applyWhiteboardEdits(data, [{ op: "add_frame", text: "Map", elementIds: nodeIds }], seq("f")).data;
      const frame = frames(framed)[0];
      if (padding !== null) wrapTight(framed, frame, padding);
      frame.locked = true;
      const physics = shapeWithLabel(framed, "Physics");
      const out = applyWhiteboardEdits(framed, [{ op: "add_mindmap_child", elementId: physics.id, text: "Optics" }], seq("g")).data;
      expect(elementBounds(byId(out, frame.id))).toEqual(elementBounds(frame));
      expect(live(out).filter(isNode)).toHaveLength(nodeIds.length + 1);
    }
  });

  it("keeps a grown shape in its frame when it is grouped with arrows that leave the frame", () => {
    const board = {
      type: "excalidraw", version: 2, appState: {}, files: {},
      elements: [
        { id: "F", type: "frame", name: "F", x: 0, y: 0, width: 300, height: 200 },
        // A とグループの矢印（配列で A より前）。もう片方の端の B は枠の外。
        { id: "arr", type: "arrow", groupIds: ["g1"], frameId: null, x: 194, y: 84, width: 306, height: 0, points: [[0, 0], [306, 0]], startBinding: { elementId: "A" }, endBinding: { elementId: "B" } },
        { id: "A", type: "rectangle", groupIds: ["g1"], frameId: "F", x: 44, y: 52, width: 150, height: 64, boundElements: [{ id: "tA", type: "text" }, { id: "arr", type: "arrow" }] },
        { id: "tA", type: "text", groupIds: ["g1"], frameId: "F", containerId: "A", x: 54, y: 72, width: 130, height: 24, text: "A", originalText: "A" },
        { id: "B", type: "rectangle", frameId: null, x: 500, y: 52, width: 150, height: 64, boundElements: [{ id: "arr", type: "arrow" }] },
      ] as WhiteboardElement[],
    } as StoredWhiteboard;
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "A", text: "A long description of the first step that wraps over several lines and grows the shape" }], seq("w")).data;
    expect(Number(byId(out, "A").height)).toBeGreaterThan(200);
    expect(byId(out, "A").frameId).toBe("F");
    expectMembersInside(out);
  });

  it("does not pull an arrow that runs outside a frame into it when a shape it connects is only relabelled", () => {
    const scene = () => ({
      type: "excalidraw", version: 2, appState: {}, files: {},
      elements: [
        { id: "G", type: "frame", name: "Above", x: 0, y: -400, width: 600, height: 300 },
        { id: "F", type: "frame", name: "F", x: 0, y: 0, width: 600, height: 200 },
        { id: "A", type: "rectangle", frameId: "F", x: 44, y: 60, width: 150, height: 64, boundElements: [{ id: "tA", type: "text" }, { id: "arc", type: "arrow" }, { id: "line", type: "arrow" }] },
        { id: "tA", type: "text", frameId: "F", containerId: "A", x: 54, y: 80, width: 130, height: 24, text: "A", originalText: "A" },
        { id: "B", type: "rectangle", frameId: "F", x: 400, y: 60, width: 150, height: 64, boundElements: [{ id: "arc", type: "arrow" }, { id: "line", type: "arrow" }] },
        // F の上へ弧を描く矢印（どの枠にも入っていない）と、F の中に収まるまっすぐな矢印（同じく枠の外の扱い）。
        { id: "arc", type: "arrow", frameId: null, x: 194, y: 80, width: 206, height: 150, points: [[0, 0], [103, -150], [206, 0]], startBinding: { elementId: "A" }, endBinding: { elementId: "B" } },
        { id: "line", type: "arrow", frameId: null, x: 194, y: 100, width: 206, height: 0, points: [[0, 0], [206, 0]], startBinding: { elementId: "A" }, endBinding: { elementId: "B" } },
        { id: "H", type: "frame", name: "Empty", x: 0, y: 400, width: 700, height: 300 },
      ] as WhiteboardElement[],
    } as StoredWhiteboard);
    const board = scene();
    const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "A", text: "A2" }], seq("x")).data;
    expect(elementBounds(byId(out, "A"))).toEqual(elementBounds(byId(board, "A")));
    expect(byId(out, "arc").frameId ?? null).toBeNull();
    expect(elementBounds(byId(out, "F"))).toEqual(elementBounds(byId(board, "F")));
    expect(elementBounds(byId(out, "G"))).toEqual(elementBounds(byId(board, "G")));
    // 枠の中に収まる矢印は、これまでどおり両端と同じ枠に入る。
    expect(byId(out, "line").frameId).toBe("F");
    // 鍵の掛かった F でも、名前を変えるだけならエラーにならない。
    const locked = scene();
    locked.elements.find((el) => el.id === "F")!.locked = true;
    expect(() => applyWhiteboardEdits(locked, [{ op: "update_element", elementId: "A", text: "A2" }], seq("y"))).not.toThrow();
    // 両端をこの呼び出しで別の枠へ移したときは、弧の矢印もその枠に入る。
    const moved = applyWhiteboardEdits(scene(), [{ op: "set_frame", elementIds: ["A", "B"], frameId: "H" }], seq("z")).data;
    expect(byId(moved, "arc").frameId).toBe("H");
    expectMembersInside(moved);
  });

  it("re-syncs arrows a bounded number of times when many frames are arranged", () => {
    const els: Record<string, unknown>[] = [];
    for (let f = 0; f < 40; f++) {
      const x = (f % 8) * 600;
      const y = Math.floor(f / 8) * 400;
      els.push({ id: `F${f}`, type: "frame", name: `F${f}`, x, y, width: 500, height: 300 });
      els.push({ id: `F${f}a`, type: "rectangle", frameId: `F${f}`, x: x + 44, y: y + 52, width: 120, height: 60 });
      els.push({ id: `F${f}b`, type: "rectangle", frameId: `F${f}`, x: x + 300, y: y + 52, width: 120, height: 60 });
      els.push({ id: `F${f}c`, type: "arrow", frameId: `F${f}`, x: x + 164, y: y + 82, width: 136, height: 0, points: [[0, 0], [136, 0]], startBinding: { elementId: `F${f}a` }, endBinding: { elementId: `F${f}b` } });
    }
    const board = { type: "excalidraw", version: 2, elements: els, appState: {}, files: {} };
    const spy = vi.spyOn(LayoutSession.prototype, "syncArrows");
    try {
      const out = applyWhiteboardEdits(board, [{ op: "arrange", elementIds: Array.from({ length: 40 }, (_, f) => `F${f}`), layout: "grid" }], seq("s")).data;
      expectMembersInside(out);
      expectNoOverlap(out, frames(out));
      // 枠ごとではなく、最後の整理の回数（1 回の整理で数回）だけ。
      expect(spy.mock.calls.length).toBeLessThanOrEqual(6);
    } finally {
      spy.mockRestore();
    }
  });

  // F1（A・B・C の列、A → B の矢印）と、その右の空の F2。
  const arrowBoard = (label: string | null) => buildStructuredWhiteboard({
    frames: [{ ref: "f1", name: "F1", layout: "column" }, { ref: "f2", name: "F2", layout: "row" }],
    items: [
      { ref: "a", type: "rectangle", text: "A", color: null, frameRef: "f1" },
      { ref: "b", type: "rectangle", text: "B", color: null, frameRef: "f1" },
      { ref: "c", type: "rectangle", text: "C", color: null, frameRef: "f1" },
    ],
    connections: [{ fromRef: "a", toRef: "b", label, color: null }],
  }, seq("m")).data;
  const moveAThenAdd = (board: StoredWhiteboard, order: "move-first" | "add-first") => {
    const setFrame = { op: "set_frame", elementIds: [shapeWithLabel(board, "A").id], frameId: frameNamed(board, "F2").id };
    const add = { op: "add_element", elementType: "stickynote", text: "New", frameId: frameNamed(board, "F1").id };
    return applyWhiteboardEdits(board, order === "move-first" ? [setFrame, add] : [add, setFrame], seq("x")).data;
  };

  it("does not stretch a frame toward an arrow (or its label) whose shape left it earlier in the same call", () => {
    for (const label of [null, "flows"]) {
      const board = arrowBoard(label);
      const f2 = frameNamed(board, "F2");
      const arrow = live(board).find((el) => el.type === "arrow")!;
      const out = moveAThenAdd(board, "move-first");
      const reversed = moveAThenAdd(arrowBoard(label), "add-first");
      expect(byId(out, arrow.id).frameId ?? null).toBeNull();
      for (const el of live(out)) if (el.containerId === arrow.id) expect(el.frameId ?? null).toBeNull();
      expect(elementBounds(byId(out, f2.id))).toEqual(elementBounds(f2));
      expect(elementBounds(byId(out, frameNamed(board, "F1").id))).toEqual(elementBounds(byId(reversed, frameNamed(board, "F1").id)));
      expect(overlap(elementBounds(byId(out, frameNamed(board, "F1").id)), elementBounds(f2))).toBe(false);

      const locked = arrowBoard(label);
      frameNamed(locked, "F2").locked = true;
      expect(() => moveAThenAdd(locked, "move-first")).not.toThrow();
    }
  });

  it("never lets a locked frame gain an out-of-bounds connector, label, or group member", () => {
    // 1. 枠外の曲線矢印（f1 の上へ 110px はみ出す）：e1 を鍵付き枠 f1 に入れても、矢印を f1 に引き込まない。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "e1", type: "rectangle", frameId: null, x: 50, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "e2", type: "rectangle", frameId: "f1", x: 250, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: null, x: 150, y: 90, width: 100, height: 200, points: [[0, 0], [50, -200], [100, 0]], startBinding: { elementId: "e1" }, endBinding: { elementId: "e2" } },
        ] as WhiteboardElement[],
      };
      const beforeFrame = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: ["e1"], frameId: "f1" }], seq("lk1")).data;
      expect(byId(out, "e1").frameId).toBe("f1");
      expect(byId(out, "ar1").frameId ?? null).toBeNull();
      expect(byId(out, "f1")).toEqual(beforeFrame);
      expectMembersInside(out);
    }

    // 2. 矢印本体は鍵付き枠内に収まるが、矢印ラベルが枠からはみ出すときも引き込まない。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "e1", type: "rectangle", frameId: null, x: 50, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "e2", type: "rectangle", frameId: "f1", x: 250, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: null, x: 150, y: 90, width: 100, height: 0, points: [[0, 0], [100, 0]], startBinding: { elementId: "e1" }, endBinding: { elementId: "e2" }, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", frameId: null, containerId: "ar1", x: 180, y: -40, width: 40, height: 20, text: "outside", originalText: "outside", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: ["e1"], frameId: "f1" }], seq("lk2")).data;
      expect(byId(out, "ar1").frameId ?? null).toBeNull();
      expect(byId(out, "al1").frameId ?? null).toBeNull();
      expectMembersInside(out);
    }

    // 3. 別の枠 f0 にいたはみ出し矢印は、両端が鍵付き枠 f1 へ移っても f1 には引き込まず、無所属（null）にする。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f0", type: "frame", name: "F0", x: 0, y: -150, width: 400, height: 350 },
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "e1", type: "rectangle", frameId: "f0", x: 50, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "e2", type: "rectangle", frameId: "f0", x: 250, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: "f0", x: 150, y: 90, width: 100, height: 200, points: [[0, 0], [50, -200], [100, 0]], startBinding: { elementId: "e1" }, endBinding: { elementId: "e2" } },
        ] as WhiteboardElement[],
      };
      const beforeF1 = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: ["e1", "e2"], frameId: "f1" }], seq("lk3")).data;
      expect(byId(out, "e1").frameId).toBe("f1");
      expect(byId(out, "e2").frameId).toBe("f1");
      expect(byId(out, "ar1").frameId ?? null).toBeNull();
      expect(byId(out, "f1")).toEqual(beforeF1);
      expectMembersInside(out);
    }

    // 4. alignFrameIds でも、鍵付き枠に一部だけ重なってはみ出すグループ仲間を引き込まない。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "g1", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "gt1", type: "text" }] },
          { id: "gt1", type: "text", frameId: "f1", containerId: "g1", groupIds: ["grp"], x: 50, y: 73, width: 60, height: 24, text: "A", originalText: "A", fontSize: 20 },
          { id: "g2", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 150, y: 60, width: 80, height: 50 },
          { id: "g3", type: "rectangle", frameId: null, groupIds: ["grp"], x: 350, y: 60, width: 120, height: 50 },
        ] as WhiteboardElement[],
      };
      const beforeFrame = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "g1", text: "B" }], seq("lk4")).data;
      expect(byId(out, "g3").frameId ?? null).toBeNull();
      expect(byId(out, "f1")).toEqual(beforeFrame);
      expectMembersInside(out);
    }

    // 5. alignFrameIds：本体は鍵付き枠に収まるが結合文字がはみ出す仲間（別枠編集 / 同枠編集の両方）を引き込まない。
    {
      const withF2: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "f2", type: "frame", name: "F2", locked: false, x: 500, y: 0, width: 200, height: 200 },
          { id: "g1", type: "rectangle", frameId: "f2", groupIds: ["grp"], x: 540, y: 60, width: 80, height: 50, boundElements: [{ id: "gt1", type: "text" }] },
          { id: "gt1", type: "text", frameId: "f2", containerId: "g1", groupIds: ["grp"], x: 550, y: 73, width: 60, height: 24, text: "A", originalText: "A", fontSize: 20 },
          { id: "g2", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 40, y: 60, width: 80, height: 50 },
          { id: "g3", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 150, y: 60, width: 80, height: 50 },
          { id: "g4", type: "rectangle", frameId: null, groupIds: ["grp"], x: 310, y: 60, width: 80, height: 50, boundElements: [{ id: "gt4", type: "text" }] },
          { id: "gt4", type: "text", frameId: null, containerId: "g4", groupIds: ["grp"], x: 310, y: 73, width: 150, height: 24, text: "overflows", originalText: "overflows", fontSize: 20 },
        ] as WhiteboardElement[],
      };
      const beforeF1 = structuredClone(byId(withF2, "f1"));
      const out1 = applyWhiteboardEdits(structuredClone(withF2), [{ op: "update_element", elementId: "g1", text: "B" }], seq("lk5a")).data;
      expect(byId(out1, "g4").frameId ?? null).toBeNull();
      expect(byId(out1, "gt4").frameId ?? null).toBeNull();
      expect(byId(out1, "f1")).toEqual(beforeF1);
      expectMembersInside(out1);

      // f1 がロックでなければ、alignFrameIds が noteBefore で f1 を fit 対象に入れ、gt4 を含むよう f1 が広がる。
      const unlockedF1 = structuredClone(withF2);
      byId(unlockedF1, "f1").locked = false;
      const outUnlocked = applyWhiteboardEdits(unlockedF1, [{ op: "update_element", elementId: "g1", text: "B" }], seq("lk5u")).data;
      expect(byId(outUnlocked, "g4").frameId).toBe("f1");
      expect(byId(outUnlocked, "gt4").frameId).toBe("f1");
      expectMembersInside(outUnlocked);

      // f2 なしで f1 内の g1 をそのまま編集しても、g4+gt4 を引き込んで fitFrame が誤拒否しない。
      const insideF1: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "g1", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "gt1", type: "text" }] },
          { id: "gt1", type: "text", frameId: "f1", containerId: "g1", groupIds: ["grp"], x: 50, y: 73, width: 60, height: 24, text: "A", originalText: "A", fontSize: 20 },
          { id: "g2", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 150, y: 60, width: 80, height: 50 },
          { id: "g4", type: "rectangle", frameId: null, groupIds: ["grp"], x: 310, y: 60, width: 80, height: 50, boundElements: [{ id: "gt4", type: "text" }] },
          { id: "gt4", type: "text", frameId: null, containerId: "g4", groupIds: ["grp"], x: 310, y: 73, width: 150, height: 24, text: "overflows", originalText: "overflows", fontSize: 20 },
        ] as WhiteboardElement[],
      };
      const out2 = applyWhiteboardEdits(insideF1, [{ op: "update_element", elementId: "g1", text: "B" }], seq("lk5b")).data;
      expect(byId(out2, "g4").frameId ?? null).toBeNull();
      expect(byId(out2, "gt4").frameId ?? null).toBeNull();
      expect(byId(out2, "f1")).toEqual(beforeF1);
      expectMembersInside(out2);
    }

    // 6. alignFrameIds：鍵付き結合文字を持つグループ仲間は、鍵付き枠に収まっていても鍵付き枠へ出し入れしない。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "g1", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "gt1", type: "text" }] },
          { id: "gt1", type: "text", frameId: "f1", containerId: "g1", groupIds: ["grp"], x: 50, y: 73, width: 60, height: 24, text: "A", originalText: "A", fontSize: 20 },
          { id: "g2", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 150, y: 60, width: 80, height: 50 },
          { id: "g4", type: "rectangle", frameId: null, groupIds: ["grp"], x: 260, y: 60, width: 80, height: 50, boundElements: [{ id: "gt4", type: "text" }] },
          { id: "gt4", type: "text", frameId: null, containerId: "g4", locked: true, groupIds: ["grp"], x: 270, y: 73, width: 60, height: 24, text: "Keep", originalText: "Keep", fontSize: 20 },
        ] as WhiteboardElement[],
      };
      const beforeGt4 = structuredClone(byId(board, "gt4"));
      const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "g1", text: "B" }], seq("lk6")).data;
      expect(byId(out, "g4").frameId ?? null).toBeNull();
      expect(byId(out, "gt4")).toEqual(beforeGt4);

      // 逆に鍵付き結合文字ごと鍵付き枠に収まっている要素も、外が多数派のときに鍵付き枠から抜かない。
      const leaveBoard: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "g1", type: "rectangle", frameId: null, groupIds: ["grp"], x: 500, y: 60, width: 80, height: 50, boundElements: [{ id: "gt1", type: "text" }] },
          { id: "gt1", type: "text", frameId: null, containerId: "g1", groupIds: ["grp"], x: 510, y: 73, width: 60, height: 24, text: "A", originalText: "A", fontSize: 20 },
          { id: "g2", type: "rectangle", frameId: null, groupIds: ["grp"], x: 620, y: 60, width: 80, height: 50 },
          { id: "g4", type: "rectangle", frameId: "f1", groupIds: ["grp"], x: 350, y: 60, width: 80, height: 50, boundElements: [{ id: "gt4", type: "text" }] },
          { id: "gt4", type: "text", frameId: "f1", containerId: "g4", locked: true, groupIds: ["grp"], x: 360, y: 73, width: 60, height: 24, text: "Stay", originalText: "Stay", fontSize: 20 },
        ] as WhiteboardElement[],
      };
      const beforeStay = structuredClone(byId(leaveBoard, "gt4"));
      const outLeave = applyWhiteboardEdits(leaveBoard, [{ op: "update_element", elementId: "g1", text: "B" }], seq("lk6b")).data;
      expect(byId(outLeave, "g4").frameId).toBe("f1");
      expect(byId(outLeave, "gt4")).toEqual(beforeStay);
    }

    // 7. 鍵付き枠に本体だけ前から入っていて、はみ出た結合文字（または矢印ラベル）が frameId: null のとき、鍵付き枠へ引き込まない。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "s1", type: "rectangle", frameId: "f1", x: 40, y: 60, width: 100, height: 60, boundElements: [{ id: "st1", type: "text" }, { id: "ar1", type: "arrow" }] },
          { id: "st1", type: "text", frameId: "f1", containerId: "s1", x: 50, y: 78, width: 80, height: 24, text: "A", originalText: "A", fontSize: 20 },
          { id: "s2", type: "rectangle", frameId: "f1", x: 260, y: 60, width: 100, height: 60, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: "f1", x: 140, y: 90, width: 120, height: 0, points: [[0, 0], [120, 0]], startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" }, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", frameId: null, containerId: "ar1", x: 180, y: -40, width: 40, height: 20, text: "outside", originalText: "outside", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "s1", text: "B" }], seq("lk7")).data;
      expect(byId(out, "al1").frameId ?? null).toBeNull();
    }
  });

  it("does not pull an overflowing arrow or label from another frame into a locked frame", () => {
    // 1. ログ F5 入力 A：s1・s2 は鍵付き枠 f1 内、曲線矢印 ar1 だけ古い frameId "f2" で f1 の外へはみ出す。
    //    s1 の文字変更で ar1 を f1 へ入れず無所属（null）にし、f1 は一切変えない。
    const makeBoardA = (lockF1: boolean): StoredWhiteboard => ({
      elements: [
        { id: "f1", type: "frame", name: "F1", locked: lockF1, x: 0, y: 0, width: 400, height: 200 },
        { id: "f2", type: "frame", name: "F2", locked: false, x: 500, y: 0, width: 200, height: 200 },
        { id: "s1", type: "rectangle", frameId: "f1", x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "st1", type: "text" }, { id: "ar1", type: "arrow" }] },
        { id: "st1", type: "text", frameId: "f1", containerId: "s1", x: 50, y: 73, width: 60, height: 24, text: "A", originalText: "A", fontSize: 20 },
        { id: "s2", type: "rectangle", frameId: "f1", x: 260, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
        { id: "ar1", type: "arrow", frameId: "f2", x: 120, y: 85, width: 140, height: 150, points: [[0, 0], [70, -150], [140, 0]], startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" } },
      ] as WhiteboardElement[],
    });
    {
      const board = makeBoardA(true);
      const beforeF1 = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "s1", text: "B" }], seq("f5a")).data;
      expect(byId(out, "ar1").frameId ?? null).toBeNull();
      expect(byId(out, "f1")).toEqual(beforeF1);
      expectMembersInside(out);

      // ロック無しの f1 では従来どおり ar1 が f1 に入り、f1 が広がる。
      const unlockedOut = applyWhiteboardEdits(makeBoardA(false), [{ op: "update_element", elementId: "s1", text: "B" }], seq("f5au")).data;
      expect(byId(unlockedOut, "ar1").frameId).toBe("f1");
      expectMembersInside(unlockedOut);
    }

    // 2. ログ F5 入力 B：s1・s2・ar1 すべて f2 所属、set_frame で s1・s2 を鍵付き枠 f1 へ移す。
    const makeBoardB = (lockF1: boolean): StoredWhiteboard => ({
      elements: [
        { id: "f1", type: "frame", name: "F1", locked: lockF1, x: 0, y: 0, width: 400, height: 200 },
        { id: "f2", type: "frame", name: "F2", locked: false, x: 500, y: 0, width: 200, height: 200 },
        { id: "s1", type: "rectangle", frameId: "f2", x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
        { id: "s2", type: "rectangle", frameId: "f2", x: 260, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
        { id: "ar1", type: "arrow", frameId: "f2", x: 120, y: 85, width: 140, height: 150, points: [[0, 0], [70, -150], [140, 0]], startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" } },
      ] as WhiteboardElement[],
    });
    {
      const board = makeBoardB(true);
      const beforeF1 = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: ["s1", "s2"], frameId: "f1" }], seq("f5b")).data;
      expect(byId(out, "s1").frameId).toBe("f1");
      expect(byId(out, "s2").frameId).toBe("f1");
      expect(byId(out, "ar1").frameId ?? null).toBeNull();
      expect(byId(out, "f1")).toEqual(beforeF1);
      expectMembersInside(out);

      const unlockedOut = applyWhiteboardEdits(makeBoardB(false), [{ op: "set_frame", elementIds: ["s1", "s2"], frameId: "f1" }], seq("f5bu")).data;
      expect(byId(unlockedOut, "ar1").frameId).toBe("f1");
      expectMembersInside(unlockedOut);
    }

    // 3. 兄弟ケース：別枠 f2 から来る矢印本体は f1 に収まるが、矢印ラベルが f1 の外にはみ出すときも f1 へ入れず無所属にする。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "f2", type: "frame", name: "F2", locked: false, x: 500, y: 0, width: 200, height: 200 },
          { id: "s1", type: "rectangle", frameId: "f2", x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "s2", type: "rectangle", frameId: "f2", x: 260, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: "f2", x: 120, y: 85, width: 140, height: 0, points: [[0, 0], [140, 0]], startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" }, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", frameId: "f2", containerId: "ar1", x: 170, y: -40, width: 40, height: 20, text: "out", originalText: "out", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      const beforeF1 = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: ["s1", "s2"], frameId: "f1" }], seq("f5c")).data;
      expect(byId(out, "ar1").frameId ?? null).toBeNull();
      expect(byId(out, "al1").frameId ?? null).toBeNull();
      expect(byId(out, "f1")).toEqual(beforeF1);
      expectMembersInside(out);
    }

    // 4. 兄弟ケース：矢印本体は前から鍵付き枠 f1 にいて、はみ出た矢印ラベルだけ別枠 f2 にいた場合は f1 へ引き込まない
    //    （ラベルの frameId は元のまま）。s1 が大きくなって矢印とラベルが少し動いても、編集は断られない。
    for (const text of ["B", "A\nB", "WideWord"]) {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "f2", type: "frame", name: "F2", locked: false, x: 500, y: 0, width: 200, height: 200 },
          { id: "s1", type: "rectangle", frameId: "f1", x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "st1", type: "text" }, { id: "ar1", type: "arrow" }] },
          { id: "st1", type: "text", frameId: "f1", containerId: "s1", x: 50, y: 73, width: 60, height: 24, text: "A", originalText: "A", fontSize: 20 },
          { id: "s2", type: "rectangle", frameId: "f1", x: 260, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: "f1", x: 120, y: 85, width: 140, height: 0, points: [[0, 0], [140, 0]], startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" }, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", frameId: "f2", containerId: "ar1", x: 170, y: -40, width: 40, height: 20, text: "out", originalText: "out", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      const beforeF1 = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "update_element", elementId: "s1", text }], seq("f5d")).data;
      expect(byId(out, "ar1").frameId, text).toBe("f1");
      expect(byId(out, "al1").frameId, text).not.toBe("f1");
      expect(byId(out, "f1"), text).toEqual(beforeF1);
    }

    // 5. 兄弟ケース：別枠 f2 から来る矢印もラベルも鍵付き枠 f1 に収まるときは、従来どおり f1 に入る。
    {
      const board: StoredWhiteboard = {
        elements: [
          { id: "f1", type: "frame", name: "F1", locked: true, x: 0, y: 0, width: 400, height: 200 },
          { id: "f2", type: "frame", name: "F2", locked: false, x: 500, y: 0, width: 200, height: 200 },
          { id: "s1", type: "rectangle", frameId: "f2", x: 40, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "s2", type: "rectangle", frameId: "f2", x: 260, y: 60, width: 80, height: 50, boundElements: [{ id: "ar1", type: "arrow" }] },
          { id: "ar1", type: "arrow", frameId: "f2", x: 120, y: 85, width: 140, height: 0, points: [[0, 0], [140, 0]], startBinding: { elementId: "s1" }, endBinding: { elementId: "s2" }, boundElements: [{ id: "al1", type: "text" }] },
          { id: "al1", type: "text", frameId: "f2", containerId: "ar1", x: 170, y: 75, width: 40, height: 20, text: "in", originalText: "in", fontSize: 16 },
        ] as WhiteboardElement[],
      };
      const beforeF1 = structuredClone(byId(board, "f1"));
      const out = applyWhiteboardEdits(board, [{ op: "set_frame", elementIds: ["s1", "s2"], frameId: "f1" }], seq("f5e")).data;
      expect(byId(out, "ar1").frameId).toBe("f1");
      expect(byId(out, "al1").frameId).toBe("f1");
      expect(byId(out, "f1")).toEqual(beforeF1);
      expectMembersInside(out);
    }
  });
});

// 線分が箱（少し内側）を通るか（端点が箱の中、または箱の辺と交わる）。
function segmentHitsBox(a: { x: number; y: number }, b: { x: number; y: number }, box: Box) {
  const inner = { x: box.x + 2, y: box.y + 2, width: box.width - 4, height: box.height - 4 };
  const inside = (p: { x: number; y: number }) => p.x > inner.x && p.x < inner.x + inner.width && p.y > inner.y && p.y < inner.y + inner.height;
  if (inside(a) || inside(b)) return true;
  const corners = [
    { x: inner.x, y: inner.y }, { x: inner.x + inner.width, y: inner.y },
    { x: inner.x + inner.width, y: inner.y + inner.height }, { x: inner.x, y: inner.y + inner.height },
  ];
  const cross = (o: { x: number; y: number }, p: { x: number; y: number }, q: { x: number; y: number }) => (p.x - o.x) * (q.y - o.y) - (p.y - o.y) * (q.x - o.x);
  return corners.some((c, i) => {
    const d = corners[(i + 1) % 4];
    return cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0;
  });
}

function unionOf(list: readonly WhiteboardElement[]): Box {
  const boxes = list.map(elementBounds);
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
}

function distance(point: { x: number; y: number }, box: Box) {
  const dx = Math.max(box.x - point.x, 0, point.x - (box.x + box.width));
  const dy = Math.max(box.y - point.y, 0, point.y - (box.y + box.height));
  return Math.hypot(dx, dy);
}

function stroke(id: string, x: number, y: number, frameId: string | null): WhiteboardElement {
  return {
    id, type: "freedraw", x, y, width: 30, height: 8, points: [[0, 0], [15, 4], [30, 8]], pressures: [], simulatePressure: true,
    frameId, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
    roughness: 0, opacity: 100, angle: 0, groupIds: [], roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false,
    boundElements: null, updated: 1, link: null, locked: false, index: null,
  } as WhiteboardElement;
}

describe("AI whiteboard layout: placing many units in a frame", () => {
  // 大きな白板で set_frame に何千もの要素を渡すと、1 つ置くたびに枠の中を分け直して何十秒もかかった。
  // まとめて置く frameSlots が、1 つずつ nextSlot したときと同じ場所に置くこと。
  const board = () => {
    const els: Record<string, unknown>[] = [{ id: "f", type: "frame", name: "F", x: 0, y: 0, width: 700, height: 400 }];
    // 枠の中の 2 行の格子と、枠の外の 9 つ（ばらばらの大きさ。文字付きと手書き）。
    for (let i = 0; i < 5; i++) els.push({ id: `in${i}`, type: "rectangle", frameId: "f", x: 20 + (i % 3) * 180, y: 60 + Math.floor(i / 3) * 120, width: 140, height: 80 });
    for (let i = 0; i < 9; i++) {
      els.push({ id: `o${i}`, type: i % 4 === 3 ? "freedraw" : "rectangle", frameId: "f", x: 2000 + i * 300, y: 900, width: 100 + i * 7, height: 50 + (i % 3) * 20, points: [[0, 0], [10, 10]] });
      if (i % 4 !== 3) els.push({ id: `o${i}t`, type: "text", frameId: "f", containerId: `o${i}`, x: 2010 + i * 300, y: 910, width: 40, height: 20, text: "x", originalText: "x" });
    }
    return els as WhiteboardElement[];
  };
  const units = (els: WhiteboardElement[]) => Array.from({ length: 9 }, (_, i) => (els.some((el) => el.id === `o${i}t`) ? [`o${i}`, `o${i}t`] : [`o${i}`]));
  const move = (session: LayoutSession, els: WhiteboardElement[], ids: string[], slot: { x: number; y: number }) => {
    const box = session.boxOf(ids)!;
    session.translate(ids, slot.x - box.x, slot.y - box.y);
    return els.filter((el) => ids.includes(el.id)).map((el) => [el.id, el.x, el.y]);
  };

  it("places each unit where repeated nextSlot calls would", () => {
    const one = board();
    const oneSession = new LayoutSession(() => one);
    const pending = new Set(units(one).flat());
    const expected = units(one).map((ids) => {
      const placed = move(oneSession, one, ids, oneSession.nextSlot("f", oneSession.boxOf(ids)!, pending));
      for (const id of ids) pending.delete(id);
      return placed;
    });

    const many = board();
    const manySession = new LayoutSession(() => many);
    const slots = manySession.frameSlots("f", new Set(units(many).flat()));
    const actual = units(many).map((ids) => {
      const placed = move(manySession, many, ids, slots.next(manySession.boxOf(ids)!));
      slots.placed(ids);
      return placed;
    });
    expect(actual).toEqual(expected);
    // 枠の中の格子に続けて置いている（枠の外の元の場所に残っていない）。
    expect(many.find((el) => el.id === "o0")!.x).toBeLessThan(1000);
  });

  it("moves thousands of elements into a frame on a large board quickly", () => {
    const els: Record<string, unknown>[] = [];
    for (let i = 0; i < 2000; i++) {
      const x = (i % 100) * 200;
      const y = Math.floor(i / 100) * 150;
      els.push({ id: `r${i}`, type: "rectangle", x, y, width: 120, height: 60, boundElements: [{ id: `t${i}`, type: "text" }] });
      els.push({ id: `t${i}`, type: "text", x: x + 10, y: y + 20, width: 100, height: 20, text: `n${i}`, originalText: `n${i}`, containerId: `r${i}` });
      if (i) els.push({ id: `a${i}`, type: "arrow", x: x - 80, y: y + 30, width: 80, height: 0, points: [[0, 0], [80, 0]], startBinding: { elementId: `r${i - 1}`, focus: 0, gap: 4 }, endBinding: { elementId: `r${i}`, focus: 0, gap: 4 } });
    }
    const ids = Array.from({ length: 2000 }, (_, i) => `r${i}`);
    const started = performance.now();
    const result = applyWhiteboardEdits({ type: "excalidraw", version: 2, elements: els, appState: {}, files: {} }, [
      { op: "add_frame", ref: "f", text: "All" },
      { op: "set_frame", elementIds: ids, frameId: "f" },
    ], seq("big"));
    // 以前は 10 秒を超えた。手元では 1〜1.3 秒。並列実行の遅い CI でも落ちないよう上限は 8 秒にする。
    expect(performance.now() - started).toBeLessThan(8_000);
    const frame = frameNamed(result.data, "All");
    expect(live(result.data).filter((el) => el.frameId === frame.id && el.type === "rectangle")).toHaveLength(2000);
    expectMembersInside(result.data);
  }, 30_000);
});