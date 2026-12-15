import { isDeepStrictEqual } from "node:util";
import { flattenBlocks, type NoteBlock } from "@/lib/note-markdown";
import { noteFilePaths } from "@/lib/note-files";
import { createdSlidesPreview, slideSummary } from "@/lib/slides/ai-edit";
import { pendingSlideImageTasks } from "@/lib/slides/ai-images";
import { deckImageSources, normalizeDeck } from "@/lib/slides/model";
import { parseNoteFileUrl } from "@/lib/note-file-keys";
import { storedToScene, type WhiteboardElement } from "@/lib/whiteboard/scene";
import type { PageAdapter } from "./adapter";
import { clipWithEllipsis } from "./clip";
import { english } from "./change-text";
import { compactNoteChange, fitNoteChanges, noteExcerpt } from "./note-excerpt";
import { noteRangePreview } from "./note-format-changes";
import type { ProposalChange } from "./types";

type Reconcile = NonNullable<PageAdapter["reconcile"]>;

// A correction can renumber blocks, replace several blocks at once or move a
// subtree. Compare whole top-level ranges between unchanged anchors. Keep the
// original block numbers on the card and never expose an intermediate draft.
export const reconcileNote: Reconcile = (base, page, steps, t = english) => {
  const after = page.blocks as NoteBlock[];
  if (!base) return { content: noteExcerpt(noteRangePreview([], after, t).after ?? ""), changes: [] };
  const before = base.blocks as NoteBlock[];
  const kept = new Set(noteFilePaths(after));
  const lostStyles = new Set<unknown>();
  for (const step of steps) {
    const losses = step.changes.filter(change => change.dropsFormatting);
    if (!losses.length || !step.before) continue;
    const source = flattenBlocks(step.before.blocks);
    for (const loss of losses) {
      const id = source[loss.block - 1]?.id;
      if (id) lostStyles.add(id);
    }
  }
  const finalBlocks = new Map(flattenBlocks(after).map(node => [node.id, node]));
  const positions = new Map(after.map((block, index) => [block.id, index]));
  const changes: ProposalChange[] = [];
  let old = 0, next = 0, block = 0;
  for (let i = 0; i <= before.length; i++) {
    const j = i === before.length ? after.length : positions.get(before[i].id);
    if (j === undefined || j < next || (i < before.length && !isDeepStrictEqual(before[i], after[j]))) continue;
    // Once there is one preview slot left, fold only the remaining edits
    // into it. Don't turn an unchanged tail into a spurious replacement.
    if (changes.length === 49 && i < before.length && (old !== i || next !== j)) continue;
    const removed = before.slice(old, i);
    const added = after.slice(next, j);
    if (removed.length || added.length) {
      const dropsMedia = noteFilePaths(removed).some(path => !kept.has(path));
      const dropsFormatting = flattenBlocks(removed).some(node => lostStyles.has(node.id) && !isDeepStrictEqual(node, finalBlocks.get(node.id)));
      changes.push(compactNoteChange({
        op: !removed.length ? "insert_after" : !added.length ? "delete" : "replace",
        block: removed.length ? block + 1 : block,
        ...noteRangePreview(removed, added, t),
        ...(dropsMedia ? { dropsMedia: true } : {}),
        ...(dropsFormatting ? { dropsFormatting: true } : {}),
      }));
    }
    block += flattenBlocks(before.slice(old, i + 1)).length;
    old = i + 1;
    next = j + 1;
  }
  return { changes: fitNoteChanges(changes) };
};

export const reconcileSlides: Reconcile = (base, page, steps) => {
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
  for (const [index, slide] of previous.slides.entries()) {
    if (!kept.has(slide.id)) changes.push({ op: "delete", block: 0, target: { type: "slide", number: index + 1 }, before: slideSummary(slide) });
  }
  for (const [index, slide] of deck.slides.entries()) {
    const old = before.get(slide.id);
    const target = { type: "slide" as const, number: index + 1 };
    if (!old) changes.push({ op: "add", block: 0, target, after: slideSummary(slide) });
    else if (!isDeepStrictEqual(old.slide, slide)) {
      changes.push({ op: "update", block: 0, target, before: slideSummary(old.slide), after: slideSummary(slide) });
    }
  }
  const originalOrder = previous.slides.filter(slide => kept.has(slide.id)).map(slide => slide.id);
  const newOrder = deck.slides.filter(slide => before.has(slide.id)).map(slide => slide.id);
  if (!isDeepStrictEqual(originalOrder, newOrder)) changes.push({ op: "reorder", block: 0 });
  if (!isDeepStrictEqual(previous.theme, deck.theme)) {
    const theme = (value: typeof deck.theme) => `${value.id} (${value.mode})`;
    changes.push({ op: "update", block: 0, before: theme(previous.theme), after: theme(deck.theme) });
  }
  if (changes.length) {
    const key = (url: string) => {
      const parsed = parseNoteFileUrl(url);
      return parsed && parsed !== "empty" ? parsed.path : url;
    };
    const retained = new Set(deckImageSources(deck).map(key));
    if (deckImageSources(previous).some(url => !retained.has(key(url)))) changes[0].dropsMedia = true;
    if (steps.some(step => step.changes.some(change => change.dropsFormatting))) changes[0].dropsFormatting = true;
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
  if (!isDeepStrictEqual(original.appState, scene.appState)) {
    changes.push({ op: "update", block: 0, before: original.appState.viewBackgroundColor, after: scene.appState.viewBackgroundColor });
  }
  return { changes };
};
