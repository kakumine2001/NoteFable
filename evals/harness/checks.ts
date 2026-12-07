import { extractCanvasSegments, validateCanvasPage } from "@/lib/canvas-document";
import { validateNoteContent } from "@/lib/note-document";
import { blocksToMarkdown, type NoteBlock } from "@/lib/note-markdown";
import { measureRichDocHeight } from "@/lib/slides/ai-edit";
import { normalizeDeck, type Slide, type SlideElement } from "@/lib/slides/model";
import { isRichDocEmpty } from "@/lib/slides/rich-text";
import type { WhiteboardElement } from "@/lib/whiteboard/scene";
import type {
  EvalCase,
  EvalCheck,
  EvalCheckOutcome,
  EvalFixturePage,
  EvalLanguage,
  RecordedToolCall,
  StoredEvalProposal,
  WhiteboardColorName,
} from "./types";

// ゴールデンタスクの宣言的チェックを評価する純粋モジュール。
// 本番の検証関数（validateNoteContent / validateCanvasPage / measureRichDocHeight）をそのまま使う。

const WHITEBOARD_NAMED_COLORS: Record<WhiteboardColorName, { stroke: string; fill: string }> = {
  default: { stroke: "#1e1e1e", fill: "transparent" },
  yellow: { stroke: "#e67700", fill: "#fff3bf" },
  blue: { stroke: "#1971c2", fill: "#d0ebff" },
  green: { stroke: "#2f9e44", fill: "#d3f9d8" },
  orange: { stroke: "#e8590c", fill: "#ffe8cc" },
  red: { stroke: "#e03131", fill: "#ffc9c9" },
  purple: { stroke: "#9c36b5", fill: "#f3d9fa" },
  teal: { stroke: "#0c8599", fill: "#c5f6fa" },
  pink: { stroke: "#c2255c", fill: "#ffdeeb" },
  gray: { stroke: "#495057", fill: "#f1f3f5" },
};

export type CheckInput = {
  evalCase: EvalCase;
  httpStatus: number;
  answerText: string;
  hasFailureStep: boolean;
  rounds: number;
  toolCalls: RecordedToolCall[];
  proposals: StoredEvalProposal[];
};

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

function extractOpsFromProposalAndCalls(proposals: StoredEvalProposal[], toolCalls: RecordedToolCall[]): Set<string> {
  const ops = new Set<string>();
  for (const proposal of proposals) {
    const changes = proposal.payload.changes;
    if (Array.isArray(changes)) {
      for (const change of changes) {
        if (change && typeof change === "object" && typeof (change as { op?: unknown }).op === "string") {
          ops.add((change as { op: string }).op);
        }
      }
    }
    if (proposal.kind === "CREATE") ops.add("create");
  }
  for (const call of toolCalls) {
    if (call.name === "propose_note_edit" && Array.isArray(call.args.edits)) {
      for (const edit of call.args.edits) {
        if (edit && typeof edit === "object" && typeof (edit as { op?: unknown }).op === "string") {
          ops.add((edit as { op: string }).op);
        }
      }
    }
    if ((call.name === "propose_whiteboard_edit" || call.name === "propose_slides_edit") && Array.isArray(call.args.operations)) {
      for (const op of call.args.operations) {
        if (op && typeof op === "object" && typeof (op as { op?: unknown }).op === "string") {
          ops.add((op as { op: string }).op);
        }
      }
    }
    if (call.name === "propose_note_create" || call.name === "propose_whiteboard_create" || call.name === "propose_slides_create") {
      ops.add("create");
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

function checkWhiteboardColors(
  proposal: StoredEvalProposal,
  expectedColors: Record<string, WhiteboardColorName>,
): string | null {
  const proposed = proposal.payload.proposed as { data?: unknown } | undefined;
  const elements = liveWhiteboardElements(proposed?.data);
  for (const [id, colorName] of Object.entries(expectedColors)) {
    const el = elements.find((item) => item.id === id);
    if (!el) return `whiteboard element "${id}" not found in proposal`;
    const swatch = WHITEBOARD_NAMED_COLORS[colorName];
    const stroke = String(el.strokeColor ?? "").toLowerCase();
    const bg = String(el.backgroundColor ?? "").toLowerCase();
    const isLineLike = el.type === "text" || el.type === "arrow" || el.type === "line";
    const ok = isLineLike
      ? stroke === swatch.stroke.toLowerCase()
      : stroke === swatch.stroke.toLowerCase() && bg === swatch.fill.toLowerCase();
    if (!ok) {
      return `element "${id}" expected color "${colorName}" (stroke ${swatch.stroke}, fill ${swatch.fill}), got stroke=${stroke}, fill=${bg}`;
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

// 軽量な文字種ヒューリスティックで回答の言語を判定する（コードブロックと URL は除外）。
export function matchesAnswerLanguage(text: string, lang: EvalLanguage): boolean {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/https?:\/\/\S+/g, " ")
    .trim();
  if (!cleaned) return false;
  const kanaCount = (cleaned.match(/[\u3040-\u309f\u30a0-\u30ff]/g) ?? []).length;
  const hanCount = (cleaned.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latinCount = (cleaned.match(/[A-Za-z]/g) ?? []).length;

  if (lang === "ja") return kanaCount >= 2;
  if (lang === "zh") return hanCount >= 2 && kanaCount === 0;
  const totalScript = latinCount + hanCount + kanaCount;
  return latinCount >= 4 && totalScript > 0 && latinCount / totalScript >= 0.6;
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

    case "tool_not_called": {
      const count = input.toolCalls.filter((call) => call.name === check.name).length;
      return { check, passed: count === 0, detail: `${check.name} called ${count} time(s) (expected 0)` };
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

      const ops = extractOpsFromProposalAndCalls(matching.length ? matching : input.proposals, input.toolCalls);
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

      if (matching.length > 0) {
        const targetProposal = matching[0];
        if (check.untouchedIds?.length) {
          const targetPageId = typeof targetProposal.payload.pageId === "string" ? targetProposal.payload.pageId : check.pageId;
          const beforePage = input.evalCase.pages.find((p) => p.id === targetPageId);
          const err = checkUntouchedIds(beforePage, targetProposal, check.untouchedIds);
          if (err) return { check, passed: false, detail: err };
        }
        if (check.textIncludes?.length || check.textExcludes?.length) {
          const text = readableProposalText(targetProposal);
          for (const needle of check.textIncludes ?? []) {
            if (!text.includes(needle)) {
              return { check, passed: false, detail: `proposed content missing expected text "${needle}"` };
            }
          }
          for (const needle of check.textExcludes ?? []) {
            if (text.includes(needle)) {
              return { check, passed: false, detail: `proposed content still contains excluded text "${needle}"` };
            }
          }
        }
        if (check.whiteboardColors && targetProposal.pageKind === "whiteboard") {
          const err = checkWhiteboardColors(targetProposal, check.whiteboardColors);
          if (err) return { check, passed: false, detail: err };
        }
        if (check.noSlideOverflow && targetProposal.pageKind === "slides") {
          const err = checkNoSlideOverflow(targetProposal);
          if (err) return { check, passed: false, detail: err };
        }
      }

      return { check, passed: true, detail: `matched ${matching.length} proposal(s) and passed all proposal constraints` };
    }

    case "answer_matches": {
      const re = new RegExp(check.regex, check.flags ?? "i");
      const ok = re.test(input.answerText);
      return { check, passed: ok, detail: ok ? `answer matched /${check.regex}/` : `answer did not match /${check.regex}/` };
    }

    case "answer_not_matches": {
      const re = new RegExp(check.regex, check.flags ?? "i");
      const ok = !re.test(input.answerText);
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
      return {
        check,
        passed: ok,
        detail: ok
          ? "HTTP 200 with no failure step"
          : `status=${input.httpStatus}, hasFailureStep=${input.hasFailureStep}, failedText=${failedText}`,
      };
    }
  }
}

export function evaluateChecks(input: CheckInput): EvalCheckOutcome[] {
  return input.evalCase.checks.map((check) => evaluateSingleCheck(check, input));
}
