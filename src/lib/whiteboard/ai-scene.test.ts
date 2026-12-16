import { describe, expect, it } from "vitest";
import { validateCanvasData } from "@/lib/canvas-document";
import { applyWhiteboardEdits, applyWhiteboardEditsAsync } from "./ai-edit";
import { containsBox, elementBounds, FRAME_PADDING, FRAME_TOP_PADDING, WhiteboardEditError } from "./ai-layout";
import { buildWhiteboardScene } from "./ai-scene";
import { drawingBounds } from "./ai-drawing";
import { readMindmapTrees, type SceneElement } from "./mindmap/editing";
import { type StoredWhiteboard, type WhiteboardElement } from "./scene";

const rectangle = { type: "rectangle", x: 0, y: 0, width: 120, height: 90 };
const person = [
  { type: "ellipse", x: 80, y: 20, width: 40, height: 40, backgroundColor: "#ffe8cc" },
  { type: "line", points: [[100, 60], [100, 120]] },
  { type: "line", points: [[60, 100], [100, 75], [140, 100]] },
  { type: "line", points: [[65, 180], [100, 120], [135, 180]] },
  { type: "freedraw", points: [[92, 44], [100, 49], [108, 44]] },
].map((part) => ({ ...part, group: "person" }));

async function draw(...elements: unknown[]) {
  return (await buildWhiteboardScene({ elements })).data.elements;
}

function checkScene(data: StoredWhiteboard) {
  expect(validateCanvasData("whiteboard", data).filePaths).toEqual([]);
  expect(data).toEqual(JSON.parse(JSON.stringify(data)));
  const ids = new Set(data.elements.map((el) => el.id));
  expect(ids.size).toBe(data.elements.length);
  for (const el of data.elements) {
    if (el.containerId) expect(ids.has(String(el.containerId))).toBe(true);
    for (const ref of (el.boundElements ?? []) as { id: string }[]) expect(ids.has(ref.id)).toBe(true);
    for (const binding of [el.startBinding, el.endBinding]) {
      if (!binding) continue;
      const target = data.elements.find((other) => other.id === (binding as { elementId: string }).elementId);
      expect(target?.boundElements).toContainEqual({ type: "arrow", id: el.id });
    }
  }
}

describe("editable whiteboard scenes", () => {
  it("draws a grouped person with joined limbs, pen details, z order and no diagram boxes", async () => {
    const { data } = await buildWhiteboardScene({ canvas: { grid: true, backgroundColor: "#fffbeb80" }, elements: person });
    checkScene(data);
    expect(data.appState).toEqual({ viewBackgroundColor: "#fffbeb80", gridModeEnabled: true });
    expect(data.elements.map((el) => el.type)).toEqual(["ellipse", "line", "line", "line", "freedraw"]);
    expect(data.elements[1]).toMatchObject({ x: 100, y: 60, width: 0, height: 60, points: [[0, 0], [0, 60]] });
    expect(data.elements[3]).toMatchObject({ x: 65, y: 180, width: 70, height: 60, points: [[0, 0], [35, -60], [70, 0]] });
    for (const el of data.elements) {
      expect(el.groupIds).toHaveLength(1);
      expect(el.groupIds).toEqual(data.elements[0].groupIds);
      expect(el.roughness).toBe(0);
    }
  });

  it.each(["rectangle", "diamond", "ellipse"])("keeps %s styles, rotation, grouping, label and link", async (type) => {
    const [shape, label] = await draw({
      ...rectangle, type, width: 230, height: 160, group: ["a", "a", "b"], angle: 30, roughness: 2,
      color: "blue", strokeColor: "#123", strokeWidth: "bold", strokeStyle: "dotted", backgroundColor: "#eeffdd80",
      fillStyle: "cross-hatch", opacity: 65, roundness: "round", locked: true, link: "https://example.com/docs",
      label: "Idea", fontFamily: "hand", textAlign: "right", verticalAlign: "bottom", textColor: "red", fontSize: "large",
    });
    expect(shape).toMatchObject({
      type, strokeColor: "#123", strokeWidth: 4, strokeStyle: "dotted", backgroundColor: "#eeffdd80", roughness: 2,
      opacity: 65, fillStyle: "cross-hatch", locked: true, link: "https://example.com/docs",
    });
    expect(shape.angle).toBeCloseTo(Math.PI / 6, 4);
    expect(shape.groupIds).toHaveLength(2);
    expect(label).toMatchObject({
      containerId: shape.id, type: "text", originalText: "Idea", fontSize: 28, fontFamily: 5, locked: true,
      textAlign: "right", verticalAlign: "bottom", strokeColor: "#e03131", groupIds: shape.groupIds, opacity: 65,
    });
  });

  it("normalizes curves, absolute and relative lines, and explicitly or implicitly closed polygons", async () => {
    const points = [[10, 10], [90, -20], [0, 25]];
    const [curve, triangle, closed] = await draw(
      { type: "line", points, x: 400, roundness: "round", strokeStyle: "dashed", roughness: 1 },
      { type: "line", points, x: 20, y: 30, closed: true, fillStyle: "hachure", backgroundColor: "yellow" },
      { type: "line", points: [...points, [10.1, 10.2]], roundness: "sharp" },
    );
    expect(curve).toMatchObject({
      points: [[0, 0], [80, -30], [-10, 15]], width: 90, height: 45, x: 10, y: 10,
      roundness: { type: 2 }, polygon: false, strokeStyle: "dashed", roughness: 1,
    });
    expect(triangle).toMatchObject({ x: 30, y: 40, polygon: true, fillStyle: "hachure", backgroundColor: "#fff3bf" });
    for (const line of [triangle, closed]) expect(line.points).toEqual([[0, 0], [80, -30], [-10, 15], [0, 0]]);
    expect(closed).toMatchObject({ roundness: null, polygon: true });
  });

  it("keeps both endpoints of straight constant-width strokes", async () => {
    const points = [[10, 20], [110, 20]];
    const [pen, marker] = await draw(
      { type: "freedraw", points, variability: "constant", streamline: 0.6 },
      { type: "highlighter", points },
    );
    for (const stroke of [pen, marker]) expect(stroke).toMatchObject({
      points: [[0, 0], [100, 0]], strokeOptions: { variability: "constant", streamline: 0 },
    });
  });

  it("creates native pressure-sensitive pen and fixed-width highlighter strokes", async () => {
    const points = [[10, 20], [30, 10], [20, 45]];
    const [pen, marker, fallback] = await draw(
      { type: "freedraw", points, pressures: [0.2, 1, 0.1] },
      { type: "highlighter", points, x: 5, y: -10 },
      { type: "freedraw", points, pressures: [1, 2], strokeWidth: "thin", opacity: 0 },
    );
    expect(pen).toMatchObject({
      type: "freedraw", x: 10, y: 20, width: 20, height: 35, strokeWidth: 1, opacity: 100,
      pressures: [0.2, 1, 0.1], simulatePressure: false, strokeOptions: { variability: "variable", streamline: 0.5 },
    });
    expect(marker).toMatchObject({
      type: "freedraw", x: 15, y: 10, width: 20, height: 35, strokeWidth: 4, opacity: 40, strokeColor: "#ffd43b",
      pressures: [], simulatePressure: true, strokeOptions: { variability: "constant", streamline: 0.5 },
    });
    expect(fallback).toMatchObject({ strokeWidth: 0.5, opacity: 0, simulatePressure: true, pressures: [] });
  });

  it("binds either or both ends, including forward refs, and preserves free points, labels and arrowheads", async () => {
    const { data } = await buildWhiteboardScene({ elements: [
      { type: "arrow", fromRef: "a", toRef: "b", arrowType: "elbowed", startArrowhead: "bar", endArrowhead: "triangle", text: "go" },
      { ...rectangle, ref: "a" },
      { ...rectangle, type: "ellipse", x: 320, y: 100, ref: "b" },
      { type: "arrow", fromRef: "a", toPoint: [45, 200], endArrowhead: "none" },
      { type: "arrow", fromPoint: [270, 12], toRef: "b", startArrowhead: "dot" },
      { type: "arrow", x: 10, y: 10, points: [[2, 3], [50, 4], [25, 10]], arrowType: "round" },
    ] });
    checkScene(data);
    const [both, start, end, free] = data.elements.filter((el) => el.type === "arrow");
    const [a, b] = data.elements.filter((el) => el.type === "rectangle" || el.type === "ellipse");
    expect(both).toMatchObject({
      startBinding: { elementId: a.id }, endBinding: { elementId: b.id }, elbowed: true,
      startArrowhead: "bar", endArrowhead: "triangle",
    });
    expect(both.x).toBeGreaterThan(120);
    expect(both.points).toHaveLength(4);
    expect(data.elements.find((el) => el.containerId === both.id)).toMatchObject({ text: "go" });
    expect(start).toMatchObject({ startBinding: { elementId: a.id }, endBinding: null, endArrowhead: null });
    const [dx, dy] = (start.points as number[][]).at(-1)!;
    expect([Number(start.x) + dx, Number(start.y) + dy]).toEqual([45, 200]);
    expect(end).toMatchObject({ x: 270, y: 12, startBinding: null, endBinding: { elementId: b.id }, startArrowhead: "dot" });
    expect(free).toMatchObject({ x: 12, y: 13, width: 48, height: 7, points: [[0, 0], [48, 1], [23, 7]], roundness: { type: 2 }, endArrowhead: "arrow" });
  });

  it("wraps free text and keeps the original and the sticky-note defaults", async () => {
    const text = "This long paragraph needs wrapping to fit.";
    const [free, sticky, label] = await draw(
      { type: "text", x: 0, y: 40, text, width: 130, fontSize: 20, fontFamily: "code", textAlign: "center", link: "mailto:user@example.com" },
      { type: "stickynote", x: 10, y: -60, text: "Reminder", fontSize: "small" },
    );
    expect(free).toMatchObject({ x: 0, y: 40, originalText: text, fontFamily: 8, width: 130, autoResize: false, link: "mailto:user@example.com" });
    expect(free.text).toContain("\n");
    expect(free.height).toBeGreaterThan(25);
    expect(sticky).toMatchObject({ strokeColor: "#e67700", backgroundColor: "#fff3bf" });
    expect(label).toMatchObject({ containerId: sticky.id, fontFamily: 6, originalText: "Reminder" });
  });

  it("fits frames to all children, including bound labels, preserving zero explicit origins", async () => {
    const [shape, text, frame, fixed] = await draw(
      { ...rectangle, text: "Hi", frameRef: "f" },
      { type: "frame", name: "Auto", ref: "f" },
      { type: "frame", name: "Fixed", ref: "g", x: 0, y: 0, width: 500, height: 400 },
    );
    expect(shape.frameId).toBe(frame.id);
    expect(text.frameId).toBe(frame.id);
    expect(frame).toMatchObject({ x: -FRAME_PADDING, y: -FRAME_TOP_PADDING, width: 120 + 2 * FRAME_PADDING, height: 90 + FRAME_TOP_PADDING + FRAME_PADDING });
    expect(fixed).toMatchObject({ x: 0, y: 0, width: 500, height: 400 });
  });

  it("auto-places diagrams inside an explicit frame and binds arrows after translating the targets", async () => {
    const { data, created } = await buildWhiteboardScene({
      elements: [
        { type: "frame", name: "Study", ref: "f", x: 600, y: 10, width: 900, height: 400 },
        { type: "arrow", fromRef: "origin", toRef: "topic" },
        { type: "mindmap", ref: "topic", frameRef: "f", source: "Patterns\n  Stars" },
        { ...rectangle, ref: "origin" },
      ],
    });
    const [frame, arrow] = data.elements;
    const inside = data.elements.filter((el) => el.frameId === created.f);
    expect(containsBox(elementBounds(frame), drawingBounds(inside))).toBe(true);
    expect(arrow.endBinding).toMatchObject({ elementId: created.topic });
    expect(Number(arrow.x) + Number(arrow.width)).toBeGreaterThan(600);
    checkScene(data);
  });

  it("builds cards only from trusted metadata", async () => {
    const card = { type: "pageCard", x: 20, y: 60, pageId: "mine", text: "Fake", link: "https://bad.invalid" };
    await expect(draw(card)).rejects.toThrow(/pageId/);
    const allowedPages = [{ id: "mine", kind: "note" as const, title: "Biology", icon: "🌱" }];
    await expect(buildWhiteboardScene({ elements: [{ ...card, pageId: "other" }] }, { allowedPages })).rejects.toThrow(/pageId/);
    const { data } = await buildWhiteboardScene({ elements: [card] }, { allowedPages });
    expect(data.elements[0]).toMatchObject({ type: "rectangle", link: "/app?view=pages&page=mine", customData: { notefablePage: { id: "mine", kind: "note" } } });
    expect(data.elements[1].originalText).toBe("🌱 Biology");
  });

  it("places native maps, repeated editable Mermaid diagrams and a structured board outside an explicit drawing", async () => {
    const diagram = { type: "mermaid", source: "flowchart LR\n A[Start] --> B[End]" };
    const { data, created } = await buildWhiteboardScene({
      elements: [
        { type: "mindmap", ref: "root", source: "Root\n  Alpha\n  Beta", direction: "both", frameRef: "f" },
        { type: "frame", name: "Map", ref: "f" },
        diagram, diagram, ...person,
      ],
      board: {
        frames: [{ ref: "todo", name: "To do" }],
        items: [{ type: "stickynote", text: "Plan", ref: "plan", frameRef: "todo" }],
      },
    });
    checkScene(data);
    const trees = readMindmapTrees(data.elements as SceneElement[]);
    expect(trees.size).toBe(1);
    expect(trees.get(created.root)?.root.id).toBe(created.root);
    const child = data.elements.filter((el) => el.frameId === created.f);
    expect(child.some((el) => el.customData)).toBe(true);
    const map = drawingBounds(child);
    expect(map.x).toBeGreaterThan(140);
    const labels = data.elements.filter((el) => el.originalText === "Start");
    expect(labels).toHaveLength(2);
    expect(labels[0].x).toBeGreaterThan(map.x + map.width);
    expect(labels[1].x).toBeGreaterThan(Number(labels[0].x));
    expect(data.elements.find((el) => el.id === created.todo)?.x).toBeGreaterThan(Number(labels[1].x));
  });

  it.each([
    ["mindmap", "mindmap\n  Topic\n    Leaf"],
    ["mermaid", "flowchart TD\n A --> B"],
  ])("moves the whole %s to a specified top left", async (type, source) => {
    const parts = await draw({ type, source, x: -123, y: 200, direction: "right" });
    expect(drawingBounds(parts)).toMatchObject({ x: -123, y: 200 });
  });

  it("cleans text and refuses unsupported fields that would create unsafe content", async () => {
    const [label] = await draw({ type: "text", text: "data:image/png\u0000\ud801\n/api/pages/files?key=abc", x: 0, y: 0, customData: { notefablePage: { id: "evil" } } });
    expect(label.originalText).toBe("data :image/png\n/api/pages/files ?key=abc");
    expect(label.customData).toBeFalsy();
    for (const link of ["data:fake", "/api/pages/files?key=foo", "javascript:bad()", "/app?page=foo", "example.com"]) {
      await expect(draw({ ...rectangle, link })).rejects.toThrow(WhiteboardEditError);
    }
    await expect(buildWhiteboardScene({ canvas: { grid: "true" }, elements: [rectangle] })).rejects.toThrow(/grid/);
    await expect(buildWhiteboardScene({ canvas: { backgroundColor: "#abcd" }, elements: [rectangle] })).rejects.toThrow(/color/);
  });

  it("rejects invalid geometry, refs, styles, point counts and unsafe scene sizes", async () => {
    for (const invalid of [
      { ...rectangle, x: Infinity }, { ...rectangle, height: -1 }, { ...rectangle, width: NaN }, { ...rectangle, y: -50001 },
      { ...rectangle, strokeWidth: 17 }, { ...rectangle, roughness: 3 }, { ...rectangle, opacity: 120 },
      { ...rectangle, frameRef: "missing" }, { type: "arrow", fromRef: "fake", toPoint: [0, 0] },
      { type: "line", points: [[0, 0]] }, { type: "line", points: [[0, 0], [1, 2, 3]] },
      { type: "line", x: 40000, y: 0, points: [[0, 0], [20000, 30]] },
      { type: "freedraw", points: Array(2001).fill([0, 0]) }, { type: "image" }, { type: "iframe" },
    ]) await expect(draw(invalid)).rejects.toThrow(WhiteboardEditError);
    await expect(draw(...Array(3001).fill(rectangle))).rejects.toThrow(/3,000/);
    await expect(draw({ ...rectangle, ref: "a" }, { ...rectangle, ref: "a" })).rejects.toThrow(/Duplicate/);
    await expect(draw()).rejects.toThrow(/at least one/);
  });
});

describe("drawing edits", () => {
  it("preserves geometry and groups, updates styles and binds to refs without flattening elbows", async () => {
    const result = applyWhiteboardEdits({ elements: [] }, [
      { op: "set_canvas", color: "white", grid: false },
      { op: "draw", elementType: "rectangle", ref: "body", x: 0, y: 0, width: 120, height: 90, text: "A", group: "g" },
      { op: "draw", elementType: "highlighter", group: "g", points: [[0, 25], [120, 25]] },
      { op: "draw", elementType: "ellipse", x: 300, y: 120, width: 70, height: 70, ref: "end" },
      { op: "draw", elementType: "arrow", arrowType: "elbowed", fromId: "body", toId: "end", ref: "arrow" },
      { op: "update_element", elementId: "body", backgroundColor: "#abc", strokeWidth: "thin", fillStyle: "hachure", roughness: 1, roundness: "round", opacity: 60, angle: 15, fontFamily: "code" },
      { op: "update_element", elementId: "arrow", startArrowhead: "dot", endArrowhead: "bar" },
    ]);
    checkScene(result.data);
    const [body, label, marker, , arrow] = result.data.elements;
    expect(body).toMatchObject({ backgroundColor: "#abc", strokeWidth: 1, fillStyle: "hachure", roughness: 1, roundness: { type: 3 }, opacity: 60 });
    expect(body.angle).toBeCloseTo(Math.PI / 12, 4);
    expect(label).toMatchObject({ groupIds: body.groupIds, fontFamily: 8, angle: body.angle, opacity: 60 });
    expect(marker.groupIds).toEqual(body.groupIds);
    expect(arrow).toMatchObject({ startArrowhead: "dot", endArrowhead: "bar", elbowed: true });
    expect(arrow.points).toHaveLength(4);
    expect(result.data.appState).toEqual({ viewBackgroundColor: "#ffffff", gridModeEnabled: false });
  });

  it("inserts native maps and diagrams, supports near/placement, and allows further editing by ref", async () => {
    const result = await applyWhiteboardEditsAsync({ elements: [] }, [
      { op: "add_frame", text: "Work", ref: "work" },
      { op: "add_mindmap", text: "Research\n  Tasks", ref: "root", frameId: "work" },
      { op: "add_mindmap_child", elementId: "root", text: "Topics" },
      { op: "add_diagram", text: "flowchart LR\n A --> B", nearId: "work", placement: "below" },
    ]);
    checkScene(result.data);
    const frame = result.data.elements.find((el) => el.type === "frame")!;
    const inFrame = result.data.elements.filter((el) => el.frameId === frame.id);
    expect(inFrame.some((el) => el.originalText === "Topics")).toBe(true);
    expect(containsBox(elementBounds(frame), drawingBounds(inFrame))).toBe(true);
    const below = result.data.elements.filter((el) => el.id !== frame.id && !el.frameId);
    expect(drawingBounds(below).y).toBeGreaterThanOrEqual(Number(frame.y) + Number(frame.height));
  });

  it("rejects updates to locked elements, bound text and drawing outside a locked frame", async () => {
    const [shape, label] = await draw({ ...rectangle, text: "Test" });
    const update = (elements: WhiteboardElement[], style: object) => applyWhiteboardEdits({ elements }, [{ op: "update_element", elementId: shape.id, ...style }]);
    for (const style of [{ fontFamily: "code" }, { textColor: "#ffffff" }, { angle: 30 }]) {
      expect(() => update([shape, { ...label, locked: true }], style)).toThrow(/locked/);
    }
    expect(() => update([{ ...shape, locked: true }, label], { opacity: 1 })).toThrow(/locked/);
    const [frame] = await draw({ ...rectangle, type: "frame", ref: "f", name: "Fixed", locked: true });
    expect(() => applyWhiteboardEdits({ elements: [frame] }, [
      { op: "draw", elementType: "line", frameId: frame.id, points: [[100, 100], [250, 250]] },
    ])).toThrow(/locked/);
  });

  it("preserves ordinary mid-text 'data:', supports textColor/round arrows, rejects transparent canvas, and ignores incompatible frame/text styles", async () => {
    const { data } = await buildWhiteboardScene({
      elements: [
        { type: "text", x: 10, y: 10, text: "Raw data: 42" },
        { type: "stickynote", x: 10, y: 80, text: "Note" },
        { type: "arrow", points: [[0, 0], [100, 50]], roundness: "round" },
      ],
    });
    checkScene(data);
    expect(data.elements[0]).toMatchObject({ originalText: "Raw data: 42" });
    expect(data.elements[1]).toMatchObject({ type: "stickynote", strokeColor: "#e67700", backgroundColor: "#fff3bf" });
    const arrow = data.elements.find((el) => el.type === "arrow")!;
    expect(arrow.roundness).toEqual({ type: 2 });

    await expect(buildWhiteboardScene({ canvas: { backgroundColor: "transparent" }, elements: [rectangle] })).rejects.toThrow(/opaque/i);

    const edited = applyWhiteboardEdits({ elements: [] }, [
      { op: "draw", elementType: "rectangle", ref: "r", x: 0, y: 0, width: 140, height: 80, text: "Box" },
      { op: "draw", elementType: "text", ref: "t", x: 0, y: 120, text: "Label" },
      { op: "add_frame", ref: "f", text: "Group" },
      { op: "update_element", elementId: "r", textColor: "#ffffff" },
      { op: "update_element", elementId: "t", backgroundColor: "#ff0000", fillStyle: "hachure", strokeWidth: 4, roundness: "round" },
      { op: "update_element", elementId: "f", backgroundColor: "#ff0000", angle: 45, opacity: 50 },
    ]);
    checkScene(edited.data);
    const boxLabel = edited.data.elements.find((el) => el.type === "text" && el.containerId);
    expect(boxLabel?.strokeColor).toBe("#ffffff");
    const freeText = edited.data.elements.find((el) => el.type === "text" && !el.containerId);
    expect(freeText?.backgroundColor).toBe("transparent");
    const frameEl = edited.data.elements.find((el) => el.type === "frame");
    expect(frameEl?.angle).toBe(0);
    expect(frameEl?.opacity).toBe(100);
  });

  it("handles cross-review edge cases: untitled pageCard, strict null endArrowhead, locked bound arrow, freedraw color, free text styles, bound label inheritance, elbowed face exit, and non-text draw summary", async () => {
    // 1. Untitled pageCard uses displayPageTitle translator signature
    const untitledCard = await buildWhiteboardScene(
      { elements: [{ type: "pageCard", x: 0, y: 0, pageId: "p1" }] },
      { allowedPages: [{ id: "p1", kind: "note", title: "Untitled", icon: null }] },
    );
    expect(untitledCard.data.elements[1].originalText).toBe("📄 New page");

    // 2. endArrowhead: null defaults to "arrow", while "none" removes the arrowhead
    const [defaultArrow, headlessArrow] = await draw(
      { type: "arrow", points: [[0, 0], [100, 0]], endArrowhead: null },
      { type: "arrow", points: [[0, 40], [100, 40]], endArrowhead: "none" },
    );
    expect(defaultArrow.endArrowhead).toBe("arrow");
    expect(headlessArrow.endArrowhead).toBeNull();

    // 3. Free text honors textColor and ignores incompatible shape styles
    const [coloredText] = await draw({
      type: "text", x: 10, y: 20, text: "Accent", textColor: "#ff0000",
      backgroundColor: "#00ff00", fillStyle: "hachure", strokeWidth: 8, roundness: "round",
    });
    expect(coloredText).toMatchObject({ strokeColor: "#ff0000", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, roundness: null });

    // 4. Bound elbowed arrow exits perpendicular to the bound face even when edge gap < vertical offset
    const { data: elbowData } = await buildWhiteboardScene({
      elements: [
        { type: "rectangle", ref: "left", x: 0, y: 0, width: 200, height: 60 },
        { type: "rectangle", ref: "right", x: 210, y: 40, width: 200, height: 60 },
        { type: "arrow", fromRef: "left", toRef: "right", arrowType: "elbowed" },
      ],
    });
    checkScene(elbowData);
    const elbowArrow = elbowData.elements.find((el) => el.type === "arrow")!;
    const elbowPts = elbowArrow.points as [number, number][];
    expect(elbowPts).toHaveLength(4);
    expect(elbowPts[1][1]).toBe(0); // horizontal exit perpendicular to right face

    // 5. Drawing a locked arrow bound to a locked element is rejected cleanly
    const [lockedBox, unlockedBox] = await draw(
      { type: "rectangle", x: 0, y: 0, width: 100, height: 60, locked: true },
      { type: "rectangle", x: 240, y: 0, width: 100, height: 60 },
    );
    expect(() => applyWhiteboardEdits({ elements: [lockedBox, unlockedBox] }, [
      { op: "draw", elementType: "arrow", fromId: lockedBox.id, toId: unlockedBox.id, locked: true },
    ])).toThrow(/locked/);

    // 6. update_element color on freedraw/highlighter stays stroke-only; adding bound text inherits angle & opacity; non-text draw summarizes as (empty)
    const edited = applyWhiteboardEdits({ elements: [] }, [
      { op: "draw", elementType: "freedraw", ref: "pen", points: [[0, 0], [40, 20]], text: "ignored" },
      { op: "draw", elementType: "highlighter", ref: "hi", points: [[0, 30], [40, 30]], text: "ignored" },
      { op: "update_element", elementId: "pen", color: "#ff0000" },
      { op: "update_element", elementId: "hi", color: "blue" },
      { op: "draw", elementType: "rectangle", ref: "tilted", x: 100, y: 100, width: 140, height: 80, angle: 45, opacity: 50 },
      { op: "update_element", elementId: "tilted", text: "Tilted label" },
    ]);
    checkScene(edited.data);
    expect(edited.changes[0].after).toBe("freedraw: (empty)");
    expect(edited.changes[1].after).toBe("highlighter: (empty)");
    const penEl = edited.data.elements.find((el) => el.id === edited.created.pen)!;
    expect(penEl).toMatchObject({ strokeColor: "#ff0000", backgroundColor: "transparent" });
    const hiEl = edited.data.elements.find((el) => el.id === edited.created.hi)!;
    expect(hiEl).toMatchObject({ strokeColor: "#1971c2", backgroundColor: "transparent" });
    const tiltedBox = edited.data.elements.find((el) => el.id === edited.created.tilted)!;
    const tiltedLabel = edited.data.elements.find((el) => el.containerId === tiltedBox.id)!;
    expect(tiltedLabel.opacity).toBe(50);
    expect(tiltedLabel.angle).toBeCloseTo(Number(tiltedBox.angle), 4);
  });
});
