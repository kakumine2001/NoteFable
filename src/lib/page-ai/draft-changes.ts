import { isDeepStrictEqual } from "node:util";
import { flattenBlocks, type NoteBlock } from "@/lib/note-markdown";
import { noteFilePaths } from "@/lib/note-files";
import { createdSlidesPreview, formattingFlag, slideMediaRemoval, slideSummary } from "@/lib/slides/ai-edit";
import { pendingSlideImageTasks } from "@/lib/slides/ai-images";
import { dropsUnwritableFormatting } from "@/lib/slides/ai-marks";
import { normalizeDeck } from "@/lib/slides/model";
import { storedToScene, type WhiteboardElement } from "@/lib/whiteboard/scene";
import type { PageAdapter } from "./adapter";
import { clipWithEllipsis } from "./clip";
import { canvasChange, english } from "./change-text";
import { compactNoteChange, fitNoteChanges, noteExcerpt } from "./note-excerpt";
import { noteRangePreview } from "./note-format-changes";
import type { ProposalChange } from "./types";

type Reconcile = NonNullable<PageAdapter["reconcile"]>;

export function newNotePreview(blocks: NoteBlock[], t = english) {
  return noteExcerpt(noteRangePreview([], blocks, t).after ?? "");
}

// A correction can renumber blocks, replace several blocks at once or move a
// subtree. Compare whole top-level ranges between unchanged anchors. Keep the
// original block numbers on the card and never expose an intermediate draft.
export const reconcileNote: Reconcile = (base, page, steps, t = english) => {
  const after = page.blocks as NoteBlock[];
  if (!base) return { content: newNotePreview(after, t), changes: [] };
  const before = base.blocks as NoteBlock[];
  const kept = new Set(noteFilePaths(after));
  const lostStyles = new Set<unknown>(steps.flatMap(step => step.formattingLossIds ?? []));
  const finalBlocks = new Map(flattenBlocks(after).map(node => [node.id, node]));
  const positions = new Map(after.map((block, index) => [block.id, index]));
  const changes: ProposalChange[] = [];
  let beforeEnd = before.length, afterEnd = after.length;
  while (beforeEnd && afterEnd && isDeepStrictEqual(before[beforeEnd - 1], after[afterEnd - 1])) {
    beforeEnd--;
    afterEnd--;
  }
  let old = 0, next = 0, block = 0, finalBlock = 0;
  for (let i = 0; i <= beforeEnd; i++) {
    const j = i === beforeEnd ? afterEnd : positions.get(before[i].id);
    if (j === undefined || j < next || (i < beforeEnd && !isDeepStrictEqual(before[i], after[j]))) continue;
    // Once there is one preview slot left, fold only the remaining edits
    // into it. Don't turn an unchanged tail into a spurious replacement.
    if (changes.length === 49 && i < beforeEnd && (old !== i || next !== j)) continue;
    const removed = before.slice(old, i);
    const added = after.slice(next, j);
    if (removed.length || added.length) {
      const dropsMedia = noteFilePaths(removed).some(path => !kept.has(path));
      const dropsFormatting = flattenBlocks(removed).some(node => lostStyles.has(node.id) && !isDeepStrictEqual(node, finalBlocks.get(node.id)));
      changes.push(compactNoteChange({
        op: !removed.length ? "insert_after" : !added.length ? "delete" : "replace",
        block: removed.length ? block + 1 : block,
        ...noteRangePreview(removed, added, t, block, finalBlock),
        ...(dropsMedia ? { dropsMedia: true } : {}),
        ...(dropsFormatting ? { dropsFormatting: true } : {}),
      }));
    }
    block += flattenBlocks(before.slice(old, i + 1)).length;
    finalBlock += flattenBlocks(after.slice(next, j + 1)).length;
    old = i + 1;
    next = j + 1;
  }
  return { changes: fitNoteChanges(changes) };
};

export const reconcileSlides: Reconcile = (base, page, steps, t = english) => {
  const deck = normalizeDeck(page.data);
  const pending = pendingSlideImageTasks(deck).length;
  const summary = {
    slides: deck.slides.length,
    ...(pending ? { warnings: [`${pending} pending images still require the user to start generation in the editor. They have not been generated.`] } : {}),
  };
  if (!base) return { ...createdSlidesPreview(deck), summary };
  const previous = normalizeDeck(base.data);
  const changes: ProposalChange[] = [];
  const before = new Map(previous.slides.map((slide, index) => [slide.id, { slide, index }]));
  const kept = new Set(deck.slides.map(slide => slide.id));
  const remaining = new Map(deck.slides.flatMap(slide => slide.elements.map(el => [el.id, el] as const)));
  const checkFormatting = steps.some(step => step.changes?.some(change => change.dropsFormatting));
  const priorElements = new Map(previous.slides.flatMap(slide => slide.elements.map(el => [el.id, el] as const)));
  for (const [index, slide] of previous.slides.entries()) {
    if (!kept.has(slide.id)) changes.push({
      op: "delete", block: 0, target: { type: "slide", number: index + 1 },
      before: slideSummary(slide) + slideMediaRemoval(slide.elements, t, remaining),
    });
  }
  for (const [index, slide] of deck.slides.entries()) {
    const old = before.get(slide.id);
    const target = { type: "slide" as const, number: index + 1 };
    // Surviving text can move between slides during a correction. Warn on
    // its final slide, even if the original slide has since been deleted.
    const lostMark = checkFormatting && slide.elements.some(el => {
      const prior = priorElements.get(el.id);
      return prior && "doc" in prior && "doc" in el && dropsUnwritableFormatting([prior.doc], [el.doc]);
    });
    const flag = lostMark ? { dropsFormatting: true as const }
      : checkFormatting && old ? formattingFlag([old.slide], [slide]) : {};
    if (!old) changes.push({ op: "add", block: 0, target, after: slideSummary(slide), ...flag });
    else if (!isDeepStrictEqual(old.slide, slide)) {
      changes.push({
        op: "update", block: 0, target,
        before: slideSummary(old.slide) + slideMediaRemoval(old.slide.elements, t, remaining), after: slideSummary(slide),
        ...flag,
      });
    }
  }
  const originalOrder = previous.slides.filter(slide => kept.has(slide.id)).map(slide => slide.id);
  const newOrder = deck.slides.filter(slide => before.has(slide.id)).map(slide => slide.id);
  if (!isDeepStrictEqual(originalOrder, newOrder)) changes.push({ op: "reorder", block: 0 });
  if (!isDeepStrictEqual(previous.theme, deck.theme)) {
    const theme = (value: typeof deck.theme) => `${value.id} (${value.mode})`;
    changes.push({ op: "update", block: 0, before: theme(previous.theme), after: theme(deck.theme) });
  }
  return { changes, summary };
};

function boardLine(element: WhiteboardElement) {
  const text = element.originalText ?? element.text ?? element.name;
  if (typeof text === "string" && text.trim()) return clipWithEllipsis(text.replace(/\s+/g, " ").trim(), 100);
  if (typeof element.width === "number" && typeof element.height === "number") return `${element.width} × ${element.height}`;
  return "×1";
}

export const reconcileWhiteboard: Reconcile = (base, page) => {
  const scene = storedToScene(page.data);
  if (!base) return {
    content: scene.elements.slice(0, 12).map(el => `- ${el.type}: ${boardLine(el)}`).join("\n"),
    changes: [],
  };
  const original = storedToScene(base.data);
  const before = new Map(original.elements.map(el => [el.id, el]));
  const after = new Map(scene.elements.map(el => [el.id, el]));
  const changes: ProposalChange[] = [];
  function batch(op: "add" | "delete" | "update", elements: WhiteboardElement[]) {
    if (!elements.length) return;
    const list = (source: Map<string, WhiteboardElement>) => elements.slice(0, 6).map(el => boardLine(source.get(el.id)!)).join(", ");
    changes.push({
      op, block: 0, target: { type: "elements", count: elements.length },
      ...(op !== "add" ? { before: list(before) } : {}),
      ...(op !== "delete" ? { after: list(after) } : {}),
    });
  }
  batch("delete", original.elements.filter(el => !after.has(el.id)));
  batch("add", scene.elements.filter(el => !before.has(el.id)));
  batch("update", scene.elements.filter(el => before.has(el.id) && !isDeepStrictEqual(before.get(el.id), el)));
  const oldOrder = original.elements.filter(el => after.has(el.id)).map(el => el.id);
  const newOrder = scene.elements.filter(el => before.has(el.id)).map(el => el.id);
  if (!isDeepStrictEqual(oldOrder, newOrder)) changes.push({ op: "reorder", block: 0, target: { type: "elements", count: newOrder.length } });
  const settings = canvasChange(original.appState, scene.appState);
  if (settings) changes.push(settings);
  return { changes };
};
