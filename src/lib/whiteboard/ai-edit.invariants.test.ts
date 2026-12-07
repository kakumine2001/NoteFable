import { beforeAll, describe, expect, it } from "vitest";
import { applyWhiteboardEdits, buildStructuredWhiteboard, elementBounds, WhiteboardEditError, type WhiteboardEditOp } from "@/lib/whiteboard/ai-edit";
import { diagramToWhiteboard } from "@/lib/whiteboard/diagram";
import { collapseMindmapNode, type SceneElement } from "@/lib/whiteboard/mindmap/editing";
import { sceneToStored, type StoredWhiteboard, type WhiteboardElement } from "@/lib/whiteboard/scene";

// 生成した白板に、ランダムな操作の並びをかけて、どんな並びのあとでも次が成り立つかを見る（性質のテスト）。
// - 枠の中身はすべて枠の中にある
// - 新しい重なりができない（枠どうし・動いた要素とほかの要素。グループの仲間・枠とその中身・矢印・手書きは除く）
// - 両端の付いた矢印は付いたまま、端は図形のそばにあり、両端が同じだけ動いただけなら形を保つ
// - 鍵の掛かったもの（矢印と矢印の文字も）は動かず、大きさも形も変わらない
// - グループと手書きの絵は形（外接矩形の大きさと、中の要素どうしの位置）を保つ
// - 思考マップの節の数は、足した節の数だけ増える（ここでは節を消さない）
// - 保存する文（originalText）に改行が入らない
// 失敗したときは、種と操作をメッセージに出す（同じ種で再現できる）。

type Box = { x: number; y: number; width: number; height: number };

const WORDS = [
  "plan", "launch", "budget", "review", "customer", "research", "design", "test", "ship", "metrics", "team", "goal",
  "risk", "idea", "sprint", "feedback", "roadmap", "data", "onboarding", "email", "pricing", "support", "hiring", "legal",
];
const SHAPES = ["rectangle", "ellipse", "diamond", "stickynote", "text"] as const;
const LAYOUTS = ["row", "column", "grid", "cluster"] as const;
const PLACEMENTS = ["right", "below", "left", "above"] as const;
const FONT_SIZES = ["small", "medium", "large", "xl"] as const;

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rand = ReturnType<typeof random>;
const int = (r: Rand, min: number, max: number) => min + Math.floor(r() * (max - min + 1));
const pick = <T,>(r: Rand, list: readonly T[]): T => list[Math.floor(r() * list.length)];
const sample = <T,>(r: Rand, list: readonly T[], count: number): T[] => {
  const copy = [...list];
  const out: T[] = [];
  while (copy.length && out.length < count) out.push(copy.splice(Math.floor(r() * copy.length), 1)[0]);
  return out;
};
const phrase = (r: Rand, min: number, max: number) => Array.from({ length: int(r, min, max) }, () => pick(r, WORDS)).join(" ");

function seq(prefix: string) {
  let n = 1;
  return () => `${prefix}_${n++}`;
}

const live = (data: StoredWhiteboard) => data.elements.filter((el) => el.isDeleted !== true);
const isBoundText = (el: WhiteboardElement) => el.type === "text" && typeof el.containerId === "string" && el.containerId.length > 0;
const mindmapRole = (el: WhiteboardElement) => (el.customData as { notefableMindmap?: { role?: string; tree?: string; parent?: string | null } } | undefined)?.notefableMindmap;
const outerGroup = (el: WhiteboardElement) => {
  const ids = Array.isArray(el.groupIds) ? (el.groupIds as string[]) : [];
  return ids.length ? ids[ids.length - 1] : null;
};
const bindingId = (binding: unknown) => (binding && typeof binding === "object" && typeof (binding as { elementId?: unknown }).elementId === "string" ? (binding as { elementId: string }).elementId : null);
const overlap = (a: Box, b: Box) =>
  Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 1 && Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) > 1;
const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x - 1 && inner.y >= outer.y - 1 && inner.x + inner.width <= outer.x + outer.width + 1 && inner.y + inner.height <= outer.y + outer.height + 1;
const sameBox = (a: Box, b: Box) => Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
const close = (a: number, b: number) => Math.abs(a - b) < 0.5;

function unionOf(list: readonly WhiteboardElement[]): Box {
  const boxes = list.map(elementBounds);
  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return { x, y, width: Math.max(...boxes.map((b) => b.x + b.width)) - x, height: Math.max(...boxes.map((b) => b.y + b.height)) - y };
}

function distance(point: [number, number], box: Box) {
  const dx = Math.max(box.x - point[0], 0, point[0] - (box.x + box.width));
  const dy = Math.max(box.y - point[1], 0, point[1] - (box.y + box.height));
  return Math.hypot(dx, dy);
}

const endPoints = (arrow: WhiteboardElement): [[number, number], [number, number]] => {
  const points = arrow.points as [number, number][];
  const last = points[points.length - 1];
  return [[Number(arrow.x) + points[0][0], Number(arrow.y) + points[0][1]], [Number(arrow.x) + last[0], Number(arrow.y) + last[1]]];
};

function stroke(id: string, x: number, y: number, frameId: string | null): WhiteboardElement {
  return {
    id, type: "freedraw", x, y, width: 30, height: 8, points: [[0, 0], [15, 4], [30, 8]], pressures: [], simulatePressure: true,
    frameId, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid",
    roughness: 0, opacity: 100, angle: 0, groupIds: [], roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false,
    boundElements: null, updated: 1, link: null, locked: false, index: null,
  } as WhiteboardElement;
}

function makeBoard(r: Rand, mindmap: StoredWhiteboard): StoredWhiteboard {
  const frameCount = int(r, 0, 3);
  const frames = Array.from({ length: frameCount }, (_, i) => ({ ref: `f${i}`, name: `Frame ${i + 1}`, layout: pick(r, ["row", "column", "grid"] as const) }));
  const items = Array.from({ length: int(r, 3, 10) }, (_, i) => ({
    ref: `i${i}`,
    type: pick(r, SHAPES),
    text: phrase(r, 1, 6),
    color: null,
    frameRef: frameCount && r() < 0.6 ? `f${int(r, 0, frameCount - 1)}` : null,
  }));
  const linkable = items.filter((item) => item.type !== "text");
  const connections = linkable.length >= 2
    ? Array.from({ length: int(r, 0, 3) }, () => sample(r, linkable, 2)).map(([a, b]) => ({ fromRef: a.ref, toRef: b.ref, label: r() < 0.3 ? pick(r, WORDS) : null, color: null }))
    : [];
  let data = buildStructuredWhiteboard({ frames, items, connections }, seq("g")).data;

  // 同じ場所（枠の中か外）の 2 つをグループにする。
  const groupable = live(data).filter((el) => el.type !== "frame" && el.type !== "arrow" && !isBoundText(el));
  if (groupable.length >= 2 && r() < 0.6) {
    const first = pick(r, groupable);
    const mates = groupable.filter((el) => el.id !== first.id && (el.frameId ?? null) === (first.frameId ?? null));
    if (mates.length) data = applyWhiteboardEdits(data, [{ op: "group_elements", elementIds: [first.id, pick(r, mates).id] }], seq("gr")).data;
  }

  // 手書きの絵：新しい枠の中に 1 つ、いちばん上に 1 つ。
  const extra: WhiteboardElement[] = [];
  if (r() < 0.5) {
    data = applyWhiteboardEdits(data, [{ op: "add_frame", text: "Sketch" }], seq("sk")).data;
    const frame = live(data).find((el) => el.type === "frame" && el.name === "Sketch")!;
    for (let i = 0; i < 12; i++) extra.push(stroke(`stroke_a_${i}`, Number(frame.x) + 60 + (i % 4) * 12, Number(frame.y) + 80 + Math.floor(i / 4) * 10, frame.id));
  }
  if (r() < 0.5) {
    const box = unionOf(live(data));
    for (let i = 0; i < 8; i++) extra.push(stroke(`stroke_b_${i}`, box.x + (i % 4) * 12, box.y + box.height + 80 + Math.floor(i / 4) * 10, null));
  }
  // 思考マップを右に置く。
  if (r() < 0.35) {
    const box = unionOf([...live(data), ...extra]);
    const tree = JSON.parse(JSON.stringify(mindmap.elements)) as WhiteboardElement[];
    const treeBox = unionOf(tree);
    const dx = box.x + box.width + 160 - treeBox.x;
    const dy = box.y - treeBox.y;
    for (const el of tree) {
      el.x = Number(el.x) + dx;
      el.y = Number(el.y) + dy;
    }
    extra.push(...tree);
  }
  // ときどき 1 つに鍵を掛ける（鍵の掛かったものを動かす操作は、わかるエラーになるか、よけて進む）。図形・矢印は Excalidraw と
  // 同じく付いた文字ごと、矢印の文字はそれだけにも掛ける。
  const containerOf = new Map(live(data).map((el) => [el.id, el]));
  const lockable = live(data).filter((el) => !isBoundText(el) || containerOf.get(el.containerId as string)?.type === "arrow");
  if (lockable.length && r() < 0.25) {
    const target = pick(r, lockable);
    target.locked = true;
    for (const el of live(data)) if (el.containerId === target.id) el.locked = true;
  }
  return { ...data, elements: [...data.elements, ...extra] };
}

type OpsContext = { resized: Set<string>; addedNodes: number };

function makeOps(r: Rand, data: StoredWhiteboard): { ops: WhiteboardEditOp[]; ctx: OpsContext } {
  const all = live(data);
  const frames = all.filter((el) => el.type === "frame");
  const nodes = all.filter((el) => mindmapRole(el)?.role === "node");
  const shapes = all.filter((el) => ["rectangle", "ellipse", "diamond", "stickynote", "text"].includes(el.type) && !isBoundText(el) && !mindmapRole(el));
  const ctx: OpsContext = { resized: new Set(), addedNodes: 0 };
  const ops: WhiteboardEditOp[] = [];
  const gone = new Set<string>();
  const alive = (list: readonly WhiteboardElement[]) => list.filter((el) => !gone.has(el.id));
  // 節の親（customData の印）。動かす先が自分の子孫にならないように使う。
  const parentOf = new Map(nodes.map((el) => [el.id, mindmapRole(el)?.parent ?? null]));
  const underOrSelf = (id: string, top: string) => {
    for (let cursor: string | null = id; cursor; cursor = parentOf.get(cursor) ?? null) if (cursor === top) return true;
    return false;
  };
  const count = int(r, 1, 4);
  for (let i = 0; i < count; i++) {
    const kind = nodes.length
      ? pick(r, ["add", "add", "update", "update", "set_frame", "arrange", "arrange", "add_frame", "connect", "delete", "group", "mindmap_child", "mindmap_sibling", "mindmap_move"] as const)
      : pick(r, ["add", "add", "update", "update", "set_frame", "arrange", "arrange", "add_frame", "connect", "delete", "group"] as const);
    const pool = alive(shapes);
    if (kind === "add") {
      const near = r() < 0.4 ? pick(r, [...pool, ...nodes]) : undefined;
      ops.push({
        op: "add_element",
        elementType: pick(r, SHAPES),
        text: phrase(r, 1, 8),
        frameId: frames.length && r() < 0.4 ? pick(r, alive(frames)).id : null,
        nearId: near?.id ?? null,
        placement: pick(r, PLACEMENTS),
      });
    } else if (kind === "update") {
      const target = pick(r, [...pool, ...nodes, ...alive(frames)]);
      if (!target) continue;
      ops.push({
        op: "update_element",
        elementId: target.id,
        text: r() < 0.7 ? phrase(r, 1, 18) : null,
        fontSize: r() < 0.4 ? pick(r, FONT_SIZES) : null,
        color: r() < 0.2 ? "blue" : null,
      });
      ctx.resized.add(target.id);
    } else if (kind === "set_frame") {
      if (!pool.length) continue;
      ops.push({ op: "set_frame", elementIds: sample(r, pool, int(r, 1, 3)).map((el) => el.id), frameId: frames.length && r() < 0.7 ? pick(r, alive(frames)).id : null });
    } else if (kind === "arrange") {
      const variant = int(r, 0, 3);
      if (variant === 0 && pool.length >= 2) {
        ops.push({ op: "arrange", elementIds: sample(r, pool, int(r, 2, 4)).map((el) => el.id), layout: pick(r, LAYOUTS), frameId: frames.length && r() < 0.3 ? pick(r, alive(frames)).id : null });
      } else if (variant === 1 && frames.length >= 2) {
        ops.push({ op: "arrange", elementIds: sample(r, alive(frames), int(r, 2, frames.length)).map((el) => el.id), layout: pick(r, LAYOUTS) });
      } else if (variant === 2 && frames.length) {
        ops.push({ op: "arrange", elementIds: [pick(r, alive(frames)).id], layout: pick(r, LAYOUTS) });
      } else if (pool.length >= 2) {
        ops.push({ op: "arrange", elementIds: sample(r, pool, int(r, 2, 3)).map((el) => el.id), layout: pick(r, LAYOUTS), text: `Group ${i + 1}` });
      }
    } else if (kind === "add_frame") {
      ops.push({ op: "add_frame", text: `New ${i + 1}`, elementIds: pool.length && r() < 0.6 ? sample(r, pool, int(r, 1, 3)).map((el) => el.id) : [] });
    } else if (kind === "connect") {
      const ends = sample(r, [...pool.filter((el) => el.type !== "text"), ...nodes], 2);
      if (ends.length === 2) ops.push({ op: "connect", fromId: ends[0].id, toId: ends[1].id, text: r() < 0.3 ? pick(r, WORDS) : null });
    } else if (kind === "delete") {
      const target = pick(r, pool);
      if (!target) continue;
      ops.push({ op: "delete_elements", elementIds: [target.id] });
      gone.add(target.id);
    } else if (kind === "group") {
      if (pool.length < 2) continue;
      ops.push({ op: "group_elements", elementIds: sample(r, pool, 2).map((el) => el.id) });
    } else if (kind === "mindmap_child" || kind === "mindmap_sibling") {
      ops.push({ op: kind === "mindmap_child" ? "add_mindmap_child" : "add_mindmap_sibling", elementId: pick(r, nodes).id, text: phrase(r, 1, 6) });
      ctx.addedNodes += 1;
    } else if (kind === "mindmap_move") {
      const moving = pick(r, nodes.filter((el) => parentOf.get(el.id)));
      const targets = moving ? nodes.filter((el) => !underOrSelf(el.id, moving.id) && parentOf.get(moving.id) !== el.id) : [];
      if (!moving || !targets.length) continue;
      ops.push({ op: "move_mindmap_node", elementId: moving.id, parentId: pick(r, targets).id });
    }
  }
  return { ops, ctx };
}

function violations(before: StoredWhiteboard, after: StoredWhiteboard, ctx: OpsContext): string[] {
  const out: string[] = [];
  const was = new Map(live(before).map((el) => [el.id, el]));
  const now = new Map(live(after).map((el) => [el.id, el]));
  const name = (el: WhiteboardElement) => `${el.type} ${el.id}`;

  // 枠の中身は枠の中。
  for (const el of now.values()) {
    if (typeof el.frameId !== "string") continue;
    const frame = now.get(el.frameId);
    if (frame?.type !== "frame") continue;
    if (!inside(elementBounds(el), elementBounds(frame))) out.push(`${name(el)} sticks out of frame ${frame.id}`);
  }

  // 鍵の掛かったものは消されず、動かず、大きさも形も変わらない。
  for (const old of was.values()) {
    if (old.locked !== true) continue;
    const el = now.get(old.id);
    if (!el) {
      out.push(`locked ${name(old)} was deleted`);
      continue;
    }
    if (!sameBox(elementBounds(old), elementBounds(el)) || JSON.stringify(old.points ?? null) !== JSON.stringify(el.points ?? null)) out.push(`locked ${name(el)} moved or changed shape`);
  }

  // 新しい重なり。鍵の掛かったもの（とそのグループ・枠）は押し出さずに重ねてよい。
  const locked = new Set<string>();
  for (const el of now.values()) {
    if (el.locked !== true) continue;
    locked.add(el.id);
    if (typeof el.frameId === "string") locked.add(el.frameId);
    for (const mate of now.values()) {
      if ((outerGroup(el) && outerGroup(mate) === outerGroup(el)) || mate.frameId === el.id) locked.add(mate.id);
    }
  }
  const items = [...now.values()].filter((el) => !isBoundText(el) && !["arrow", "line", "freedraw", "image"].includes(el.type));
  const changed = (el: WhiteboardElement) => {
    const old = was.get(el.id);
    return !old || !sameBox(elementBounds(old), elementBounds(el));
  };
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const p = items[i];
      const q = items[j];
      if (!changed(p) && !changed(q)) continue;
      if (outerGroup(p) && outerGroup(p) === outerGroup(q)) continue;
      if (p.frameId === q.id || q.frameId === p.id) continue;
      if (mindmapRole(p) && mindmapRole(q)) continue;
      if (locked.has(p.id) || locked.has(q.id)) continue;
      if (!overlap(elementBounds(p), elementBounds(q))) continue;
      const oldP = was.get(p.id);
      const oldQ = was.get(q.id);
      if (oldP && oldQ && overlap(elementBounds(oldP), elementBounds(oldQ))) continue;
      out.push(`new overlap: ${name(p)} x ${name(q)}`);
    }
  }

  // 矢印。
  for (const arrow of now.values()) {
    if (arrow.type !== "arrow" || mindmapRole(arrow)) continue;
    const old = was.get(arrow.id);
    const ends = endPoints(arrow);
    const moves: ({ dx: number; dy: number } | null)[] = [];
    (["startBinding", "endBinding"] as const).forEach((side, k) => {
      const oldId = old ? bindingId(old[side]) : null;
      const id = bindingId(arrow[side]);
      if (oldId && now.has(oldId) && id !== oldId) out.push(`arrow ${arrow.id} lost its ${side}`);
      if (!id || !now.has(id)) {
        moves.push(null);
        return;
      }
      const target = now.get(id)!;
      const targetBefore = was.get(id);
      const box = elementBounds(target);
      if (!old || !targetBefore || !sameBox(elementBounds(targetBefore), box)) {
        if (distance(ends[k], box) > 16) out.push(`arrow ${arrow.id} ${side} is ${Math.round(distance(ends[k], box))}px away from ${name(target)}`);
      }
      const b = targetBefore ? elementBounds(targetBefore) : null;
      moves.push(b && close(b.width, box.width) && close(b.height, box.height) ? { dx: box.x - b.x, dy: box.y - b.y } : null);
    });
    if (old && moves[0] && moves[1] && close(moves[0].dx, moves[1].dx) && close(moves[0].dy, moves[1].dy)) {
      const samePoints = JSON.stringify((old.points as number[][]).map((p) => p.map((v) => Math.round(v)))) === JSON.stringify((arrow.points as number[][]).map((p) => p.map((v) => Math.round(v))));
      if (!samePoints || !close(Number(arrow.x) - Number(old.x), moves[0].dx) || !close(Number(arrow.y) - Number(old.y), moves[0].dy)) {
        out.push(`arrow ${arrow.id} changed shape although both ends only moved by the same amount`);
      }
    }
  }

  // グループ（文字を変えたもの・仲間が変わったものは除く）。
  const groupsBefore = new Map<string, WhiteboardElement[]>();
  for (const el of was.values()) {
    const group = outerGroup(el);
    if (!group || isBoundText(el)) continue;
    groupsBefore.set(group, [...(groupsBefore.get(group) ?? []), el]);
  }
  for (const [group, members] of groupsBefore) {
    const after = [...now.values()].filter((el) => outerGroup(el) === group && !isBoundText(el));
    if (after.length !== members.length || members.some((el) => !now.has(el.id) || ctx.resized.has(el.id))) continue;
    const a = unionOf(members);
    const b = unionOf(after);
    if (!close(a.width, b.width) || !close(a.height, b.height)) out.push(`group ${group} changed size ${Math.round(a.width)}x${Math.round(a.height)} -> ${Math.round(b.width)}x${Math.round(b.height)}`);
  }

  // 手書きの絵。
  for (const prefix of ["stroke_a_", "stroke_b_"]) {
    const a = [...was.values()].filter((el) => el.id.startsWith(prefix));
    const b = a.map((el) => now.get(el.id)).filter((el): el is WhiteboardElement => !!el);
    if (!a.length || b.length !== a.length) continue;
    const ua = unionOf(a);
    const ub = unionOf(b);
    const offsets = (list: WhiteboardElement[], box: Box) => list.map((el) => `${Math.round(Number(el.x) - box.x)},${Math.round(Number(el.y) - box.y)}`).join(" ");
    if (offsets(a, ua) !== offsets(b, ub)) out.push(`drawing ${prefix} was torn apart`);
  }

  // 思考マップの節の数（足した分だけ増える）。
  const nodes = (list: Iterable<WhiteboardElement>) => [...list].filter((el) => mindmapRole(el)?.role === "node").length;
  if (nodes(was.values()) + ctx.addedNodes !== nodes(now.values())) out.push(`mind-map node count ${nodes(was.values())} + ${ctx.addedNodes} -> ${nodes(now.values())}`);

  // 保存する文に改行が無い。
  for (const el of now.values()) {
    if (el.type === "text" && typeof el.originalText === "string" && el.originalText.includes("\n") && !mindmapRole(el)) out.push(`text ${el.id} stores a line break`);
  }
  return out;
}

describe("AI whiteboard edits keep the board's layout invariants", () => {
  let mindmap: StoredWhiteboard;
  beforeAll(async () => {
    mindmap = (await diagramToWhiteboard("mindmap\n  root((Plan))\n    Goals\n      Revenue\n      Users\n    Risks\n      Budget\n    Team")).data;
  });

  it("holds for random operations on generated boards", () => {
    let applied = 0;
    let rejected = 0;
    let mindmapApplied = 0;
    const failures: string[] = [];
    for (let seed = 1; seed <= 60; seed++) {
      const r = random(seed);
      const board = makeBoard(r, mindmap);
      for (let run = 0; run < 3; run++) {
        const { ops, ctx } = makeOps(r, board);
        if (!ops.length) continue;
        let result;
        try {
          result = applyWhiteboardEdits(board, ops, seq(`s${seed}r${run}`));
        } catch (error) {
          if (!(error instanceof WhiteboardEditError)) {
            failures.push(`seed ${seed} run ${run}: ${(error as Error).stack}\n${JSON.stringify(ops)}`);
            continue;
          }
          rejected += 1;
          continue;
        }
        applied += 1;
        if (ops.some((op) => op.op.includes("mindmap"))) mindmapApplied += 1;
        const found = violations(board, result.data, ctx);
        if (found.length) failures.push(`seed ${seed} run ${run}: ${found.join("; ")}\n${JSON.stringify(ops)}`);
      }
    }
    expect(failures.slice(0, 5).join("\n\n")).toBe("");
    // ほとんどの並びは適用できる（エラーばかりだと、何も確かめていないことになる）。
    expect(applied).toBeGreaterThan(rejected * 2);
    expect(mindmapApplied).toBeGreaterThan(5);
  });

  it("keeps every locked element unchanged across random operation sequences (seeded)", () => {
    // 矢印・付いた文字・枠・線・手書き・画像はすべての保存項目が完全一致。
    // 図形・思考マップの節も、新しく結んだ／消した鍵なしの矢印の boundElements 参照（とそれに伴う版番号）以外のすべての保存項目が完全一致。
    const lockViolation = (
      before: StoredWhiteboard,
      after: StoredWhiteboard,
    ): string[] => {
      const was = new Map(live(before).map((el) => [el.id, el]));
      const now = new Map(live(after).map((el) => [el.id, el]));
      const diffs: string[] = [];
      for (const old of was.values()) {
        if (old.locked !== true) continue;
        const next = now.get(old.id);
        if (!next) {
          diffs.push(`locked ${old.type} ${old.id} was deleted`);
          continue;
        }
        if (JSON.stringify(old) === JSON.stringify(next)) continue;
        const containerAllowed = !isBoundText(old) && ["rectangle", "ellipse", "diamond", "stickynote"].includes(old.type);
        if (!containerAllowed) {
          diffs.push(`locked ${old.type} ${old.id} changed: ${JSON.stringify(old)} -> ${JSON.stringify(next)}`);
          continue;
        }
        const strip = (el: WhiteboardElement) => {
          const { boundElements: _b, version: _v, ...rest } = el;
          void _b; void _v;
          return rest;
        };
        if (JSON.stringify(strip(old)) !== JSON.stringify(strip(next))) {
          diffs.push(`locked ${old.type} ${old.id} changed stored fields beyond arrow back-refs`);
          continue;
        }
        const refsOf = (el: WhiteboardElement) => (Array.isArray(el.boundElements) ? (el.boundElements as { id: string; type: string }[]) : []);
        const oldRefs = refsOf(old);
        const nextRefs = refsOf(next);
        const nonArrow = (list: { id: string; type: string }[]) => list.filter((ref) => ref.type !== "arrow");
        if (JSON.stringify(nonArrow(oldRefs)) !== JSON.stringify(nonArrow(nextRefs))) {
          diffs.push(`locked ${old.type} ${old.id} changed non-arrow boundElements`);
          continue;
        }
        const oldArrows = new Set(oldRefs.filter((ref) => ref.type === "arrow").map((ref) => ref.id));
        const nextArrows = new Set(nextRefs.filter((ref) => ref.type === "arrow").map((ref) => ref.id));
        const validAdded = [...nextArrows].every((id) => {
          if (oldArrows.has(id)) return true;
          const arrow = now.get(id);
          return !!arrow && arrow.type === "arrow" && arrow.locked !== true
            && (bindingId(arrow.startBinding) === old.id || bindingId(arrow.endBinding) === old.id);
        });
        const validRemoved = [...oldArrows].every((id) => nextArrows.has(id) || (!now.has(id) && was.get(id)?.locked !== true));
        const boundChanged = JSON.stringify(oldRefs) !== JSON.stringify(nextRefs);
        if (!validAdded || !validRemoved || (!boundChanged && old.version !== next.version)) {
          diffs.push(`locked ${old.type} ${old.id} had unexpected boundElements/version change`);
        }
      }
      return diffs;
    };

    let applied = 0;
    let rejected = 0;
    const failures: string[] = [];
    for (let seed = 101; seed <= 160; seed++) {
      const r = random(seed);
      const rawBoard = makeBoard(r, mindmap);
      // すべてのボードで、本体・付いた文字・矢印・枠・思考マップの節/線/畳み預かり分など多様な要素に鍵を掛ける。
      const allRaw = live(rawBoard);
      const extraLocks = sample(r, allRaw, int(r, 1, 3));
      for (const target of extraLocks) target.locked = true;
      // 一部の思考マップは畳んだ子の預かり分にも鍵を掛ける。
      const mmNodes = allRaw.filter((el) => mindmapRole(el)?.role === "node");
      if (mmNodes.length >= 2 && r() < 0.3) {
        const parentNode = mmNodes.find((el) => mmNodes.some((child) => mindmapRole(child)?.parent === el.id));
        if (parentNode) {
          const cChange = collapseMindmapNode(rawBoard.elements as unknown as SceneElement[], parentNode.id);
          if (cChange.patches.size) {
            rawBoard.elements = rawBoard.elements
              .map((el) => (cChange.patches.has(el.id) ? { ...el, ...cChange.patches.get(el.id) } as WhiteboardElement : el))
              .filter((el) => el.isDeleted !== true);
            const stash = ((rawBoard.elements.find((el) => el.id === parentNode.id)?.customData as { notefableMindmap?: { stash?: Record<string, unknown>[] } })?.notefableMindmap?.stash) ?? [];
            if (stash.length) {
              stash[0].locked = true;
              stash[0].x = 999;
              stash[0].y = 999;
            }
          }
        }
      }
      const board = sceneToStored({ elements: rawBoard.elements, files: rawBoard.files ?? {}, appState: rawBoard.appState ?? {} }).data;
      const all = live(board);
      const fr = all.filter((el) => el.type === "frame");
      const nodes = all.filter((el) => mindmapRole(el)?.role === "node");
      const shapes = all.filter((el) => ["rectangle", "ellipse", "diamond", "stickynote", "text"].includes(el.type) && !isBoundText(el) && !mindmapRole(el));

      for (let run = 0; run < 4; run++) {
        const ops: WhiteboardEditOp[] = [];
        for (let k = 0; k < int(r, 1, 3); k++) {
          const kind = pick(r, [
            "add", "update", "update_any", "set_frame", "arrange", "add_frame", "connect",
            "delete_any", "group", "ungroup", "mindmap_child", "mindmap_sibling", "mindmap_move",
          ] as const);
          if (kind === "add") {
            ops.push({ op: "add_element", elementType: pick(r, SHAPES), text: phrase(r, 1, 6), frameId: fr.length && r() < 0.5 ? pick(r, fr).id : null });
          } else if (kind === "update" && (shapes.length || nodes.length || fr.length)) {
            const target = pick(r, [...shapes, ...nodes, ...fr]);
            ops.push({ op: "update_element", elementId: target.id, text: r() < 0.6 ? phrase(r, 1, 10) : null, fontSize: r() < 0.4 ? pick(r, FONT_SIZES) : null, color: r() < 0.3 ? "blue" : null, strokeStyle: r() < 0.2 ? "dashed" : null });
          } else if (kind === "update_any" && all.length) {
            const target = pick(r, all);
            ops.push({ op: "update_element", elementId: target.id, text: r() < 0.6 ? phrase(r, 1, 8) : null, fontSize: r() < 0.5 ? pick(r, FONT_SIZES) : null, color: r() < 0.3 ? "#11223380" : null });
          } else if (kind === "set_frame" && shapes.length) {
            ops.push({ op: "set_frame", elementIds: sample(r, shapes, int(r, 1, 2)).map((el) => el.id), frameId: fr.length && r() < 0.7 ? pick(r, fr).id : null });
          } else if (kind === "arrange" && shapes.length >= 2) {
            ops.push({ op: "arrange", elementIds: sample(r, shapes, 2).map((el) => el.id), layout: pick(r, LAYOUTS), text: r() < 0.3 ? `G${k}` : null });
          } else if (kind === "add_frame" && shapes.length) {
            ops.push({ op: "add_frame", text: `F${k}`, elementIds: sample(r, shapes, int(r, 1, 2)).map((el) => el.id) });
          } else if (kind === "connect" && shapes.length >= 2) {
            const [a, b] = sample(r, shapes, 2);
            ops.push({ op: "connect", fromId: a.id, toId: b.id, text: r() < 0.3 ? pick(r, WORDS) : null });
          } else if (kind === "delete_any" && all.length) {
            ops.push({ op: "delete_elements", elementIds: [pick(r, all).id] });
          } else if (kind === "group" && shapes.length >= 2) {
            ops.push({ op: "group_elements", elementIds: sample(r, shapes, 2).map((el) => el.id) });
          } else if (kind === "ungroup" && shapes.length) {
            ops.push({ op: "group_elements", elementIds: [pick(r, shapes).id], ungroup: true });
          } else if ((kind === "mindmap_child" || kind === "mindmap_sibling") && nodes.length) {
            ops.push({ op: kind === "mindmap_child" ? "add_mindmap_child" : "add_mindmap_sibling", elementId: pick(r, nodes).id, text: phrase(r, 1, 4) });
          } else if (kind === "mindmap_move" && nodes.length >= 2) {
            const [a, b] = sample(r, nodes, 2);
            ops.push({ op: "move_mindmap_node", elementId: a.id, parentId: b.id });
          }
        }
        if (!ops.length) continue;
        let result;
        try {
          result = applyWhiteboardEdits(board, ops, seq(`lk${seed}r${run}`));
        } catch (error) {
          if (!(error instanceof WhiteboardEditError)) {
            failures.push(`seed ${seed} run ${run}: ${(error as Error).stack}\n${JSON.stringify(ops)}`);
            continue;
          }
          rejected += 1;
          continue;
        }
        applied += 1;
        const found = lockViolation(board, result.data);
        if (found.length) failures.push(`seed ${seed} run ${run}: ${found.join("; ")}\n${JSON.stringify(ops)}`);
      }
    }
    expect(failures.slice(0, 5).join("\n\n")).toBe("");
    expect(applied).toBeGreaterThan(20);
    expect(rejected).toBeGreaterThan(20);
  });
});
