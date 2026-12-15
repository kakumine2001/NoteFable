import { describe, expect, it } from "vitest";
import { applyWhiteboardEdits as edit, type WhiteboardEditOp } from "./ai-edit";
import { bindingId, containsBox, elementBounds, isBoundText, WhiteboardEditError, worldArrowPoints } from "./ai-layout";
import { buildWhiteboardScene } from "./ai-scene";
import { readMindmapTrees, type SceneElement } from "./mindmap/editing";
import { mindmapDataOf } from "./mindmap/model";
import type { StoredWhiteboard } from "./scene";

const rect = (id: string, x: number, y: number, width = 100, height = 60) => ({ id, type: "rectangle", x, y, width, height });
const get = (board: StoredWhiteboard, id: string) => board.elements.find((el) => el.id === id)!;
const text = (board: StoredWhiteboard, id: string) => board.elements.find((el) => el.containerId === id)!;
const setup = async () => buildWhiteboardScene({ elements: [
  { type: "rectangle", ref: "a", x: 0, y: 0, width: 130, height: 80, text: "Start" },
  { type: "ellipse", ref: "b", x: 460, y: 0, width: 110, height: 80, text: "End" },
  { type: "arrow", ref: "ab", fromRef: "a", toRef: "b", text: "link" },
] });

describe("selection transforms", () => {
  it("attaches to the actual edge of a rotated thin shape, including after subsequent moves", async () => {
    const { data, created: { a, b, edge } } = await buildWhiteboardScene({ elements: [
      { type: "rectangle", ref: "a", x: 0, y: 0, width: 200, height: 20, angle: 45 },
      { type: "rectangle", ref: "b", x: 350, y: 0, width: 50, height: 20 },
      { type: "arrow", ref: "edge", fromRef: "a", toRef: "b" },
    ] });
    expect(get(data, edge).x).toBeCloseTo(100 + 10 * Math.SQRT2 + 6, 1);
    expect(get(data, edge).startBinding).toMatchObject({ elementId: a, fixedPoint: [0.55, 0] });
    const moved = edit(data, [{ op: "update_element", elementId: b, x: 420 }]);
    expect(get(moved.data, edge).x).toBeCloseTo(120.14, 1);
  });

  it("updates one free end of a rotated arrow without moving its other end", () => {
    const arrow = { id: "r", type: "arrow", width: 100, height: 0, points: [[0, 0], [100, 0]], x: 20, y: 20, angle: Math.PI / 2 };
    const { data } = edit({ elements: [arrow] }, [{ op: "update_element", elementId: "r", toPoint: [200, 150] }]);
    expect(get(data, "r")).toMatchObject({ angle: 0, x: 70, y: -30, points: [[0, 0], [130, 180]] });
  });

  it.each([true, false])("rotates a singly bound target without moving the opposite point (bound start: %s)", async boundStart => {
    const { data, created: { shape, edge } } = await buildWhiteboardScene({ elements: [
      { type: "rectangle", ref: "shape", x: 0, y: 0, width: 200, height: 20 },
      { type: "arrow", ref: "edge", ...(boundStart ? { fromRef: "shape", toPoint: [500, 10] } : { fromPoint: [500, 10], toRef: "shape" }) },
    ] });
    const rotated = edit(data, [{ op: "update_element", elementId: shape, angle: 45 }]).data;
    const arrow = get(rotated, edge);
    const points = worldArrowPoints(arrow);
    expect(points[boundStart ? 1 : 0]).toEqual([500, 10]);
    expect(points[boundStart ? 0 : 1][0]).toBeCloseTo(120.14, 1);
    expect(arrow[boundStart ? "startBinding" : "endBinding"]).toMatchObject({ elementId: shape, fixedPoint: [0.55, 0] });
    const restored = edit(rotated, [{ op: "update_element", elementId: shape, angle: 0 }]).data;
    expect(worldArrowPoints(get(restored, edge))[boundStart ? 0 : 1]).toEqual([206, 10]);
  });

  it("keeps a manual inside binding in the target's local coordinates", () => {
    const binding = { mode: "inside", elementId: "s", fixedPoint: [0.75, 0.5] };
    const arrow = { id: "r", type: "arrow", width: 350, height: 0, points: [[0, 0], [350, 0]], x: 150, y: 10, startBinding: binding };
    const shape = { ...rect("s", 0, 0, 200, 20), boundElements: [{ id: "r", type: "arrow" }] };
    const { data } = edit({ elements: [shape, arrow] }, [{ op: "update_element", elementId: "s", angle: 90 }]);
    expect(get(data, "r").startBinding).toEqual(binding);
    expect(worldArrowPoints(get(data, "r"))).toEqual([[100, 60], [500, 10]]);
  });

  it("routes an elbow in world space when the original straight arrow was rotated", () => {
    const arrow = { id: "r", type: "arrow", width: 100, height: 0, points: [[0, 0], [100, 0]], x: 20, y: 20, angle: 1.5708 };
    const { data } = edit({ elements: [arrow] }, [{ op: "update_element", elementId: "r", arrowType: "elbowed" }]);
    expect(get(data, "r")).toMatchObject({ angle: 0, x: 70, y: -30, elbowed: true, points: [[0, 0], [0, 100]] });
  });

  it.each([false, true])("keeps all orthogonal waypoints when switching to elbows (loop: %s)", loop => {
    const points = [[0, 0], [0, 100], [130, 100], [130, 0]];
    if (loop) points.push([0, 0]);
    const arrow = { id: "r", type: "arrow", width: 130, height: 100, points, x: 20, y: 20, angle: Math.PI / 2 };
    const { data } = edit({ elements: [arrow] }, [{ op: "update_element", elementId: "r", arrowType: "elbowed" }]);
    expect(worldArrowPoints(get(data, "r"))).toEqual(worldArrowPoints(arrow));
    expect(get(data, "r")).toMatchObject({ elbowed: true, width: 100, height: 130 });
  });

  it("switches stroke variability and smoothing in place while keeping the pressure samples", () => {
    const original = edit({}, [{ op: "draw", elementType: "freedraw", points: [[5, 4], [100, 80]], pressures: [0.3, 0.9], ref: "p" }]);
    const { data } = edit(original.data, [{ op: "update_element", elementId: original.created.p, variability: "constant", streamline: 0.75 }]);
    expect(data.elements[0]).toMatchObject({ pressures: [0.3, 0.9], strokeOptions: { variability: "constant", streamline: 0.75 } });
  });
  it("moves, resizes and rotates exact geometry, recenters labels, and keeps the bound arrow attached", async () => {
    const { data, created: { a, b, ab } } = await setup();
    const result = edit(data, [
      { op: "update_element", elementId: a, x: 20.5, y: -12, width: 200, height: 100, angle: 90, link: "https://example.com" },
      { op: "transform_elements", elementIds: [b], dx: 110, dy: 20 },
    ]);
    const shape = get(result.data, a), label = text(result.data, a);
    expect(shape).toMatchObject({ x: 20.5, y: -12, width: 200, height: 100, link: "https://example.com/" });
    expect(shape.angle).toBeCloseTo(Math.PI / 2, 4);
    expect(label.angle).toBe(shape.angle);
    expect(Number(label.x) + Number(label.width) / 2).toBeCloseTo(120.5, 0);
    expect(get(result.data, b)).toMatchObject({ x: 570, y: 20 });
    const arrow = get(result.data, ab);
    expect(bindingId(arrow.startBinding)).toBe(a);
    expect(bindingId(arrow.endBinding)).toBe(b);
    expect(arrow.x).toBeGreaterThan(170);
    expect(arrow.x).toBeLessThan(185);
    expect(Number(text(result.data, ab).x)).toBeGreaterThan(280);
    expect(get(data, a).x).toBe(0);
    const cleared = edit(result.data, [{ op: "update_element", elementId: a, link: "", text: "" }]);
    expect(get(cleared.data, a).link).toBeNull();
    expect(text(cleared.data, a)).toBeUndefined();
    expect(get(cleared.data, a).boundElements).toEqual([{ id: ab, type: "arrow" }]);
  });

  it("changes a labeled rectangle into an exact circle or square while retaining its ID, style and bindings", async () => {
    const { data, created: { a, ab } } = await setup();
    const { data: circle } = edit(data, [{ op: "update_element", elementId: a, elementType: "circle", height: 160 }]);
    expect(get(circle, a)).toMatchObject({ type: "ellipse", width: 160, height: 160, roundness: null });
    expect(text(circle, a).originalText).toBe("Start");
    expect(bindingId(get(circle, ab).startBinding)).toBe(a);
    const { data: square } = edit(circle, [{ op: "update_element", elementId: a, elementType: "square", text: "", width: 100, color: "blue" }]);
    expect(get(square, a)).toMatchObject({ type: "rectangle", width: 100, height: 100, roundness: null, backgroundColor: "#d0ebff" });
    expect(text(square, a)).toBeUndefined();
    expect(() => edit(data, [{ op: "update_element", elementId: a, height: 5 }])).toThrow(/label/);
  });

  it("transforms the whole group around its center, mirrors paths, and leaves nearby unselected strokes alone", async () => {
    const { data, created: { a, b, mark, other } } = await buildWhiteboardScene({ elements: [
      { ...rect("x", 0, 0), ref: "a", group: ["g"] }, { ...rect("y", 200, 0), ref: "b", group: ["g"] },
      { type: "freedraw", ref: "mark", points: [[10, 160], [25, 168], [45, 162]], pressures: [0.1, 0.5, 0.2] },
      { type: "line", ref: "other", points: [[11, 166], [25, 176]] },
    ] });
    const out = edit(data, [
      { op: "transform_elements", elementIds: [a, b], flip: "horizontal", width: 600, height: 90, dx: 10 },
      { op: "update_element", elementId: mark, flip: "vertical", width: 70, height: 16 },
    ]).data;
    expect(get(out, a)).toMatchObject({ x: 410, y: 0, width: 200, height: 90 });
    expect(get(out, b)).toMatchObject({ x: 10, y: 0, width: 200, height: 90 });
    expect(get(out, mark)).toMatchObject({ x: 10, y: 176, width: 70, height: 16, points: [[0, 0], [30, -16], [70, -4]], pressures: [0.1, 0.5, 0.2] });
    expect(get(out, other)).toEqual(get(data, other));
    const rotated = edit(out, [{ op: "transform_elements", elementIds: [b], angle: 90 }]).data;
    expect(get(rotated, a)).toMatchObject({ x: 210, y: 200 });
    expect(get(rotated, b)).toMatchObject({ x: 210, y: -200 });
  });

  it("keeps an image file and its scale on a flip", () => {
    const image = { ...rect("img", 40, 60), type: "image", scale: [1, -1], fileId: "pic" };
    const files = { pic: { id: "pic", mimeType: "image/png", dataURL: "/api/pages/files?key=note-files%2Fu%2F00000000-0000-4000-8000-000000000001.png" } };
    const out = edit({ elements: [image], files }, [{ op: "update_element", elementId: "img", flip: "horizontal", width: 150 }]);
    expect(out.data.elements[0]).toMatchObject({ id: "img", fileId: "pic", scale: [-1, -1], width: 150 });
    expect(out.data.files).toEqual(files);
  });

  it("aligns and distributes groups by their actual widths, preserving the outside edges", () => {
    const board = { elements: [
      { ...rect("a", 0, 0, 50), groupIds: ["g"] }, { ...rect("a2", 60, 5, 40), groupIds: ["g"] },
      rect("b", 120, 100, 60, 50), rect("c", 400, 75, 100, 70),
    ] };
    const ids = ["c", "a", "a2", "b"];
    const out = edit(board, [
      { op: "align_elements", elementIds: ids, align: "bottom" },
      { op: "distribute_elements", elementIds: ids, align: "horizontal" },
    ]).data;
    expect(out.elements.map((el) => [el.x, el.y])).toEqual([[0, 85], [60, 90], [220, 100], [400, 80]]);
    expect(() => edit(board, [{ op: "align_elements", elementIds: ["a", "a2"], align: "left" }])).toThrow(/at least two/);
    expect(() => edit(board, [{ op: "distribute_elements", elementIds: ["a", "c"], align: "vertical" }])).toThrow(/at least three/);
  });

  it("moves labels and grouped shapes by layer without affecting other frames or rewriting locked neighbors", async () => {
    const { data, created: { a, b, ab } } = await setup();
    const ids = (board: StoredWhiteboard) => board.elements.filter((el) => !isBoundText(el)).map((el) => el.id);
    const reorder = (board: StoredWhiteboard, layer: string) => edit(board, [{ op: "layer_elements", elementIds: [a], layer }]).data;
    get(data, b).locked = true;
    const next = reorder(data, "forward");
    expect(next.elements.map((el) => el.id)).toEqual([b, text(data, b).id, a, text(data, a).id, ab, text(data, ab).id]);
    expect(get(next, b)).toEqual(get(data, b));
    expect(ids(reorder(next, "front"))).toEqual([b, ab, a]);
    expect(ids(reorder(next, "backward"))).toEqual([a, b, ab]);
    expect(ids(reorder(next, "back"))).toEqual([a, b, ab]);
    expect(() => reorder(next, "unknown")).toThrow(/layer/);
  });

  it("preserves frames and their members for explicit resizing, movement and copies", async () => {
    const board = edit({ elements: [] }, [
      { op: "add_frame", ref: "f", x: 0, y: 0, width: 500, height: 480 },
      { op: "draw", ref: "s", elementType: "square", frameId: "f", x: 60, y: 60, width: 120, text: "X" },
      { op: "update_element", elementId: "f", x: 50, y: 100, width: 320, height: 250 },
      { op: "duplicate_elements", elementIds: ["f", "s"], dx: 400, ref: "copy" },
    ]);
    const { data, created: { f, s, copy } } = board;
    expect(get(data, f)).toMatchObject({ width: 320, height: 250, x: 50, y: 100 });
    expect(get(data, s)).toMatchObject({ x: 110, y: 160, frameId: f });
    expect(get(data, copy)).toMatchObject({ x: 450, y: 100 });
    const members = data.elements.filter((el) => el.frameId === copy);
    expect(members).toHaveLength(2);
    for (const item of members) expect(containsBox(elementBounds(get(data, copy)), elementBounds(item))).toBe(true);
    expect(() => edit(data, [{ op: "update_element", elementId: f, width: 100 }])).toThrow(/contain/);
    expect(() => edit(data, [{ op: "align_elements", elementIds: [s, copy], align: "top" }])).toThrow(/same frame/);
  });
});

describe("content and relationship edits", () => {
  it("copies references only within a selection, uses fresh group IDs, and makes a follow-up ref usable", async () => {
    const { data, created: { a, b, ab } } = await setup();
    const result = edit(data, [
      { op: "group_elements", elementIds: [a, b] },
      { op: "duplicate_elements", elementIds: [a], dx: 120, dy: 500, ref: "first" },
      { op: "update_element", elementId: "first", text: "Copy" },
    ]);
    const copy = get(result.data, result.created.first);
    expect(copy.groupIds).not.toEqual(get(result.data, a).groupIds);
    expect(copy).toMatchObject({ x: 120, y: 500 });
    expect(text(result.data, copy.id).originalText).toBe("Copy");
    expect(text(result.data, a).originalText).toBe("Start");
    const arrow = result.data.elements.find((el) => el.type === "arrow" && el.id !== ab)!;
    expect(bindingId(arrow.startBinding)).toBe(copy.id);
    expect(bindingId(arrow.endBinding)).not.toBe(b);
    expect(copy.boundElements).toContainEqual({ type: "arrow", id: arrow.id });
    expect(text(result.data, arrow.id).originalText).toBe("link");
    const one = edit(data, [{ op: "duplicate_elements", elementIds: [a], ref: "solo" }]);
    expect(get(one.data, one.created.solo).boundElements).toEqual([{ type: "text", id: text(one.data, one.created.solo).id }]);
  });

  it("fits edited text, uses pixel sizes, respects alignment, and validates links", async () => {
    const { data, created: { a } } = await setup();
    const out = edit(data, [
      { op: "update_element", elementId: a, textAlign: "right", verticalAlign: "bottom", fontSize: "23", fontFamily: "code", textColor: "red", link: "mailto:a@example.com" },
      { op: "update_element", elementId: a, text: "Stop", width: 180 },
    ]).data;
    expect(get(out, a)).toMatchObject({ width: 180, link: "mailto:a@example.com" });
    expect(text(out, a)).toMatchObject({ originalText: "Stop", textAlign: "right", verticalAlign: "bottom", fontSize: 23, fontFamily: 8, strokeColor: "#e03131" });
    expect(Number(text(out, a).x)).toBeGreaterThan(80);
    for (const link of ["javascript:alert(1)", "https://x.invalid/api/pages/files?key=secret", "file:///a", "/app?page=a", "data:image/png"]) {
      expect(() => edit(data, [{ op: "update_element", elementId: a, link }])).toThrow(WhiteboardEditError);
    }
  });

  it("rebinds and detaches arrow ends across subsequent moves, retaining arrow labels and styles", async () => {
    const { data, created: { a, b, ab } } = await setup();
    const out = edit(data, [
      { op: "draw", elementType: "square", width: 100, x: 300, y: 120, ref: "c" },
      { op: "update_element", elementId: ab, toId: "c", arrowType: "elbowed", startArrowhead: "dot" },
      { op: "update_element", elementId: "c", y: 240 },
    ]);
    const arrow = get(out.data, ab);
    expect(arrow).toMatchObject({ elbowed: true, startArrowhead: "dot", endBinding: { elementId: out.created.c } });
    expect(get(out.data, b).boundElements).not.toContainEqual({ id: ab, type: "arrow" });
    expect(get(out.data, out.created.c).boundElements).toContainEqual({ id: ab, type: "arrow" });
    expect(text(out.data, ab).originalText).toBe("link");
    const path = arrow.points as [number, number][];
    expect(path.every(([x, y], i) => !i || path[i - 1][0] === x || path[i - 1][1] === y)).toBe(true);
    const next = edit(out.data, [{ op: "update_element", elementId: ab, fromPoint: [10, 20], toPoint: [90, 70], arrowType: "round" }]);
    expect(get(next.data, ab)).toMatchObject({ x: 10, y: 20, points: [[0, 0], [80, 50]], startBinding: null, endBinding: null, roundness: { type: 2 } });
    expect(get(next.data, a).boundElements).not.toContainEqual({ id: ab, type: "arrow" });
  });

  it("keeps existing bends when switching to a curved arrow and validates pen pressures", async () => {
    const { data, created: { ab } } = await setup();
    const arrow = get(data, ab);
    const points = [[0, 0], [100, -50], [Number(arrow.width), 0]];
    arrow.points = points;
    const out = edit(data, [{ op: "update_element", elementId: ab, arrowType: "round" }]);
    expect(get(out.data, ab)).toMatchObject({ points, roundness: { type: 2 }, startBinding: arrow.startBinding, endBinding: arrow.endBinding });
    const strokes = [{ op: "draw", elementType: "freedraw", ref: "p", points: [[0, 0], [2, 2]] }];
    expect(() => edit({}, [...strokes, { op: "update_element", elementId: "p", pressures: [2] }])).toThrow(/pressure/);
    expect(edit({}, [...strokes, { op: "update_element", elementId: "p", pressures: [0, 0.5] }]).data.elements[0]).toMatchObject({ pressures: [0, 0.5], simulatePressure: false });
  });

  it("redraws and reopens a polygon with validated absolute and relative points", () => {
    const out = edit({ elements: [] }, [
      { op: "draw", elementType: "line", points: [[0, 0], [12, 12]], ref: "line" },
      { op: "update_element", elementId: "line", x: 11, y: 20, points: [[2, 2], [12, 22], [32, 2]], closed: true },
    ]);
    expect(out.data.elements[0]).toMatchObject({ polygon: true, x: 13, y: 22, width: 30, height: 20, points: [[0, 0], [10, 20], [30, 0], [0, 0]] });
    const next = edit(out.data, [{ op: "update_element", elementId: out.created.line, closed: false }]);
    expect(next.data.elements[0]).toMatchObject({ polygon: false, x: 13, y: 22, points: [[0, 0], [10, 20], [30, 0]] });
  });

  it.each([
    "cornell\n学习笔记\n主题\n线索\n笔记\n总结", "venn\nComparaison\nChat\nChien\nDeux",
    "comparison\nCompare\nAspect\nA\nB\nSize\nCost\nValue", "timeline\n時系列\n日付\n春\n夏\n秋\n冬",
    "mindmap\nAnimals\nCats\nDogs\nFish",
  ])("uses native templates with supplied labels in create and edit: %s", async (source) => {
    const created = await buildWhiteboardScene({ elements: [{ type: "template", text: source, ref: "t" }] });
    const inserted = edit({ elements: [] }, [{ op: "add_template", text: source, ref: "t" }]);
    for (const board of [created, inserted]) {
      const root = get(board.data, board.created.t);
      if (source.startsWith("mindmap")) {
        expect(readMindmapTrees(board.data.elements as SceneElement[]).get(root.id)?.nodes.size).toBe(4);
      } else {
        expect(root).toMatchObject({ type: "frame", name: source.split("\n")[1] });
        expect(board.data.elements.every((el) => el.id === root.id || el.frameId === root.id)).toBe(true);
      }
      expect(board.data.elements.some((el) => el.originalText === source.split("\n").at(-1))).toBe(true);
    }
  });

  it("moves and duplicates entire mind maps, with independent hidden topics, and can expand a copy or change direction", async () => {
    const { data, created: { root } } = await buildWhiteboardScene({ elements: [{ type: "mindmap", ref: "root", source: "Animals\n  Cats\n    Tiger\n  Dogs" }] });
    const collapsed = edit(data, [{ op: "set_mindmap", elementId: root, collapsed: true, direction: "both" }]);
    expect(mindmapDataOf(get(collapsed.data, root).customData)).toMatchObject({ direction: "both", collapsed: true });
    const out = edit(collapsed.data, [
      { op: "transform_elements", elementIds: [root], dx: 20 },
      { op: "duplicate_elements", elementIds: [root], dx: 900, ref: "copy" },
      { op: "set_mindmap", elementId: "copy", collapsed: false },
    ]);
    const trees = readMindmapTrees(out.data.elements as SceneElement[]);
    expect(trees.get(root)?.nodes.size).toBe(1);
    expect(trees.get(out.created.copy)?.nodes.size).toBe(4);
    expect(get(out.data, root).x).toBe(Number(get(data, root).x) + 20);
    expect(() => edit(out.data, [{ op: "update_element", elementId: root, width: 400 }])).toThrow(/mind map/);
  });

  it("enforces bounds, arrow attachments, locks and frame containment without mutating the input", async () => {
    const { data, created: { a, ab } } = await setup();
    const original = structuredClone(data);
    for (const op of [
      { op: "update_element", elementId: a, width: -10 }, { op: "update_element", elementId: a, x: 50000 },
      { op: "transform_elements", elementIds: [a], dx: Infinity },
      { op: "transform_elements", elementIds: [a], dx: 5, x: 10 },
      { op: "transform_elements", elementIds: [ab], dx: 1 }, { op: "update_element", elementId: ab, toId: a },
      { op: "duplicate_elements", elementIds: [a], dy: NaN },
      { op: "layer_elements", elementIds: ["missing"], layer: "back" },
    ]) expect(() => edit(data, [op])).toThrow(WhiteboardEditError);
    expect(data).toEqual(original);
    get(data, ab).locked = true;
    expect(() => edit(data, [{ op: "update_element", elementId: a, x: -50 }])).toThrow(/locked/);
    text(data, a).locked = true;
    for (const op of ["transform_elements", "duplicate_elements", "layer_elements", "align_elements", "distribute_elements"]) {
      expect(() => edit(data, [{ op, elementIds: [a], dx: 10, layer: "front" }])).toThrow(/locked/);
    }
    const frame = { ...rect("f", 0, 0, 160, 120), type: "frame", locked: true };
    const items = { elements: [frame, { ...rect("s", 10, 5, 140, 110), frameId: "f" }] };
    expect(() => edit(items, [{ op: "update_element", elementId: "s", angle: 45 }])).toThrow(/locked/);
    const lock: WhiteboardEditOp = { op: "update_element", elementId: "s", locked: true };
    expect(get(edit(items, [lock]).data, "s").locked).toBe(true);
    expect(() => edit(items, [lock, { ...lock, locked: false }])).toThrow(/locked/);
  });
});
