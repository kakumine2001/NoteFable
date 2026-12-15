import { drawAsset, isAsset, verifiedPageLink, type WhiteboardAssets, type AllowedPage } from "./ai-assets";
import { validateCanvasData } from "@/lib/canvas-document";
import { NoteValidationError } from "@/lib/note-document";
import {
  canvasSettings, checkDrawingBounds, convertSkeletons, drawElement, drawingBounds, drawingGroups, fields,
  MAX_SCENE_ELEMENTS, nativeMindmap, nativeTemplate, numberIn, placeBlock, sanitizeText, sourceText, type Fields,
} from "./ai-drawing";
import { AI_FRAME_LAYOUTS, buildStructuredWhiteboard, type StructuredCreateInput } from "./ai-edit";
import { primitiveInput, requestedPrimitive, verifyPrimitive } from "./ai-geometry";
import { containsBox, findFreeSpot, FRAME_PADDING, FRAME_TOP_PADDING, isBoundText, quoteId, shortLabel, unionBoxes, WhiteboardEditError, type Box } from "./ai-layout";
import { diagramToWhiteboard } from "./diagram";
import { randomElementId } from "./mindmap/elements";
import { sceneToStored, type StoredWhiteboard, type WhiteboardFiles, type WhiteboardElement } from "./scene";

export type { AllowedPage } from "./ai-assets";

function list(value: unknown, name: string): Fields[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new WhiteboardEditError(`${name} must be an array or null.`);
  if (value.length > MAX_SCENE_ELEMENTS) throw new WhiteboardEditError("Use at most 3,000 elements.");
  return value.map((item) => fields(item, name));
}

function structuredBoard(input: Fields, request: ReturnType<typeof requestedPrimitive>, specs: Fields[]) {
  const board = input.board != null ? fields(input.board, "board") : input;
  const frames = list(board.frames, "frames");
  const items = list(board.items, "items").map((item) => primitiveInput(item, request));
  const connections = list(board.connections, "connections");
  const frameLayout = board.frameLayout;
  if (frameLayout != null && !(AI_FRAME_LAYOUTS as readonly unknown[]).includes(frameLayout)) {
    throw new WhiteboardEditError(`frameLayout must be one of ${AI_FRAME_LAYOUTS.join(", ")}, or null.`);
  }
  if (!frames.length && !items.length && !connections.length) return;
  // A lone literal drawing sometimes arrives as a structured item. Keep its
  // original position and drawing style, bypassing semantic node layout.
  if (request && !frames.length && !connections.length && items.length === 1) {
    specs.push(items[0]);
    return;
  }
  for (const entry of [...frames, ...items, ...connections]) {
    for (const key of ["ref", "frameRef", "fromRef", "toRef", "name", "text", "label", "type", "color"]) {
      if (entry[key] != null && typeof entry[key] !== "string") throw new WhiteboardEditError(`${key} must be a string.`);
    }
  }
  return buildStructuredWhiteboard({ frames, items, connections, frameLayout } as StructuredCreateInput);
}

function refName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200 || sanitizeText(value) !== value.trim()) {
    throw new WhiteboardEditError("Use short, nonempty text refs.");
  }
  return value.trim();
}

function frameBox(spec: Fields, children: WhiteboardElement[]): Box {
  if (["x", "y", "width", "height"].some((key) => spec[key] != null)) {
    return {
      x: numberIn(spec.x, "x"), y: numberIn(spec.y, "y"),
      width: numberIn(spec.width, "width", 0.01), height: numberIn(spec.height, "height", 0.01),
    };
  }
  if (!children.length) throw new WhiteboardEditError("An empty frame needs explicit x, y, width and height.");
  const bounds = drawingBounds(children);
  return {
    x: bounds.x - FRAME_PADDING, y: bounds.y - FRAME_TOP_PADDING,
    width: bounds.width + 2 * FRAME_PADDING, height: bounds.height + FRAME_TOP_PADDING + FRAME_PADDING,
  };
}

type Block = { spec: Fields; id: string; parts: WhiteboardElement[]; frameId: string | null; auto?: boolean };

// Keep a slot per input so forward references, frame fitting and automatic layout never reorder the drawing.
export async function buildWhiteboardScene(value: unknown, options: { allowedPages?: readonly AllowedPage[]; allowEmpty?: boolean; userRequest?: string; assets?: WhiteboardAssets } = {}) {
  const input = fields(value, "scene");
  const files: WhiteboardFiles = {};
  const assets = options.assets ?? { pages: options.allowedPages };
  const appState = canvasSettings(input.canvas ?? {});
  const request = requestedPrimitive(options.userRequest);
  const specs = list(input.elements, "elements").map((spec) => primitiveInput(spec, request));
  if (typeof input.mermaid === "string" && input.mermaid.trim()) specs.push({ type: "mermaid", source: input.mermaid });
  const board = structuredBoard(input, request, specs);
  const refs = new Map(Object.entries(board?.created ?? {}));
  const frames = new Map<string, string>();
  const blocks: Block[] = specs.map((spec) => {
    const id = randomElementId();
    if (spec.ref != null || spec.type === "frame") {
      const ref = refName(spec.ref);
      if (refs.has(ref)) throw new WhiteboardEditError(`Duplicate ref ${quoteId(ref)}.`);
      refs.set(ref, id);
      if (spec.type === "frame") frames.set(ref, id);
    }
    return { spec, id, parts: [], frameId: null };
  });

  const groups = drawingGroups(randomElementId);
  const byRef = new Map<string, WhiteboardElement>();
  if (board) {
    const byId = new Map(board.data.elements.map((el) => [el.id, el]));
    for (const [ref, id] of Object.entries(board.created)) {
      const target = byId.get(id);
      if (target) byRef.set(ref, target);
    }
  }
  const summaryLines: string[] = [];
  const counts = new Map<string, number>();
  let trimmed = false;
  let total = board?.data.elements.length ?? 0;
  const assign = (block: Block, parts: WhiteboardElement[]) => {
    total += parts.length;
    if (total > MAX_SCENE_ELEMENTS) throw new WhiteboardEditError("Use at most 3,000 elements including labels and diagram contents.");
    block.parts = parts;
    if (block.frameId) for (const el of parts) el.frameId = block.frameId;
    const primary = parts.find((el) => el.id === block.id) ?? parts.find((el) => !isBoundText(el));
    if (block.spec.ref != null && primary) {
      const ref = refName(block.spec.ref);
      byRef.set(ref, primary);
      refs.set(ref, primary.id);
    }
  };
  const draw = (block: Block) => {
    const { spec, id, frameId } = block;
    const type = typeof spec.type === "string" ? spec.type : "";
    const parts = isAsset(type)
      ? drawAsset(spec, type, assets, files, id, frameId, groups)
      : drawElement(spec, { id, frameId, groups, resolve: (ref) => byRef.get(ref) });
    if (type !== "pageCard" && spec.pageId != null) parts.find((el) => el.id === id)!.link = verifiedPageLink(spec, assets);
    assign(block, parts);
    const label = parts.find((el) => el.type === "text")?.originalText;
    if (typeof label === "string" && label.trim()) summaryLines.push(`- ${type === "pageCard" ? "rectangle" : type}: ${shortLabel(label, type)}`);
    else counts.set(type, (counts.get(type) ?? 0) + 1);
  };

  const connectors: Block[] = [];
  for (const block of blocks) {
    const { spec } = block;
    if (spec.frameRef != null) {
      const frame = frames.get(refName(spec.frameRef));
      if (!frame || spec.type === "frame") throw new WhiteboardEditError("frameRef must refer to a frame in elements. Frames cannot nest.");
      block.frameId = frame;
    }
    if (spec.type === "frame") continue;
    if (spec.type === "arrow" && (spec.fromRef != null || spec.toRef != null)) {
      connectors.push(block);
      continue;
    }
    if (spec.type === "mindmap" || spec.type === "mermaid" || spec.type === "template") {
      let kind: string;
      if (spec.type === "template") {
        const template = nativeTemplate(spec.text ?? spec.source, randomElementId);
        if (block.frameId && template.kind !== "mindmap") throw new WhiteboardEditError("A framed template cannot nest inside another frame.");
        block.id = template.rootId;
        assign(block, template.elements);
        kind = template.kind;
      } else if (spec.type === "mindmap") {
        const map = nativeMindmap(spec.source, spec.direction, randomElementId);
        block.id = map.rootId;
        assign(block, map.elements);
        trimmed ||= map.trimmed;
        kind = "mindmap";
      } else {
        const diagram = await diagramToWhiteboard(sourceText(spec.source));
        assign(block, diagram.data.elements);
        trimmed ||= diagram.trimmed;
        kind = diagram.kind;
      }
      const count = block.parts.filter((el) => !isBoundText(el)).length;
      summaryLines.push(`Diagram (${kind}, ${count} element${count === 1 ? "" : "s"})`);
      if (spec.x == null && spec.y == null) block.auto = true;
      else placeBlock(block.parts, { x: numberIn(spec.x ?? 0, "x"), y: numberIn(spec.y ?? 0, "y") });
    } else {
      draw(block);
      block.auto = spec.x == null && spec.y == null && !["line", "freedraw", "highlighter", "arrow"].includes(String(spec.type));
    }
  }

  // Explicit frames reserve their own area. Find a spot *inside* for children
  // without coordinates, otherwise Excalidraw would clip them out of view.
  const frameBlocks = blocks.filter((b) => b.spec.type === "frame");
  const explicit = frameBlocks.filter(({ spec }) => ["x", "y", "width", "height"].some((key) => spec[key] != null));
  for (const frame of explicit) {
    const box = frameBox(frame.spec, []);
    const children = blocks.filter((b) => b.frameId === frame.id);
    const obstacles = children.filter((b) => b.parts.length && !b.auto).map((b) => drawingBounds(b.parts));
    for (const child of children.filter((b) => b.auto)) {
      const size = drawingBounds(child.parts);
      const origin = { x: box.x + FRAME_PADDING, y: box.y + FRAME_TOP_PADDING };
      const pos = findFreeSpot(origin, size, obstacles);
      if (!containsBox(box, { ...size, ...pos })) throw new WhiteboardEditError("Enlarge the frame or omit its size to fit the diagram.");
      placeBlock(child.parts, pos);
      child.auto = false;
      obstacles.push({ ...size, ...pos });
    }
  }

  // Reserve explicit geometry first, even when automatic blocks were requested first.
  let occupied = unionBoxes([
    ...explicit.map(({ spec }) => frameBox(spec, [])),
    ...blocks.filter((b) => !b.auto && b.parts.length).map((b) => drawingBounds(b.parts)),
  ]);
  const placeNext = (parts: WhiteboardElement[]) => {
    if (occupied) {
      const x = occupied.x + occupied.width + 120;
      const box = drawingBounds(parts);
      placeBlock(parts, x + box.width <= 50_000 ? { x, y: occupied.y } : { x: occupied.x, y: occupied.y + occupied.height + 120 });
    }
    occupied = unionBoxes([...(occupied ? [occupied] : []), drawingBounds(parts)]);
  };
  for (const block of blocks) if (block.auto) placeNext(block.parts);
  if (board) placeNext(board.data.elements);
  // All positions are now final, including the endpoints in translated blocks.
  for (const connector of connectors) draw(connector);
  for (const [type, count] of counts) summaryLines.push(`- ${type}: ×${count}`);
  for (const block of frameBlocks) {
    const { spec, id } = block;
    const name = typeof spec.name === "string" && sanitizeText(spec.name, 120);
    if (!name) throw new WhiteboardEditError("A frame needs a name.");
    const children = blocks.filter((b) => b.frameId === id).flatMap((b) => b.parts);
    const box = frameBox(spec, children);
    assign(block, convertSkeletons([{ id, type: "frame", name, ...box, children: [], locked: spec.locked === true }]));
    const count = children.filter((el) => !isBoundText(el)).length;
    summaryLines.push(`Frame "${name.replace(/\n/g, " ")}" (${count} item${count === 1 ? "" : "s"})`);
  }

  const elements = blocks.flatMap((b) => b.parts);
  if (board) {
    elements.push(...board.data.elements);
    summaryLines.push(...board.summaryLines);
  }
  if (!elements.length && !options.allowEmpty) throw new WhiteboardEditError("Draw at least one element or board item.");
  if (new Set(elements.map((el) => el.id)).size !== elements.length) throw new WhiteboardEditError("Duplicate diagram element ID.");
  checkDrawingBounds(elements);
  const data = JSON.parse(JSON.stringify(sceneToStored({ elements, files, appState }).data)) as StoredWhiteboard;
  verifyPrimitive(request, data.elements);
  try {
    const checked = validateCanvasData("whiteboard", data);
    if (!options.assets && checked.filePaths.length) throw new WhiteboardEditError("Generated whiteboards cannot reference files.");
  } catch (error) {
    if (error instanceof NoteValidationError) throw new WhiteboardEditError(error.message);
    throw error;
  }
  const focusIds = elements.filter((el) => !isBoundText(el)).map((el) => el.id).slice(0, 200);
  return { data, trimmed, summaryLines, focusIds, created: Object.fromEntries(refs) };
}
