import { clipWithEllipsis } from "@/lib/page-ai/clip";
import { EDGE_GAP } from "@/lib/whiteboard/mindmap/elements";
import { mindmapDataOf } from "@/lib/whiteboard/mindmap/model";
import type { WhiteboardElement } from "@/lib/whiteboard/scene";

// AI の白板編集の配置（ai-edit.ts から使う、純粋 TS）。守ること：
// - 一緒に動くもの（単位）はばらさない：いちばん外側のグループ、近くに描かれた手書きのかたまり（同じ画像に重なる手書きは、
//   離れていても画像ごと 1 つ）、思考マップの木（枠の外へはみ出た節も、根の枠ごと）、付いた文字。枠を並べるときは
//   枠を中身ごと 1 つの単位として動かす。
// - 鍵の掛かった矢印（とその文字）は動かさない：両端の図形を動かす・大きくする編集は、矢印の ID だけを挙げたエラーにする。
// - 枠の中の要素は枠からはみ出させない（Excalidraw は枠の外にはみ出た分を描かない）：はみ出しそうなら枠を広げ、
//   広がった枠が隣の枠・要素に重なるなら、それを伸びた向きへ押し出す（鍵の掛かったものは押さずに、直せる説明の付いたエラー）。
// - 新しく置く・動かすものは、手を付けていないものに重ねない。
// - 矢印は、動いた図形に付いた端だけを動かし、途中の点と直角の折れ線（elbow）を保つ。両端が同じだけ動いたら形ごと動かす。
//   2 点だけのまっすぐな矢印は、向かい合う辺どうしを結び直す。

export class WhiteboardEditError extends Error {}

export type Box = { x: number; y: number; width: number; height: number };
type Point = [number, number];

export const ELEMENT_GAP = 36;
export const CLUSTER_GAP = 24;
export const FRAME_PADDING = 44;
export const FRAME_TOP_PADDING = 52;
export const MIN_FRAME_WIDTH = 288;
export const MIN_FRAME_HEIGHT = 192;
// 手書きの線どうしがこの距離より近ければ、1 つの絵として一緒に動かす。
const SKETCH_GAP = 24;
// 1 回の押し出しで続けて押す回数の上限（大きな白板で連鎖が止まらないときの歯止め）。
const MAX_PUSHES = 400;
const MAX_PUSHES_PER_UNIT = 6;

const num = (value: unknown, fallback = 0) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);

export function bindingId(binding: unknown): string | null {
  const id = (binding as { elementId?: unknown } | null | undefined)?.elementId;
  return typeof id === "string" && id ? id : null;
}

export const isBoundText = (el: WhiteboardElement) => el.type === "text" && typeof el.containerId === "string" && el.containerId.length > 0;
// Excalidraw の isBindableElement と同じ、矢印の両端に結び付けられる要素の種類（枠は AI の connect では直接つながない。
// 埋め込み・iframe・magicframe は白板に置けない。text は図形や矢印に付いていない自由文字だけ）。
export const ARROW_BINDABLE_TYPES: ReadonlySet<string> = new Set([
  "rectangle",
  "diamond",
  "ellipse",
  "stickynote",
  "image",
  "text",
]);
export const isArrowBindableElement = (el: WhiteboardElement): boolean =>
  ARROW_BINDABLE_TYPES.has(el.type) && !isBoundText(el);
// 図形どうしをつなぐ矢印・線（ほかの要素の上を横切るのは普通なので、重なりには数えない）。
const isConnector = (el: WhiteboardElement) => (el.type === "arrow" || el.type === "line") && (bindingId(el.startBinding) !== null || bindingId(el.endBinding) !== null);
const frameIdOf = (el: WhiteboardElement) => (typeof el.frameId === "string" && el.frameId ? el.frameId : null);

// 鍵の掛かった矢印（か文字に鍵の掛かった矢印）を動かすことになる編集のエラー。ページの文字は入れず、ID だけを挙げる。
function lockedArrowError(arrowId: string, ends: readonly string[], lockedLabelId?: string) {
  const connects = ends.length ? ` it connects (${ends.map(quoteId).join(", ")})` : " it connects";
  const why = lockedLabelId ? `has a locked label ${quoteId(lockedLabelId)}` : "is locked (or has a locked label)";
  return new WhiteboardEditError(`Arrow ${quoteId(arrowId)} ${why}, so it cannot follow the elements${connects}. Unlock it first, or leave the elements it connects where they are and at their size.`);
}

// ---- 箱 ----

export function layoutBounds(el: WhiteboardElement): Box {
  const box = elementBounds(el);
  const angle = num(el.angle);
  if (!angle) return box;
  const cos = Math.abs(Math.cos(angle)), sin = Math.abs(Math.sin(angle));
  const extent = el.type === "ellipse" ? Math.hypot : el.type === "diamond" ? Math.max : (x: number, y: number) => x + y;
  const width = extent(cos * box.width, sin * box.height), height = extent(sin * box.width, cos * box.height);
  return { x: box.x + (box.width - width) / 2, y: box.y + (box.height - height) / 2, width, height };
}

export function elementBounds(el: WhiteboardElement): Box {
  const x = num(el.x);
  const y = num(el.y);
  if ((el.type === "arrow" || el.type === "line" || el.type === "freedraw") && Array.isArray(el.points) && el.points.length) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const pt of el.points) {
      if (!Array.isArray(pt) || pt.length < 2 || typeof pt[0] !== "number" || typeof pt[1] !== "number") continue;
      const px = x + pt[0];
      const py = y + pt[1];
      if (px < minX) minX = px;
      if (py < minY) minY = py;
      if (px > maxX) maxX = px;
      if (py > maxY) maxY = py;
    }
    if (Number.isFinite(minX)) {
      return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
    }
  }
  return { x, y, width: Math.abs(num(el.width)), height: Math.abs(num(el.height)) };
}

export function unionBoxes(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    if (box.x < minX) minX = box.x;
    if (box.y < minY) minY = box.y;
    if (box.x + box.width > maxX) maxX = box.x + box.width;
    if (box.y + box.height > maxY) maxY = box.y + box.height;
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

// gap の距離まで近づいたら重なりとみなす（負の gap はその分だけ食い込んだときだけ）。
export function boxesOverlap(a: Box, b: Box, gap = 20): boolean {
  return a.x < b.x + b.width + gap && a.x + a.width + gap > b.x && a.y < b.y + b.height + gap && a.y + a.height + gap > b.y;
}

// 1px を超えて食い込んでいるか（辺が触れているだけ、丸めの誤差は数えない）。
export const intersects = (a: Box, b: Box) => boxesOverlap(a, b, -1);

export const containsBox = (outer: Box, inner: Box, slack = 0.5) =>
  inner.x >= outer.x - slack && inner.y >= outer.y - slack
  && inner.x + inner.width <= outer.x + outer.width + slack && inner.y + inner.height <= outer.y + outer.height + slack;

const moveBox = (box: Box, dx: number, dy: number): Box => ({ ...box, x: box.x + dx, y: box.y + dy });

// 決めた向きへ 1 列だけ探す（要素の横・下に 1 つ置くとき）。
export function findFreePosition(desired: { x: number; y: number }, size: { width: number; height: number }, obstacles: readonly Box[], direction: "right" | "below" | "left" | "above" = "right", gap = ELEMENT_GAP): { x: number; y: number } {
  let x = Math.round(desired.x);
  let y = Math.round(desired.y);
  for (let step = 0; step < 64; step++) {
    const candidate: Box = { x, y, width: size.width, height: size.height };
    const hit = obstacles.find((box) => boxesOverlap(candidate, box, gap - 8));
    if (!hit) return { x, y };
    if (direction === "right") x = Math.round(hit.x + hit.width + gap);
    else if (direction === "left") x = Math.round(hit.x - size.width - gap);
    else if (direction === "above") y = Math.round(hit.y - size.height - gap);
    else y = Math.round(hit.y + hit.height + gap);
  }
  return { x, y };
}

// まとまり（並べた要素・新しい枠）を置く空き場所を、読む順（右へ、行き過ぎたら次の段）に探す。見つからなければ全部の下。
export function findFreeSpot(desired: { x: number; y: number }, size: { width: number; height: number }, obstacles: readonly Box[], opts: { gap?: number; direction?: "right" | "below" } = {}): { x: number; y: number } {
  const gap = opts.gap ?? ELEMENT_GAP;
  const direction = opts.direction ?? "right";
  const span = Math.max(2400, (direction === "right" ? size.width : size.height) * 4);
  let x = Math.round(desired.x);
  let y = Math.round(desired.y);
  for (let step = 0; step < 400; step++) {
    const candidate: Box = { x, y, width: size.width, height: size.height };
    const hits = obstacles.filter((box) => boxesOverlap(candidate, box, gap - 8));
    if (!hits.length) return { x, y };
    if (direction === "below") {
      const nextY = Math.round(Math.max(...hits.map((box) => box.y + box.height)) + gap);
      if (nextY - desired.y > span) {
        x = Math.round(Math.max(...hits.map((box) => box.x + box.width)) + gap);
        y = Math.round(desired.y);
      } else y = nextY;
    } else {
      const nextX = Math.round(Math.max(...hits.map((box) => box.x + box.width)) + gap);
      if (nextX - desired.x > span) {
        y = Math.round(Math.min(...hits.map((box) => box.y + box.height)) + gap);
        x = Math.round(desired.x);
      } else x = nextX;
    }
  }
  const all = unionBoxes(obstacles);
  return { x: Math.round(desired.x), y: Math.round(all ? Math.max(desired.y, all.y + all.height + gap) : desired.y) };
}

export type AiLayout = "row" | "column" | "grid" | "cluster";

// 大きさの並びを行・列・格子に並べた左上の位置。align "start" は行の上端・列の左端・升目の左上にそろえる（枠やまとまり）。
export function layoutBoxes(sizes: readonly { width: number; height: number }[], layout: AiLayout, originX: number, originY: number, align: "center" | "start" = "center"): { x: number; y: number }[] {
  if (!sizes.length) return [];
  const gap = layout === "cluster" ? CLUSTER_GAP : ELEMENT_GAP;
  const center = align === "center";
  if (layout === "row") {
    const maxH = Math.max(...sizes.map((s) => s.height));
    let x = originX;
    return sizes.map((s) => {
      const pos = { x, y: Math.round(originY + (center ? (maxH - s.height) / 2 : 0)) };
      x += s.width + gap;
      return pos;
    });
  }
  if (layout === "column") {
    const maxW = Math.max(...sizes.map((s) => s.width));
    let y = originY;
    return sizes.map((s) => {
      const pos = { x: Math.round(originX + (center ? (maxW - s.width) / 2 : 0)), y };
      y += s.height + gap;
      return pos;
    });
  }
  const cols = layout === "cluster"
    ? Math.min(3, Math.max(1, Math.ceil(Math.sqrt(sizes.length))))
    : Math.max(1, Math.ceil(Math.sqrt(sizes.length)));
  const rows = Math.ceil(sizes.length / cols);
  const colWidths = Array.from({ length: cols }, (_, c) => {
    let w = 0;
    for (let r = 0; r < rows; r++) {
      const idx = r * cols + c;
      if (idx < sizes.length) w = Math.max(w, sizes[idx].width);
    }
    return w;
  });
  const rowHeights = Array.from({ length: rows }, (_, r) => {
    let h = 0;
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      if (idx < sizes.length) h = Math.max(h, sizes[idx].height);
    }
    return h;
  });
  const colX: number[] = [];
  let cx = originX;
  for (let c = 0; c < cols; c++) { colX.push(cx); cx += colWidths[c] + gap; }
  const rowY: number[] = [];
  let cy = originY;
  for (let r = 0; r < rows; r++) { rowY.push(cy); cy += rowHeights[r] + gap; }

  return sizes.map((s, idx) => {
    const r = Math.floor(idx / cols);
    const c = idx % cols;
    return {
      x: Math.round(colX[c] + (center ? (colWidths[c] - s.width) / 2 : 0)),
      y: Math.round(rowY[r] + (center ? (rowHeights[r] - s.height) / 2 : 0)),
    };
  });
}

// 箱を行（中心が前の箱の下端より上なら同じ行）に分け、各行を左から並べる。
export function rowsOf<T extends { box: Box }>(items: readonly T[]): T[][] {
  const sorted = [...items].sort((a, b) => a.box.y - b.box.y || a.box.x - b.box.x);
  const rows: { bottom: number; items: T[] }[] = [];
  for (const item of sorted) {
    const row = rows[rows.length - 1];
    const centerY = item.box.y + item.box.height / 2;
    if (row && centerY < row.bottom) {
      row.items.push(item);
      row.bottom = Math.max(row.bottom, item.box.y + item.box.height);
    } else {
      rows.push({ bottom: item.box.y + item.box.height, items: [item] });
    }
  }
  return rows.map((row) => row.items.sort((a, b) => a.box.x - b.box.x));
}

function columnCount(boxes: readonly Box[]): number {
  const sorted = [...boxes].sort((a, b) => a.x - b.x);
  let count = 0;
  let right = -Infinity;
  for (const box of sorted) {
    if (box.x + box.width / 2 >= right) {
      count += 1;
      right = box.x + box.width;
    } else right = Math.max(right, box.x + box.width);
  }
  return count;
}

export type FrameFlow = "row" | "column" | "grid";

// 中身の並び方：1 行なら row、1 列なら column、それ以外は grid。2 つ未満では決めない。
export function inferFlow(boxes: readonly Box[]): FrameFlow | null {
  if (boxes.length < 2) return null;
  const rows = rowsOf(boxes.map((box) => ({ box })));
  if (rows.length === 1) return "row";
  if (columnCount(boxes) === 1) return "column";
  return "grid";
}

// ---- 一緒に動く単位 ----

export type LayoutUnit = {
  key: string;
  // 単位のいる場所：枠の ID（枠の中）か null（いちばん上）。枠の単位はいちばん上にいる。
  scope: string | null;
  ids: string[];
  box: Box;
  locked: boolean;
  frame: boolean;
  mindmap: boolean;
};

export type UnitIndex = {
  units: ReadonlyMap<string, LayoutUnit>;
  unitOf(id: string): LayoutUnit | undefined;
  inScope(scope: string | null): LayoutUnit[];
};

export const frameUnitKey = (frameId: string) => `f:${frameId}`;

// 白板の要素を、一緒に動く単位に分ける。
// 枠の中の要素は枠の中の単位に、枠そのものは中身を全部含む 1 つの単位（いちばん上）になる。枠の中身は、要素の frameId ではなく
// 要素が入った単位のいる枠で決める（付いた文字の frameId が入れ物とずれていても、文字を置き去りにしたり 2 回動かしたりしない）。
// 決め方（上ほど強い）：付いた文字は入れ物と一緒・思考マップは木ごと（根のいる枠に。枠の外へはみ出た節も）・
// グループはいちばん外側ごと・何にも付いていない手書き・線・矢印は近いものどうしで 1 つ（重なる画像も入れ、同じ画像に重なる
// 手書きは離れていても 1 つ）・両端が同じ単位の矢印はその単位と一緒。
// 両端が別の単位に付いた矢印は単位に入らない（端を合わせ直すだけ）。
export function buildUnitIndex(elements: readonly WhiteboardElement[], options: { explicitSelection?: boolean } = {}): UnitIndex {
  const live = elements.filter((el) => el.isDeleted !== true);
  const byId = new Map(live.map((el) => [el.id, el]));
  const frames = live.filter((el) => el.type === "frame");
  const frameIds = new Set(frames.map((el) => el.id));
  const scopeOf = (el: WhiteboardElement) => (el.type === "frame" ? null : typeof el.frameId === "string" && frameIds.has(el.frameId) ? el.frameId : null);
  const keyOf = new Map<string, string>();
  const scopeOfKey = new Map<string, string | null>();
  const sketches = new Map<string, WhiteboardElement[]>();
  const images = new Map<string, WhiteboardElement[]>();
  const boundArrows: WhiteboardElement[] = [];
  const labels: WhiteboardElement[] = [];
  const prefix = (scope: string | null) => `${scope ?? ""}|`;
  const assign = (el: WhiteboardElement, key: string, scope: string | null) => {
    keyOf.set(el.id, key);
    if (!scopeOfKey.has(key)) scopeOfKey.set(key, scope);
  };

  for (const el of live) {
    if (el.type === "frame") continue;
    const scope = scopeOf(el);
    if (isBoundText(el) && byId.has(el.containerId as string)) {
      labels.push(el);
      continue;
    }
    const mm = mindmapDataOf(el.customData);
    if (mm) {
      // 木の枠の所属は根に従う（エディターと同じ）。枠に入りきらずに外された節も、根の枠と一緒に動かす。
      const root = byId.get(mm.tree);
      const treeScope = root ? scopeOf(root) : scope;
      assign(el, `${prefix(treeScope)}m:${mm.tree}`, treeScope);
      continue;
    }
    const groups = Array.isArray(el.groupIds) ? (el.groupIds as unknown[]).filter((g): g is string => typeof g === "string" && g.length > 0) : [];
    if (groups.length) {
      assign(el, `${prefix(scope)}g:${groups[groups.length - 1]}`, scope);
      continue;
    }
    // Direct manipulation selects an individual pen stroke or connector. Only
    // automatic layout clusters nearby freehand strokes into one drawing.
    if (options.explicitSelection) {
      assign(el, `${prefix(scope)}e:${el.id}`, scope);
      continue;
    }
    if (el.type === "arrow" || el.type === "line") {
      const s = bindingId(el.startBinding);
      const e = bindingId(el.endBinding);
      if ((s && byId.has(s)) || (e && byId.has(e))) {
        boundArrows.push(el);
        continue;
      }
    }
    if (el.type === "freedraw" || el.type === "arrow" || el.type === "line") {
      const list = sketches.get(prefix(scope));
      if (list) list.push(el);
      else sketches.set(prefix(scope), [el]);
      continue;
    }
    if (el.type === "image") {
      const list = images.get(prefix(scope));
      if (list) list.push(el);
      else images.set(prefix(scope), [el]);
      continue;
    }
    assign(el, `${prefix(scope)}e:${el.id}`, scope);
  }

  // 手書きと画像を枠ごとにかたまりに分ける。手書きのあるかたまりは最初の手書きの ID、画像だけなら画像の単位。
  for (const scopePrefix of new Set([...sketches.keys(), ...images.keys()])) {
    const scope = scopePrefix === "|" ? null : scopePrefix.slice(0, -1);
    const strokes = sketches.get(scopePrefix) ?? [];
    const imgs = images.get(scopePrefix) ?? [];
    // 画像どうしはつながないので、手書きが無い枠は画像をそのまま単独の単位にする。
    if (!strokes.length) {
      for (const el of imgs) assign(el, `${scopePrefix}e:${el.id}`, scope);
      continue;
    }
    const items = [
      ...strokes.map((el) => ({ id: el.id, box: layoutBounds(el), image: false })),
      ...imgs.map((el) => ({ id: el.id, box: layoutBounds(el), image: true })),
    ];
    for (const members of clusterItems(items, SKETCH_GAP)) {
      const key = byId.get(members[0])!.type === "image" ? `${scopePrefix}e:${members[0]}` : `${scopePrefix}s:${members[0]}`;
      for (const id of members) assign(byId.get(id)!, key, scope);
    }
  }
  for (const arrow of boundArrows) {
    const s = bindingId(arrow.startBinding);
    const e = bindingId(arrow.endBinding);
    const startKey = s ? keyOf.get(s) : undefined;
    if (startKey && startKey === (e ? keyOf.get(e) : undefined)) assign(arrow, startKey, scopeOfKey.get(startKey) ?? null);
  }
  for (const label of labels) {
    const key = keyOf.get(label.containerId as string);
    if (key) assign(label, key, scopeOfKey.get(key) ?? null);
  }

  const units = new Map<string, LayoutUnit>();
  for (const el of live) {
    const key = keyOf.get(el.id);
    if (!key) continue;
    let unit = units.get(key);
    if (!unit) {
      unit = { key, scope: scopeOfKey.get(key) ?? null, ids: [], box: layoutBounds(el), locked: false, frame: false, mindmap: key.includes("|m:") };
      units.set(key, unit);
    } else {
      unit.box = unionBoxes([unit.box, layoutBounds(el)])!;
    }
    unit.ids.push(el.id);
    if (el.locked === true) unit.locked = true;
  }

  // 枠の中身は、入った単位のいる枠（単位に入らない矢印・その文字だけは自分の frameId）。
  const membersOf = new Map<string, WhiteboardElement[]>();
  for (const el of live) {
    if (el.type === "frame") continue;
    const key = keyOf.get(el.id);
    const scope = key ? scopeOfKey.get(key) ?? null : scopeOf(el);
    if (!scope) continue;
    const list = membersOf.get(scope);
    if (list) list.push(el);
    else membersOf.set(scope, [el]);
  }
  for (const frame of frames) {
    const members = membersOf.get(frame.id) ?? [];
    const key = frameUnitKey(frame.id);
    keyOf.set(frame.id, key);
    units.set(key, {
      key,
      scope: null,
      ids: [frame.id, ...members.map((el) => el.id)],
      box: unionBoxes([layoutBounds(frame), ...members.map(layoutBounds)])!,
      locked: frame.locked === true || members.some((el) => el.locked === true),
      frame: true,
      mindmap: false,
    });
  }

  const byScope = new Map<string | null, LayoutUnit[]>();
  for (const unit of units.values()) {
    const list = byScope.get(unit.scope);
    if (list) list.push(unit);
    else byScope.set(unit.scope, [unit]);
  }
  return {
    units,
    unitOf: (id) => {
      const key = keyOf.get(id);
      return key ? units.get(key) : undefined;
    },
    inScope: (scope) => byScope.get(scope) ?? [],
  };
}

// scope（枠の ID か null = いちばん上）の単位だけを作る。枠の中なら、その枠と中身・中身が付いている先（枠の外の入れ物・
// 矢印の端・思考マップの根）・根が中身の思考マップの木全体・中身と木の節に付いた矢印と、それらに付いた文字だけを見るので、大きな白板でも速い。
// inScope(scope) の鍵と中身は白板全体で作ったときと同じ。
export function buildScopeIndex(elements: readonly WhiteboardElement[], scope: string | null): UnitIndex {
  if (scope === null) return buildUnitIndex(elements);
  const live = elements.filter((el) => el.isDeleted !== true);
  const frame = live.find((el) => el.id === scope && el.type === "frame");
  if (!frame) return buildUnitIndex([]);
  const members = live.filter((el) => el.frameId === scope && el.id !== scope);
  const ids = new Set(members.map((el) => el.id));
  const refs = new Set<string>();
  const trees = new Set<string>();
  for (const el of members) {
    if (isBoundText(el)) refs.add(el.containerId as string);
    for (const end of [bindingId(el.startBinding), bindingId(el.endBinding)]) if (end) refs.add(end);
    const mm = mindmapDataOf(el.customData);
    if (mm) {
      refs.add(mm.tree);
      if (mm.tree === el.id) trees.add(el.id);
    }
  }
  // 根が中身の木の節（枠の外へはみ出た節も。その節どうしをつなぐ矢印も木の単位に入る）。
  const treeNodes = new Set<string>();
  if (trees.size) {
    for (const el of live) {
      const mm = mindmapDataOf(el.customData);
      if (mm && trees.has(mm.tree)) treeNodes.add(el.id);
    }
  }
  const extra = live.filter((el) => {
    if (ids.has(el.id) || el.id === scope) return false;
    if (refs.has(el.id) || treeNodes.has(el.id)) return true;
    return (el.type === "arrow" || el.type === "line")
      && [bindingId(el.startBinding), bindingId(el.endBinding)].some((end) => end !== null && (ids.has(end) || treeNodes.has(end)));
  });
  const extraIds = new Set(extra.map((el) => el.id));
  const texts = live.filter((el) => isBoundText(el) && !ids.has(el.id) && !extraIds.has(el.id)
    && (ids.has(el.containerId as string) || extraIds.has(el.containerId as string)));
  return buildUnitIndex([frame, ...members, ...extra, ...texts]);
}

// 1 つの図形・文字が属する単位（buildUnitIndex と同じ鍵）。白板全体を分けずに済む、グループか単独の要素だけの近道
// （文字・大きさを変える図形に使う。思考マップの節・手書きには使わない）。
export function elementUnit(elements: readonly WhiteboardElement[], el: WhiteboardElement): { key: string; scope: string | null; ids: string[] } {
  const live = elements.filter((item) => item.isDeleted !== true);
  const frameIds = new Set(live.filter((item) => item.type === "frame").map((item) => item.id));
  const scopeOf = (item: WhiteboardElement) => (typeof item.frameId === "string" && frameIds.has(item.frameId) ? item.frameId : null);
  const scope = scopeOf(el);
  const groups = Array.isArray(el.groupIds) ? (el.groupIds as unknown[]).filter((g): g is string => typeof g === "string" && g.length > 0) : [];
  const outer = groups[groups.length - 1];
  const members = outer
    ? live.filter((item) => item.type !== "frame" && !isBoundText(item) && !mindmapDataOf(item.customData) && scopeOf(item) === scope
      && Array.isArray(item.groupIds) && (item.groupIds as unknown[])[(item.groupIds as unknown[]).length - 1] === outer)
    : [el];
  const memberIds = new Set(members.map((item) => item.id));
  const labels = live.filter((item) => isBoundText(item) && memberIds.has(item.containerId as string)).map((item) => item.id);
  return { key: `${scope ?? ""}|${outer ? `g:${outer}` : `e:${el.id}`}`, scope, ids: [...memberIds, ...labels] };
}

// X の走査中に有効な箱を Y の始端順で管理する静的な完全二分木。
// 各節は有効な葉の最大 Y 終端（maxY1）と、全員が同じ union-find かたまりならその代表（空 -1、混在 -2）を持つ。
function createActiveYTree(
  yOrder: Int32Array,
  y0: Float64Array,
  n: number,
  strict: boolean,
  find: (i: number) => number,
  yRankBuf?: Int32Array,
) {
  const m = yOrder.length;
  const yRank = yRankBuf ?? new Int32Array(n);
  const y0Sorted = new Float64Array(m);
  for (let r = 0; r < m; r++) {
    const id = yOrder[r];
    yRank[id] = r;
    y0Sorted[r] = y0[id];
  }
  let size = 1;
  while (size < m) size <<= 1;
  const maxY1 = new Float64Array(size * 2);
  maxY1.fill(-Infinity);
  const comp = new Int32Array(size * 2);
  comp.fill(-1);

  const mergeComp = (lc: number, rc: number): number => {
    if (lc === -1) return rc;
    if (rc === -1) return lc;
    if (lc >= 0 && rc >= 0) {
      const fl = find(lc);
      return fl === find(rc) ? fl : -2;
    }
    return -2;
  };

  const set = (id: number, y1Val: number, compVal: number) => {
    let node = size + yRank[id];
    maxY1[node] = y1Val;
    comp[node] = compVal;
    for (node >>= 1; node >= 1; node >>= 1) {
      const left = node << 1;
      const right = left | 1;
      const lm = maxY1[left];
      const rm = maxY1[right];
      maxY1[node] = lm >= rm ? lm : rm;
      comp[node] = mergeComp(comp[left], comp[right]);
    }
  };

  const isActive = (id: number) => maxY1[size + yRank[id]] > -Infinity;

  const upperBoundY0 = (limitY: number): number => {
    let lo = 0;
    let hi = m;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (strict ? y0Sorted[mid] < limitY : y0Sorted[mid] <= limitY) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  };

  const query = (
    boxId: number,
    minY1: number,
    maxY0: number,
    shouldStop: () => boolean,
    tryLink: (a: number) => boolean,
  ) => {
    const limit = upperBoundY0(maxY0);
    if (limit < 0 || (strict ? maxY1[1] <= minY1 : maxY1[1] < minY1)) return;
    let queryRoot = find(boxId);
    const visit = (node: number, lo: number, hi: number) => {
      lastClusterChecks++;
      if (lo > limit || (strict ? maxY1[node] <= minY1 : maxY1[node] < minY1)) return;
      const c = comp[node];
      if (c >= 0) {
        const fc = find(c);
        if (fc === queryRoot) return;
        comp[node] = fc;
      }
      if (lo === hi) {
        const a = yOrder[lo];
        if (tryLink(a)) {
          queryRoot = find(boxId);
          comp[node] = queryRoot;
        }
        return;
      }
      const mid = (lo + hi) >> 1;
      const left = node << 1;
      visit(left, lo, mid);
      if (shouldStop()) return;
      if (mid < limit) visit(left | 1, mid + 1, hi);
      comp[node] = mergeComp(comp[left], comp[left | 1]);
    };
    visit(1, 0, size - 1);
  };

  return { set, isActive, query };
}

// 手書きと画像をつないだかたまり（ID の並び、items の順）。手書きどうしは gap まで近ければ、手書きと画像は重なっていれば
// つなぐ（画像どうしはつながない。同じ画像に重なる手書きは、離れていても画像を通して 1 つになる）。
function clusterItems(items: readonly { id: string; box: Box; image: boolean }[], gap: number): string[][] {
  const n = items.length;
  if (n === 0) return [];
  const strokes: number[] = [];
  const images: number[] = [];
  for (let i = 0; i < n; i++) {
    if (items[i].image) images.push(i);
    else strokes.push(i);
  }
  if (!strokes.length) return items.map((item) => [item.id]);

  // 1. 手書きどうしだけを集める（boxesOverlap は厳密不等号なので strict = true で境界の偽一致を省く）。
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  let components = n;
  const join = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    parent[ra] = rb;
    components--;
  };

  const strokeGroups = clusterBoxesCore(
    strokes,
    (idx) => items[idx].box,
    gap,
    (a, b) => boxesOverlap(items[a].box, items[b].box, gap),
    true,
  );
  for (const group of strokeGroups) {
    const first = strokes[group[0]];
    for (let k = 1; k < group.length; k++) join(first, strokes[group[k]]);
  }

  // 2. 画像と重なる手書きをつなぐ（画像どうしは比べない。intersects の正確な上端 x + width - 1 / y + height - 1 で走査する）。
  if (images.length) {
    const x0 = new Float64Array(n);
    const x1 = new Float64Array(n);
    const y0 = new Float64Array(n);
    const y1 = new Float64Array(n);
    const classify = (ids: readonly number[]) => {
      const reg: number[] = [];
      const odd: number[] = [];
      for (const id of ids) {
        const box = items[id].box;
        const bx0 = box.x;
        const bx1 = box.x + box.width - 1;
        const by0 = box.y;
        const by1 = box.y + box.height - 1;
        if (box.width < 0 || box.height < 0 || !Number.isFinite(bx0) || !Number.isFinite(bx1) || !Number.isFinite(by0) || !Number.isFinite(by1)) {
          odd.push(id);
          continue;
        }
        x0[id] = bx0;
        x1[id] = bx1;
        y0[id] = by0;
        y1[id] = by1;
        reg.push(id);
      }
      return { reg, odd };
    };
    const strokePart = classify(strokes);
    const imagePart = classify(images);
    const sharedYRank = new Int32Array(n);

    // すでにすべての (a ∈ aX1Desc, b ∈ bSlice) が x0[a] < x1[b] を満たす組について、x1[a] > x0[b] かつ Y 重なりの対だけをつなぐ。
    const linkRightX = (aX1Desc: Int32Array, aY: Int32Array, bSlice: Int32Array) => {
      if (!aX1Desc.length || !bSlice.length || components <= 1) return;
      const bOrder = Int32Array.from(bSlice).sort((a, b) => (x0[a] > x0[b] ? -1 : x0[a] < x0[b] ? 1 : a - b));
      lastClusterSteps += bOrder.length;
      if (x1[aX1Desc[0]] <= x0[bOrder[bOrder.length - 1]]) return;
      const tree = createActiveYTree(aY, y0, n, true, find, sharedYRank);
      lastClusterSteps += aY.length;
      let ins = 0;
      for (let qi = 0; qi < bOrder.length && components > 1; qi++) {
        const b = bOrder[qi];
        const bx0 = x0[b];
        while (ins < aX1Desc.length && x1[aX1Desc[ins]] > bx0) {
          const a = aX1Desc[ins++];
          lastClusterSteps++;
          tree.set(a, y1[a], find(a));
        }
        tree.query(b, y0[b], y1[b], () => components === 1, (a) => {
          if (!intersects(items[b].box, items[a].box)) return false;
          join(b, a);
          return true;
        });
      }
    };

    // 幅 1px 以下で x1[b] <= x0[b] となるクエリ箱は、x1[b] の中央値で分割統治し、x0[a] < x1[b] かつ x1[a] > x0[b] を偽一致なしで引く。
    const solveSubX = (aX1Desc: Int32Array, aY: Int32Array, bSorted: Int32Array) => {
      if (!aX1Desc.length || !bSorted.length || components <= 1) return;
      lastClusterSteps += aX1Desc.length + bSorted.length;
      const pivot = x1[bSorted[bSorted.length >> 1]];
      let ltEnd = 0;
      while (ltEnd < bSorted.length && x1[bSorted[ltEnd]] < pivot) ltEnd++;
      let gtStart = ltEnd;
      while (gtStart < bSorted.length && x1[bSorted[gtStart]] === pivot) gtStart++;

      let lowCount = 0;
      for (let i = 0; i < aX1Desc.length; i++) if (x0[aX1Desc[i]] < pivot) lowCount++;
      const highCount = aX1Desc.length - lowCount;
      const aLowX1Desc = new Int32Array(lowCount);
      const aHighX1Desc = new Int32Array(highCount);
      const aLowY = new Int32Array(lowCount);
      const aHighY = new Int32Array(highCount);
      let li = 0;
      let hi = 0;
      for (let i = 0; i < aX1Desc.length; i++) {
        const a = aX1Desc[i];
        if (x0[a] < pivot) aLowX1Desc[li++] = a;
        else aHighX1Desc[hi++] = a;
      }
      li = 0;
      hi = 0;
      for (let i = 0; i < aY.length; i++) {
        const a = aY[i];
        if (x0[a] < pivot) aLowY[li++] = a;
        else aHighY[hi++] = a;
      }

      if (lowCount > 0 && ltEnd < bSorted.length) linkRightX(aLowX1Desc, aLowY, bSorted.subarray(ltEnd));
      if (lowCount > 0 && ltEnd > 0) solveSubX(aLowX1Desc, aLowY, bSorted.subarray(0, ltEnd));
      if (highCount > 0 && gtStart < bSorted.length) solveSubX(aHighX1Desc, aHighY, bSorted.subarray(gtStart));
    };

    const linkBipartite = (regTree: readonly number[], regQuery: readonly number[], allowEqualX0: boolean) => {
      if (!regTree.length || !regQuery.length || components <= 1) return;
      // x1 <= x0 の箱どうしは交わらず、片方だけ x1 <= x0 の組はもう一方のパス（広い側が木、狭い側がクエリ）で必ず拾う。
      const treeNormal = regTree.filter((id) => x0[id] < x1[id]);
      const m = treeNormal.length;
      if (!m) return;
      const qNormal: number[] = [];
      const qSubX: number[] = [];
      for (const id of regQuery) {
        if (x0[id] < x1[id]) qNormal.push(id);
        else qSubX.push(id);
      }
      const tY = Int32Array.from(treeNormal).sort((a, b) => (y0[a] < y0[b] ? -1 : y0[a] > y0[b] ? 1 : a - b));
      if (qNormal.length) {
        const tStart = Int32Array.from(treeNormal).sort((a, b) => (x0[a] < x0[b] ? -1 : x0[a] > x0[b] ? 1 : a - b));
        const tEnd = Int32Array.from(treeNormal).sort((a, b) => (x1[a] < x1[b] ? -1 : x1[a] > x1[b] ? 1 : a - b));
        const qOrder = Int32Array.from(qNormal).sort((a, b) => (x0[a] < x0[b] ? -1 : x0[a] > x0[b] ? 1 : a - b));
        const tree = createActiveYTree(tY, y0, n, true, find, sharedYRank);
        let ins = 0;
        let ev = 0;
        for (let qi = 0; qi < qOrder.length && components > 1; qi++) {
          const b = qOrder[qi];
          const bx0 = x0[b];
          while (ins < m && (allowEqualX0 ? x0[tStart[ins]] <= bx0 : x0[tStart[ins]] < bx0)) {
            const a = tStart[ins++];
            if (x1[a] > bx0) tree.set(a, y1[a], find(a));
          }
          while (ev < m && x1[tEnd[ev]] <= bx0) {
            const a = tEnd[ev++];
            if (tree.isActive(a)) tree.set(a, -Infinity, -1);
          }
          tree.query(b, y0[b], y1[b], () => components === 1, (a) => {
            if (!intersects(items[b].box, items[a].box)) return false;
            join(b, a);
            return true;
          });
        }
      }
      if (qSubX.length && components > 1) {
        const aX1Desc = Int32Array.from(treeNormal).sort((a, b) => (x1[a] > x1[b] ? -1 : x1[a] < x1[b] ? 1 : a - b));
        const bSorted = Int32Array.from(qSubX).sort((a, b) => (x1[a] < x1[b] ? -1 : x1[a] > x1[b] ? 1 : a - b));
        solveSubX(aX1Desc, tY, bSorted);
      }
    };

    linkBipartite(strokePart.reg, imagePart.reg, true);
    linkBipartite(imagePart.reg, strokePart.reg, false);
    for (const a of strokePart.odd) {
      for (const b of images) {
        if (components === 1) break;
        if (find(a) !== find(b)) {
          lastClusterChecks++;
          if (intersects(items[a].box, items[b].box)) join(a, b);
        }
      }
    }
    for (const b of imagePart.odd) {
      for (const a of strokes) {
        if (components === 1) break;
        if (find(a) !== find(b)) {
          lastClusterChecks++;
          if (intersects(items[a].box, items[b].box)) join(a, b);
        }
      }
    }
  }

  const groups = new Map<number, string[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = groups.get(root);
    if (list) list.push(items[i].id);
    else groups.set(root, [items[i].id]);
  }
  return [...groups.values()];
}

// テスト専用の仕事量カウンタ（直前の clusterBoxes で辿った節と組の数。公開 API ではない）。
let lastClusterChecks = 0;
export function __clusterChecksForTest(): number {
  return lastClusterChecks;
}
// 同じくテスト専用：幅 1px 以下の箱の分割統治（solveSubX / linkRightX）で分けた・並べた・木に入れた箱の延べ数。
let lastClusterSteps = 0;
export function __clusterStepsForTest(): number {
  return lastClusterSteps;
}

// linked でつながるものをまとめたかたまり（items の添字。かたまりは最初の要素の順、中も items の順。全部の組を比べたのと同じ）。
// linked は対称で、つながるなら縦横どちらでも「一方の始まり ≤ もう一方の終わり（x + width）+ reach」であること。
// 通常の箱は X の始端順に並べて走査し、有効な箱（終端 + reach がまだ過ぎていない箱）を Y の始端順の静的な二分木
// （部分木の最大 Y 終端と、全員が同じかたまりならその代表 ID）で持つ。メモリは常に O(N) で、座標の大きさに依存する
// ループは持たない。Y が重なり、まだ別のかたまりの相手だけに linked を呼ぶ。幅や高さが負の箱、NaN・無限大を含む箱、
// reach が有限でない場合は、最後にほかのすべてと比べる（全部が 1 つにまとまったらやめる）。
// 結果は常に全組比較と一致する。非負の reach では仕事量が近傍の組の数に応じて増え、白板の要素数上限（MAX_WHITEBOARD_ELEMENTS）で抑えられる。
// 負の reach は探索用の余白を 0 として扱う（結果は全組比較と一致するが、仕事量の上界は適用されない）。
export function clusterBoxes<T>(items: readonly T[], boxOf: (item: T) => Box, reach: number, linked: (a: T, b: T) => boolean): number[][] {
  return clusterBoxesCore(items, boxOf, reach, linked, false);
}

function clusterBoxesCore<T>(
  items: readonly T[],
  boxOf: (item: T) => Box,
  reach: number,
  linked: (a: T, b: T) => boolean,
  strict: boolean,
): number[][] {
  lastClusterChecks = 0;
  lastClusterSteps = 0;
  const n = items.length;
  if (n === 0) return [];
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  let components = n;
  const join = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    parent[ra] = rb;
    components--;
  };

  const finiteReach = Number.isFinite(reach);
  const pad = finiteReach && reach > 0 ? reach : 0;
  const x0 = new Float64Array(n);
  const x1p = new Float64Array(n);
  const y0 = new Float64Array(n);
  const y1p = new Float64Array(n);
  const regular: number[] = [];
  const odd: number[] = [];

  for (let i = 0; i < n; i++) {
    const box = boxOf(items[i]);
    const bx0 = box.x;
    const bx1p = box.x + box.width + pad;
    const by0 = box.y;
    const by1p = box.y + box.height + pad;
    if (
      !finiteReach
      || box.width < 0
      || box.height < 0
      || !Number.isFinite(bx0)
      || !Number.isFinite(bx1p)
      || !Number.isFinite(by0)
      || !Number.isFinite(by1p)
    ) {
      odd.push(i);
      continue;
    }
    x0[i] = bx0;
    x1p[i] = bx1p;
    y0[i] = by0;
    y1p[i] = by1p;
    regular.push(i);
  }

  const m = regular.length;
  if (m > 1) {
    const xStart = Int32Array.from(regular).sort((a, b) => (x0[a] < x0[b] ? -1 : x0[a] > x0[b] ? 1 : a - b));
    const xEnd = Int32Array.from(regular).sort((a, b) => (x1p[a] < x1p[b] ? -1 : x1p[a] > x1p[b] ? 1 : a - b));
    const yOrder = Int32Array.from(regular).sort((a, b) => (y0[a] < y0[b] ? -1 : y0[a] > y0[b] ? 1 : a - b));
    const tree = createActiveYTree(yOrder, y0, n, strict, find);

    let evictPtr = 0;
    for (let s = 0; s < m && components > 1; s++) {
      const b = xStart[s];
      const bx0 = x0[b];
      while (evictPtr < m && (strict ? x1p[xEnd[evictPtr]] <= bx0 : x1p[xEnd[evictPtr]] < bx0)) {
        const a = xEnd[evictPtr++];
        if (tree.isActive(a)) tree.set(a, -Infinity, -1);
      }
      tree.query(b, y0[b], y1p[b], () => components === 1, (a) => {
        if (!linked(items[b], items[a])) return false;
        join(b, a);
        return true;
      });
      if (!strict || x1p[b] > bx0) tree.set(b, y1p[b], find(b));
    }
  }

  // 変な箱どうしの組は 1 回だけ比べる（linked は対称。添字の小さいほうの番で比べ済み）。
  const isOdd = new Uint8Array(n);
  for (const i of odd) isOdd[i] = 1;
  for (const i of odd) {
    if (components === 1) break;
    for (let j = 0; j < n && components > 1; j++) {
      if (j !== i && !(isOdd[j] && j < i) && find(i) !== find(j)) {
        lastClusterChecks++;
        if (linked(items[i], items[j])) join(i, j);
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = groups.get(root);
    if (list) list.push(i);
    else groups.set(root, [i]);
  }
  return [...groups.values()];
}

// ---- 名前 ----

export function getElementLabel(elements: readonly WhiteboardElement[], el: WhiteboardElement): string {
  if (el.type === "frame") return typeof el.name === "string" && el.name.trim() ? el.name.trim() : "Frame";
  if (el.type === "text") {
    const raw = typeof el.originalText === "string" ? el.originalText : typeof el.text === "string" ? el.text : "";
    return raw.trim();
  }
  const bound = elements.find((item) => item.isDeleted !== true && item.type === "text" && item.containerId === el.id);
  if (bound) {
    const raw = typeof bound.originalText === "string" ? bound.originalText : typeof bound.text === "string" ? bound.text : "";
    if (raw.trim()) return raw.trim();
  }
  if (typeof el.originalText === "string" && el.originalText.trim()) return el.originalText.trim();
  if (typeof el.text === "string" && el.text.trim()) return el.text.trim();
  return "";
}

// モデルへのエラー・注意の文で要素や枠を指すときの形。白板の文字（図形・節の文字、枠の名前）は指示に見せかけられるので
// 文に入れず、ID を JSON の文字列で入れる（ID に引用符や改行があっても、文の形を崩さない）。JSON.stringify がそのまま
// 残す行区切り（U+2028・U+2029）と C1 制御文字（NEL など）も \uXXXX にする（read_note の canvas-adapter.ts の quoted と同じ）。
export const quoteId = (id: string) =>
  JSON.stringify(id).replace(/[\u007f-\u009f\u2028\u2029]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

// 提案カードに出す短い名前（絵文字の途中では切らない：半分の絵文字は保存の JSON・モデルへの JSON を壊す）。
export function shortLabel(text: string, fallback: string): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (!oneLine) return fallback;
  return clipWithEllipsis(oneLine, 48);
}

// ---- 矢印 ----

// Intersect a world-space horizontal/vertical ray with the actual outline.
// A rotated rectangle's bounding box can be much wider than its centerline.
// Excalidraw expects a local (unrotated) fixedPoint for the same attachment.
function anchor(target: Box | WhiteboardElement, vx: number, vy: number) {
  const element = "type" in target ? target : null;
  const box = element ? elementBounds(element) : target as Box;
  const cx = box.x + box.width / 2, cy = box.y + box.height / 2;
  const angle = num(element?.angle);
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const x = vx * cos + vy * sin;
  const y = vy * cos - vx * sin;
  const a = 2 * x / (box.width || 1), b = 2 * y / (box.height || 1);
  const radius = !box.width || !box.height ? 0 : 1 / (
    element?.type === "ellipse" ? Math.hypot(a, b)
      : element?.type === "diamond" ? Math.abs(a) + Math.abs(b)
        : Math.max(Math.abs(a), Math.abs(b))
  );
  const fixed = (delta: number) => Math.abs(delta) < 0.00001 ? 0.5001 : Math.max(0, Math.min(1, (1 + delta) / 2));
  return {
    x: cx + vx * (radius + EDGE_GAP), y: cy + vy * (radius + EDGE_GAP),
    fixedPoint: [fixed(a * radius), fixed(b * radius)] as Point,
  };
}

type ArrowEnd = Box | WhiteboardElement | Point;
function endBox(end: ArrowEnd): Box {
  if (Array.isArray(end)) return { x: end[0], y: end[1], width: 0, height: 0 };
  return "type" in end ? elementBounds(end) : end;
}

export function computeArrowGeometry(from: ArrowEnd, to: ArrowEnd) {
  const a = endBox(from), b = endBox(to);
  const dx = b.x + b.width / 2 - a.x - a.width / 2;
  const dy = b.y + b.height / 2 - a.y - a.height / 2;
  const horizontal = Math.abs(dx) >= Math.abs(dy);
  const vx = horizontal ? (dx >= 0 ? 1 : -1) : 0;
  const vy = horizontal ? 0 : (dy >= 0 ? 1 : -1);
  // The edge gap is for bound shapes only. A free endpoint is already a
  // point in the scene and must not move as the opposite end rotates.
  const start = Array.isArray(from) ? { x: from[0], y: from[1], fixedPoint: null } : anchor(from, vx, vy);
  const end = Array.isArray(to) ? { x: to[0], y: to[1], fixedPoint: null } : anchor(to, -vx, -vy);
  const relDx = end.x - start.x, relDy = end.y - start.y;
  return {
    x: start.x, y: start.y, width: Math.abs(relDx), height: Math.abs(relDy), horizontal,
    points: [[0, 0], [relDx, relDy]] as Point[],
    startFixedPoint: start.fixedPoint, endFixedPoint: end.fixedPoint,
  };
}

export function addBoundRef(el: WhiteboardElement, ref: { id: string; type: string }) {
  const existing = Array.isArray(el.boundElements) ? (el.boundElements as { id: string; type: string }[]) : [];
  if (existing.some((item) => item && item.id === ref.id)) return;
  el.boundElements = [...existing, ref];
}

// まっすぐな矢印を、2 つの図形の向かい合う辺どうしで結ぶ。
export function bindArrowEndpoints(arrow: WhiteboardElement, from: WhiteboardElement, to: WhiteboardElement) {
  const geom = computeArrowGeometry(from, to);
  arrow.x = geom.x;
  arrow.y = geom.y;
  arrow.width = geom.width;
  arrow.height = geom.height;
  arrow.points = geom.points;
  arrow.startBinding = { ...(arrow.startBinding as Record<string, unknown> | null ?? {}), elementId: from.id, fixedPoint: geom.startFixedPoint, mode: "orbit" };
  arrow.endBinding = { ...(arrow.endBinding as Record<string, unknown> | null ?? {}), elementId: to.id, fixedPoint: geom.endFixedPoint, mode: "orbit" };
  if (isArrowBindableElement(from)) addBoundRef(from, { id: arrow.id, type: "arrow" });
  if (isArrowBindableElement(to)) addBoundRef(to, { id: arrow.id, type: "arrow" });
}

// 図形の箱が before から after に変わったとき、その図形に付いた点を同じ側・同じ割合の位置へ移す（辺の外の点は辺からの距離を保つ）。
function mapPoint(point: Point, before: Box, after: Box): Point {
  const axis = (value: number, start: number, size: number, nextStart: number, nextSize: number) => {
    if (value <= start) return nextStart - (start - value);
    if (value >= start + size) return nextStart + nextSize + (value - start - size);
    return size > 0 ? nextStart + ((value - start) / size) * nextSize : nextStart + (value - start);
  };
  return [axis(point[0], before.x, before.width, after.x, after.width), axis(point[1], before.y, before.height, after.y, after.height)];
}

const samePoint = (a: Point, b: Point) => Math.abs(a[0] - b[0]) < 0.5 && Math.abs(a[1] - b[1]) < 0.5;
const isZero = (p: Point) => Math.abs(p[0]) < 0.5 && Math.abs(p[1]) < 0.5;

// 直角の折れ線の、動いた端の隣の点を、元の線分の向き（水平・垂直）に合わせ直す。
// 2 点だけの直角の矢印が斜めになったら、元の向きのまま真ん中で 2 回曲げる（Excalidraw の elbow 矢印は斜めの線分を持てない）。
function squareElbow(next: Point[], original: readonly Point[]) {
  const n = next.length;
  const horizontal = (a: Point, b: Point) => Math.abs(b[1] - a[1]) <= Math.abs(b[0] - a[0]);
  if (n === 2) {
    const [a, b] = next;
    if (Math.abs(a[0] - b[0]) < 0.5 || Math.abs(a[1] - b[1]) < 0.5) return;
    if (horizontal(original[0], original[1])) {
      const mid = (a[0] + b[0]) / 2;
      next.splice(1, 0, [mid, a[1]], [mid, b[1]]);
    } else {
      const mid = (a[1] + b[1]) / 2;
      next.splice(1, 0, [a[0], mid], [b[0], mid]);
    }
    return;
  }
  if (n < 3) return;
  if (horizontal(original[0], original[1])) next[1] = [next[1][0], next[0][1]];
  else next[1] = [next[0][0], next[1][1]];
  if (horizontal(original[n - 2], original[n - 1])) next[n - 2] = [next[n - 2][0], next[n - 1][1]];
  else next[n - 2] = [next[n - 1][0], next[n - 2][1]];
}

// 矢印の元の形と、そのときの両端の図形の箱（この呼び出しの前、作った矢印なら作ったとき）。付いた文字は元の位置と大きさ。
type ArrowOrigin = { points: Point[]; labels: { id: string; x: number; y: number; width: number; height: number }[]; ends: Map<string, Box> };

function absolutePoints(arrow: WhiteboardElement): Point[] {
  const x = num(arrow.x);
  const y = num(arrow.y);
  return Array.isArray(arrow.points)
    ? (arrow.points as unknown[]).filter((p): p is Point => Array.isArray(p) && typeof p[0] === "number" && typeof p[1] === "number").map((p) => [x + p[0], y + p[1]])
    : [];
}

// Convert a rotated free arrow to world coordinates before replacing one
// endpoint. The new path has angle 0, so its untouched endpoint must not jump.
export function worldArrowPoints(arrow: WhiteboardElement): Point[] {
  const points = absolutePoints(arrow);
  const angle = num(arrow.angle);
  if (!angle || !points.length) return points;
  const [cx, cy] = pointsCenter(points);
  // Angles are stored to five decimal places in radians. Recover exact
  // quarter turns before elbow routing to avoid zero-length middle segments.
  const axis = (value: number) => Math.abs(value) < 0.00000501 ? 0 : value;
  const cos = axis(Math.cos(angle)), sin = axis(Math.sin(angle));
  return points.map(([x, y]) => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos]);
}

function writePoints(arrow: WhiteboardElement, points: readonly Point[]) {
  const [x0, y0] = points[0];
  const rel = points.map((p) => [p[0] - x0, p[1] - y0] as Point);
  arrow.x = x0;
  arrow.y = y0;
  arrow.points = rel;
  const xs = rel.map((p) => p[0]);
  const ys = rel.map((p) => p[1]);
  arrow.width = Math.max(...xs) - Math.min(...xs);
  arrow.height = Math.max(...ys) - Math.min(...ys);
}

function pointsCenter(points: readonly Point[]): Point {
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
}

// ---- 1 回の編集の配置の記録と後始末 ----

type PushOptions = { locked: "throw" | "skip"; reason?: string };

export class LayoutSession {
  // 要素ごとの、この呼び出しで最初に動かす・大きさを変える前の箱。
  private readonly before = new Map<string, Box>();
  // 矢印の元の形（この呼び出しの前、または作ったとき）と、付いた文字の元の位置。
  private readonly origins = new Map<string, ArrowOrigin>();
  // translate で動かした要素ごとの、動かした量の合計（矢印は形を保って平行移動した分）。
  private readonly shifted = new Map<string, { dx: number; dy: number }>();
  // この呼び出しで作った要素。
  readonly fresh = new Set<string>();
  // 置き直す思考マップの木（根の ID）。
  readonly relayoutRoots = new Set<string>();
  // 要素ごとの、この呼び出しの前の frameId（枠の外の矢印を枠へ入れてよいかを決める）。
  private readonly initialFrames = new Map<string, string | null>();
  // finish の中か。finish の中で矢印と矢印の所属をそろえたあと何も動かしていなければ settled（枠ごとにそろえ直さない）。
  private finishing = false;
  private settled = false;

  constructor(private readonly elements: () => WhiteboardElement[]) {
    for (const el of elements()) if (el.isDeleted !== true) this.initialFrames.set(el.id, frameIdOf(el));
  }

  private liveMap() {
    const map = new Map<string, WhiteboardElement>();
    for (const el of this.elements()) if (el.isDeleted !== true) map.set(el.id, el);
    return map;
  }

  // ID から要素を引く表（消したものも入る）。配列が入れ替わるか要素が増えたときだけ作り直す（押し出しのたびに全体をなめない）。
  // 文字は付いた先の ID ごとにも引けるようにする（文字の付け先は作るときに決まり、あとで変えない）。
  private lookup: { list: WhiteboardElement[]; length: number; map: Map<string, WhiteboardElement>; texts: Map<string, WhiteboardElement[]> } | null = null;
  private index() {
    const list = this.elements();
    if (!this.lookup || this.lookup.list !== list || this.lookup.length !== list.length) {
      const texts = new Map<string, WhiteboardElement[]>();
      // 同じ ID が重なっていれば、消していない最初のもの（elements.find と同じ）。
      const map = new Map<string, WhiteboardElement>();
      for (const el of list) {
        const seen = map.get(el.id);
        if (!seen || (seen.isDeleted === true && el.isDeleted !== true)) map.set(el.id, el);
      }
      for (const el of list) {
        if (el.type !== "text" || typeof el.containerId !== "string" || !el.containerId) continue;
        const bucket = texts.get(el.containerId);
        if (bucket) bucket.push(el);
        else texts.set(el.containerId, [el]);
      }
      this.lookup = { list, length: list.length, map, texts };
    }
    return this.lookup;
  }
  private byId() {
    return this.index().map;
  }

  // ID の今ある（消していない）要素。
  live(id: string): WhiteboardElement | undefined {
    const el = this.byId().get(id);
    return el && el.isDeleted !== true ? el : undefined;
  }

  // 要素に付いた今ある文字（配列の順）。
  boundTexts(containerId: string): WhiteboardElement[] {
    return (this.index().texts.get(containerId) ?? []).filter((el) => el.isDeleted !== true && el.containerId === containerId);
  }

  // ID の並びの今ある要素を囲む箱（白板全体をなめずに索引から引く）。
  boxOf(ids: Iterable<string>): Box | null {
    const boxes: Box[] = [];
    for (const id of new Set(ids)) {
      const el = this.live(id);
      if (el) boxes.push(layoutBounds(el));
    }
    return unionBoxes(boxes);
  }

  private readonly originalAngles = new Map<string, number>();
  noteBefore(el: WhiteboardElement) {
    if (!this.before.has(el.id)) {
      this.before.set(el.id, layoutBounds(el));
      this.originalAngles.set(el.id, num(el.angle));
    }
  }

  // この呼び出しで動かす・大きさを変える前の箱（触っていなければ今の箱）。
  originalBox(el: WhiteboardElement): Box {
    return this.before.get(el.id) ?? layoutBounds(el);
  }

  // 元の箱を、translate でまとめて動かした分だけずらした箱（形を変えずに動かしただけなら今の箱と同じ）。
  translatedBox(el: WhiteboardElement): Box {
    const box = this.originalBox(el);
    const shift = this.shifted.get(el.id);
    return shift ? { ...box, x: box.x + shift.dx, y: box.y + shift.dy } : box;
  }

  added(el: WhiteboardElement) {
    this.fresh.add(el.id);
    if (el.type === "arrow") this.captureArrow(el);
  }

  touched(): Set<string> {
    return new Set([...this.before.keys(), ...this.fresh]);
  }

  private rotated(el: WhiteboardElement) {
    return this.originalAngles.has(el.id) && this.originalAngles.get(el.id) !== num(el.angle);
  }

  private changed(el: WhiteboardElement) {
    const before = this.before.get(el.id);
    if (!before) return false;
    const now = layoutBounds(el);
    return this.rotated(el) || Math.abs(now.x - before.x) > 0.01 || Math.abs(now.y - before.y) > 0.01
      || Math.abs(now.width - before.width) > 0.01 || Math.abs(now.height - before.height) > 0.01;
  }

  // Redrawing an arrow replaces the path and bindings that later moves follow.
  resetArrow(arrow: WhiteboardElement) {
    this.origins.delete(arrow.id);
    this.shifted.delete(arrow.id);
    this.captureArrow(arrow, true);
  }

  private captureArrow(arrow: WhiteboardElement, reset = false): ArrowOrigin {
    const existing = this.origins.get(arrow.id);
    if (existing) return existing;
    const labels = this.boundTexts(arrow.id)
      .map((t) => ({ id: t.id, x: num(t.x), y: num(t.y), width: num(t.width), height: num(t.height) }));
    const ends = new Map<string, Box>();
    for (const id of [bindingId(arrow.startBinding), bindingId(arrow.endBinding)]) {
      const el = id ? this.live(id) : undefined;
      if (el) ends.set(el.id, reset || this.fresh.has(arrow.id) ? layoutBounds(el) : this.originalBox(el));
    }
    const origin = { points: absolutePoints(arrow), labels, ends };
    this.origins.set(arrow.id, origin);
    return origin;
  }

  // 要素をまとめて同じだけ動かす（形は変えない）。
  translate(ids: Iterable<string>, dx: number, dy: number) {
    if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) return;
    this.settled = false;
    const map = this.byId();
    const list = [...new Set(ids)].map((id) => map.get(id)).filter((el): el is WhiteboardElement => !!el && el.isDeleted !== true);
    for (const el of list) if (el.type === "arrow") this.captureArrow(el);
    for (const el of list) {
      this.noteBefore(el);
      el.x = num(el.x) + dx;
      el.y = num(el.y) + dy;
      const prev = this.shifted.get(el.id) ?? { dx: 0, dy: 0 };
      this.shifted.set(el.id, { dx: prev.dx + dx, dy: prev.dy + dy });
      const mm = mindmapDataOf(el.customData);
      if (mm) this.relayoutRoots.add(mm.tree);
    }
  }

  resize(el: WhiteboardElement, box: Box) {
    this.settled = false;
    this.noteBefore(el);
    el.x = box.x;
    el.y = box.y;
    el.width = box.width;
    el.height = box.height;
  }

  // 動いた・大きさの変わった図形に付いた矢印を合わせ直す。元の形から毎回計算するので、何度呼んでも同じ結果になる。
  // 鍵の掛かった矢印（か文字に鍵の掛かった矢印）の形や文字の位置が変わるなら、エラーにする（編集ごと断る）。
  syncArrows() {
    const all = this.elements();
    const map = this.liveMap();
    const arrowLabels = new Map<string, WhiteboardElement[]>();
    for (const el of map.values()) {
      if (el.type !== "text" || typeof el.containerId !== "string") continue;
      const list = arrowLabels.get(el.containerId);
      if (list) list.push(el);
      else arrowLabels.set(el.containerId, [el]);
    }
    for (const arrow of all) {
      if (arrow.isDeleted === true || arrow.type !== "arrow") continue;
      if (mindmapDataOf(arrow.customData)?.role === "edge") continue;
      const startId = bindingId(arrow.startBinding);
      const endId = bindingId(arrow.endBinding);
      const start = startId ? map.get(startId) : undefined;
      const end = endId ? map.get(endId) : undefined;
      const shift = this.shifted.get(arrow.id);
      // 一度合わせ直した矢印は、両端が元の位置へ戻っていても元の形から計算し直す（途中の形のまま残さない）。
      if (!shift && !this.origins.has(arrow.id) && !(start && this.changed(start)) && !(end && this.changed(end))) continue;
      const origin = this.captureArrow(arrow);
      const points = origin.points;
      if (points.length < 2) continue;
      const sh: Point = [shift?.dx ?? 0, shift?.dy ?? 0];
      const first = points[0];
      const last = points[points.length - 1];
      const target = (point: Point, el: WhiteboardElement | undefined): Point => {
        if (!el) return [point[0] + sh[0], point[1] + sh[1]];
        const before = origin.ends.get(el.id);
        return before ? mapPoint(point, before, layoutBounds(el)) : point;
      };
      let startAt = target(first, start);
      let endAt = target(last, end);
      const single = start && !end ? start : end && !start ? end : undefined;
      const bindingKey = start ? "startBinding" : "endBinding";
      const binding = arrow[bindingKey] as { mode?: string; fixedPoint?: Point } | null;
      let fixedPoint: Point | null = null;
      if (single && (this.rotated(single) || (num(single.angle) && this.changed(single)))) {
        if (binding?.mode === "inside" && Array.isArray(binding.fixedPoint)) {
          const box = elementBounds(single);
          const x = (num(binding.fixedPoint[0], 0.5) - 0.5) * box.width;
          const y = (num(binding.fixedPoint[1], 0.5) - 0.5) * box.height;
          const cos = Math.cos(num(single.angle)), sin = Math.sin(num(single.angle));
          const point: Point = [box.x + box.width / 2 + x * cos - y * sin, box.y + box.height / 2 + x * sin + y * cos];
          if (start) startAt = point;
          else endAt = point;
        } else {
          const geom = computeArrowGeometry(start ?? startAt, end ?? endAt);
          if (start) startAt = [geom.x, geom.y];
          else endAt = [geom.x + geom.points[1][0], geom.y + geom.points[1][1]];
          fixedPoint = start ? geom.startFixedPoint : geom.endFixedPoint;
        }
      }
      const ds: Point = [startAt[0] - first[0] - sh[0], startAt[1] - first[1] - sh[1]];
      const de: Point = [endAt[0] - last[0] - sh[0], endAt[1] - last[1] - sh[1]];
      const straight = points.length === 2 && arrow.elbowed !== true;

      let next: Point[];
      const rebind = !!start && !!end && straight && (this.fresh.has(arrow.id) || this.rotated(start) || this.rotated(end) || !samePoint(ds, de));
      if (rebind) {
        // 作ったばかりの直線矢印と、直線矢印の片側だけが動いたとき：向かい合う辺どうしで結び直す（書くのは鍵を確かめてから）。
        const geom = computeArrowGeometry(start!, end!);
        next = geom.points.map((p) => [geom.x + p[0], geom.y + p[1]] as Point);
      } else if (!single && samePoint(ds, de)) {
        next = points.map((p) => [p[0] + sh[0] + ds[0], p[1] + sh[1] + ds[1]] as Point);
      } else {
        const n = points.length;
        const both = !isZero(ds) && !isZero(de) && arrow.elbowed !== true;
        next = points.map((p, i) => {
          if (i === 0) return startAt;
          if (i === n - 1) return endAt;
          const t = i / (n - 1);
          return both
            ? [p[0] + sh[0] + ds[0] * (1 - t) + de[0] * t, p[1] + sh[1] + ds[1] * (1 - t) + de[1] * t] as Point
            : [p[0] + sh[0], p[1] + sh[1]] as Point;
        });
        if (arrow.elbowed === true) squareElbow(next, points);
      }
      const [ox, oy] = pointsCenter(points);
      const [nx, ny] = pointsCenter(next);
      // 今付いている文字を合わせる。元からあって大きさの変わらない文字は元の位置から同じだけずらし、この呼び出しで
      // 付けた・大きさの変わった文字は矢印の中央に置き直す（fitContainerLabel と同じ。古い位置や大きさに戻さない）。
      const labels = (arrowLabels.get(arrow.id) ?? []).map((el) => {
        const label = origin.labels.find((item) => item.id === el.id);
        const width = num(el.width);
        const height = num(el.height);
        return label && Math.abs(label.width - width) < 0.5 && Math.abs(label.height - height) < 0.5
          ? { el, x: label.x + (nx - ox), y: label.y + (ny - oy) }
          : { el, x: Math.round(nx - width / 2), y: Math.round(ny - height / 2) };
      });
      const lockedLabel = labels.find(({ el }) => el.locked === true)?.el;
      if (arrow.locked === true || lockedLabel) {
        const current = absolutePoints(arrow);
        const moved = current.length !== next.length
          || next.some((p, i) => Math.abs(p[0] - current[i][0]) >= 0.01 || Math.abs(p[1] - current[i][1]) >= 0.01)
          || labels.some(({ el, x, y }) => Math.abs(num(el.x) - x) >= 0.01 || Math.abs(num(el.y) - y) >= 0.01);
        if (moved) {
          throw lockedArrowError(arrow.id, [start?.id, end?.id].filter((id): id is string => !!id), arrow.locked === true ? undefined : lockedLabel?.id);
        }
        // 鍵の掛かった矢印・文字には、動いていないときも位置や結び付きを書き込まない。
        continue;
      }
      if (rebind) bindArrowEndpoints(arrow, start!, end!);
      if (fixedPoint) arrow[bindingKey] = { ...binding, fixedPoint, mode: "orbit" };
      writePoints(arrow, next);
      for (const { el, x, y } of labels) {
        el.x = x;
        el.y = y;
      }
    }
  }

  // 大きくなった箱（before → after）が新しく重なる単位を、重なった側へ押し出す。押した単位がさらに重なれば続けて押す。
  // 押し出す相手は scope（枠の ID か null = いちばん上）の単位だけ。前から重なっていた相手は押さない。
  // moves は大きくなった・動いたものの部分ごとの前後の箱（グループなら要素ごと。外接矩形 1 つだと、離れた仲間の間の要素を見落とす）。
  makeRoom(selfKeys: ReadonlySet<string>, moves: readonly { before: Box; after: Box }[], scope: string | null, opts: PushOptions) {
    // 新しく重なる要素が 1 つも無ければ、単位を作らずに終える（ほとんどの名前の変更はここで終わる）。
    const all = this.elements();
    const fresh = (box: Box) => moves.some((move) => boxesOverlap(move.after, box, 4) && !intersects(move.before, box));
    if (!all.some((el) => el.isDeleted !== true && !isBoundText(el) && fresh(layoutBounds(el)))) return;
    const index = buildScopeIndex(all, scope);
    const candidates = index.inScope(scope).filter((unit) => !selfKeys.has(unit.key));
    if (!candidates.length) return;
    // 鍵の掛かった矢印（か文字に鍵の掛かった矢印）の端の要素 → その矢印。その要素を含む単位を押すと矢印が動くので、
    // 鍵の掛かった単位と同じに扱う（押さずに重ねるか、矢印の ID を挙げたエラー）。
    const pinnedBy = new Map<string, string>();
    for (const el of all) {
      if (el.isDeleted === true || el.type !== "arrow" || mindmapDataOf(el.customData)) continue;
      if (el.locked !== true && !this.boundTexts(el.id).some((text) => text.locked === true)) continue;
      for (const end of [bindingId(el.startBinding), bindingId(el.endBinding)]) if (end && !pinnedBy.has(end)) pinnedBy.set(end, el.id);
    }
    // 重なりは単位の外接矩形ではなく、中の要素ごとの箱で見る（離れた仲間のいるグループの外接矩形は、間の要素にかぶる）。
    const byId = new Map(all.map((el) => [el.id, el]));
    const parts = new Map(candidates.map((unit) => [unit.key, unit.ids
      .map((id) => byId.get(id))
      .filter((el): el is WhiteboardElement => !!el && el.isDeleted !== true && !isBoundText(el) && !isConnector(el))
      .map(layoutBounds)]));
    // 押した単位は、押す前の箱を覚えておき、順番が来たら今の箱と比べる（その間にまた押されていても、今の位置で次を押す）。
    const firstParts = new Map<string, Box[]>();
    const queue: (string | null)[] = [null];
    // 単位ごとの押した量と回数。押し返し合って止まらなくならないよう、1 つの単位は同じ向きにだけ、数回まで押す。
    const pushed = new Map<string, { dx: number; dy: number; count: number }>();
    let guard = 0;
    while (queue.length && guard++ < MAX_PUSHES) {
      const key = queue.shift()!;
      const origin = key === null
        ? moves
        : firstParts.get(key)!.map((box, idx) => ({ before: box, after: parts.get(key)![idx] }));
      const reach = unionBoxes(origin.map((part) => part.after))!;
      for (const unit of candidates) {
        if (unit.key === key) continue;
        const boxes = parts.get(unit.key)!;
        if (!boxes.some((box) => boxesOverlap(reach, box, 4))) continue;
        let shift: { dx: number; dy: number } | null = null;
        for (const box of boxes) {
          for (const part of origin) {
            if (!boxesOverlap(part.after, box, 4) || intersects(part.before, box)) continue;
            const next = pushVector(part.before, part.after, box);
            if (next && (!shift || Math.hypot(next.dx, next.dy) > Math.hypot(shift.dx, shift.dy))) shift = next;
          }
        }
        if (!shift) continue;
        // 押した先で、大きくなった側（動かせない）の別の部分にかぶるなら、その向きのままそこも越える。
        // そのせいで大きく動くとき（大きくなった要素をグループの仲間が挟んでいるときなど）は、いちばん少なく動く向きにする。
        const fixed = [
          ...origin.map((part) => part.after),
          ...moves.filter((move) => !boxes.some((part) => intersects(part, move.before))).map((move) => move.after),
        ];
        const first = shift;
        shift = pushPast(boxes, first, fixed);
        if (Math.hypot(shift.dx, shift.dy) > 2 * Math.hypot(first.dx, first.dy) + 1) {
          for (const dir of [{ dx: 0, dy: 1 }, { dx: 1, dy: 0 }, { dx: -1, dy: 0 }, { dx: 0, dy: -1 }]) {
            const other = pushPast(boxes, { dx: dir.dx * 0.01, dy: dir.dy * 0.01 }, fixed);
            if (Math.hypot(other.dx, other.dy) < Math.hypot(shift.dx, shift.dy)) shift = other;
          }
        }
        const prev = pushed.get(unit.key);
        if (prev && (prev.count >= MAX_PUSHES_PER_UNIT || prev.dx * shift.dx < 0 || prev.dy * shift.dy < 0)) continue;
        if (unit.locked) {
          if (opts.locked === "skip") continue;
          // 付いた文字ではなく、read_note に出る要素の ID（枠の単位なら枠、思考マップなら中心の節）。
          const tree = unit.mindmap ? unit.ids.map((id) => mindmapDataOf(byId.get(id)?.customData)?.tree).find(Boolean) : undefined;
          const shown = tree ?? unit.ids.find((id) => { const el = byId.get(id); return !!el && !isBoundText(el); }) ?? unit.ids[0];
          throw new WhiteboardEditError(`${opts.reason ?? "This edit needs more room"}, which would move ${unit.frame ? "frame" : unit.mindmap ? "mind map" : "element"} ${quoteId(shown)} out of the way, but it is locked (or contains a locked element). Unlock it, or put the new content somewhere else.`);
        }
        const pin = pinnedBy.size ? unit.ids.find((id) => pinnedBy.has(id)) : undefined;
        if (pin !== undefined) {
          if (opts.locked === "skip") continue;
          const arrowId = pinnedBy.get(pin)!;
          const arrow = this.live(arrowId);
          throw lockedArrowError(arrowId, arrow ? [bindingId(arrow.startBinding), bindingId(arrow.endBinding)].filter((id): id is string => !!id) : [pin]);
        }
        const { dx, dy } = shift;
        pushed.set(unit.key, { dx: (prev?.dx ?? 0) + dx, dy: (prev?.dy ?? 0) + dy, count: (prev?.count ?? 0) + 1 });
        this.translate(unit.ids, dx, dy);
        if (!firstParts.has(unit.key)) firstParts.set(unit.key, boxes);
        parts.set(unit.key, boxes.map((box) => moveBox(box, dx, dy)));
        if (!queue.includes(unit.key)) queue.push(unit.key);
      }
    }
  }

  // 枠を、メンバー全部（矢印・線・手書き・画像・付いた文字も）が入る大きさにする。広げるだけで、中身がはみ出た辺だけを
  // 中身＋余白の位置まで広げる（はみ出ていない辺は動かさない。ユーザーが狭く囲んだ枠も、名前を変えただけで広がらない）。
  // shrink のときは右と下を中身に合わせて縮める（枠の中を並べ直したとき）。鍵の掛かった枠は大きさを変えず、この呼び出しで
  // 置いた・動かした・大きさを変えた中身がはみ出るときだけエラーにする。変わったら前後の箱を返す。
  fitFrame(frameId: string, opts: { shrink?: boolean } = {}): { before: Box; after: Box } | null {
    // finish の中で、前にそろえてから何も動かしていなければ、矢印も所属もそろったまま（枠ごとに白板全体をなめ直さない）。
    const resync = !(this.finishing && this.settled);
    if (resync) this.syncArrows();
    const all = this.elements();
    const frame = all.find((el) => el.id === frameId && el.isDeleted !== true && el.type === "frame");
    if (!frame) return null;
    // 途中で別の枠へ移った図形に付いた矢印（と矢印の文字）を、中身に数える前に所属し直す（古い所属のまま枠を引き伸ばさない）。
    if (resync) {
      this.rehomeConnectors();
      if (this.finishing) this.settled = true;
    }
    // 付いた文字は入れ物の枠で数える（frameId だけが古い文字に向かって枠を引き伸ばさない。buildUnitIndex と同じ）。
    const members = all.filter((el) => {
      if (el.isDeleted === true || el.id === frameId) return false;
      const container = isBoundText(el) ? this.live(el.containerId as string) : undefined;
      return (container ?? el).frameId === frameId;
    });
    const content = unionBoxes(members.map(layoutBounds));
    if (!content) return null;
    const current = layoutBounds(frame);
    if (frame.locked === true) {
      const placed = members.filter((el) => {
        const container = isBoundText(el) ? this.live(el.containerId as string) : undefined;
        const owner = container ?? el;
        return this.fresh.has(el.id)
          || this.changed(el)
          || (this.initialFrames.get(owner.id) ?? null) !== frameId
          || (el.frameId === frameId && (this.initialFrames.get(el.id) ?? null) !== frameId);
      });
      if (placed.every((el) => containsBox(current, layoutBounds(el)))) return null;
      throw new WhiteboardEditError(`Frame ${quoteId(frameId)} is locked, so it cannot be resized to fit its contents. Unlock the frame first, or leave its contents as they are.`);
    }
    let next: Box;
    if (opts.shrink) {
      const left = Math.floor(Math.min(current.x, content.x - FRAME_PADDING));
      const top = Math.floor(Math.min(current.y, content.y - FRAME_TOP_PADDING));
      const right = Math.ceil(Math.max(content.x + content.width + FRAME_PADDING, left + MIN_FRAME_WIDTH));
      const bottom = Math.ceil(Math.max(content.y + content.height + FRAME_PADDING, top + MIN_FRAME_HEIGHT));
      next = { x: left, y: top, width: right - left, height: bottom - top };
    } else {
      const slack = 0.5;
      const right0 = current.x + current.width;
      const bottom0 = current.y + current.height;
      const left = content.x < current.x - slack ? Math.floor(content.x - FRAME_PADDING) : current.x;
      const top = content.y < current.y - slack ? Math.floor(content.y - FRAME_TOP_PADDING) : current.y;
      const right = content.x + content.width > right0 + slack ? Math.ceil(content.x + content.width + FRAME_PADDING) : right0;
      const bottom = content.y + content.height > bottom0 + slack ? Math.ceil(content.y + content.height + FRAME_PADDING) : bottom0;
      next = { x: left, y: top, width: right - left, height: bottom - top };
    }
    if (Math.abs(next.x - current.x) < 0.5 && Math.abs(next.y - current.y) < 0.5
      && Math.abs(next.width - current.width) < 0.5 && Math.abs(next.height - current.height) < 0.5) return null;
    this.resize(frame, next);
    return { before: current, after: next };
  }

  // 触った矢印（か触った図形に付いた矢印）の枠の所属をそろえる：両端が同じ枠にあればその枠のもの、違えばどの枠のものでもない
  // （枠の外へ出た図形に付いた矢印を元の枠に残すと、枠がそこまで広がってしまう）。片側だけ付いた矢印は、付いた図形と同じ枠に
  // いるときだけその枠のまま（もう片方の端は動かないので、違う枠へは入れない）。どの枠にも入っていない矢印を両端の枠へ入れるのは、
  // この呼び出しで端か矢印の所属が変わった・矢印を作ったとき、または矢印が枠に収まるときだけ（枠の外を回る矢印を、端の名前を
  // 変えただけで枠に入れると、枠がそこまで広がる）。矢印に付いた文字も矢印と同じ枠にする。
  private rehomeConnectors() {
    const map = this.liveMap();
    const touched = this.touched();
    const home = (el: WhiteboardElement) => (typeof el.frameId === "string" && map.get(el.frameId)?.type === "frame" ? el.frameId : null);
    const reframed = (el: WhiteboardElement) => this.fresh.has(el.id) || (this.initialFrames.get(el.id) ?? null) !== frameIdOf(el);
    const labels = new Map<string, WhiteboardElement[]>();
    for (const el of map.values()) {
      if (!isBoundText(el)) continue;
      const list = labels.get(el.containerId as string);
      if (list) list.push(el);
      else labels.set(el.containerId as string, [el]);
    }
    for (const arrow of map.values()) {
      if (arrow.type !== "arrow" || mindmapDataOf(arrow.customData)) continue;
      const arrowLabels = labels.get(arrow.id) ?? [];
      // 鍵の掛かった矢印や文字の枠の所属は書き換えない。
      if (arrow.locked === true || arrowLabels.some((label) => label.locked === true)) continue;
      const startId = bindingId(arrow.startBinding);
      const endId = bindingId(arrow.endBinding);
      const ends = [startId ? map.get(startId) : undefined, endId ? map.get(endId) : undefined].filter((el): el is WhiteboardElement => !!el);
      if (!ends.length || (!ends.some((el) => touched.has(el.id)) && !touched.has(arrow.id))) continue;
      const homes = new Set(ends.map(home));
      const currentHome = home(arrow);
      let want = homes.size === 1 && (ends.length === 2 || homes.has(currentHome)) ? home(ends[0]) : null;
      if (want !== null && currentHome !== want) {
        const frame = map.get(want)!;
        const frameBox = layoutBounds(frame);
        const fits = containsBox(frameBox, layoutBounds(arrow)) && arrowLabels.every((label) => containsBox(frameBox, layoutBounds(label)));
        if (!fits && (frame.locked === true || (currentHome === null && !reframed(arrow) && !ends.some(reframed)))) want = null;
      }
      const arrowMovedFrame = currentHome !== want;
      if (arrowMovedFrame) {
        this.noteBefore(arrow);
        arrow.frameId = want;
      }
      const targetFrame = want ? map.get(want) ?? null : null;
      const targetFrameBox = targetFrame ? layoutBounds(targetFrame) : null;
      for (const label of arrowLabels) {
        const labelFrame = typeof label.frameId === "string" ? label.frameId : null;
        if (labelFrame === want) continue;
        // 矢印本体は前からその鍵付き枠にいて、はみ出たラベルだけが外（または別枠）にあった場合は鍵付き枠へ引き込まない。
        // ラベルの frameId は元のまま（付いた文字は入れ物の枠で数えるので、古い frameId は枠の大きさに影響しない。
        // ここで書き換えると「この呼び出しで置いたもの」に数えられ、鍵付き枠に収まらないとして編集が断られる）。
        if (!arrowMovedFrame && targetFrame?.locked === true && targetFrameBox && !containsBox(targetFrameBox, layoutBounds(label))) continue;
        this.noteBefore(label);
        label.frameId = want;
      }
    }
  }

  // fitFrame のあと、広がった分が新しく重なる隣の枠・要素を押し出す（鍵の掛かったものはエラー）。
  growFrame(frameId: string, opts: { shrink?: boolean } = {}): boolean {
    const result = this.fitFrame(frameId, opts);
    if (!result) return false;
    if (!containsBox(result.before, result.after)) {
      this.makeRoom(new Set([frameUnitKey(frameId)]), [result], null, {
        locked: "throw",
        reason: `Frame ${quoteId(frameId)} has to grow to fit its contents`,
      });
    }
    return true;
  }

  // 枠の中の次の置き場所：中身の並び方（1 列なら下、1 行なら右、格子なら次の升目）に続ける。
  // 中身が 1 つ以下なら、ほかの枠の並び方、無ければ枠の縦横の比で決める。exclude の要素は中身に数えない。
  nextSlot(frameId: string, size: { width: number; height: number }, exclude: ReadonlySet<string> = new Set()): { x: number; y: number } {
    return this.frameSlots(frameId, exclude).next(size);
  }

  // 同じ枠へ続けていくつも置くときの nextSlot。枠の中身の箱は最初に 1 回だけ集め、置いた単位は placed で中身に足す
  // （1 つ置くたびに枠の中を分け直さない。中身の並びは分け直したときと同じ、要素の配列の順）。
  // 置くまで枠も中身も動かさないこと（間で動かすなら作り直す）。
  frameSlots(frameId: string, exclude: ReadonlySet<string> = new Set()) {
    const all = this.elements();
    const frame = all.find((el) => el.id === frameId)!;
    const fb = layoutBounds(frame);
    const position = new Map<string, number>();
    all.forEach((el, idx) => {
      if (el.frameId === frameId) position.set(el.id, idx);
    });
    const orderOf = (ids: readonly string[]) => Math.min(...ids.map((id) => position.get(id) ?? Infinity));
    const entries = buildScopeIndex(all, frameId).inScope(frameId)
      .filter((unit) => !unit.ids.some((id) => exclude.has(id)))
      .map((unit) => ({ order: orderOf(unit.ids), box: unit.box }));
    let sibling: FrameFlow | null | undefined;
    return {
      next: (size: { width: number; height: number }) => this.slotAfter(fb, entries.map((entry) => entry.box), size, () => {
        if (sibling === undefined) sibling = siblingFlow(buildUnitIndex(this.elements()), frameId);
        return sibling;
      }),
      placed: (ids: readonly string[]) => {
        const box = this.boxOf(ids);
        if (!box) return;
        const order = orderOf(ids);
        const at = entries.findIndex((entry) => entry.order > order);
        entries.splice(at < 0 ? entries.length : at, 0, { order, box });
      },
    };
  }

  private slotAfter(fb: Box, boxes: readonly Box[], size: { width: number; height: number }, sibling: () => FrameFlow | null): { x: number; y: number } {
    if (!boxes.length) return { x: Math.round(fb.x + FRAME_PADDING), y: Math.round(fb.y + FRAME_TOP_PADDING) };
    const flow = inferFlow(boxes) ?? sibling() ?? (fb.height > fb.width ? "column" : "row");
    let desired: { x: number; y: number };
    if (flow === "column") {
      desired = { x: Math.min(...boxes.map((b) => b.x)), y: Math.max(...boxes.map((b) => b.y + b.height)) + ELEMENT_GAP };
    } else if (flow === "row") {
      desired = { x: Math.max(...boxes.map((b) => b.x + b.width)) + ELEMENT_GAP, y: Math.min(...boxes.map((b) => b.y)) };
    } else {
      const rows = rowsOf(boxes.map((box) => ({ box })));
      const columnsX = rows[0].map((item) => item.box.x);
      const lastRow = rows[rows.length - 1].map((item) => item.box);
      if (lastRow.length < columnsX.length) {
        desired = {
          x: Math.max(columnsX[lastRow.length], Math.max(...lastRow.map((b) => b.x + b.width)) + ELEMENT_GAP),
          y: Math.min(...lastRow.map((b) => b.y)),
        };
      } else {
        desired = { x: columnsX[0], y: Math.max(...lastRow.map((b) => b.y + b.height)) + ELEMENT_GAP };
      }
    }
    return findFreePosition(desired, size, boxes, flow === "row" ? "right" : "below");
  }

  // 最後の後始末：矢印・付いた文字・グループの仲間の枠の所属をそろえ、中身が出た枠を広げ（隣を押し出し）、矢印を合わせる。
  finish() {
    const map = this.liveMap();
    // 図形の枠の所属は、操作が決めたまま（枠の外へ押し出された中身は、下で枠を広げて入れる。見た目の位置で別の枠へ
    // 移すと、押し出しの途中でたまたま重なった枠に入ってしまう）。所属を直すのは、矢印・付いた文字・グループの仲間だけ。
    this.rehomeConnectors();
    this.alignFrameIds(map);
    this.finishing = true;
    this.settled = false;
    try {
      for (let pass = 0; pass < 3; pass++) {
        this.syncArrows();
        let grew = false;
        for (const frameId of this.framesToFit()) if (this.growFrame(frameId)) grew = true;
        if (!grew) break;
      }
    } finally {
      this.finishing = false;
      this.settled = false;
    }
    this.syncArrows();
  }

  private framesToFit(): string[] {
    const map = this.liveMap();
    const out = new Set<string>();
    for (const id of this.touched()) {
      const el = map.get(id);
      if (!el) continue;
      if (el.type === "frame") out.add(el.id);
      else if (typeof el.frameId === "string" && map.get(el.frameId)?.type === "frame") out.add(el.frameId);
    }
    return [...out];
  }

  // 触った要素のグループは同じ枠に（いちばん多い所属に合わせる）、付いた文字は入れ物と同じ枠にする。
  // 図形をつなぐ矢印・線は数えない（所属は rehomeConnectors が両端で決める。枠の外へ出る矢印の票で、大きくなって枠から
  // はみ出た図形を枠の外へ出さない）。
  private alignFrameIds(map: ReadonlyMap<string, WhiteboardElement>) {
    const touched = this.touched();
    const groups = new Map<string, WhiteboardElement[]>();
    for (const el of map.values()) {
      if (el.type === "frame" || isBoundText(el) || mindmapDataOf(el.customData) || isConnector(el)) continue;
      const ids = Array.isArray(el.groupIds) ? (el.groupIds as unknown[]).filter((g): g is string => typeof g === "string" && g.length > 0) : [];
      if (!ids.length) continue;
      const outer = ids[ids.length - 1];
      const list = groups.get(outer);
      if (list) list.push(el);
      else groups.set(outer, [el]);
    }
    const frameOf = (el: WhiteboardElement) => (typeof el.frameId === "string" && map.get(el.frameId)?.type === "frame" ? el.frameId : null);
    for (const members of groups.values()) {
      if (!members.some((el) => touched.has(el.id))) continue;
      const counts = new Map<string | null, number>();
      for (const el of members) counts.set(frameOf(el), (counts.get(frameOf(el)) ?? 0) + 1);
      if (counts.size < 2) continue;
      const target = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      const targetFrame = target ? map.get(target)! : null;
      const targetBox = targetFrame ? layoutBounds(targetFrame) : null;
      for (const el of members) {
        if (el.locked === true) continue;
        const current = frameOf(el);
        if (current === target) continue;
        const texts = this.boundTexts(el.id);
        // 鍵の掛かった文字が付いている要素は枠を変えない（鍵付き枠に鍵付き文字を出入りさせず、文字と入れ物を分離しない）。
        if (texts.some((bt) => bt.locked === true)) continue;
        // 見た目と合わない所属にはしない（離れた枠に入れると枠がそこまで広がり、枠の上の要素を外すと中身に見えなくなる）。
        // 鍵の掛かった枠には、本体と付いた文字の全体が収まる仲間だけを入れる。
        const box = layoutBounds(el);
        if (targetBox
          ? (targetFrame?.locked === true
            ? (!containsBox(targetBox, box) || texts.some((bt) => !containsBox(targetBox, layoutBounds(bt))))
            : !intersects(box, targetBox))
          : current && containsBox(layoutBounds(map.get(current)!), box)) continue;
        this.noteBefore(el);
        el.frameId = target;
        touched.add(el.id);
      }
    }
    for (const el of map.values()) {
      if (!isBoundText(el) || el.locked === true) continue;
      const container = map.get(el.containerId as string);
      if (!container || (!touched.has(container.id) && !touched.has(el.id))) continue;
      if (mindmapDataOf(container.customData)) continue;
      const want = frameOf(container);
      const current = typeof el.frameId === "string" ? el.frameId : null;
      if (current === want) continue;
      // コンテナが前から鍵付き枠にいて、はみ出た文字だけが外にあった場合は鍵付き枠へ引き込まない。
      if (want !== null) {
        const wantFrame = map.get(want);
        if (
          wantFrame?.locked === true
          && (this.initialFrames.get(container.id) ?? null) === want
          && !containsBox(layoutBounds(wantFrame), layoutBounds(el))
        ) continue;
      }
      this.noteBefore(el);
      el.frameId = want;
    }
  }
}

// 枠の中身が 1 つ以下のときに使う、ほかの枠の並び方（いちばん多いもの）。
function siblingFlow(index: UnitIndex, frameId: string): FrameFlow | null {
  const counts = new Map<FrameFlow, number>();
  for (const unit of index.inScope(null)) {
    if (!unit.frame || unit.key === frameUnitKey(frameId)) continue;
    const flow = inferFlow(index.inScope(unit.ids[0]).map((member) => member.box));
    if (flow) counts.set(flow, (counts.get(flow) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : null;
}

// shift の向きのまま、parts が obstacles のどれにも重ならなくなるまで押す量を伸ばす。
function pushPast(parts: readonly Box[], shift: { dx: number; dy: number }, obstacles: readonly Box[], gap = 24): { dx: number; dy: number } {
  let { dx, dy } = shift;
  for (let round = 0; round < 50 && obstacles.length; round++) {
    let bump = 0;
    for (const part of parts) {
      const moved = moveBox(part, dx, dy);
      for (const box of obstacles) {
        if (!intersects(moved, box)) continue;
        const need = dy > 0 ? box.y + box.height + gap - moved.y
          : dy < 0 ? moved.y + moved.height + gap - box.y
            : dx > 0 ? box.x + box.width + gap - moved.x
              : moved.x + moved.width + gap - box.x;
        bump = Math.max(bump, need);
      }
    }
    if (bump <= 0) break;
    if (dy > 0) dy += bump;
    else if (dy < 0) dy -= bump;
    else if (dx > 0) dx += bump;
    else dx -= bump;
  }
  return { dx, dy };
}

// 押し出す向きと量。相手が元の箱のどちら側にいるか（いちばん離れている側）で向きを決め、元の間隔（16〜96px）を保って外へ出す（順に押された並びは同じだけ動くので、間隔が詰まらない）。
function pushVector(before: Box, after: Box, box: Box): { dx: number; dy: number } | null {
  const sides = [
    { side: "down", sep: box.y - (before.y + before.height) },
    { side: "right", sep: box.x - (before.x + before.width) },
    { side: "left", sep: before.x - (box.x + box.width) },
    { side: "up", sep: before.y - (box.y + box.height) },
  ] as const;
  const best = sides.reduce((a, b) => (b.sep > a.sep ? b : a));
  const gap = best.sep >= 0 ? Math.min(96, Math.max(16, best.sep)) : 24;
  if (best.side === "down") {
    const dy = after.y + after.height + gap - box.y;
    return dy > 0 ? { dx: 0, dy } : null;
  }
  if (best.side === "right") {
    const dx = after.x + after.width + gap - box.x;
    return dx > 0 ? { dx, dy: 0 } : null;
  }
  if (best.side === "left") {
    const dx = after.x - gap - (box.x + box.width);
    return dx < 0 ? { dx, dy: 0 } : null;
  }
  const dy = after.y - gap - (box.y + box.height);
  return dy < 0 ? { dx: 0, dy } : null;
}
