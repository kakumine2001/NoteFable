import { duplicateElements } from "@excalidraw/element";
import { checkDrawingBounds, choice, drawElement, drawingBounds, numberIn } from "./ai-drawing";
import type { WhiteboardEditOp } from "./ai-edit";
import { verifyShapeSize } from "./ai-geometry";
import { fitContainerLabel, fitFreeText, fitStickyNoteLabel } from "./ai-label";
import {
  bindingId, buildUnitIndex, containsBox, layoutBounds, worldArrowPoints, isBoundText, quoteId, elementBounds, unionBoxes,
  WhiteboardEditError, type LayoutSession, type LayoutUnit,
} from "./ai-layout";
import { remapMindmapDuplicates, type SceneElement } from "./mindmap/editing";
import { mindmapDataOf } from "./mindmap/model";
import { storedSize, type WhiteboardElement } from "./scene";
import { withServerDom } from "./server-dom";

export const LAYERS = ["front", "forward", "backward", "back"] as const;
export const ALIGNMENTS = ["left", "center", "right", "top", "middle", "bottom", "horizontal", "vertical"] as const;
export const FLIPS = ["horizontal", "vertical"] as const;

type Selection = ReturnType<typeof selectElements>;
type Element = WhiteboardElement;
type Point = [number, number];

const num = (v: unknown, fallback = 0) => typeof v === "number" && Number.isFinite(v) ? v : fallback;
const groups = (el: Element) => Array.isArray(el.groupIds) ? el.groupIds.filter((g): g is string => typeof g === "string") : [];
const isConnector = (el: Element) => !!(bindingId(el.startBinding) || bindingId(el.endBinding));

export function selectElements(elements: Element[], targets: Element[], session: LayoutSession) {
  const index = buildUnitIndex(elements, { explicitSelection: true });
  const selected = new Set<LayoutUnit>();
  for (const target of targets) {
    if (isBoundText(target)) throw new WhiteboardEditError("A bound label requires an existing container.");
    const unit = index.unitOf(target.id);
    if (!unit) throw new WhiteboardEditError(`Cannot select ${quoteId(target.id)} without its container.`);
    selected.add(unit);
  }
  const selectedFrames = new Set(targets.filter((el) => el.type === "frame").map((el) => el.id));
  const units = [...selected].filter((unit) => !unit.scope || !selectedFrames.has(unit.scope));
  const ids = new Set(units.flatMap((unit) => unit.ids));
  const items = elements.filter((el) => el.isDeleted !== true && ids.has(el.id));
  const locked = items.find((el) => el.locked === true);
  if (locked) throw new WhiteboardEditError(`Selection includes locked element ${quoteId(locked.id)}. Unlock it first.`);
  const selectedGroups = new Set(items.flatMap(groups));
  if (selectedGroups.size && elements.some((el) => !el.isDeleted && !ids.has(el.id) && groups(el).some((g) => selectedGroups.has(g)))) {
    throw new WhiteboardEditError("A group crosses frames or a mind map. Select the whole group or ungroup it first.");
  }
  return { units, items, ids, index, session, elements, targets };
}

function sameScope(units: LayoutUnit[]) {
  const scope = units[0].scope;
  if (units.some((unit) => unit.scope !== scope)) throw new WhiteboardEditError("Select elements in the same frame, or move the frames as units.");
  return scope;
}

export function alignSelection({ units, session }: Selection, op: WhiteboardEditOp) {
  sameScope(units);
  const distribute = op.op === "distribute_elements";
  const align = choice(op.align, "align", distribute ? ["horizontal", "vertical"] : ["left", "center", "right", "top", "middle", "bottom"]);
  if (units.length < (distribute ? 3 : 2)) throw new WhiteboardEditError(distribute ? "Distribute at least three separate items." : "Align at least two separate items.");
  const axis = ["left", "center", "right", "horizontal"].includes(align) ? "x" : "y";
  const size = axis === "x" ? "width" : "height";
  const bounds = unionBoxes(units.map((unit) => unit.box))!;
  const factor = align === "center" || align === "middle" ? 0.5 : align === "right" || align === "bottom" ? 1 : 0;
  const sorted = units.slice().sort((a, b) => a.box[axis] - b.box[axis]);
  const step = (bounds[size] - units.reduce((sum, u) => sum + u.box[size], 0)) / (units.length - 1);
  let position = bounds[axis];
  for (const unit of sorted) {
    const members = new Set(unit.ids);
    for (const id of members) {
      const item = session.live(id)!;
      if (!unit.frame && isConnector(item) && [bindingId(item.startBinding), bindingId(item.endBinding)].some((end) => end && !members.has(end))) {
        throw new WhiteboardEditError("Align the connected shapes instead of their arrow.");
      }
    }
    const delta = (distribute ? position : bounds[axis] + factor * (bounds[size] - unit.box[size])) - unit.box[axis];
    session.translate(unit.ids, axis === "x" ? delta : 0, axis === "y" ? delta : 0);
    position += unit.box[size] + step;
  }
}

// Keep the array in paint order. Bound labels, groups and whole frames move as
// a single layer. Invalidate only moved indices for Excalidraw to restore.
export function layerSelection({ units, elements, ids, index }: Selection, op: WhiteboardEditOp) {
  const scope = sameScope(units);
  const layer = choice(op.layer, "layer", LAYERS);
  const owner = new Map<string, LayoutUnit>();
  for (const unit of index.inScope(scope)) for (const id of unit.ids) owner.set(id, unit);
  const scoped = elements.filter((el) => !el.isDeleted && owner.has(el.id));
  const moving = scoped.filter((el) => ids.has(el.id));
  const stationary = scoped.filter((el) => !ids.has(el.id));
  if (!stationary.length) return elements;
  let ordered: Element[];
  if (layer === "front" || layer === "back") {
    ordered = layer === "front" ? [...stationary, ...moving] : [...moving, ...stationary];
  } else {
    const forward = layer === "forward";
    const sequence = forward ? scoped : scoped.slice().reverse();
    const blocks: { unit: LayoutUnit; items: Element[] }[] = [];
    const byUnit = new Map<LayoutUnit, Element[]>();
    for (const el of sequence) {
      const unit = owner.get(el.id)!;
      const group = byUnit.get(unit);
      if (group) group.push(el);
      else {
        const items = [el];
        blocks.push({ unit, items });
        byUnit.set(unit, items);
      }
    }
    const chosen = new Set(units);
    for (let i = blocks.length - 2; i >= 0; i--) {
      if (chosen.has(blocks[i].unit) && !chosen.has(blocks[i + 1].unit)) {
        [blocks[i], blocks[i + 1]] = [blocks[i + 1], blocks[i]];
      }
    }
    ordered = blocks.flatMap((block) => block.items);
    if (!forward) ordered.reverse();
    // A scene can contain formerly grouped, non-contiguous items. Never
    // reorder unrelated layers as a side effect of moving a selection.
    let n = 0;
    ordered = ordered.map((el) => ids.has(el.id) ? el : stationary[n++]);
  }
  if (ordered.every((el, i) => scoped[i] === el)) return elements;
  let n = 0;
  for (const item of moving) if (item.index != null) item.index = null;
  return elements.map((el) => !el.isDeleted && owner.has(el.id) ? ordered[n++] : el);
}

export function duplicateSelection(selection: Selection, op: WhiteboardEditOp, newId: () => string, remaining: number, remainingBytes: number) {
  const { items, elements, ids, targets, session } = selection;
  // Include the connectors of a duplicated diagram even if the model only
  // supplied the shapes. Never attach the copies to an original endpoint.
  const included = new Set(ids);
  for (const el of elements) {
    if (el.isDeleted || el.type !== "arrow" || included.has(el.id)) continue;
    const from = bindingId(el.startBinding), to = bindingId(el.endBinding);
    if (from && to && ids.has(from) && ids.has(to)) {
      included.add(el.id);
      for (const label of session.boundTexts(el.id)) included.add(label.id);
    }
  }
  if (included.size > remaining) throw new WhiteboardEditError("Too many elements to duplicate in one call.");
  const source = included.size === items.length ? items : elements.filter((el) => !el.isDeleted && included.has(el.id));
  // A collapsed mind map can carry a large hidden subtree in one element.
  const bytes = storedSize({ elements: source });
  if (bytes > remainingBytes) throw new WhiteboardEditError("Duplicating this selection would exceed the board size limit.");
  const locked = source.find((el) => el.locked);
  if (locked) throw new WhiteboardEditError(`Cannot duplicate locked element ${quoteId(locked.id)}.`);
  const original = source.map((el) => ({ ...el, version: num(el.version, 1), groupIds: groups(el) }));
  const result = withServerDom(() => duplicateElements({
    type: "everything", elements: original as never, preserveFrameChildrenOrder: true,
    overrides: ({ origElement, origIdToDuplicateId }) => ({
      index: null,
      frameId: origElement.frameId ? origIdToDuplicateId.get(origElement.frameId) ?? origElement.frameId : null,
    }),
  }));
  const copies = result.duplicatedElements as unknown as Element[];
  if (copies.length !== source.length) throw new WhiteboardEditError("The selected elements could not be duplicated safely.");
  const pairs = copies.map((to) => ({
    from: session.live(result.duplicateIdToOrigId.get(to.id)!)! as SceneElement, to: to as SceneElement,
  }));
  const mindmap = remapMindmapDuplicates(pairs, newId);
  const box = drawingBounds(source);
  const offset = [op.x, op.y, op.dx, op.dy].every((value) => value == null) ? 24 : 0;
  const dx = delta(op.x, op.dx, box.x, "x", offset);
  const dy = delta(op.y, op.dy, box.y, "y", offset);
  for (const copy of copies) {
    Object.assign(copy, mindmap.get(copy.id));
    copy.x = num(copy.x) + dx;
    copy.y = num(copy.y) + dy;
  }
  checkDrawingBounds(copies);
  return { copies, primaryId: result.origIdToDuplicateId.get(targets[0].id)!, bytes };
}

function delta(absolute: unknown, offset: unknown, start: number, axis: string, fallback = 0) {
  if (absolute != null && offset != null) throw new WhiteboardEditError(`Specify either ${axis} or d${axis}, not both.`);
  if (absolute != null) return numberIn(absolute, axis) - start;
  return offset == null ? fallback : numberIn(offset, `d${axis}`);
}

function refit(el: Element, session: LayoutSession, width: number, height: number) {
  for (const label of session.boundTexts(el.id)) {
    session.noteBefore(label);
    const text = String(label.originalText ?? label.text ?? "");
    if (el.type === "stickynote") fitStickyNoteLabel(el, label, text, null);
    else fitContainerLabel(el, label, text, num(label.fontSize, 20));
    if (el.type !== "arrow") label.angle = num(el.angle);
  }
  if (el.type !== "arrow" && session.boundTexts(el.id).length) verifyShapeSize(el, { width, height });
}

function scalePath(el: Element, sx: number, sy: number) {
  const points = el.points;
  if (!Array.isArray(points) || points.length < 2 || points.length > 2_000) throw new WhiteboardEditError("Cannot resize this path.");
  const scaled: Point[] = points.map((point) => {
    if (!Array.isArray(point) || point.length !== 2) throw new WhiteboardEditError("Cannot resize an invalid path.");
    return [numberIn(point[0], "point x", -100_000, 100_000) * sx, numberIn(point[1], "point y", -100_000, 100_000) * sy];
  });
  const xs = scaled.map(([x]) => x), ys = scaled.map(([, y]) => y);
  el.points = scaled;
  el.width = Math.max(...xs) - Math.min(...xs);
  el.height = Math.max(...ys) - Math.min(...ys);
  if (el.lastCommittedPoint != null) el.lastCommittedPoint = null;
  if (el.fixedSegments != null) el.fixedSegments = null;
}

// Absolute x/y and size refer to the unrotated box. Rotation is absolute for
// one element, relative to the selection centre for multiple elements.
export function transformSelection({ items, units, session, ids, targets }: Selection, op: WhiteboardEditOp) {
  const bodies = items.filter((item) => !isBoundText(item));
  const frame = units.length === 1 && units[0].frame ? targets.find((el) => el.type === "frame") : undefined;
  const single = bodies.length === 1;
  const box = frame ? layoutBounds(frame) : unionBoxes(bodies.map(elementBounds))!;
  const resize = op.width != null || op.height != null;
  const width = op.width == null ? box.width : numberIn(op.width, "width", 0.01);
  const height = op.height == null ? box.height : numberIn(op.height, "height", 0.01);
  const flip = op.flip != null ? choice(op.flip, "flip", FLIPS) : null;
  const angle = op.angle == null ? 0 : (numberIn(op.angle, "angle") % 360) * Math.PI / 180;
  const complex = resize || flip || op.angle != null;
  if (complex && units.some((u) => u.frame) && !(frame && !flip && op.angle == null)) {
    throw new WhiteboardEditError("Resize a single frame or transform the contents inside a frame.");
  }
  if (complex && !frame && bodies.some((el) => mindmapDataOf(el.customData))) {
    throw new WhiteboardEditError("Move a mind map as a whole. Use set_mindmap for its direction and update_element for topic text.");
  }
  for (const item of bodies) {
    if (!isConnector(item) || frame) continue;
    const ends = [bindingId(item.startBinding), bindingId(item.endBinding)];
    if (!ends.some((id) => id && ids.has(id))) throw new WhiteboardEditError("Bound arrows follow their endpoints. Move the connected shapes or edit the arrow ends.");
  }
  const anchor = op.op === "update_element" ? elementBounds(targets[0]) : box;
  const dx = delta(op.x, op.dx, anchor.x, "x");
  const dy = delta(op.y, op.dy, anchor.y, "y");
  if (resize && frame) {
    const contained = items.filter((el) => el !== frame);
    if (contained.some((el) => !containsBox({ ...box, width, height }, layoutBounds(el)))) {
      throw new WhiteboardEditError("The resized frame must contain its members. Enlarge it or move the members first.");
    }
    session.resize(frame, { ...box, width, height });
  } else if (complex) {
    const sx = width / (box.width || 1), sy = height / (box.height || 1);
    const fx = flip === "horizontal" ? -1 : 1, fy = flip === "vertical" ? -1 : 1;
    const sin = Math.sin(angle), cos = Math.cos(angle);
    for (const el of bodies) {
      if (isConnector(el)) continue;
      const before = elementBounds(el);
      session.noteBefore(el);
      const cx = ((before.x - box.x + before.width / 2) * sx - width / 2) * fx;
      const cy = ((before.y - box.y + before.height / 2) * sy - height / 2) * fy;
      const x = box.x + width / 2 + cx * cos - cy * sin;
      const y = box.y + height / 2 + cx * sin + cy * cos;
      if (el.type === "line" || el.type === "freedraw" || el.type === "arrow") {
        if (single && ((op.width != null && num(el.width) === 0) || (op.height != null && num(el.height) === 0))) {
          throw new WhiteboardEditError("A flat path needs new points to gain width or height.");
        }
        if (resize || flip) scalePath(el, sx * fx, sy * fy);
      } else if (el.type === "text" && resize) {
        if (op.width != null) {
          el.width = before.width * sx;
          el.autoResize = false;
        }
        const size = numberIn(num(el.fontSize, 20) * sy, "fontSize", 10, 120);
        fitFreeText(el, String(el.originalText ?? el.text ?? ""), size);
      } else if (resize) {
        el.width = before.width * sx;
        el.height = before.height * sy;
        if (el.type === "stickynote") el.baseHeight = el.height;
      }
      if (flip && el.type === "image") {
        const scale = Array.isArray(el.scale) ? el.scale : [];
        el.scale = [fx * num(scale[0], 1), fy * num(scale[1], 1)];
      }
      if (el.elbowed && angle) throw new WhiteboardEditError("Elbowed arrows stay axis aligned. Change the arrow type first.");
      if (op.angle != null || flip) el.angle = single && op.angle != null ? angle : num(el.angle) * fx * fy + angle;
      const after = elementBounds(el);
      el.x = num(el.x) + (single && el.type === "text" ? box.x : x - after.width / 2) - after.x;
      el.y = num(el.y) + (single && el.type === "text" ? box.y : y - after.height / 2) - after.y;
      refit(el, session, num(el.width), num(el.height));
      if (el.type === "arrow") session.resetArrow(el);
    }
  }
  session.translate(ids, dx, dy);
  checkDrawingBounds(items);
}

// Use the same validated geometry builder as draw. Replace path fields only,
// keeping IDs, styles, grouping, layer order, image data and label relationships.
export function redrawPath(
  target: Element, session: LayoutSession, op: WhiteboardEditOp,
  resolve: (ref: string) => Element | undefined,
  removeRefs: (el: Element, ids: ReadonlySet<string>) => void,
) {
  const arrow = target.type === "arrow";
  if (!arrow && target.type !== "freedraw" && target.type !== "line") throw new WhiteboardEditError("Only strokes, lines and arrows have paths.");
  if (mindmapDataOf(target.customData)) throw new WhiteboardEditError("Mind-map connections are managed by the tree.");
  if (session.boundTexts(target.id).some((label) => label.locked)) throw new WhiteboardEditError(`Arrow ${quoteId(target.id)} has locked bound text.`);
  const editsEnds = [op.fromId, op.toId, op.fromPoint, op.toPoint].some((value) => value != null);
  if (!arrow && (editsEnds || op.arrowType != null)) throw new WhiteboardEditError("Only an arrow can have arrow endpoints or an arrow type.");
  if (op.closed != null && (target.type !== "line" || typeof op.closed !== "boolean")) throw new WhiteboardEditError("Use closed only on a line or polygon.");
  if (op.pressures != null && target.type !== "freedraw") throw new WhiteboardEditError("Use pressures only on a pen stroke.");
  if (arrow && !editsEnds && !op.points && op.arrowType != null && !target.elbowed && op.arrowType !== "elbowed") {
    // Switching straight/curved preserves user-defined bends and bindings.
    target.roundness = choice(op.arrowType, "arrowType", ["sharp", "round"]) === "round" ? { type: 2 } : null;
    return;
  }
  if (arrow && (op.fromId != null && op.fromPoint != null || op.toId != null && op.toPoint != null)) {
    throw new WhiteboardEditError("Each end needs either a target ID or a free point.");
  }
  session.syncArrows();
  session.noteBefore(target);
  const previous = Array.isArray(target.points) ? target.points : [];
  const world = arrow ? worldArrowPoints(target) : [];
  const originalStart = bindingId(target.startBinding), originalEnd = bindingId(target.endBinding);
  const endpoint = (id: unknown, point: unknown, original: string | null) => {
    if (point != null) return;
    if (id == null) return original ? session.live(original) : undefined;
    const el = typeof id === "string" && resolve(id.trim());
    if (!el) throw new WhiteboardEditError("Supply an existing element ID or earlier ref for each arrow endpoint.");
    return el;
  };
  const from = arrow ? endpoint(op.fromId, op.fromPoint, originalStart) : undefined;
  const to = arrow ? endpoint(op.toId, op.toPoint, originalEnd) : undefined;
  if ((from || to) && op.points) throw new WhiteboardEditError("For a bound arrow use fromId, toId, fromPoint or toPoint. Supply both free endpoints to detach it.");
  const start = op.fromPoint ?? world[0];
  const end = op.toPoint ?? world.at(-1);
  const keepWaypoints = op.arrowType === "elbowed" && !editsEnds && !from && !to;
  const reroute = keepWaypoints || op.fromPoint != null || op.toPoint != null || target.elbowed && op.arrowType != null;
  const original = op.closed === false && target.polygon ? previous.slice(0, -1) : previous;
  if (op.pressures != null && (!Array.isArray(op.pressures) || op.pressures.length !== (op.points ?? previous).length ||
    op.pressures.some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1))) {
    throw new WhiteboardEditError("Provide one pressure from 0 to 1 per point.");
  }
  const input = {
    type: target.type, points: op.points ?? (keepWaypoints ? world : reroute ? [start, end] : original),
    x: op.points ? op.x : reroute ? null : target.x, y: op.points ? op.y : reroute ? null : target.y,
    closed: op.closed ?? target.polygon, pressures: op.pressures ?? (op.points ? null : target.pressures),
    fromRef: from ? "start" : null, toRef: to ? "end" : null, fromPoint: start, toPoint: end,
    arrowType: op.arrowType ?? (target.elbowed ? "elbowed" : target.roundness ? "round" : "sharp"),
  };
  const [next] = drawElement(input, {
    id: target.id, frameId: null, groups: () => [], resolve: (key) => key === "start" ? from : to,
  });
  for (const key of ["x", "y", "width", "height", "points", "polygon", "pressures", "simulatePressure"]) {
    if (key in next) target[key] = next[key];
  }
  if (arrow) {
    for (const previous of [originalStart, originalEnd]) {
      if (!previous || previous === from?.id || previous === to?.id) continue;
      const el = session.live(previous);
      if (el) removeRefs(el, new Set([target.id]));
    }
    target.startBinding = next.startBinding ?? null;
    target.endBinding = next.endBinding ?? null;
    target.roundness = next.roundness;
    target.elbowed = next.elbowed;
    target.fixedSegments = null;
    target.angle = 0;
    refit(target, session, num(target.width), num(target.height));
    session.resetArrow(target);
  }
  checkDrawingBounds([target]);
}
