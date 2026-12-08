import { describe, expect, it } from "vitest";
import { MAX_WHITEBOARD_ELEMENTS } from "@/lib/canvas-document";
import * as aiEditModule from "@/lib/whiteboard/ai-edit";
import { applyWhiteboardEdits, elementBounds, WhiteboardEditError } from "@/lib/whiteboard/ai-edit";
import { diagramToWhiteboard } from "@/lib/whiteboard/diagram";
import { addMindmapChild, collapseMindmapNode, composeMindmapScene, type SceneElement } from "@/lib/whiteboard/mindmap/editing";
import { MAX_MINDMAP_DEPTH, MAX_MINDMAP_NODES } from "@/lib/whiteboard/mindmap/model";
import type { StoredWhiteboard, WhiteboardElement } from "@/lib/whiteboard/scene";

// AI の思考マップの操作（add_mindmap_child / add_mindmap_sibling / move_mindmap_node）と、続けて編集するための結果（created・notes）。

type Box = { x: number; y: number; width: number; height: number };
type Mark = { role?: string; tree?: string; parent?: string | null; order?: number; collapsed?: true; stash?: unknown[] };

function seq(prefix: string) {
  let n = 1;
  return () => `${prefix}_${n++}`;
}

const overlap = (a: Box, b: Box) =>
  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1;
const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x - 0.5 && inner.y >= outer.y - 0.5 && inner.x + inner.width <= outer.x + outer.width + 0.5 && inner.y + inner.height <= outer.y + outer.height + 0.5;
const live = (data: StoredWhiteboard) => data.elements.filter((el) => el.isDeleted !== true);
const markOf = (el: WhiteboardElement) => (el.customData as { notefableMindmap?: Mark } | undefined)?.notefableMindmap;
const nodes = (data: StoredWhiteboard) => live(data).filter((el) => markOf(el)?.role === "node");
const edges = (data: StoredWhiteboard) => live(data).filter((el) => markOf(el)?.role === "edge");
const byId = (data: StoredWhiteboard, id: string) => live(data).find((el) => el.id === id)!;
const labelOf = (data: StoredWhiteboard, id: string) => live(data).find((el) => el.containerId === id)?.originalText as string | undefined;
const node = (data: StoredWhiteboard, text: string) => nodes(data).find((el) => labelOf(data, el.id) === text)!;

function expectNodesApart(data: StoredWhiteboard) {
  const list = nodes(data);
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      expect(overlap(elementBounds(list[i]), elementBounds(list[j])), `${labelOf(data, list[i].id)} x ${labelOf(data, list[j].id)}`).toBe(false);
    }
  }
}

const science = async () => (await diagramToWhiteboard("mindmap\n  root((Science))\n    Physics\n      Mechanics\n    Chemistry\n    Biology")).data;

describe("AI mind-map ops", () => {
  it("adds a child topic with its edge, sized like the editor, and returns its ref", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const out = applyWhiteboardEdits(data, [{ op: "add_mindmap_child", elementId: physics.id, text: "Optics", ref: "optics" }], seq("a"));
    const optics = node(out.data, "Optics");
    expect(optics).toBeTruthy();
    expect(markOf(optics)).toMatchObject({ role: "node", parent: physics.id, tree: markOf(physics)!.tree });
    expect(nodes(out.data)).toHaveLength(nodes(data).length + 1);
    expect(edges(out.data).some((edge) => (edge.customData as { notefableMindmap: { child: string } }).notefableMindmap.child === optics.id)).toBe(true);
    expect(out.created).toEqual({ optics: optics.id });
    expect(out.changes).toEqual([{ op: "add", block: 0, target: { type: "elements", count: 1, name: "Physics -> Optics" }, after: "Physics -> Optics" }]);
    expect(out.focusIds).toContain(optics.id);
    expectNodesApart(out.data);
  });

  it("adds a sibling right after the topic, and a child when the topic is the central one", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const root = node(data, "Science");
    const out = applyWhiteboardEdits(data, [
      { op: "add_mindmap_sibling", elementId: physics.id, text: "Astronomy" },
      { op: "add_mindmap_sibling", elementId: root.id, text: "Geology" },
    ], seq("s"));
    const astronomy = node(out.data, "Astronomy");
    const geology = node(out.data, "Geology");
    expect(markOf(astronomy)).toMatchObject({ parent: root.id, order: 1 });
    expect(markOf(node(out.data, "Chemistry"))!.order).toBe(2);
    expect(markOf(geology)!.parent).toBe(root.id);
    expectNodesApart(out.data);
  });

  it("lets later operations in the same call use a new topic's ref", async () => {
    const data = await science();
    const out = applyWhiteboardEdits(data, [
      { op: "add_mindmap_child", elementId: node(data, "Chemistry").id, text: "Organic", ref: "org" },
      { op: "add_mindmap_child", elementId: "org", text: "Alkanes" },
    ], seq("c"));
    expect(markOf(node(out.data, "Alkanes"))!.parent).toBe(out.created.org);
    // 同じ呼び出しで消したものは created に入らない。
    const gone = applyWhiteboardEdits(data, [
      { op: "add_mindmap_child", elementId: node(data, "Chemistry").id, text: "Temporary", ref: "tmp" },
      { op: "delete_elements", elementIds: ["tmp"] },
    ], seq("d"));
    expect(gone.created).toEqual({});
  });

  it("moves a topic (with its subtopics) under another parent", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const biology = node(data, "Biology");
    const out = applyWhiteboardEdits(data, [{ op: "move_mindmap_node", elementId: physics.id, parentId: biology.id }], seq("m"));
    expect(markOf(byId(out.data, physics.id))!.parent).toBe(biology.id);
    expect(markOf(node(out.data, "Mechanics"))!.parent).toBe(physics.id);
    const edgeTo = edges(out.data).filter((edge) => (edge.customData as { notefableMindmap: { child: string } }).notefableMindmap.child === physics.id);
    expect(edgeTo).toHaveLength(1);
    expect((edgeTo[0].customData as { notefableMindmap: { parent: string } }).notefableMindmap.parent).toBe(biology.id);
    expect(out.changes).toEqual([{ op: "move", block: 0, target: { type: "elements", count: 1, name: "Physics" }, after: "Biology -> Physics" }]);
    expectNodesApart(out.data);
  });

  it("rejects moving a topic under itself or its own subtopic, and skips a move to the current parent", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const mechanics = node(data, "Mechanics");
    expect(() => applyWhiteboardEdits(data, [{ op: "move_mindmap_node", elementId: physics.id, parentId: mechanics.id }], seq("x"))).toThrow(/under itself or one of its own subtopics/);
    expect(() => applyWhiteboardEdits(data, [{ op: "move_mindmap_node", elementId: physics.id, parentId: physics.id }], seq("x"))).toThrow(WhiteboardEditError);
    const same = applyWhiteboardEdits(data, [{ op: "move_mindmap_node", elementId: mechanics.id, parentId: physics.id }], seq("x"));
    expect(same.unchanged).toBe(true);
  });

  it("rejects non-topics, unknown IDs and missing text with messages the model can act on", async () => {
    const data = await science();
    const placed = applyWhiteboardEdits(data, [{ op: "add_element", elementType: "rectangle", text: "Loose" }], seq("l")).data;
    const loose = live(placed).find((el) => el.type === "rectangle" && labelOf(placed, el.id) === "Loose")!;
    expect(() => applyWhiteboardEdits(placed, [{ op: "add_mindmap_child", elementId: loose.id, text: "x" }], seq("e"))).toThrow(/is not a mind-map topic/);
    expect(() => applyWhiteboardEdits(placed, [{ op: "add_mindmap_child", elementId: "nope", text: "x" }], seq("e"))).toThrow(/mind-map topic "nope" not found\. Use an ID shown by read_note, or a ref defined by an earlier operation in this same call/);
    expect(() => applyWhiteboardEdits(placed, [{ op: "add_mindmap_child", elementId: node(placed, "Physics").id, text: "  " }], seq("e"))).toThrow(/text is required/);
    expect(() => applyWhiteboardEdits(placed, [{ op: "move_mindmap_node", elementId: node(placed, "Physics").id, parentId: null }], seq("e"))).toThrow(/parentId is required/);
  });

  it("says when a ref is used before the operation that defines it", async () => {
    const data = await science();
    expect(() => applyWhiteboardEdits(data, [
      { op: "add_mindmap_child", elementId: "later", text: "Too early" },
      { op: "add_mindmap_child", elementId: node(data, "Physics").id, text: "Defines", ref: "later" },
    ], seq("r"))).toThrow(/"later" is the ref of operation #2; a ref can only be used by operations after the one that defines it/);
  });

  it(`stops at ${MAX_MINDMAP_DEPTH} levels below the central topic`, async () => {
    const lines = ["mindmap", "  root((L0))"];
    for (let depth = 1; depth <= MAX_MINDMAP_DEPTH; depth++) lines.push(`${"  ".repeat(depth + 1)}L${depth}`);
    lines.push("    Side", "      Leaf");
    const data = (await diagramToWhiteboard(lines.join("\n"))).data;
    const deepest = node(data, `L${MAX_MINDMAP_DEPTH}`);
    expect(() => applyWhiteboardEdits(data, [{ op: "add_mindmap_child", elementId: deepest.id, text: "Too deep" }], seq("d"))).toThrow(/at most 10 levels deep/);
    // 兄弟なら同じ段なので足せる。
    const ok = applyWhiteboardEdits(data, [{ op: "add_mindmap_sibling", elementId: deepest.id, text: "Same level" }], seq("d"));
    expect(nodes(ok.data)).toHaveLength(MAX_MINDMAP_DEPTH + 4);
    // 子のある枝（2 段）を動かすと、下の段まで数える：L9 の下では 11 段、L8 の下なら 10 段で足りる。
    const side = node(data, "Side").id;
    expect(() => applyWhiteboardEdits(data, [{ op: "move_mindmap_node", elementId: side, parentId: node(data, "L9").id }], seq("d"))).toThrow(/deeper than 10 levels/);
    const moved = applyWhiteboardEdits(data, [{ op: "move_mindmap_node", elementId: side, parentId: node(data, "L8").id }], seq("d"));
    expect(markOf(byId(moved.data, side))!.parent).toBe(node(data, "L8").id);
  });

  it("does not move a branch that holds a locked topic, topic text or connector", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const biology = node(data, "Biology");
    const mechanics = node(data, "Mechanics");
    const edgeTo = (id: string) => edges(data).find((edge) => (edge.customData as { notefableMindmap: { child: string } }).notefableMindmap.child === id)!;
    const textOf = (id: string) => live(data).find((el) => el.containerId === id)!;
    const move = [{ op: "move_mindmap_node", elementId: physics.id, parentId: biology.id }];
    // 動かす節そのもの・子孫の節・子孫の文字・枝の線（動かす節への線も）のどれかに鍵が掛かっていれば、枝ごと動かさない。
    for (const locked of [physics, mechanics, textOf(mechanics.id), edgeTo(mechanics.id), edgeTo(physics.id)]) {
      const board = structuredClone(data);
      byId(board, locked.id).locked = true;
      expect(() => applyWhiteboardEdits(board, move, seq("l")), `${locked.type} ${locked.id}`).toThrow(/locked/);
    }
    // 鍵の掛かった要素が枝の外で、置き直しても動かないもの（中心の節）なら動かせる。
    const board = structuredClone(data);
    const root = node(data, "Science");
    byId(board, root.id).locked = true;
    const out = applyWhiteboardEdits(board, move, seq("m"));
    expect(markOf(byId(out.data, physics.id))!.parent).toBe(biology.id);
    expect(elementBounds(byId(out.data, root.id))).toEqual(elementBounds(byId(board, root.id)));
  });

  it("does not re-lay out a mind map in a way that moves a locked topic, its text or connector outside the edited branch", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const chemistry = node(data, "Chemistry");
    const biology = node(data, "Biology");
    const edgeTo = (id: string) => edges(data).find((edge) => (edge.customData as { notefableMindmap: { child: string } }).notefableMindmap.child === id)!;
    const textOf = (id: string) => live(data).find((el) => el.containerId === id)!;
    // 「Physics」を「Biology」の下へ移す・「Physics」に子を足す・「Physics」を消す・「Physics」の文字を長くする：どれも兄弟の「Chemistry」を
    // 置き直しでずらす（鍵の掛かった要素は、置き直しでも動かさない）。
    const edits: [string, Record<string, unknown>][] = [
      ["move", { op: "move_mindmap_node", elementId: physics.id, parentId: biology.id }],
      ["add child", { op: "add_mindmap_child", elementId: physics.id, text: "Optics" }],
      ["add sibling", { op: "add_mindmap_sibling", elementId: physics.id, text: "Astronomy" }],
      ["delete", { op: "delete_elements", elementIds: [physics.id] }],
      ["relabel", { op: "update_element", elementId: physics.id, text: Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ") }],
    ];
    for (const locked of [chemistry, textOf(chemistry.id), edgeTo(chemistry.id)]) {
      const board = structuredClone(data);
      byId(board, locked.id).locked = true;
      for (const [label, op] of edits) {
        let error: unknown = null;
        let out: ReturnType<typeof applyWhiteboardEdits> | null = null;
        try {
          out = applyWhiteboardEdits(board, [op], seq("r"));
        } catch (caught) {
          error = caught;
        }
        if (out) {
          // 置き直しで「Chemistry」が動かない編集なら通ってよい（そのときは鍵の掛かった要素がそのまま）。
          expect(elementBounds(byId(out.data, locked.id)), `${label}: ${locked.type}`).toEqual(elementBounds(byId(board, locked.id)));
          continue;
        }
        expect(error, `${label}: ${locked.type}`).toBeInstanceOf(WhiteboardEditError);
        expect((error as Error).message, `${label}: ${locked.type}`).toMatch(new RegExp(`locked topic "${chemistry.id}"`));
      }
    }
    // 少なくとも移動では「Chemistry」がずれるので、断る。
    const board = structuredClone(data);
    byId(board, chemistry.id).locked = true;
    expect(() => applyWhiteboardEdits(board, [edits[0][1]], seq("x"))).toThrow(/Operation #1 \(move_mindmap_node\): .*locked topic/);
  });

  it(`stops a mind map at ${MAX_MINDMAP_NODES} topics when adding or moving a branch in from another map`, async () => {
    // 根 1 + 枝 19 + 葉 19×20 = 400。
    const lines = ["mindmap", "  root((Big))"];
    for (let b = 0; b < 19; b++) {
      lines.push(`    B${b}`);
      for (let l = 0; l < 20; l++) lines.push(`      B${b}L${l}`);
    }
    const big = (await diagramToWhiteboard(lines.join("\n"))).data;
    expect(nodes(big)).toHaveLength(MAX_MINDMAP_NODES);
    const small = (await diagramToWhiteboard("mindmap\n  root((Small))\n    Pair\n      Inner\n    Single")).data;
    const offset = small.elements.map((el) => ({ ...el, y: Number(el.y) + 20_000 }) as WhiteboardElement);
    const board: StoredWhiteboard = { ...big, elements: [...big.elements, ...offset] };
    const leaf = node(board, "B0L0");
    expect(() => applyWhiteboardEdits(board, [{ op: "add_mindmap_child", elementId: leaf.id, text: "One more" }], seq("a"))).toThrow(new RegExp(`at most ${MAX_MINDMAP_NODES} topics`));
    expect(() => applyWhiteboardEdits(board, [{ op: "move_mindmap_node", elementId: node(board, "Single").id, parentId: leaf.id }], seq("b"))).toThrow(new RegExp(`more than ${MAX_MINDMAP_NODES} topics`));
    // 同じ木の中で動かすのは数が変わらない。木から 1 つ消せば、1 つの節を持ってこられる（2 つの節の枝は入らない）。
    const inside = applyWhiteboardEdits(board, [{ op: "move_mindmap_node", elementId: node(board, "B1L0").id, parentId: leaf.id }], seq("c"));
    expect(markOf(byId(inside.data, node(board, "B1L0").id))!.parent).toBe(leaf.id);
    const trimmed = applyWhiteboardEdits(board, [{ op: "delete_elements", elementIds: [node(board, "B1L0").id] }], seq("d")).data;
    expect(() => applyWhiteboardEdits(trimmed, [{ op: "move_mindmap_node", elementId: node(trimmed, "Pair").id, parentId: leaf.id }], seq("e"))).toThrow(/more than 400 topics/);
    const joined = applyWhiteboardEdits(trimmed, [{ op: "move_mindmap_node", elementId: node(trimmed, "Single").id, parentId: leaf.id }], seq("f")).data;
    expect(nodes(joined).filter((el) => markOf(el)!.tree === markOf(leaf)!.tree)).toHaveLength(MAX_MINDMAP_NODES);
  });

  it("moves a branch to another mind map, re-marking its topics and taking them into the new map's frame", async () => {
    const data = await science();
    const other = (await diagramToWhiteboard("mindmap\n  root((History))\n    Modern")).data;
    const shifted = other.elements.map((el) => ({ ...el, x: Number(el.x) + 3_000 }) as WhiteboardElement);
    const board: StoredWhiteboard = { ...data, elements: [...data.elements, ...shifted] };
    const historyIds = nodes(board).filter((el) => markOf(el)!.tree === markOf(node(board, "History"))!.tree).map((el) => el.id);
    const framed = applyWhiteboardEdits(board, [{ op: "add_frame", text: "Past", elementIds: historyIds, ref: "past" }], seq("f"));
    const frameId = framed.created.past;
    const physics = node(framed.data, "Physics");
    const modern = node(framed.data, "Modern");
    const out = applyWhiteboardEdits(framed.data, [{ op: "move_mindmap_node", elementId: physics.id, parentId: modern.id }], seq("m"));
    const history = node(out.data, "History");
    for (const name of ["Physics", "Mechanics"]) {
      const moved = node(out.data, name);
      expect(markOf(moved)!.tree, name).toBe(history.id);
      expect(moved.frameId, name).toBe(frameId);
      expect(inside(elementBounds(moved), elementBounds(byId(out.data, frameId))), name).toBe(true);
    }
    expect(markOf(node(out.data, "Physics"))!.parent).toBe(modern.id);
    // 元の木には残りの節だけ。
    expect(nodes(out.data).filter((el) => markOf(el)!.tree === node(out.data, "Science").id).map((el) => labelOf(out.data, el.id)).sort()).toEqual(["Biology", "Chemistry", "Science"]);
    expectNodesApart(out.data);
  });

  it("expands a collapsed parent before moving a topic under it, and moves a collapsed topic with its hidden topics", async () => {
    const data = await science();
    const collapse = (board: StoredWhiteboard, id: string): StoredWhiteboard => {
      const change = collapseMindmapNode(board.elements as unknown as SceneElement[], id);
      return { ...board, elements: board.elements.map((el) => (change.patches.has(el.id) ? { ...el, ...change.patches.get(el.id) } as WhiteboardElement : el)) };
    };
    const physics = node(data, "Physics");
    const collapsed = collapse(data, physics.id);
    expect(node(collapsed, "Mechanics")).toBeUndefined();
    // 畳んだ節の下へ：先に広げて、隠れていた子のあとに入れる。
    const under = applyWhiteboardEdits(collapsed, [{ op: "move_mindmap_node", elementId: node(collapsed, "Chemistry").id, parentId: physics.id }], seq("t"));
    expect(markOf(byId(under.data, physics.id))!.collapsed).toBeUndefined();
    expect(markOf(node(under.data, "Mechanics"))!.parent).toBe(physics.id);
    expect(markOf(node(under.data, "Chemistry"))).toMatchObject({ parent: physics.id, order: 1 });
    expectNodesApart(under.data);
    // 畳んだ節を動かす：畳んだまま、隠れた節も一緒に移る。
    const moved = applyWhiteboardEdits(collapsed, [{ op: "move_mindmap_node", elementId: physics.id, parentId: node(collapsed, "Biology").id }], seq("s"));
    expect(markOf(byId(moved.data, physics.id))).toMatchObject({ parent: node(collapsed, "Biology").id, collapsed: true });
    const expanded = applyWhiteboardEdits(moved.data, [{ op: "add_mindmap_child", elementId: physics.id, text: "Optics" }], seq("e"));
    expect(markOf(node(expanded.data, "Mechanics"))!.parent).toBe(physics.id);
    expectNodesApart(expanded.data);
    // 別の思考マップへ畳んだまま移しても、広げた子孫は移った先の木の節になる。
    const other = (await diagramToWhiteboard("mindmap\n  root((History))\n    Modern")).data;
    const board: StoredWhiteboard = { ...collapsed, elements: [...collapsed.elements, ...other.elements.map((el) => ({ ...el, x: Number(el.x) + 3_000 }) as WhiteboardElement)] };
    const across = applyWhiteboardEdits(board, [{ op: "move_mindmap_node", elementId: physics.id, parentId: node(board, "Modern").id }], seq("x"));
    const reopened = applyWhiteboardEdits(across.data, [{ op: "add_mindmap_child", elementId: physics.id, text: "Optics" }], seq("y"));
    const history = node(reopened.data, "History").id;
    expect(markOf(node(reopened.data, "Mechanics"))).toMatchObject({ parent: physics.id, tree: history });
    expect(markOf(node(reopened.data, "Optics"))!.tree).toBe(history);
    expectNodesApart(reopened.data);
  });

  it("expands a collapsed topic before adding under it", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const change = collapseMindmapNode(data.elements as unknown as SceneElement[], physics.id);
    const collapsed: StoredWhiteboard = { ...data, elements: data.elements.map((el) => (change.patches.has(el.id) ? { ...el, ...change.patches.get(el.id) } as WhiteboardElement : el)) };
    expect(node(collapsed, "Mechanics")).toBeUndefined();
    const out = applyWhiteboardEdits(collapsed, [{ op: "add_mindmap_child", elementId: physics.id, text: "Optics" }], seq("e"));
    expect(node(out.data, "Mechanics")).toBeTruthy();
    expect(markOf(byId(out.data, physics.id))!.collapsed).toBeUndefined();
    expectNodesApart(out.data);
  });

  it("refuses to expand a collapsed topic past the whiteboard element limit", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const change = collapseMindmapNode(data.elements as unknown as SceneElement[], physics.id);
    const collapsed = data.elements.map((el) => (change.patches.has(el.id) ? { ...el, ...change.patches.get(el.id) } as WhiteboardElement : el));
    const liveCount = collapsed.filter((el) => el.isDeleted !== true).length;
    // 上限の手前まで小さな線で埋める。
    const filler = Array.from({ length: MAX_WHITEBOARD_ELEMENTS - liveCount - 2 }, (_, i) => ({
      id: `fill_${i}`, type: "line", x: 5000 + (i % 100) * 10, y: 5000 + Math.floor(i / 100) * 10, width: 5, height: 0, points: [[0, 0], [5, 0]],
      strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100,
      angle: 0, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null,
      updated: 1, link: null, locked: false, index: null,
    }) as WhiteboardElement);
    const full: StoredWhiteboard = { ...data, elements: [...collapsed, ...filler] };
    expect(() => applyWhiteboardEdits(full, [{ op: "add_mindmap_child", elementId: physics.id, text: "Optics" }], seq("f"))).toThrow(/element whiteboard limit/);
  });

  it("pushes a loose shape away when a new topic grows the tree into it", async () => {
    const data = await science();
    const chemistry = node(data, "Chemistry");
    const placed = applyWhiteboardEdits(data, [
      { op: "add_element", ref: "n", elementType: "stickynote", text: "Loose note", nearId: chemistry.id, placement: "right" },
    ], seq("p")).data;
    const ops = ["Organic", "Inorganic", "Physical", "Analytical", "Biochemistry", "Polymers"].map((text) => ({ op: "add_mindmap_child" as const, elementId: chemistry.id, text }));
    const out = applyWhiteboardEdits(placed, ops, seq("q")).data;
    const note = live(out).find((el) => el.type === "stickynote")!;
    for (const item of nodes(out)) expect(overlap(elementBounds(item), elementBounds(note)), String(labelOf(out, item.id))).toBe(false);
    expectNodesApart(out);
  });

  it("keeps a framed mind map inside its frame when it grows", async () => {
    const data = await science();
    const treeIds = nodes(data).map((el) => el.id);
    const framed = applyWhiteboardEdits(data, [{ op: "add_frame", text: "Map", elementIds: treeIds }], seq("f")).data;
    const ops = ["Optics", "Acoustics", "Thermodynamics", "Quantum", "Relativity", "Electromagnetism", "Nuclear"].map((text) => ({ op: "add_mindmap_child" as const, elementId: node(framed, "Physics").id, text }));
    const out = applyWhiteboardEdits(framed, ops, seq("g")).data;
    const frame = live(out).find((el) => el.type === "frame")!;
    for (const item of live(out).filter((el) => markOf(el))) {
      expect(item.frameId, `${item.type} ${labelOf(out, item.id) ?? item.id}`).toBe(frame.id);
      expect(inside(elementBounds(item), elementBounds(frame)), `${labelOf(out, item.id) ?? item.id} inside the frame`).toBe(true);
    }
  });

  it("does not push a shape that moves with a framed mind map, only what the tree grows into", async () => {
    const data = await science();
    const treeIds = nodes(data).map((el) => el.id);
    // 枝の線の箱の中（節にはかからない所）に小さい図形を置き、木と同じ枠に入れる。
    const placed = applyWhiteboardEdits(data, [
      { op: "add_element", ref: "n", elementType: "rectangle" },
      { op: "add_element", ref: "g", elementType: "rectangle", text: "Other" },
    ], seq("a"));
    const shape = byId(placed.data, placed.created.n);
    const edgeBox = elementBounds(edges(placed.data)[0]);
    Object.assign(shape, { width: 40, height: 20, x: edgeBox.x + edgeBox.width / 2 - 20, y: edgeBox.y + edgeBox.height / 2 - 10 });
    for (const item of nodes(placed.data)) expect(overlap(elementBounds(item), elementBounds(shape))).toBe(false);
    const framed = applyWhiteboardEdits(placed.data, [
      { op: "add_frame", text: "F", elementIds: [...treeIds, shape.id], ref: "F" },
      { op: "add_frame", text: "G", elementIds: [placed.created.g], ref: "G" },
    ], seq("f"));
    const { F, G } = framed.created;
    const offset = (d: StoredWhiteboard) => {
      const frame = elementBounds(byId(d, F));
      const box = elementBounds(byId(d, shape.id));
      return { x: box.x - frame.x, y: box.y - frame.y };
    };
    // 枠ごと動かしても、図形は枠の中の同じ場所に残る。
    const moved = applyWhiteboardEdits(framed.data, [{ op: "arrange", elementIds: [G, F], layout: "column" }], seq("r")).data;
    expect(elementBounds(byId(moved, F)).y).not.toBe(elementBounds(byId(framed.data, F)).y);
    expect(offset(moved)).toEqual(offset(framed.data));
    // 動かしたうえで木が広がって重なるなら、押し出す。
    const ops = ["Organic", "Inorganic", "Physical", "Analytical", "Biochemistry", "Polymers"].map((text) => ({ op: "add_mindmap_child" as const, elementId: node(framed.data, "Physics").id, text }));
    const grown = applyWhiteboardEdits(framed.data, [{ op: "arrange", elementIds: [G, F], layout: "column" }, ...ops], seq("s")).data;
    for (const item of nodes(grown)) expect(overlap(elementBounds(item), elementBounds(byId(grown, shape.id))), String(labelOf(grown, item.id))).toBe(false);
    expectNodesApart(grown);
  });

  it("notes, without failing, when a plain shape is put next to or connected to a topic", async () => {
    const data = await science();
    const physics = node(data, "Physics");
    const out = applyWhiteboardEdits(data, [
      { op: "add_element", ref: "n", elementType: "rectangle", text: "Optics", nearId: physics.id, placement: "right" },
      { op: "connect", fromId: physics.id, toId: "n" },
    ], seq("h"));
    expect(out.notes).toHaveLength(2);
    expect(out.notes[0]).toBe(`Operation #1 (add_element) placed a separate shape next to mind-map topic "${physics.id}"; it is not part of the mind map. To add a topic to the mind map, use add_mindmap_child or add_mindmap_sibling.`);
    expect(out.notes[1]).toMatch(/^Operation #2 \(connect\)/);
    expect(nodes(out.data)).toHaveLength(nodes(data).length);
    // 既にある図形どうしをつなぐのは、注意しない。
    const plain = applyWhiteboardEdits(out.data, [{ op: "connect", fromId: physics.id, toId: out.created.n }], seq("k"));
    expect(plain.notes).toEqual([]);
  });

  it("refuses expanding a collapsed topic when its stash (or the collapsed topic itself) holds a locked element", async () => {
    const data = await science();
    const collapse = (board: StoredWhiteboard, id: string): StoredWhiteboard => {
      const change = collapseMindmapNode(board.elements as unknown as SceneElement[], id);
      return {
        ...board,
        elements: board.elements
          .map((el) => (change.patches.has(el.id) ? { ...el, ...change.patches.get(el.id) } as WhiteboardElement : el))
          .filter((el) => el.isDeleted !== true),
      };
    };
    const root = node(data, "Science");
    const physics = node(data, "Physics");
    const chemistry = node(data, "Chemistry");

    // 1. 畳んだ根の預かり分に、位置がずれた鍵付き節がある場合（add_mindmap_child / add_mindmap_sibling / move_mindmap_node）。
    const collapsedRoot = collapse(data, root.id);
    const rootStash = (markOf(byId(collapsedRoot, root.id))!.stash as Record<string, unknown>[]);
    const stashedPhysics = rootStash.find((el) => el.id === physics.id)!;
    stashedPhysics.locked = true;
    stashedPhysics.x = 999;
    stashedPhysics.y = 999;
    for (const op of [
      { op: "add_mindmap_child", elementId: root.id, text: "New child" },
      { op: "add_mindmap_sibling", elementId: root.id, text: "New sibling" },
    ]) {
      expect(() => applyWhiteboardEdits(collapsedRoot, [op], seq("st"))).toThrow(new RegExp(`locked topic ${JSON.stringify(physics.id)}`));
    }

    // 2. 畳んだ子の預かり分に鍵付きの節・文字・線・枝ラベルがある場合（add_mindmap_child / move_mindmap_node / delete_elements）。
    const withBranchLabel = structuredClone(data);
    const mechId = node(withBranchLabel, "Mechanics").id;
    const mechEdge = edges(withBranchLabel).find((edge) => (markOf(edge) as { child?: string }).child === mechId)!;
    withBranchLabel.elements.push({
      id: "bl_mech", type: "text", containerId: mechEdge.id, x: Number(mechEdge.x), y: Number(mechEdge.y), width: 40, height: 20,
      text: "branch", originalText: "branch", fontSize: 16, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
      strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100, angle: 0, groupIds: [], frameId: null, roundness: null,
      seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, index: null,
    } as WhiteboardElement);
    const mechTextId = live(withBranchLabel).find((el) => el.containerId === mechId)!.id;
    for (const lockedId of [mechId, mechTextId, mechEdge.id, "bl_mech"]) {
      const collapsedPhys = collapse(withBranchLabel, physics.id);
      const stash = (markOf(byId(collapsedPhys, physics.id))!.stash as Record<string, unknown>[]);
      const target = stash.find((el) => el.id === lockedId)!;
      target.locked = true;
      target.x = 999;
      target.y = 999;
      for (const op of [
        { op: "add_mindmap_child", elementId: physics.id, text: "Optics" },
        { op: "move_mindmap_node", elementId: chemistry.id, parentId: physics.id },
      ]) {
        expect(() => applyWhiteboardEdits(collapsedPhys, [op], seq("sl")), `${lockedId}: ${op.op}`).toThrow(new RegExp(JSON.stringify(lockedId)));
      }
      expect(() => applyWhiteboardEdits(collapsedPhys, [{ op: "delete_elements", elementIds: [physics.id] }], seq("sd")), `delete ${lockedId}`)
        .toThrow(new RegExp(JSON.stringify(lockedId)));
    }

    // 3. 畳んだ節そのものに鍵が掛かっているときは、展開して customData を書き換えない。
    const lockedCollapsed = collapse(data, physics.id);
    byId(lockedCollapsed, physics.id).locked = true;
    expect(() => applyWhiteboardEdits(lockedCollapsed, [{ op: "add_mindmap_child", elementId: physics.id, text: "Optics" }], seq("lc")))
      .toThrow(new RegExp(`locked topic ${JSON.stringify(physics.id)}`));
  });

  it("refuses mind-map bookkeeping changes (order, tree, bindings, frameId) on locked topics and edges, while allowing edits that keep them identical", async () => {
    // 1. 3 子の木で真ん中 C2 をロックし、両脇 C1・C3 を同時削除：C2 の座標は動かなくても order 1 -> 0 になるため拒否する。
    {
      const base = (await diagramToWhiteboard("mindmap\n  root((R))\n    C1\n    C2\n    C3")).data;
      const c1 = node(base, "C1");
      const c2 = node(base, "C2");
      const c3 = node(base, "C3");
      // ロックなしならこれまでどおり成功する。
      const unlockedOut = applyWhiteboardEdits(structuredClone(base), [{ op: "delete_elements", elementIds: [c1.id, c3.id] }], seq("mm1u")).data;
      expect(markOf(byId(unlockedOut, c2.id))!.order).toBe(0);

      const lockedBoard = structuredClone(base);
      byId(lockedBoard, c2.id).locked = true;
      expect(() => applyWhiteboardEdits(lockedBoard, [{ op: "delete_elements", elementIds: [c1.id, c3.id] }], seq("mm1l")))
        .toThrow(new RegExp(`locked topic ${JSON.stringify(c2.id)}`));
    }

    // 2. 4 子の both 方向の木（右側 A, B / 左側 C(C1..C3), D）：左側の D をロックすると、右側の編集で D の座標は動かなくても
    //    order が変わる（3 -> 4 や 3 -> 2）ため拒否する。
    const bothTree = (await diagramToWhiteboard("mindmap\n  root((R))\n    A\n    B\n    C\n      C1\n      C2\n      C3\n    D")).data;
    const edgeTo = (board: StoredWhiteboard, childId: string) =>
      edges(board).find((edge) => (edge.customData as { notefableMindmap: { child: string } }).notefableMindmap.child === childId)!;

    {
      const a = node(bothTree, "A");
      const b = node(bothTree, "B");
      const d = node(bothTree, "D");
      const ops: [string, Record<string, unknown>][] = [
        ["add_mindmap_sibling", { op: "add_mindmap_sibling", elementId: a.id, text: "A2" }],
        ["move_mindmap_node", { op: "move_mindmap_node", elementId: a.id, parentId: b.id }],
        ["delete_elements", { op: "delete_elements", elementIds: [a.id] }],
      ];
      for (const [label, op] of ops) {
        // ロックなしなら成功する。
        const ok = applyWhiteboardEdits(structuredClone(bothTree), [op], seq("bu")).data;
        expect(byId(ok, d.id), `unlocked ${label}`).toBeTruthy();

        const lockedBoard = structuredClone(bothTree);
        byId(lockedBoard, d.id).locked = true;
        expect(() => applyWhiteboardEdits(lockedBoard, [op], seq("bl")), `locked D ${label}`)
          .toThrow(new RegExp(`locked topic ${JSON.stringify(d.id)}`));
      }
    }

    // 3. ロック済みエッジの customData（stale な tree）や startBinding / endBinding を書き換える場合も拒否する。
    {
      const a = node(bothTree, "A");
      const d = node(bothTree, "D");
      const staleTreeBoard = structuredClone(bothTree);
      const edgeD = edgeTo(staleTreeBoard, d.id);
      edgeD.locked = true;
      (edgeD.customData as { notefableMindmap: { tree: string } }).notefableMindmap.tree = "stale_tree";
      expect(() => applyWhiteboardEdits(staleTreeBoard, [{ op: "add_mindmap_sibling", elementId: a.id, text: "A2" }], seq("et")))
        .toThrow(new RegExp(`locked element ${JSON.stringify(edgeD.id)}`));

      const staleBindBoard = structuredClone(bothTree);
      const edgeD2 = edgeTo(staleBindBoard, d.id);
      edgeD2.locked = true;
      edgeD2.startBinding = { elementId: "wrong_parent", fixedPoint: [0, 0.5], mode: "orbit" };
      expect(() => applyWhiteboardEdits(staleBindBoard, [{ op: "add_mindmap_sibling", elementId: a.id, text: "A2" }], seq("eb")))
        .toThrow(new RegExp(`locked element ${JSON.stringify(edgeD2.id)}`));
    }

    // 4. ロック済み節の frameId が根の枠とずれていて relayout が書き換えようとする場合も拒否する。
    {
      const framed = applyWhiteboardEdits(structuredClone(bothTree), [
        { op: "add_frame", text: "Map", elementIds: nodes(bothTree).map((el) => el.id) },
      ], seq("mf")).data;
      const a = node(framed, "A");
      const d = node(framed, "D");
      const lockedFrameMismatch = structuredClone(framed);
      const lockedA = byId(lockedFrameMismatch, a.id);
      lockedA.locked = true;
      lockedA.frameId = null;
      expect(() => applyWhiteboardEdits(lockedFrameMismatch, [{ op: "add_mindmap_child", elementId: d.id, text: "D1" }], seq("mfl")))
        .toThrow(new RegExp(`locked topic ${JSON.stringify(a.id)}`));
    }

    // 5. ロック済み節・エッジの保存項目（位置・order・customData・version すべて）が一切変わらない編集は通る。
    {
      const board = structuredClone(bothTree);
      const a = byId(board, node(board, "A").id);
      const edgeA = edgeTo(board, a.id);
      const d = byId(board, node(board, "D").id);
      const c1 = byId(board, node(board, "C1").id);
      a.locked = true;
      edgeA.locked = true;
      const beforeA = structuredClone(a);
      const beforeEdgeA = structuredClone(edgeA);

      for (const [label, op] of [
        ["add sibling after locked", { op: "add_mindmap_sibling", elementId: d.id, text: "E" }],
        ["add child on other side", { op: "add_mindmap_child", elementId: d.id, text: "D1" }],
        ["edit text on other side", { op: "update_element", elementId: c1.id, text: "C1-new" }],
        ["delete leaf on other side", { op: "delete_elements", elementIds: [c1.id] }],
      ] as [string, Record<string, unknown>][]) {
        const out = applyWhiteboardEdits(structuredClone(board), [op], seq("ok")).data;
        expect(byId(out, a.id), `${label}: locked A`).toEqual(beforeA);
        expect(byId(out, edgeA.id), `${label}: locked edgeA`).toEqual(beforeEdgeA);
      }
    }

    // 6. 畳まれたロック済み節（預かり分が空でも）を展開して customData を書き換える操作は拒否する。
    {
      const board = structuredClone(bothTree);
      const a = byId(board, node(board, "A").id);
      a.locked = true;
      (a.customData as { notefableMindmap: Record<string, unknown> }).notefableMindmap.collapsed = true;
      (a.customData as { notefableMindmap: Record<string, unknown> }).notefableMindmap.stash = [];
      expect(() => applyWhiteboardEdits(board, [{ op: "add_mindmap_child", elementId: a.id, text: "Child" }], seq("ce")))
        .toThrow(new RegExp(`locked topic ${JSON.stringify(a.id)}`));
    }
  });

  it("reconciles arrow back-references and restores version when multi-op calls leave a locked topic unchanged", async () => {
    const base = (await diagramToWhiteboard("mindmap\n  root((Root))\n    A\n    B")).data;
    const root = node(base, "Root");
    const nodeA = node(base, "A");
    root.locked = true;
    root.version = 4;
    const beforeRoot = structuredClone(root);

    // 1. 鍵付き根に子を追加して同じ呼び出しで削除：壊れた矢印逆参照も版番号の増加も残さない。
    const delOut = applyWhiteboardEdits(structuredClone(base), [
      { op: "add_mindmap_child", ref: "tmp", elementId: root.id, text: "Temp" },
      { op: "delete_elements", elementIds: ["tmp"] },
    ], seq("f1a"));
    expect(byId(delOut.data, root.id)).toEqual(beforeRoot);

    // 2. 鍵付き根に子を追加して同じ呼び出しで別の親へ移す：移った線の逆参照も版番号の増加も残さない。
    const moveOut = applyWhiteboardEdits(structuredClone(base), [
      { op: "add_mindmap_child", ref: "tmp", elementId: root.id, text: "Temp" },
      { op: "move_mindmap_node", elementId: "tmp", parentId: nodeA.id },
    ], seq("f1b"));
    expect(markOf(node(moveOut.data, "Temp"))!.parent).toBe(nodeA.id);
    expect(byId(moveOut.data, root.id)).toEqual(beforeRoot);

    // 3. 兄弟ケース：2 つ追加して片方だけ消した場合、残る子の線だけ逆参照を残し、消えた線の参照は落とす。
    const partialOut = applyWhiteboardEdits(structuredClone(base), [
      { op: "add_mindmap_child", ref: "tmp1", elementId: root.id, text: "DropMe" },
      { op: "add_mindmap_child", ref: "tmp2", elementId: root.id, text: "KeepMe" },
      { op: "delete_elements", elementIds: ["tmp1"] },
    ], seq("f1c"));
    const afterRoot = byId(partialOut.data, root.id);
    const keepEdge = edges(partialOut.data).find((e) => (e.customData as { notefableMindmap: { child: string } }).notefableMindmap.child === partialOut.created.tmp2)!;
    const liveIds = new Set(live(partialOut.data).map((e) => e.id));
    const arrowRefs = (afterRoot.boundElements as { id: string; type: string }[]).filter((r) => r.type === "arrow");
    expect(arrowRefs.every((r) => liveIds.has(r.id))).toBe(true);
    expect(arrowRefs.some((r) => r.id === keepEdge.id)).toBe(true);
    expect(arrowRefs).toHaveLength((beforeRoot.boundElements as { id: string; type: string }[]).filter((r) => r.type === "arrow").length + 1);
  });

  it("refuses expanding a collapsed topic whose stash collides with any live element ID (and end-of-call guard catches it too)", async () => {
    const base = (await diagramToWhiteboard("mindmap\n  root((Root))\n    P\n      Sub\n        Deep")).data;
    const pId = node(base, "P").id;
    const subId = node(base, "Sub").id;
    const deepId = node(base, "Deep").id;
    const rootId = node(base, "Root").id;

    // 1. Sub が P の預かり分にあり、白板上に同じ ID のロック済み矩形が生きている場合：展開前に拒否する。
    const collapseP = collapseMindmapNode(base.elements as unknown as SceneElement[], pId);
    const collapsedElements: WhiteboardElement[] = base.elements
      .map((el) => (collapseP.patches.has(el.id) ? { ...el, ...collapseP.patches.get(el.id) } as WhiteboardElement : el))
      .filter((el) => el.isDeleted !== true);
    const liveLockedCollision: WhiteboardElement = {
      id: subId,
      type: "rectangle",
      locked: true,
      x: 5000,
      y: 5000,
      width: 120,
      height: 60,
      strokeColor: "#ff0000",
      backgroundColor: "transparent",
      fillStyle: "solid",
      strokeWidth: 2,
      strokeStyle: "solid",
      roughness: 0,
      opacity: 100,
      angle: 0,
      groupIds: [],
      frameId: null,
      roundness: null,
      seed: 1,
      version: 1,
      versionNonce: 1,
      isDeleted: false,
      boundElements: null,
      updated: 1,
      link: null,
      index: null,
    };
    const lockedBoard: StoredWhiteboard = { elements: [...structuredClone(collapsedElements), structuredClone(liveLockedCollision)] };
    expect(() => applyWhiteboardEdits(structuredClone(lockedBoard), [{ op: "add_mindmap_child", elementId: pId, text: "NewSub" }], seq("f2a")))
      .toThrow(new RegExp(JSON.stringify(subId)));

    // 2. move_mindmap_node で畳まれた P の下に移動する経路でも同じく拒否する。
    const siblingBase = (await diagramToWhiteboard("mindmap\n  root((Root))\n    P\n      Sub\n    Q")).data;
    const spId = node(siblingBase, "P").id;
    const ssubId = node(siblingBase, "Sub").id;
    const sqId = node(siblingBase, "Q").id;
    const cp2 = collapseMindmapNode(siblingBase.elements as unknown as SceneElement[], spId);
    const movBoard: StoredWhiteboard = {
      elements: [
        ...siblingBase.elements
          .map((el) => (cp2.patches.has(el.id) ? { ...el, ...cp2.patches.get(el.id) } as WhiteboardElement : el))
          .filter((el) => el.isDeleted !== true),
        { ...structuredClone(liveLockedCollision), id: ssubId },
      ],
    };
    expect(() => applyWhiteboardEdits(movBoard, [{ op: "move_mindmap_node", elementId: sqId, parentId: spId }], seq("f2m")))
      .toThrow(new RegExp(JSON.stringify(ssubId)));

    // 3. 衝突相手の生きている要素が未ロックであっても拒否する（重複 ID による上書きを許さない）。
    const unlockedBoard: StoredWhiteboard = {
      elements: [...structuredClone(collapsedElements), { ...structuredClone(liveLockedCollision), locked: false }],
    };
    expect(() => applyWhiteboardEdits(unlockedBoard, [{ op: "add_mindmap_child", elementId: pId, text: "NewSub" }], seq("f2u")))
      .toThrow(new RegExp(JSON.stringify(subId)));

    // 4. 入れ子の預かり分（Sub を畳んだ状態でさらに P を畳み、Deep の ID が生きている要素と衝突）でも拒否する。
    const collapseSub = collapseMindmapNode(base.elements as unknown as SceneElement[], subId);
    const afterSub: WhiteboardElement[] = base.elements
      .map((el) => (collapseSub.patches.has(el.id) ? { ...el, ...collapseSub.patches.get(el.id) } as WhiteboardElement : el))
      .filter((el) => el.isDeleted !== true);
    const collapseNestedP = collapseMindmapNode(afterSub as unknown as SceneElement[], pId);
    const nestedBoard: StoredWhiteboard = {
      elements: [
        ...afterSub
          .map((el) => (collapseNestedP.patches.has(el.id) ? { ...el, ...collapseNestedP.patches.get(el.id) } as WhiteboardElement : el))
          .filter((el) => el.isDeleted !== true),
        { ...structuredClone(liveLockedCollision), id: deepId },
      ],
    };
    expect(() => applyWhiteboardEdits(nestedBoard, [{ op: "add_mindmap_child", elementId: pId, text: "NewSub" }], seq("f2n")))
      .toThrow(new RegExp(JSON.stringify(deepId)));

    // 5. 最終防衛網（reconcileAndGuardLockedElements）単体でも、composeMindmapScene の上書き・ロック解除を確実に拒否する。
    const guard = (aiEditModule as {
      reconcileAndGuardLockedElements?: (
        elements: WhiteboardElement[],
        initialLocked: ReadonlyMap<string, WhiteboardElement>,
        initialById: ReadonlyMap<string, WhiteboardElement>,
      ) => void;
    }).reconcileAndGuardLockedElements;
    expect(typeof guard).toBe("function");
    const rawElements = structuredClone(lockedBoard.elements);
    const initialLocked = new Map([[subId, structuredClone(liveLockedCollision)]]);
    const initialById = new Map(rawElements.map((el) => [el.id, structuredClone(el)]));
    const mmChange = addMindmapChild(rawElements as unknown as SceneElement[], pId, "NewSub", seq("f2g"));
    const composed = composeMindmapScene(rawElements as unknown as SceneElement[], mmChange, [rootId], {
      update: (el, values) => ({ ...el, ...values, version: Number(el.version ?? 1) + 1 }),
      create: (skeletons) => skeletons.map((s) => ({ ...s, x: Number(s.x ?? 0), y: Number(s.y ?? 0), width: Number(s.width ?? 100), height: Number(s.height ?? 40) } as unknown as SceneElement)),
    })!;
    expect(() => guard!(composed.elements as unknown as WhiteboardElement[], initialLocked, initialById))
      .toThrow(new RegExp(JSON.stringify(subId)));
  });

  it("does not write to or refuse because of locked elements in unrelated mind maps or pre-existing locked edges", async () => {
    const m1 = (await diagramToWhiteboard("mindmap\n  root((R1))\n    A1")).data;
    const m2 = (await diagramToWhiteboard("mindmap\n  root((R2))\n    B1")).data;
    for (const el of m2.elements) el.x = Number(el.x) + 1200;
    const r1Id = node(m1, "R1").id;
    const r2Id = node(m2, "R2").id;
    const b1Id = node(m2, "B1").id;
    const e2Id = edges(m2)[0].id;

    // 1. 無関係な木 M2 で R2 ロック・E2 ロック（または startBinding null）かつ R2.boundElements から E2 欠落：M1 の編集は成功し M2 は無変更。
    for (const variant of ["locked-edge", "null-binding"] as const) {
      const board: StoredWhiteboard = { elements: structuredClone([...m1.elements, ...m2.elements]) };
      const r2 = byId(board, r2Id);
      const e2 = byId(board, e2Id);
      r2.locked = true;
      r2.version = 3;
      r2.boundElements = (r2.boundElements as { id: string; type: string }[]).filter((b) => b.id !== e2Id);
      e2.locked = true;
      if (variant === "null-binding") e2.startBinding = null;
      const beforeR2 = structuredClone(r2);
      const beforeE2 = structuredClone(e2);

      const out = applyWhiteboardEdits(board, [{ op: "add_mindmap_child", elementId: r1Id, text: "A2" }], seq("f4a")).data;
      expect(node(out, "A2"), variant).toBeTruthy();
      expect(byId(out, r2Id), `${variant}: R2`).toEqual(beforeR2);
      expect(byId(out, e2Id), `${variant}: E2`).toEqual(beforeE2);
    }

    // 2. 無関係な木 M2 で R2 ロック・E2 未ロック（R2 へ結び付き済み、R2.boundElements から欠落）：M1 の編集は成功し R2 は無変更。
    {
      const board: StoredWhiteboard = { elements: structuredClone([...m1.elements, ...m2.elements]) };
      const r2 = byId(board, r2Id);
      r2.locked = true;
      r2.version = 3;
      r2.boundElements = (r2.boundElements as { id: string; type: string }[]).filter((b) => b.id !== e2Id);
      const beforeR2 = structuredClone(r2);

      const out = applyWhiteboardEdits(board, [{ op: "add_mindmap_child", elementId: r1Id, text: "A2" }], seq("f4b")).data;
      expect(node(out, "A2")).toBeTruthy();
      expect(byId(out, r2Id)).toEqual(beforeR2);
    }

    // 3. 兄弟ケース：M2 の子節 B1 だけロックで E2 欠落（R2 は未ロック）：M1 の編集は B1 に触れず、未ロック R2 は従来どおり。
    {
      const board: StoredWhiteboard = { elements: structuredClone([...m1.elements, ...m2.elements]) };
      const b1 = byId(board, b1Id);
      b1.locked = true;
      b1.version = 5;
      b1.boundElements = (b1.boundElements as { id: string; type: string }[]).filter((b) => b.id !== e2Id);
      const beforeB1 = structuredClone(b1);

      const out = applyWhiteboardEdits(board, [{ op: "add_mindmap_child", elementId: r1Id, text: "A2" }], seq("f4c")).data;
      expect(byId(out, b1Id)).toEqual(beforeB1);
    }

    // 4. 同じ木の中での既存のロック済み矢印：Root と片側の枝（Delta + edgeDelta）がロック、edgeDelta は正しく結び付いているが
    //    Root.boundElements から欠落している盤面で、反対側の Alpha に子を追加しても拒否せずロック要素を無変更に保つ。
    {
      const both = (await diagramToWhiteboard("mindmap\n  root((Hub))\n    Alpha\n    Beta\n    Gamma\n    Delta")).data;
      const hub = byId(both, node(both, "Hub").id);
      const alpha = byId(both, node(both, "Alpha").id);
      const delta = byId(both, node(both, "Delta").id);
      const edgeDelta = edges(both).find((e) => (e.customData as { notefableMindmap: { child: string } }).notefableMindmap.child === delta.id)!;
      hub.locked = true;
      hub.version = 7;
      delta.locked = true;
      edgeDelta.locked = true;
      hub.boundElements = (hub.boundElements as { id: string; type: string }[]).filter((b) => b.id !== edgeDelta.id);
      const beforeHub = structuredClone(hub);
      const beforeDelta = structuredClone(delta);
      const beforeEdge = structuredClone(edgeDelta);

      const out = applyWhiteboardEdits(both, [{ op: "add_mindmap_child", elementId: alpha.id, text: "Alpha1" }], seq("f4d")).data;
      expect(node(out, "Alpha1")).toBeTruthy();
      expect(byId(out, hub.id)).toEqual(beforeHub);
      expect(byId(out, delta.id)).toEqual(beforeDelta);
      expect(byId(out, edgeDelta.id)).toEqual(beforeEdge);
    }

    // 5. ロック無しの盤面（M2 の未ロック R2 から E2 欠落）は従来どおり E2 が結ばれる。
    {
      const board: StoredWhiteboard = { elements: structuredClone([...m1.elements, ...m2.elements]) };
      const r2 = byId(board, r2Id);
      r2.boundElements = (r2.boundElements as { id: string; type: string }[]).filter((b) => b.id !== e2Id);
      const out = applyWhiteboardEdits(board, [{ op: "add_mindmap_child", elementId: r1Id, text: "A2" }], seq("f4u")).data;
      expect((byId(out, r2Id).boundElements as { id: string; type: string }[]).some((b) => b.id === e2Id)).toBe(true);
    }
  });

  it("refuses at the operation when the relayout would move a locked topic that belonged to no tree before the edit", async () => {
    // X <-> L は互いを親にした輪で、編集前はどの木にも入っていない（L は鍵付き）。X を R1 の下へ移すと L も R1 の木に
    // つながり、置き直しが L を動かそうとする：L を飛ばして文字や線だけ動かさず、その操作（Operation #1）で断る。
    const base = (await diagramToWhiteboard("mindmap\n  root((R1))\n    A")).data;
    const r1Id = node(base, "R1").id;
    const mark = (tree: string, parent: string) => ({ notefableMindmap: { v: 1, role: "node", tree, parent, order: 0 } });
    const extra: WhiteboardElement[] = [
      { id: "cyc_x", type: "rectangle", locked: false, x: 500, y: 500, width: 100, height: 44, boundElements: [{ id: "cyc_xt", type: "text" }], customData: mark("cyc_x", "cyc_l") },
      { id: "cyc_xt", type: "text", locked: false, containerId: "cyc_x", x: 510, y: 510, width: 80, height: 24, text: "X", originalText: "X", fontSize: 16 },
      { id: "cyc_l", type: "rectangle", locked: true, x: 700, y: 500, width: 100, height: 44, boundElements: [{ id: "cyc_lt", type: "text" }], customData: mark("cyc_l", "cyc_x") },
      { id: "cyc_lt", type: "text", locked: false, containerId: "cyc_l", x: 710, y: 510, width: 80, height: 24, text: "L", originalText: "L", fontSize: 16 },
    ];
    for (const ops of [
      [{ op: "move_mindmap_node", elementId: "cyc_x", parentId: r1Id }],
      [{ op: "move_mindmap_node", elementId: "cyc_x", parentId: r1Id }, { op: "delete_elements", elementIds: ["cyc_x"] }],
    ] as const) {
      const board: StoredWhiteboard = { elements: structuredClone([...base.elements, ...extra]) };
      let error: unknown = null;
      try {
        applyWhiteboardEdits(board, ops as never, seq("f3"));
      } catch (caught) {
        error = caught;
      }
      expect(error, `${ops.length} ops`).toBeInstanceOf(WhiteboardEditError);
      expect((error as Error).message, `${ops.length} ops`).toMatch(/^Operation #1 \(move_mindmap_node\): /);
      expect((error as Error).message, `${ops.length} ops`).toContain("\"cyc_l\"");
    }
  });

  it("refuses expanding a collapsed topic when that would attach and relay out a locked topic left on the board", async () => {
    // 畳んだ P の預かり分に Sub があり、Sub の子 Leaf（鍵付き）とその文字だけが白板に残っている。P を広げると Leaf が
    // 木につながって置き直される：Leaf を飛ばして文字だけ動かす（文字が節から離れる）ことなく、その操作で断る。
    // Sub が預かり分の中で別の木の根になっている形（detached）でも同じ。
    for (const variant of ["attached", "detached"] as const) {
      const tree = (await diagramToWhiteboard("mindmap\n  root((Root))\n    P\n      Sub\n        Leaf")).data;
      const pId = node(tree, "P").id;
      const subId = node(tree, "Sub").id;
      const leaf = node(tree, "Leaf");
      const leafText = live(tree).find((el) => el.containerId === leaf.id)!;
      const leafEdge = edges(tree).find((el) => (markOf(el) as { child?: string }).child === leaf.id)!;
      const collapsed = collapseMindmapNode(tree.elements as unknown as SceneElement[], pId);
      const afterCollapse = tree.elements
        .map((el) => (collapsed.patches.has(el.id) ? ({ ...el, ...collapsed.patches.get(el.id) } as WhiteboardElement) : el))
        .filter((el) => el.isDeleted !== true);
      const pMark = markOf(afterCollapse.find((el) => el.id === pId)!) as { stash: WhiteboardElement[] };
      pMark.stash = pMark.stash.filter((item) => item.id !== leaf.id && item.id !== leafText.id && item.id !== leafEdge.id);
      if (variant === "detached") {
        const stashedSub = pMark.stash.find((item) => item.id === subId)!;
        Object.assign(markOf(stashedSub) as Mark, { parent: null, tree: subId });
      }
      const liveLeaf = { ...structuredClone(leaf), locked: true, x: Number(leaf.x) + 300, y: Number(leaf.y) + 300, boundElements: [{ id: leafText.id, type: "text" }] };
      if (variant === "detached") Object.assign(markOf(liveLeaf) as Mark, { tree: subId });
      const liveLeafText = { ...structuredClone(leafText), x: Number(leafText.x) + 300, y: Number(leafText.y) + 300 };
      const board: StoredWhiteboard = { elements: [...afterCollapse, liveLeaf, liveLeafText] };
      let error: unknown = null;
      try {
        applyWhiteboardEdits(board, [{ op: "add_mindmap_child", elementId: pId, text: "NewChild" }], seq("f3s"));
      } catch (caught) {
        error = caught;
      }
      expect(error, variant).toBeInstanceOf(WhiteboardEditError);
      expect((error as Error).message, variant).toMatch(/^Operation #1 \(add_mindmap_child\): /);
      expect((error as Error).message, variant).toContain(JSON.stringify(leaf.id));
    }
  });
});
