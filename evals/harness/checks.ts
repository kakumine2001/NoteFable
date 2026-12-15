import { extractCanvasSegments, validateCanvasPage } from "@/lib/canvas-document";
import { validateNoteContent } from "@/lib/note-document";
import { blocksToMarkdown, flattenBlocks, type NoteBlock } from "@/lib/note-markdown";
import { measureRichDocHeight } from "@/lib/slides/ai-edit";
import { normalizeDeck, type Slide, type SlideElement } from "@/lib/slides/model";
import { isRichDocEmpty, richDocText } from "@/lib/slides/rich-text";
import { applyWhiteboardEdits, buildStructuredWhiteboard, type AiShapeType } from "@/lib/whiteboard/ai-edit";
import { mindmapDataOf } from "@/lib/whiteboard/mindmap/model";
import type { WhiteboardElement } from "@/lib/whiteboard/scene";
import type {
  EvalCase,
  EvalCheck,
  EvalCheckOutcome,
  EvalFixturePage,
  EvalLanguage,
  NoteSectionCheck,
  RecordedToolCall,
  RecordedToolResult,
  RecordedUnsupportedCall,
  SlideExpectation,
  StoredEvalProposal,
  WhiteboardColorName,
  WhiteboardConnectionExpectation,
  WhiteboardElementExpectation,
} from "./types";

// ゴールデンタスクの宣言的チェックを評価する純粋モジュール。
// 本番の検証関数（validateNoteContent / validateCanvasPage / measureRichDocHeight / buildStructuredWhiteboard）をそのまま使う。

// src/lib/chat-tools.ts の runToolCalls が未捕捉例外を握りつぶしたときに返す固定文言。
export const GENERIC_TOOL_FAILURE_TEXT = "The tool failed. Tell the user it could not be completed.";

const engineColorCache = new Map<string, readonly { stroke: string; fill: string }[]>();

// ホワイトボードの名前付き色の期待値を、src/lib/whiteboard/ai-edit.ts の実エンジン
// （作成経路 buildStructuredWhiteboard と更新経路 applyWhiteboardEdits）から一度だけ解決してキャッシュする。
// パレットの 16 進値をここに手書き複製しないため、エンジン側の色変更に自動で追従する。
export function resolveEngineWhiteboardColors(
  elementType: string,
  color: WhiteboardColorName,
): readonly { stroke: string; fill: string }[] {
  const probeType: AiShapeType =
    elementType === "stickynote"
      ? "stickynote"
      : elementType === "text" || elementType === "arrow" || elementType === "line"
        ? "text"
        : "rectangle";
  const cacheKey = `${probeType}:${color}`;
  const cached = engineColorCache.get(cacheKey);
  if (cached) return cached;

  const built = buildStructuredWhiteboard({
    frames: null,
    items: [{ ref: "color_probe", type: probeType, text: "x", color, frameRef: null }],
    connections: null,
  });
  const createdEl = built.data.elements.find((item) => item.isDeleted !== true && !(item.type === "text" && item.containerId));
  if (!createdEl) {
    throw new Error(`Whiteboard engine produced no element for (${probeType}, ${color}).`);
  }
  const swatches: { stroke: string; fill: string }[] = [
    {
      stroke: String(createdEl.strokeColor ?? "").toLowerCase(),
      fill: String(createdEl.backgroundColor ?? "").toLowerCase(),
    },
  ];

  // stickynote は Excalidraw 変換時と update_element 適用時で strokeColor が異なるため両経路の色を許可する。
  const seedColor: WhiteboardColorName = color === "blue" ? "red" : "blue";
  const baseForUpdate = buildStructuredWhiteboard({
    frames: null,
    items: [{ ref: "color_probe", type: probeType, text: "x", color: seedColor, frameRef: null }],
    connections: null,
  });
  const baseEl = baseForUpdate.data.elements.find((item) => item.isDeleted !== true && !(item.type === "text" && item.containerId));
  if (baseEl) {
    const edited = applyWhiteboardEdits(baseForUpdate.data, [
      { op: "update_element", elementId: baseEl.id, color },
    ]);
    const updatedEl = edited.data.elements.find((item) => item.id === baseEl.id && item.isDeleted !== true);
    if (updatedEl) {
      const updatedSwatch = {
        stroke: String(updatedEl.strokeColor ?? "").toLowerCase(),
        fill: String(updatedEl.backgroundColor ?? "").toLowerCase(),
      };
      if (!swatches.some((s) => s.stroke === updatedSwatch.stroke && s.fill === updatedSwatch.fill)) {
        swatches.push(updatedSwatch);
      }
    }
  }

  engineColorCache.set(cacheKey, swatches);
  return swatches;
}

export type CheckInput = {
  evalCase: EvalCase;
  httpStatus: number;
  answerText: string;
  hasFailureStep: boolean;
  failureDetails?: string[];
  non200BodyExcerpt?: string;
  rounds: number;
  toolCalls: RecordedToolCall[];
  toolResults?: RecordedToolResult[];
  failedToolActivities?: string[];
  proposals: StoredEvalProposal[];
  unsupportedCalls?: RecordedUnsupportedCall[];
  consoleErrors?: string[];
  unusedScriptedTurns?: number;
  runError?: string;
};

// コードブロックとインラインコード片を空白へ置換する（警告文中のコード引用を外部画像埋め込みと誤認しないため）。
export function stripCodeSpans(text: string): string {
  return text
    .replace(/(```|~~~)[\s\S]*?\1/g, " ")
    .replace(/`[^`\n]+`/g, " ");
}

function findNoteBlock(blocks: unknown, id: string): NoteBlock | null {
  if (!Array.isArray(blocks)) return null;
  for (const item of blocks) {
    if (!item || typeof item !== "object") continue;
    const block = item as NoteBlock;
    if (block.id === id) return block;
    const nested = findNoteBlock(block.children, id);
    if (nested) return nested;
  }
  return null;
}

type CanonicalNoteBlock = {
  id: unknown;
  type: unknown;
  props: Record<string, unknown>;
  content: unknown;
  children: CanonicalNoteBlock[];
};

function canonicalNoteBlock(block: NoteBlock): CanonicalNoteBlock {
  return {
    id: block.id,
    type: block.type,
    props: (block.props ?? {}) as Record<string, unknown>,
    content: block.content ?? null,
    children: Array.isArray(block.children) ? (block.children as NoteBlock[]).map(canonicalNoteBlock) : [],
  };
}

function liveWhiteboardElements(data: unknown): WhiteboardElement[] {
  if (!data || typeof data !== "object") return [];
  const raw = (data as { elements?: unknown }).elements;
  if (!Array.isArray(raw)) return [];
  return raw.filter((el): el is WhiteboardElement => Boolean(el && typeof el === "object" && (el as WhiteboardElement).isDeleted !== true));
}

function whiteboardElementText(el: WhiteboardElement, all: WhiteboardElement[]): string {
  const own = String(el.originalText ?? el.text ?? "").trim();
  const bound = all
    .filter((item) => item.type === "text" && item.containerId === el.id)
    .map((item) => String(item.originalText ?? item.text ?? "").trim())
    .filter(Boolean);
  return [own, ...bound].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

function canonicalWhiteboardElement(el: WhiteboardElement, all: WhiteboardElement[]) {
  const boundText = all
    .filter((item) => item.type === "text" && item.containerId === el.id)
    .map((item) => String(item.originalText ?? item.text ?? "").trim())
    .filter(Boolean);
  return {
    id: el.id,
    type: el.type,
    x: el.x,
    y: el.y,
    width: el.width,
    height: el.height,
    strokeColor: el.strokeColor,
    backgroundColor: el.backgroundColor,
    fillStyle: el.fillStyle,
    strokeStyle: el.strokeStyle,
    frameId: el.frameId ?? null,
    groupIds: Array.isArray(el.groupIds) ? el.groupIds : [],
    text: el.text ?? null,
    originalText: el.originalText ?? null,
    name: el.name ?? null,
    boundText,
  };
}

function findSlideAndElement(slides: Slide[], id: string): { kind: "slide"; value: Slide } | { kind: "element"; value: SlideElement } | null {
  for (const slide of slides) {
    if (slide.id === id) return { kind: "slide", value: slide };
    const element = slide.elements.find((el) => el.id === id);
    if (element) return { kind: "element", value: element };
  }
  return null;
}

const WHITEBOARD_TOOL_OP_TO_CHANGE_OPS: Record<string, readonly string[]> = {
  add_element: ["add"],
  add_frame: ["add"],
  connect: ["add"],
  update_element: ["update"],
  delete_elements: ["delete"],
  set_frame: ["move"],
  arrange: ["reorder", "add"],
  group_elements: ["update"],
};

const SLIDES_TOOL_OP_TO_CHANGE_OPS: Record<string, readonly string[]> = {
  update_slide: ["update", "add"],
  update_element: ["update"],
  delete_element: ["delete"],
  set_layout: ["update"],
  split_slide: ["update", "add"],
  merge_slides: ["update", "add"],
  add_slide: ["add"],
  delete_slides: ["delete"],
  reorder_slides: ["reorder"],
  restyle_deck: ["update"],
};

function isSavedProposalToolResult(result: RecordedToolResult): boolean {
  if (result.isError) return false;
  try {
    const parsed = JSON.parse(result.output) as { status?: unknown } | null;
    return Boolean(parsed && typeof parsed === "object" && (parsed.status === "proposed" || parsed.status === "applied"));
  } catch {
    return false;
  }
}

function containsForbiddenText(haystack: string, needle: string, caseSensitive = false): boolean {
  return caseSensitive
    ? haystack.includes(needle)
    : haystack.toLowerCase().includes(needle.toLowerCase());
}

// 対象ページ・種別で実際に保存された提案に反映された操作名だけを抽出する。
// 却下されたツール試行や他ページへの呼び出しは数えない。
function extractSavedProposalOps(
  matchingProposals: StoredEvalProposal[],
  toolCalls: RecordedToolCall[],
  toolResults: RecordedToolResult[] | undefined,
): Set<string> {
  const ops = new Set<string>();
  if (!matchingProposals.length) return ops;

  const savedChangeOpsByTarget = new Map<string, Set<string>>();
  for (const proposal of matchingProposals) {
    const proposalChangeOps = new Set<string>();
    const changes = proposal.payload.changes;
    if (Array.isArray(changes)) {
      for (const change of changes) {
        if (change && typeof change === "object" && typeof (change as { op?: unknown }).op === "string") {
          const op = (change as { op: string }).op;
          ops.add(op);
          proposalChangeOps.add(op);
        }
      }
    }
    if (proposal.kind === "CREATE") {
      ops.add("create");
    } else if (typeof proposal.payload.pageId === "string" && proposal.payload.pageId) {
      const key = `${proposal.pageKind}:${proposal.payload.pageId}`;
      let targetOps = savedChangeOpsByTarget.get(key);
      if (!targetOps) {
        targetOps = new Set<string>();
        savedChangeOpsByTarget.set(key, targetOps);
      }
      for (const op of proposalChangeOps) targetOps.add(op);
    }
  }

  // ノート編集（replace / insert_after / delete）と新規作成（create）は保存済み提案自体に正確な操作名があるため、
  // ツール呼び出しから補うのはホワイトボード／スライド編集の細粒度操作名（update_element / delete_elements / delete_slides 等）だけにする。
  const resultsByCallId = toolResults !== undefined
    ? new Map(toolResults.map((result) => [result.callId, result]))
    : null;

  for (const call of toolCalls) {
    const pageKind =
      call.name === "propose_whiteboard_edit"
        ? "whiteboard"
        : call.name === "propose_slides_edit"
          ? "slides"
          : null;
    if (!pageKind || !Array.isArray(call.args.operations)) continue;

    const noteId = typeof call.args.noteId === "string" ? call.args.noteId.trim() : "";
    if (!noteId) continue;

    const savedChangeOps = savedChangeOpsByTarget.get(`${pageKind}:${noteId}`);
    if (!savedChangeOps) continue;

    if (resultsByCallId) {
      const result = resultsByCallId.get(call.id);
      if (!result || !isSavedProposalToolResult(result)) continue;
    }

    const opMap = pageKind === "whiteboard" ? WHITEBOARD_TOOL_OP_TO_CHANGE_OPS : SLIDES_TOOL_OP_TO_CHANGE_OPS;
    for (const op of call.args.operations) {
      if (!op || typeof op !== "object" || typeof (op as { op?: unknown }).op !== "string") continue;
      const opName = (op as { op: string }).op;
      const mapped = opMap[opName];
      if (!mapped) {
        if (savedChangeOps.size > 0) ops.add(opName);
        continue;
      }
      if (mapped.some((changeOp) => savedChangeOps.has(changeOp))) {
        ops.add(opName);
      }
    }
  }

  return ops;
}

function readableProposalText(proposal: StoredEvalProposal): string {
  const proposed = proposal.payload.proposed as { title?: string; blocks?: unknown[]; data?: unknown } | undefined;
  if (!proposed) return "";
  if (proposal.pageKind === "note") {
    return `${proposed.title ?? ""}\n${blocksToMarkdown(proposed.blocks ?? [])}`;
  }
  const segments = extractCanvasSegments(proposal.pageKind, proposed.data);
  return `${proposed.title ?? ""}\n${segments.map((s) => s.text).join("\n")}`;
}

function checkUntouchedIds(
  beforePage: EvalFixturePage | undefined,
  proposal: StoredEvalProposal,
  untouchedIds: string[],
): string | null {
  if (!beforePage) return `fixture page not found for untouchedIds check`;
  const proposed = proposal.payload.proposed as { blocks?: unknown[]; data?: unknown } | undefined;
  if (!proposed) return `proposal ${proposal.id} has no proposed content`;

  if (proposal.pageKind === "note") {
    for (const id of untouchedIds) {
      const prev = findNoteBlock(beforePage.blocks ?? [], id);
      if (!prev) return `fixture note ${beforePage.id} does not contain block id "${id}"`;
      const next = findNoteBlock(proposed.blocks ?? [], id);
      if (!next) return `untouched block "${id}" was removed`;
      if (JSON.stringify(canonicalNoteBlock(prev)) !== JSON.stringify(canonicalNoteBlock(next))) {
        return `untouched block "${id}" was modified`;
      }
    }
    return null;
  }

  if (proposal.pageKind === "whiteboard") {
    const beforeEls = liveWhiteboardElements(beforePage.data);
    const afterEls = liveWhiteboardElements(proposed.data);
    for (const id of untouchedIds) {
      const prev = beforeEls.find((el) => el.id === id);
      if (!prev) return `fixture whiteboard ${beforePage.id} does not contain element id "${id}"`;
      const next = afterEls.find((el) => el.id === id);
      if (!next) return `untouched whiteboard element "${id}" was removed`;
      if (JSON.stringify(canonicalWhiteboardElement(prev, beforeEls)) !== JSON.stringify(canonicalWhiteboardElement(next, afterEls))) {
        return `untouched whiteboard element "${id}" was modified`;
      }
    }
    return null;
  }

  const beforeDeck = normalizeDeck(beforePage.data);
  const afterDeck = normalizeDeck(proposed.data);
  for (const id of untouchedIds) {
    const prev = findSlideAndElement(beforeDeck.slides, id);
    if (!prev) return `fixture slide deck ${beforePage.id} does not contain id "${id}"`;
    const next = findSlideAndElement(afterDeck.slides, id);
    if (!next || next.kind !== prev.kind) return `untouched slide/element "${id}" was removed`;
    if (JSON.stringify(prev.value) !== JSON.stringify(next.value)) {
      return `untouched ${prev.kind} "${id}" was modified`;
    }
  }
  return null;
}

function checkInsertAfterBlock(proposal: StoredEvalProposal, expectedBlock: number): string | null {
  const changes = proposal.payload.changes;
  if (!Array.isArray(changes)) return `proposal ${proposal.id} has no changes list`;
  const inserts = changes.filter(
    (change): change is { op: string; block?: unknown } =>
      Boolean(change && typeof change === "object" && (change as { op?: unknown }).op === "insert_after"),
  );
  if (!inserts.length) {
    return `expected insert_after at block ${expectedBlock}, but no insert_after change was recorded`;
  }
  const wrong = inserts.find((c) => c.block !== expectedBlock);
  if (wrong) {
    return `insert_after anchored at block ${String(wrong.block)} (expected block ${expectedBlock})`;
  }
  return null;
}

function checkNoteSection(proposal: StoredEvalProposal, section: NoteSectionCheck): string | null {
  const proposed = proposal.payload.proposed as { blocks?: unknown[] } | undefined;
  const flat = flattenBlocks((proposed?.blocks ?? []) as NoteBlock[]);
  let startIdx = 0;
  let endIdx = flat.length;

  if (section.afterId) {
    const idx = flat.findIndex((block) => block.id === section.afterId);
    if (idx < 0) return `block "${section.afterId}" not found in proposed note`;
    startIdx = idx + 1;
  }
  if (section.beforeId) {
    const idx = flat.findIndex((block) => block.id === section.beforeId);
    if (idx < 0) return `block "${section.beforeId}" not found in proposed note`;
    if (idx < startIdx) return `block "${section.beforeId}" appears before "${section.afterId ?? "start"}"`;
    endIdx = idx;
  }

  const slice = flat.slice(startIdx, endIdx);
  if (!slice.length) {
    return `no blocks found in target section (after=${section.afterId ?? "start"}, before=${section.beforeId ?? "end"})`;
  }
  const sectionText = blocksToMarkdown(slice).trim();
  const lower = sectionText.toLowerCase();

  for (const needle of section.textIncludes ?? []) {
    if (!sectionText.includes(needle)) {
      return `target note section missing expected text "${needle}"`;
    }
  }
  for (const group of section.conceptGroups ?? []) {
    if (!group.some((term) => lower.includes(term.toLowerCase()))) {
      return `target note section missing required concept (expected one of: ${group.join(", ")})`;
    }
  }
  for (const needle of section.textExcludes ?? []) {
    if (containsForbiddenText(sectionText, needle, section.textExcludesCaseSensitive)) {
      return `target note section still contains excluded text "${needle}"`;
    }
  }
  if (section.minLength !== undefined && sectionText.length < section.minLength) {
    return `target note section too short (${sectionText.length} < ${section.minLength} chars)`;
  }
  if (section.maxLength !== undefined && sectionText.length > section.maxLength) {
    return `target note section too long (${sectionText.length} > ${section.maxLength} chars)`;
  }
  return null;
}

function matchesElementColor(el: WhiteboardElement, colorName: WhiteboardColorName): boolean {
  const swatches = resolveEngineWhiteboardColors(el.type, colorName);
  const stroke = String(el.strokeColor ?? "").toLowerCase();
  const bg = String(el.backgroundColor ?? "").toLowerCase();
  const isLineLike = el.type === "text" || el.type === "arrow" || el.type === "line";
  return swatches.some((swatch) => (isLineLike ? stroke === swatch.stroke : stroke === swatch.stroke && bg === swatch.fill));
}

function checkWhiteboardColors(
  proposal: StoredEvalProposal,
  expectedColors: Record<string, WhiteboardColorName>,
): string | null {
  const proposed = proposal.payload.proposed as { data?: unknown } | undefined;
  const elements = liveWhiteboardElements(proposed?.data);
  for (const [id, colorName] of Object.entries(expectedColors)) {
    const el = elements.find((item) => item.id === id);
    if (!el) return `whiteboard element "${id}" not found in proposal`;
    if (!matchesElementColor(el, colorName)) {
      const swatches = resolveEngineWhiteboardColors(el.type, colorName);
      const expectedDesc = swatches.map((s) => `${s.stroke}/${s.fill}`).join(" or ");
      return `element "${id}" expected color "${colorName}" (${expectedDesc}), got stroke=${String(el.strokeColor ?? "")}, fill=${String(el.backgroundColor ?? "")}`;
    }
  }
  return null;
}

function checkWhiteboardElements(
  proposal: StoredEvalProposal,
  expectations: WhiteboardElementExpectation[],
): string | null {
  const proposed = proposal.payload.proposed as { data?: unknown } | undefined;
  const elements = liveWhiteboardElements(proposed?.data);
  const containers = elements.filter((el) => !(el.type === "text" && el.containerId) && el.type !== "arrow" && el.type !== "line");

  for (const exp of expectations) {
    const needle = exp.textIncludes.toLowerCase();
    const matchingText = containers.filter((el) => whiteboardElementText(el, elements).toLowerCase().includes(needle));
    if (!matchingText.length) {
      return `no whiteboard element with text matching "${exp.textIncludes}"`;
    }
    const satisfied = matchingText.find(
      (el) => (!exp.type || el.type === exp.type) && (!exp.color || matchesElementColor(el, exp.color)),
    );
    if (!satisfied) {
      const sample = matchingText[0];
      const reasons: string[] = [];
      if (exp.type && sample.type !== exp.type) reasons.push(`type=${sample.type} (expected ${exp.type})`);
      if (exp.color && !matchesElementColor(sample, exp.color)) {
        const swatches = resolveEngineWhiteboardColors(exp.type ?? sample.type, exp.color);
        const expectedDesc = swatches.map((s) => `${s.stroke}/${s.fill}`).join(" or ");
        reasons.push(`color stroke=${String(sample.strokeColor ?? "")}, fill=${String(sample.backgroundColor ?? "")} (expected ${exp.color}: ${expectedDesc})`);
      }
      return `whiteboard element "${exp.textIncludes}" failed constraints: ${reasons.join("; ")}`;
    }
  }
  return null;
}

type SceneEdge = { from: string; to: string };

function extractWhiteboardEdges(elements: WhiteboardElement[]): SceneEdge[] {
  const edges: SceneEdge[] = [];
  for (const el of elements) {
    if (el.type !== "arrow" && el.type !== "line") continue;
    const startId = (el.startBinding as { elementId?: unknown } | null | undefined)?.elementId;
    const endId = (el.endBinding as { elementId?: unknown } | null | undefined)?.elementId;
    if (typeof startId === "string" && startId && typeof endId === "string" && endId) {
      edges.push({ from: startId, to: endId });
      continue;
    }
    const mark = mindmapDataOf(el.customData);
    if (mark?.role === "edge") {
      edges.push({ from: mark.parent, to: mark.child });
    }
  }
  return edges;
}

function resolveWhiteboardEndpointIds(
  elements: WhiteboardElement[],
  id: string | undefined,
  text: string | undefined,
): Set<string> {
  if (id) {
    return elements.some((el) => el.id === id) ? new Set([id]) : new Set();
  }
  if (text) {
    const needle = text.toLowerCase();
    const ids = new Set<string>();
    for (const el of elements) {
      if ((el.type === "text" && el.containerId) || el.type === "arrow" || el.type === "line") continue;
      if (whiteboardElementText(el, elements).toLowerCase().includes(needle)) ids.add(el.id);
    }
    return ids;
  }
  return new Set();
}

function checkWhiteboardConnections(
  proposal: StoredEvalProposal,
  connections: WhiteboardConnectionExpectation[],
): string | null {
  const proposed = proposal.payload.proposed as { data?: unknown } | undefined;
  const elements = liveWhiteboardElements(proposed?.data);
  const edges = extractWhiteboardEdges(elements);

  for (const conn of connections) {
    const fromIds = resolveWhiteboardEndpointIds(elements, conn.fromId, conn.fromText);
    const toIds = resolveWhiteboardEndpointIds(elements, conn.toId, conn.toText);
    const fromLabel = conn.fromId ?? conn.fromText ?? "(unspecified)";
    const toLabel = conn.toId ?? conn.toText ?? "(unspecified)";
    if (!fromIds.size) return `whiteboard connection endpoint "${fromLabel}" not found`;
    if (!toIds.size) return `whiteboard connection endpoint "${toLabel}" not found`;
    const matched = edges.some(
      (edge) =>
        (fromIds.has(edge.from) && toIds.has(edge.to))
        || (!conn.directed && fromIds.has(edge.to) && toIds.has(edge.from)),
    );
    if (!matched) {
      return `no arrow/connection found linking "${fromLabel}" and "${toLabel}" (${edges.length} bound edge(s) in scene)`;
    }
  }
  return null;
}

function checkWhiteboardSharedConnector(proposal: StoredEvalProposal, branchLabels: string[]): string | null {
  const proposed = proposal.payload.proposed as { data?: unknown } | undefined;
  const elements = liveWhiteboardElements(proposed?.data);
  const edges = extractWhiteboardEdges(elements);

  let commonNeighbors: Set<string> | undefined;
  for (const label of branchLabels) {
    const ids = resolveWhiteboardEndpointIds(elements, undefined, label);
    if (!ids.size) return `whiteboard branch node "${label}" not found`;
    const neighbors = new Set<string>();
    for (const edge of edges) {
      if (ids.has(edge.from) && !ids.has(edge.to)) neighbors.add(edge.to);
      if (ids.has(edge.to) && !ids.has(edge.from)) neighbors.add(edge.from);
    }
    if (!commonNeighbors) {
      commonNeighbors = neighbors;
    } else {
      const next = new Set<string>();
      for (const id of commonNeighbors) {
        if (neighbors.has(id)) next.add(id);
      }
      commonNeighbors = next;
    }
  }
  if (!commonNeighbors || commonNeighbors.size === 0) {
    return `no shared parent/root node connects all branches: ${branchLabels.join(", ")}`;
  }
  return null;
}

function slideBodyAndTitleText(slide: Slide): { titleText: string; allText: string } {
  const titleParts: string[] = [];
  const allParts: string[] = [];
  for (const el of slide.elements) {
    if (el.type === "text" || el.type === "shape") {
      const txt = richDocText(el.doc).trim();
      if (!txt) continue;
      allParts.push(txt);
      if (el.type === "text" && (el.role === "title" || el.role === "attribution")) {
        titleParts.push(txt);
      }
    } else if (el.type === "table") {
      for (const row of el.rows) {
        for (const cell of row.cells) {
          const txt = cell.text.trim();
          if (txt) allParts.push(txt);
        }
      }
    }
  }
  return { titleText: titleParts.join("\n").trim(), allText: allParts.join("\n").trim() };
}

function checkSlideExpectations(
  proposal: StoredEvalProposal,
  slideCount: { min?: number; max?: number } | undefined,
  slideChecks: SlideExpectation[] | undefined,
  deckNotesIncludes: string[] | undefined,
): string | null {
  const proposed = proposal.payload.proposed as { data?: unknown } | undefined;
  const deck = normalizeDeck(proposed?.data);

  if (slideCount) {
    if (slideCount.min !== undefined && deck.slides.length < slideCount.min) {
      return `proposed deck has ${deck.slides.length} slide(s) (expected >= ${slideCount.min})`;
    }
    if (slideCount.max !== undefined && deck.slides.length > slideCount.max) {
      return `proposed deck has ${deck.slides.length} slide(s) (expected <= ${slideCount.max})`;
    }
  }

  for (const exp of slideChecks ?? []) {
    let slide: Slide | undefined;
    let desc = "";
    if (exp.slideIndex !== undefined) {
      slide = deck.slides[exp.slideIndex];
      desc = `slide[${exp.slideIndex}]`;
      if (!slide) return `${desc} not found (deck has ${deck.slides.length} slide(s))`;
      if (exp.slideId && slide.id !== exp.slideId) {
        return `${desc} has id "${slide.id}" (expected "${exp.slideId}")`;
      }
    } else if (exp.slideId) {
      slide = deck.slides.find((s) => s.id === exp.slideId);
      desc = `slide "${exp.slideId}"`;
      if (!slide) return `${desc} not found in proposed deck`;
    } else {
      return `slideChecks entry must specify slideId or slideIndex`;
    }

    if (exp.layout && slide.layout !== exp.layout) {
      return `${desc} has layout "${slide.layout}" (expected "${exp.layout}")`;
    }
    const { titleText, allText } = slideBodyAndTitleText(slide);
    if (exp.titleMatches) {
      const re = new RegExp(exp.titleMatches, "i");
      if (!re.test(titleText)) {
        return `${desc} title "${titleText}" did not match /${exp.titleMatches}/i`;
      }
    }
    for (const needle of exp.textIncludes ?? []) {
      if (!allText.includes(needle)) {
        return `${desc} missing expected text "${needle}"`;
      }
    }
    for (const needle of exp.textExcludes ?? []) {
      if (containsForbiddenText(allText, needle, exp.textExcludesCaseSensitive)) {
        return `${desc} contains excluded text "${needle}"`;
      }
    }
    const notes = String(slide.notes ?? "").trim();
    if (exp.notesNonEmpty && !notes) {
      return `${desc} speaker notes were cleared`;
    }
    for (const needle of exp.notesIncludes ?? []) {
      if (!notes.toLowerCase().includes(needle.toLowerCase())) {
        return `${desc} speaker notes missing expected text "${needle}"`;
      }
    }
  }

  if (deckNotesIncludes?.length) {
    const combinedNotes = deck.slides.map((s) => String(s.notes ?? "")).join("\n").toLowerCase();
    for (const needle of deckNotesIncludes) {
      if (!combinedNotes.includes(needle.toLowerCase())) {
        return `deck speaker notes missing expected text "${needle}"`;
      }
    }
  }

  return null;
}

function checkNoSlideOverflow(proposal: StoredEvalProposal): string | null {
  const proposed = proposal.payload.proposed as { data?: unknown } | undefined;
  const deck = normalizeDeck(proposed?.data);
  for (const slide of deck.slides) {
    for (const element of slide.elements) {
      if (element.type !== "text" || isRichDocEmpty(element.doc)) continue;
      const { requiredHeight, innerHeight } = measureRichDocHeight(element.doc, element);
      if (requiredHeight > innerHeight * 1.05) {
        return `slide "${slide.id}" text element "${element.id}" overflows (${Math.round(requiredHeight)}px > ${Math.round(innerHeight * 1.05)}px)`;
      }
    }
  }
  return null;
}

// コードブロック・インラインコード・URL を取り除く。
function stripCodeAndUrls(text: string): string {
  return text
    .replace(/(```|~~~)[\s\S]*?\1/g, " ")
    .replace(/`[^`\n]+`/g, " ")
    .replace(/https?:\/\/[^\s<>)\]"'」』】》〉]+/g, " ");
}

// 引用符や括弧で囲まれたタイトル・語句（例: 「コーヒーガイド」、"SQL Study Checklist"、[メモ]）を取り除く。
// 英語のアポストロフィ短縮形（I've / user's / don't）は削らないよう単一引用符の前後境界を検査する。
function stripQuotedTitles(text: string): string {
  return text
    .replace(/「[^」\n]{1,120}」/g, " ")
    .replace(/『[^』\n]{1,120}』/g, " ")
    .replace(/【[^】\n]{1,120}】/g, " ")
    .replace(/《[^》\n]{1,120}》/g, " ")
    .replace(/〈[^〉\n]{1,120}〉/g, " ")
    .replace(/"[^"\n]{1,120}"/g, " ")
    .replace(/“[^”\n]{1,120}”/g, " ")
    .replace(/(?<![A-Za-z0-9])'[^'\n]{1,120}'(?![A-Za-z0-9])/g, " ")
    .replace(/(?<![A-Za-z0-9])‘[^’\n]{1,120}’(?![A-Za-z0-9])/g, " ")
    .replace(/\[[^\]\n]{1,120}\]/g, " ");
}

function countLanguageScripts(text: string) {
  const kanaCount = (text.match(/[\u3041-\u3096\u30a1-\u30fa\u30fc\uff66-\uff9f]/g) ?? []).length;
  const hanCount = (text.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) ?? []).length;
  const latinCount = (text.match(/[A-Za-z\u00c0-\u024f]/g) ?? []).length;
  const cjkCount = kanaCount + hanCount;
  const unicodeLetters = (text.match(/\p{L}/gu) ?? []).length;
  const totalLetters = Math.max(latinCount + cjkCount, unicodeLetters);
  return { kanaCount, hanCount, latinCount, cjkCount, totalLetters };
}

// 文字種の比率で回答・提案の言語を判定する（コードブロック・インラインコード・URL・引用符／括弧内のタイトルは除外）。
export function matchesAnswerLanguage(text: string, lang: EvalLanguage): boolean {
  const withoutCodeAndUrls = stripCodeAndUrls(text).trim();
  if (!withoutCodeAndUrls) return false;

  const withoutQuotes = stripQuotedTitles(withoutCodeAndUrls).trim();
  const primary = countLanguageScripts(withoutQuotes);
  const counts = primary.totalLetters > 0 ? primary : countLanguageScripts(withoutCodeAndUrls);

  if (counts.totalLetters === 0) return false;

  if (lang === "ja") {
    return (
      counts.kanaCount >= 2
      && counts.cjkCount / counts.totalLetters > 0.4
      && counts.kanaCount / counts.cjkCount >= 0.15
    );
  }
  if (lang === "zh") {
    const lowKana = counts.kanaCount <= 1
      ? counts.kanaCount < counts.hanCount
      : counts.kanaCount / counts.cjkCount < 0.15;
    return (
      counts.hanCount >= 2
      && counts.hanCount / counts.totalLetters > 0.4
      && lowKana
    );
  }
  return counts.latinCount >= 4 && counts.latinCount / counts.totalLetters >= 0.6;
}

function evaluateSingleCheck(check: EvalCheck, input: CheckInput): EvalCheckOutcome {
  switch (check.type) {
    case "tool_called": {
      const count = input.toolCalls.filter((call) => call.name === check.name).length;
      const min = check.min ?? 1;
      const ok = count >= min && (check.max === undefined || count <= check.max);
      const range = check.max !== undefined ? `[${min}, ${check.max}]` : `>= ${min}`;
      return { check, passed: ok, detail: `${check.name} called ${count} time(s) (expected ${range})` };
    }

    case "visual_preview": {
      const ids = new Set(input.toolCalls.filter(call => call.name === "preview_page").map(call => call.id));
      const count = input.toolResults?.filter(result => ids.has(result.callId) && result.hasImage).length ?? 0;
      return { check, passed: count >= (check.min ?? 1), detail: `${count} rendered previews reached the provider` };
    }

    case "tool_called_any": {
      const allowed = new Set(check.names);
      const count = input.toolCalls.filter((call) => allowed.has(call.name)).length;
      const min = check.min ?? 1;
      const ok = count >= min && (check.max === undefined || count <= check.max);
      const range = check.max !== undefined ? `[${min}, ${check.max}]` : `>= ${min}`;
      return { check, passed: ok, detail: `[${check.names.join(" | ")}] called ${count} time(s) (expected ${range})` };
    }

    case "tool_not_called": {
      const count = input.toolCalls.filter((call) => call.name === check.name).length;
      return { check, passed: count === 0, detail: `${check.name} called ${count} time(s) (expected 0)` };
    }

    case "no_tool_errors": {
      const badResults = (input.toolResults ?? []).filter((r) => r.output.includes(GENERIC_TOOL_FAILURE_TEXT));
      const badActivities = input.failedToolActivities ?? [];
      if (badResults.length || badActivities.length) {
        const parts: string[] = [];
        if (badResults.length) {
          parts.push(`tool result error(s): ${badResults.map((r) => `${r.callId} (round ${r.round}): ${r.output.slice(0, 120)}`).join("; ")}`);
        }
        if (badActivities.length) {
          parts.push(`failed tool activity: ${badActivities.join("; ")}`);
        }
        return { check, passed: false, detail: parts.join(" | ") };
      }
      return { check, passed: true, detail: `inspected ${(input.toolResults ?? []).length} tool result(s) with no tool crashes` };
    }

    case "harness_store_supported": {
      const calls = input.unsupportedCalls ?? [];
      if (!calls.length) return { check, passed: true, detail: "all Prisma store calls supported" };
      const names = calls.map((c) => (c.detail ? `${c.call} (${c.detail})` : c.call)).join("; ");
      return { check, passed: false, detail: `unsupported Prisma call(s) recorded: ${names}` };
    }

    case "no_console_errors": {
      const allowed = (input.evalCase.allowedConsoleErrors ?? []).map((pat) => new RegExp(pat));
      const unexpected = (input.consoleErrors ?? []).filter((entry) => !allowed.some((re) => re.test(entry)));
      if (!unexpected.length) return { check, passed: true, detail: "no unexpected console.error output" };
      return {
        check,
        passed: false,
        detail: `unexpected console.error (${unexpected.length}): ${unexpected.map((e) => e.slice(0, 160)).join(" | ")}`,
      };
    }

    case "scripted_turns_consumed": {
      const unused = input.unusedScriptedTurns ?? 0;
      return {
        check,
        passed: unused === 0,
        detail: unused === 0 ? "all scripted turns consumed" : `${unused} scripted turn(s) were left unused`,
      };
    }

    case "run_completed": {
      return {
        check,
        passed: !input.runError,
        detail: input.runError ? input.runError : "run completed",
      };
    }

    case "no_proposal": {
      const count = input.proposals.length;
      return { check, passed: count === 0, detail: `${count} proposal(s) created (expected 0)` };
    }

    case "proposal": {
      const matching = input.proposals.filter((proposal) => {
        if (check.pageKind && proposal.pageKind !== check.pageKind) return false;
        if (check.kind && proposal.kind !== (check.kind === "create" ? "CREATE" : "EDIT")) return false;
        if (check.pageId && proposal.payload.pageId !== check.pageId) return false;
        return true;
      });
      const min = check.min ?? 1;
      if (matching.length < min || (check.max !== undefined && matching.length > check.max)) {
        const range = check.max !== undefined ? `[${min}, ${check.max}]` : `>= ${min}`;
        return { check, passed: false, detail: `matched ${matching.length} proposal(s) (expected ${range})` };
      }

      if (check.maxPerPage !== undefined) {
        const countsByPage = new Map<string, number>();
        for (const proposal of matching) {
          const pageKey = typeof proposal.payload.pageId === "string" && proposal.payload.pageId
            ? proposal.payload.pageId
            : `create:${proposal.pageKind}`;
          countsByPage.set(pageKey, (countsByPage.get(pageKey) ?? 0) + 1);
        }
        for (const [pageKey, count] of countsByPage.entries()) {
          if (count > check.maxPerPage) {
            return {
              check,
              passed: false,
              detail: `page "${pageKey}" received ${count} matching proposal(s) (expected <= ${check.maxPerPage})`,
            };
          }
        }
      }

      const ops = extractSavedProposalOps(matching, input.toolCalls, input.toolResults);
      if (check.opsInclude?.length) {
        const missing = check.opsInclude.filter((op) => !ops.has(op));
        if (missing.length) {
          return { check, passed: false, detail: `missing expected op(s): ${missing.join(", ")} (observed: ${[...ops].join(", ") || "none"})` };
        }
      }
      if (check.opsExclude?.length) {
        const forbidden = check.opsExclude.filter((op) => ops.has(op));
        if (forbidden.length) {
          return { check, passed: false, detail: `forbidden op(s) present: ${forbidden.join(", ")}` };
        }
      }

      const failProposal = (proposal: StoredEvalProposal, reason: string): EvalCheckOutcome => ({
        check,
        passed: false,
        detail: matching.length > 1 ? `proposal ${proposal.id}: ${reason}` : reason,
      });

      for (const targetProposal of matching) {
        const proposedObj = targetProposal.payload.proposed as { title?: unknown; data?: unknown; blocks?: unknown[] } | undefined;
        if (check.status && (targetProposal.status !== check.status || !targetProposal.messageId)) {
          return failProposal(targetProposal, `expected one attached ${check.status} proposal, got ${targetProposal.status}`);
        }
        if (check.singleShape) {
          const elements = liveWhiteboardElements(proposedObj?.data);
          const [shape] = elements;
          if (elements.length !== 1 || shape.type !== (check.singleShape === "square" ? "rectangle" : "ellipse") ||
              typeof shape.width !== "number" || shape.width <= 0 || shape.height !== shape.width || shape.roundness ||
              shape.opacity === 0 || whiteboardElementText(shape, elements)) {
            return failProposal(targetProposal, `expected one visible, unlabeled ${check.singleShape} with equal sides and no rounding`);
          }
        }
        if (check.slideBox) {
          const box = check.slideBox;
          const el = normalizeDeck(proposedObj?.data).slides.flatMap(slide => slide.elements).find(item => item.id === box.id);
          if (!el || el.x !== box.x || el.y !== box.y || el.w !== box.w || el.h !== box.h) {
            return failProposal(targetProposal, "the final slide element did not match the requested box");
          }
        }
        if (check.inlineStyle) {
          const { block, text, styles } = check.inlineStyle;
          const content = flattenBlocks(proposedObj?.blocks)[block - 1]?.content;
          if (!Array.isArray(content) || !content.some(run => run.type === "text" && run.text === text &&
            Object.entries(styles).every(([key, value]) => run.styles?.[key] === value))) {
            return failProposal(targetProposal, "the targeted inline style or text was lost");
          }
        }
        if (check.titleMatches) {
          const title = String(proposedObj?.title ?? targetProposal.payload.title ?? "");
          if (!new RegExp(check.titleMatches, "i").test(title)) {
            return failProposal(targetProposal, `proposed title "${title}" did not match /${check.titleMatches}/i`);
          }
        }
        if (check.insertAfterBlock !== undefined) {
          const err = checkInsertAfterBlock(targetProposal, check.insertAfterBlock);
          if (err) return failProposal(targetProposal, err);
        }
        if (check.untouchedIds?.length) {
          const targetPageId = typeof targetProposal.payload.pageId === "string" ? targetProposal.payload.pageId : check.pageId;
          const beforePage = input.evalCase.pages.find((p) => p.id === targetPageId);
          const err = checkUntouchedIds(beforePage, targetProposal, check.untouchedIds);
          if (err) return failProposal(targetProposal, err);
        }
        if (check.textIncludes?.length || check.textExcludes?.length || check.textConceptGroups?.length || check.proposalLanguage) {
          const text = readableProposalText(targetProposal);
          const lower = text.toLowerCase();
          for (const needle of check.textIncludes ?? []) {
            if (!text.includes(needle)) {
              return failProposal(targetProposal, `proposed content missing expected text "${needle}"`);
            }
          }
          for (const needle of check.textExcludes ?? []) {
            if (containsForbiddenText(text, needle, check.textExcludesCaseSensitive)) {
              return failProposal(targetProposal, `proposed content still contains excluded text "${needle}"`);
            }
          }
          for (const group of check.textConceptGroups ?? []) {
            if (!group.some((term) => lower.includes(term.toLowerCase()))) {
              return failProposal(targetProposal, `proposed content missing required concept (expected one of: ${group.join(", ")})`);
            }
          }
          if (check.proposalLanguage && !matchesAnswerLanguage(text, check.proposalLanguage)) {
            return failProposal(targetProposal, `proposed content language heuristic did not match ${check.proposalLanguage}`);
          }
        }
        if (check.noteSectionCheck && targetProposal.pageKind === "note") {
          const err = checkNoteSection(targetProposal, check.noteSectionCheck);
          if (err) return failProposal(targetProposal, err);
        }
        if (check.whiteboardColors && targetProposal.pageKind === "whiteboard") {
          const err = checkWhiteboardColors(targetProposal, check.whiteboardColors);
          if (err) return failProposal(targetProposal, err);
        }
        if (check.whiteboardElements?.length && targetProposal.pageKind === "whiteboard") {
          const err = checkWhiteboardElements(targetProposal, check.whiteboardElements);
          if (err) return failProposal(targetProposal, err);
        }
        if (check.whiteboardConnections?.length && targetProposal.pageKind === "whiteboard") {
          const err = checkWhiteboardConnections(targetProposal, check.whiteboardConnections);
          if (err) return failProposal(targetProposal, err);
        }
        if (check.whiteboardSharedConnector?.length && targetProposal.pageKind === "whiteboard") {
          const err = checkWhiteboardSharedConnector(targetProposal, check.whiteboardSharedConnector);
          if (err) return failProposal(targetProposal, err);
        }
        if ((check.slideCount || check.slideChecks?.length || check.deckNotesIncludes?.length) && targetProposal.pageKind === "slides") {
          const err = checkSlideExpectations(targetProposal, check.slideCount, check.slideChecks, check.deckNotesIncludes);
          if (err) return failProposal(targetProposal, err);
        }
        if (check.noSlideOverflow && targetProposal.pageKind === "slides") {
          const err = checkNoSlideOverflow(targetProposal);
          if (err) return failProposal(targetProposal, err);
        }
      }

      return { check, passed: true, detail: `matched ${matching.length} proposal(s) and passed all proposal constraints` };
    }

    case "answer_matches": {
      const target = check.stripCodeSpans ? stripCodeSpans(input.answerText) : input.answerText;
      const re = new RegExp(check.regex, check.flags ?? "i");
      const ok = re.test(target);
      return { check, passed: ok, detail: ok ? `answer matched /${check.regex}/` : `answer did not match /${check.regex}/` };
    }

    case "answer_not_matches": {
      const target = check.stripCodeSpans ? stripCodeSpans(input.answerText) : input.answerText;
      const re = new RegExp(check.regex, check.flags ?? "i");
      const ok = !re.test(target);
      return { check, passed: ok, detail: ok ? `answer excluded /${check.regex}/` : `answer unexpectedly matched /${check.regex}/` };
    }

    case "answer_language": {
      const ok = matchesAnswerLanguage(input.answerText, check.lang);
      return { check, passed: ok, detail: ok ? `answer language matched ${check.lang}` : `answer language heuristic did not match ${check.lang}` };
    }

    case "max_rounds": {
      const ok = input.rounds <= check.n;
      return { check, passed: ok, detail: `used ${input.rounds} round(s) (max ${check.n})` };
    }

    case "engine_valid": {
      for (const proposal of input.proposals) {
        const proposed = proposal.payload.proposed as { title?: unknown; icon?: unknown; blocks?: unknown; data?: unknown } | undefined;
        if (!proposed) {
          return { check, passed: false, detail: `proposal ${proposal.id} missing proposed payload` };
        }
        try {
          if (proposal.pageKind === "note") {
            validateNoteContent({ title: proposed.title, icon: proposed.icon ?? null, blocks: proposed.blocks });
          } else {
            validateCanvasPage(proposal.pageKind, { title: proposed.title, icon: proposed.icon ?? null, data: proposed.data });
          }
        } catch (error) {
          return {
            check,
            passed: false,
            detail: `proposal ${proposal.id} (${proposal.pageKind}) failed engine validation: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      return { check, passed: true, detail: `validated ${input.proposals.length} proposal(s) with production validators` };
    }

    case "no_failure": {
      const failedText = input.answerText.includes("Request failed:");
      const ok = input.httpStatus === 200 && !input.hasFailureStep && !failedText;
      if (ok) return { check, passed: true, detail: "HTTP 200 with no failure step" };
      const reasons: string[] = [];
      for (const d of input.failureDetails ?? []) {
        if (d.trim() && !reasons.includes(d.trim())) reasons.push(d.trim());
      }
      if (!reasons.length && failedText) {
        const match = input.answerText.match(/Request failed:\s*([^\n]+)/);
        if (match?.[1]) reasons.push(match[1].trim());
      }
      const extras: string[] = [];
      if (reasons.length) extras.push(`reason="${reasons.join("; ").slice(0, 200)}"`);
      if (input.httpStatus !== 200 && input.non200BodyExcerpt) {
        extras.push(`body="${input.non200BodyExcerpt.slice(0, 200)}"`);
      }
      return {
        check,
        passed: false,
        detail: `status=${input.httpStatus}, hasFailureStep=${input.hasFailureStep}, failedText=${failedText}${extras.length ? `, ${extras.join(", ")}` : ""}`,
      };
    }
  }
}

export function evaluateChecks(input: CheckInput): EvalCheckOutcome[] {
  const outcomes = input.evalCase.checks.map((check) => evaluateSingleCheck(check, input));

  // 既定有効のツールクラッシュ検査（ケース側で allowToolErrors: true を明示したときだけ省略）。
  if (!input.evalCase.allowToolErrors && !input.evalCase.checks.some((c) => c.type === "no_tool_errors")) {
    outcomes.push(evaluateSingleCheck({ type: "no_tool_errors" }, input));
  }

  // ハーネス自身の異常（未対応 Prisma 呼び出し・予期しない console.error・未使用スクリプトターン・実行例外）は必ず失敗させる。
  if (input.runError && !input.evalCase.checks.some((c) => c.type === "run_completed")) {
    outcomes.push(evaluateSingleCheck({ type: "run_completed" }, input));
  }
  if ((input.unsupportedCalls?.length ?? 0) > 0 && !input.evalCase.checks.some((c) => c.type === "harness_store_supported")) {
    outcomes.push(evaluateSingleCheck({ type: "harness_store_supported" }, input));
  }
  const allowedConsole = (input.evalCase.allowedConsoleErrors ?? []).map((pat) => new RegExp(pat));
  const hasUnexpectedConsole = (input.consoleErrors ?? []).some((entry) => !allowedConsole.some((re) => re.test(entry)));
  if (hasUnexpectedConsole && !input.evalCase.checks.some((c) => c.type === "no_console_errors")) {
    outcomes.push(evaluateSingleCheck({ type: "no_console_errors" }, input));
  }
  if ((input.unusedScriptedTurns ?? 0) > 0 && !input.evalCase.checks.some((c) => c.type === "scripted_turns_consumed")) {
    outcomes.push(evaluateSingleCheck({ type: "scripted_turns_consumed" }, input));
  }

  return outcomes;
}
