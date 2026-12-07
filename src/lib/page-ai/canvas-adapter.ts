import type { CanvasSegment } from "@/lib/canvas-document";
import type { CanvasKind } from "@/lib/page-kinds";
import { MAX_READ_CHARS, MAX_READ_IDS, type AdapterPage, type PageAdapter } from "@/lib/page-ai/adapter";
import { clipWithEllipsis, safeSlice } from "@/lib/page-ai/clip";
import { canvasStorage } from "@/lib/page-ai/storage";
import { richDocToMarkdown } from "@/lib/slides/ai-edit";
import { textOverflow } from "@/lib/slides/ai-fit";
import { unwritableMarkTypes } from "@/lib/slides/ai-marks";
import { normalizeDeck, slideRows, type ShapeElement, type Slide, type SlideElement, type TextElement } from "@/lib/slides/model";
import { isRichDocEmpty, richDocText, type RichDoc } from "@/lib/slides/rich-text";
import { slideTheme } from "@/lib/slides/themes";
import { formulaDataOf } from "@/lib/whiteboard/formula";
import { pageCardOf } from "@/lib/whiteboard/links";
import { mindmapIndent, mindmapStashOutline } from "@/lib/whiteboard/mindmap/model";

// ホワイトボード・スライドのアダプター（構造化して読む）。編集（edit / create）と予覧（preview）は #153・#150 の後続 PR で足す。
// 適用（validate / write / createPage / snapshot）は保存と同じ検証で、元に戻す・テストの偽アダプターでも使う。

const KIND_NAMES: Record<CanvasKind, string> = { whiteboard: "a whiteboard", slides: "a slide deck" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const segmentText = (segment: CanvasSegment | undefined) => segment?.text.trim() || "";

const inlineLine = (value: string) => value.trim().replace(/\r?\n/g, " / ");

// 1 行・1 ブロックが予算を超えるときだけ安全に切る（絵文字の途中では切らない）。
const clipToBudget = clipWithEllipsis;

// 切り詰めた読み取りの末尾に添える「続きの読み方」の行のための枠（文字数）。
const READ_MORE_RESERVE = 200;
// 全部は入らないデッキで、選んでいないスライドの発表者ノートを見せる長さ（文字数）。
const NOTES_PREVIEW_CHARS = 400;

// 省略したスライドを読む呼び方。モデルがそのまま呼べるよう、引数の名前と値を書く。
function readMoreSlidesLine(nextSlide: number) {
  return `To read omitted slides in full, call read_note again with fromSlide: ${nextSlide} (full slides from slide ${nextSlide} on) or with ids: ["<slide id>", …] (up to ${MAX_READ_IDS} slide or element IDs).`;
}

// ---- ホワイトボード ----

type RawElement = Record<string, unknown> & { id: string; type: string };

function elementOwnText(element: RawElement): string {
  if (element.type !== "text" && element.type !== "stickynote") return "";
  const raw = typeof element.originalText === "string" && element.originalText.trim()
    ? element.originalText
    : typeof element.text === "string"
      ? element.text
      : "";
  return inlineLine(raw);
}

function bindingTarget(binding: unknown): string | null {
  if (!isRecord(binding)) return null;
  return typeof binding.elementId === "string" && binding.elementId.trim() ? binding.elementId.trim() : null;
}

function groupList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim() && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function formatWhiteboardElement(element: RawElement, boundTexts: string[]): string {
  const parts: string[] = [];
  const own = elementOwnText(element);
  if (own) parts.push(own);
  for (const bound of boundTexts) {
    if (bound && !parts.includes(bound)) parts.push(bound);
  }
  const combinedText = parts.join(" / ");
  const groups = groupList(element.groupIds);
  const card = pageCardOf(element.customData);

  let line = `- ${element.type} (id: ${element.id})`;
  if (groups.length) line += ` [${groups.length === 1 ? "group" : "groups"}: ${groups.join(", ")}]`;
  if (card) line += ` [page link: ${card.kind} ${card.id}]`;

  if (element.type === "arrow" || element.type === "line") {
    const start = bindingTarget(element.startBinding);
    const end = bindingTarget(element.endBinding);
    if (start || end) {
      line += `: ${start ?? "?"} -> ${end ?? "?"}`;
      if (combinedText) line += ` "${combinedText}"`;
    } else if (combinedText) {
      line += `: "${combinedText}"`;
    }
    return line;
  }

  if (element.type === "image") {
    const formula = formulaDataOf(element.customData);
    if (formula) {
      line += `: [Formula] $${inlineLine(formula.latex)}$`;
    } else {
      line += ": [Image]";
    }
    if (combinedText) line += ` "${combinedText}"`;
    return line;
  }

  if (combinedText) line += `: "${combinedText}"`;
  return line;
}

// 要素の行と、思考マップで畳んでいる節ならその下に隠れている文字の行（1 行ずつなので、読む上限は行の切れ目で効く）。
function whiteboardElementLines(element: RawElement, boundTexts: string[]): string[] {
  const hidden = mindmapStashOutline(element.id, element.customData)
    .map(({ depth, text }) => `${mindmapIndent(depth)}- hidden in collapsed branch: "${inlineLine(text)}"`);
  return [formatWhiteboardElement(element, boundTexts), ...hidden];
}

type WhiteboardSection = {
  heading?: string;
  isFrame: boolean;
  // 枠の節なら、その枠の ID と名前（省略したときに「名前 (id)」で知らせる）。
  frame?: { id: string; name: string };
  // 枠の外の要素の節（省略しても ID で読み直せない）。
  unframed?: boolean;
  lines: string[];
};

function focusIdSet(focusIds?: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const id of focusIds ?? []) {
    if (typeof id === "string" && id.trim()) set.add(id.trim());
  }
  return set;
}

function readWhiteboardSegments(segments: CanvasSegment[], budget: number, focusIds?: readonly string[]): string {
  const entries = segments
    .map((segment) => ({ id: segment.id, text: segmentText(segment) }))
    .filter((segment) => segment.text)
    .map((segment) => ({ id: segment.id, line: `- (id: ${segment.id}) ${inlineLine(segment.text)}` }));
  if (!entries.length) return "";
  const fullLength = entries.reduce((sum, entry, index) => sum + entry.line.length + (index ? 1 : 0), 0);
  const focus = focusIdSet(focusIds);
  const ordered = fullLength > budget && focus.size > 0
    ? [...entries.filter((entry) => focus.has(entry.id)), ...entries.filter((entry) => !focus.has(entry.id))]
    : entries;
  const lines = ordered.map((entry) => entry.line);
  const noticeReserve = 120;
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const candidate = lines[i];
    const sep = out.length ? 1 : 0;
    const isLast = i === lines.length - 1;
    const limit = isLast ? budget : Math.max(0, budget - noticeReserve);
    if (used + sep + candidate.length <= limit) {
      out.push(candidate);
      used += sep + candidate.length;
    } else {
      if (!out.length) {
        const clipped = clipToBudget(candidate, Math.max(0, budget - noticeReserve));
        if (clipped) out.push(clipped);
        const omitted = lines.length - 1;
        if (omitted > 0) {
          return `${out.join("\n")}\n\n[Truncated: ${omitted} more element${omitted === 1 ? "" : "s"} omitted (limit: ${MAX_READ_CHARS} characters).]`;
        }
        return `${out.join("\n")}\n\n[Truncated: content exceeds ${MAX_READ_CHARS} characters.]`;
      }
      const omitted = lines.length - i;
      return `${out.join("\n")}\n\n[Truncated: ${omitted} more element${omitted === 1 ? "" : "s"} omitted (limit: ${MAX_READ_CHARS} characters).]`;
    }
  }
  return out.join("\n");
}

// 省略した枠を「名前 (id)」で並べる（room 文字に収まる分だけ。収まらない分は数だけ）。
function omittedFramesLine(frames: readonly { id: string; name: string; partial: boolean }[], room: number): string {
  const label = "\nOmitted frames: ";
  if (!frames.length || room < label.length + 24) return "";
  let line = label;
  let listed = 0;
  for (const frame of frames) {
    const item = `${listed ? "; " : ""}${clipToBudget(frame.name, 40)} (${frame.id})${frame.partial ? " [partly shown]" : ""}`;
    const moreReserve = listed + 1 < frames.length ? 18 : 0;
    if (line.length + item.length + moreReserve > room) break;
    line += item;
    listed++;
  }
  if (!listed) return "";
  return listed < frames.length ? `${line}; … (+${frames.length - listed} more)` : line;
}

function renderWhiteboardSections(sections: WhiteboardSection[], budget: number): { text: string; truncated: boolean } {
  // 全部が入るなら、告知の枠を取らずにそのまま返す（下の繰り返しと同じ並べ方）。
  const whole: string[] = [];
  for (const section of sections) {
    if (section.heading) {
      whole.push(`${whole.length ? "\n" : ""}${section.heading}`);
      if (!section.lines.length) whole.push("- (empty)");
    }
    whole.push(...section.lines);
  }
  const wholeText = whole.join("\n");
  if (wholeText.length <= budget) return { text: wholeText, truncated: false };

  // 枠のあるボードは、省略した枠の「名前 (id)」の一覧と続きの読み方を載せる枠を取る。
  const noticeReserve = sections.some((section) => section.isFrame) ? 900 : 140 + READ_MORE_RESERVE;
  const output: string[] = [];
  let used = 0;

  // sectionIdx の節の lineIdx 行目から後ろが省略される。includeCurrentFrame は、その節の枠の見出しも出せなかったか。
  const remaining = (sectionIdx: number, lineIdx: number, includeCurrentFrame: boolean) => {
    let omittedElements = 0;
    let omittedFrames = 0;
    let unframedOmitted = false;
    const frames: { id: string; name: string; partial: boolean }[] = [];
    for (let s = sectionIdx; s < sections.length; s++) {
      const sec = sections[s];
      const from = s === sectionIdx ? lineIdx : 0;
      const whollyOmitted = s !== sectionIdx || includeCurrentFrame;
      const lost = Math.max(0, sec.lines.length - from);
      omittedElements += lost;
      if (sec.isFrame && whollyOmitted) omittedFrames++;
      if (sec.frame && (whollyOmitted || lost > 0)) frames.push({ ...sec.frame, partial: !whollyOmitted });
      if (sec.unframed && lost > 0) unframedOmitted = true;
    }
    return { omittedElements, omittedFrames, frames, unframedOmitted };
  };

  const formatNotice = ({ omittedElements, omittedFrames, frames, unframedOmitted }: ReturnType<typeof remaining>) => {
    const pieces: string[] = [];
    if (omittedElements > 0) pieces.push(`${omittedElements} more element${omittedElements === 1 ? "" : "s"}`);
    if (omittedFrames > 0) pieces.push(`${omittedFrames} more frame${omittedFrames === 1 ? "" : "s"}`);
    const base = pieces.length
      ? `[Truncated: ${pieces.join(" and ")} omitted (limit: ${MAX_READ_CHARS} characters).]`
      : `[Truncated: content exceeds ${MAX_READ_CHARS} characters.]`;
    // 枠は ids で先に読める。枠の外の要素は ID を並べられないので、利用者に選んでもらう。
    const readFrames = frames.length
      ? `\nTo read omitted frames, call read_note again with ids: ["<frame id>", …] (up to ${MAX_READ_IDS} frame or element IDs); their elements are shown first.`
      : "";
    const readUnframed = unframedOmitted
      ? "\nOmitted elements outside frames cannot be listed here; if the user needs them, ask them to select those elements and ask again."
      : "";
    const room = Math.max(0, budget - output.join("\n").length - 2 - base.length - readFrames.length - readUnframed.length);
    return `\n\n${base}${omittedFramesLine(frames, room)}${readFrames}${readUnframed}`;
  };

  const appendBlock = (block: string, isAbsoluteLast: boolean): boolean => {
    const sep = output.length ? "\n" : "";
    const limit = isAbsoluteLast ? budget : Math.max(0, budget - noticeReserve);
    if (used + sep.length + block.length > limit) return false;
    output.push(block);
    used += sep.length + block.length;
    return true;
  };

  for (let s = 0; s < sections.length; s++) {
    const section = sections[s];
    const hasMoreAfterSection = s < sections.length - 1;
    const sectionSep = output.length && section.heading ? "\n" : "";

    if (section.heading) {
      const headingBlock = `${sectionSep}${section.heading}`;
      const isLastBlock = !hasMoreAfterSection && section.lines.length === 0;
      if (!appendBlock(headingBlock, isLastBlock)) {
        if (!output.length) {
          output.push(clipToBudget(section.heading, Math.max(0, budget - noticeReserve)));
          return { text: `${output.join("\n")}${formatNotice(remaining(s, 0, false))}`, truncated: true };
        }
        return { text: `${output.join("\n")}${formatNotice(remaining(s, 0, true))}`, truncated: true };
      }
      if (section.lines.length === 0) {
        appendBlock("- (empty)", !hasMoreAfterSection);
      }
    }

    for (let l = 0; l < section.lines.length; l++) {
      const line = section.lines[l];
      const isLast = !hasMoreAfterSection && l === section.lines.length - 1;
      if (!appendBlock(line, isLast)) {
        // 直前に枠見出しだけ積んで 1 件目も入らなかった場合（かつ前に別コンテンツがある）は、空見出しを戻して枠境界で切る。
        if (l === 0 && section.heading && output.length > 1) {
          output.pop();
          return { text: `${output.join("\n")}${formatNotice(remaining(s, 0, true))}`, truncated: true };
        }
        if (!output.length || (output.length === 1 && section.heading)) {
          const remainingBudget = Math.max(0, budget - used - (output.length ? 1 : 0) - noticeReserve);
          const clipped = clipToBudget(line, remainingBudget);
          if (clipped) output.push(clipped);
          return { text: `${output.join("\n")}${formatNotice(remaining(s, l + 1, false))}`, truncated: true };
        }
        return { text: `${output.join("\n")}${formatNotice(remaining(s, l, false))}`, truncated: true };
      }
    }
  }

  return { text: output.join("\n"), truncated: false };
}

export function readWhiteboard(page: AdapterPage, budget: number): string {
  if (!isRecord(page.data) || !Array.isArray(page.data.elements)) {
    return readWhiteboardSegments(page.segments ?? [], budget, page.focusIds);
  }

  const live: RawElement[] = [];
  for (const raw of page.data.elements) {
    if (!isRecord(raw) || raw.isDeleted === true) continue;
    if (typeof raw.id !== "string" || !raw.id || typeof raw.type !== "string" || !raw.type) continue;
    live.push(raw as RawElement);
  }
  if (!live.length) return "";

  const liveById = new Map(live.map((element) => [element.id, element]));
  const boundTextIds = new Set<string>();
  const boundContainerOf = new Map<string, string>();
  const boundTextByContainer = new Map<string, string[]>();
  for (const element of live) {
    if (element.type !== "text" || typeof element.containerId !== "string" || !element.containerId) continue;
    const container = liveById.get(element.containerId);
    if (!container || container.type === "frame") continue;
    boundTextIds.add(element.id);
    boundContainerOf.set(element.id, container.id);
    const label = elementOwnText(element);
    if (!label) continue;
    const list = boundTextByContainer.get(container.id) ?? [];
    list.push(label);
    boundTextByContainer.set(container.id, list);
  }

  const frames = live.filter((element) => element.type === "frame");
  const frameById = new Map(frames.map((frame) => [frame.id, frame]));
  const frameNameOf = (frame: RawElement) => (typeof frame.name === "string" && frame.name.trim() ? inlineLine(frame.name) : "(unnamed)");
  const frameChildren = new Map<string, RawElement[]>(frames.map((frame) => [frame.id, []]));
  const unframed: RawElement[] = [];

  for (const element of live) {
    if (element.type === "frame" || boundTextIds.has(element.id)) continue;
    const frameId = typeof element.frameId === "string" ? element.frameId : null;
    if (frameId && frameById.has(frameId)) {
      frameChildren.get(frameId)!.push(element);
    } else {
      unframed.push(element);
    }
  }

  const sections: WhiteboardSection[] = [];
  for (const frame of frames) {
    const children = frameChildren.get(frame.id) ?? [];
    sections.push({
      heading: `## Frame: ${frameNameOf(frame)} (id: ${frame.id})`,
      isFrame: true,
      frame: { id: frame.id, name: frameNameOf(frame) },
      lines: children.flatMap((child) => whiteboardElementLines(child, boundTextByContainer.get(child.id) ?? [])),
    });
  }
  if (unframed.length) {
    sections.push({
      heading: frames.length ? "## Unframed" : undefined,
      isFrame: false,
      unframed: true,
      lines: unframed.flatMap((element) => whiteboardElementLines(element, boundTextByContainer.get(element.id) ?? [])),
    });
  }

  const normal = renderWhiteboardSections(sections, budget);
  const focus = focusIdSet(page.focusIds);
  if (!normal.truncated || !focus.size) return normal.text;

  // 大きなボードで出力上限に引っかかるときは、選んだ要素（枠の中身・矢印の接続先を含む）を先頭に載せて読み落とさないようにする。
  const normalizedFocus = new Set<string>();
  for (const id of focus) {
    normalizedFocus.add(boundContainerOf.get(id) ?? id);
  }
  const selectedIds = new Set<string>();
  const selectedElements: RawElement[] = [];
  const selectedEmptyFrames: RawElement[] = [];
  for (const frame of frames) {
    const frameSelected = normalizedFocus.has(frame.id);
    const children = frameChildren.get(frame.id) ?? [];
    if (frameSelected && children.length === 0) selectedEmptyFrames.push(frame);
    for (const child of children) {
      if (frameSelected || normalizedFocus.has(child.id)) {
        if (!selectedIds.has(child.id)) {
          selectedIds.add(child.id);
          selectedElements.push(child);
        }
      }
    }
  }
  for (const element of unframed) {
    if (normalizedFocus.has(element.id) && !selectedIds.has(element.id)) {
      selectedIds.add(element.id);
      selectedElements.push(element);
    }
  }
  if (!selectedElements.length && !selectedEmptyFrames.length) return normal.text;

  // 選んだ矢印・線が指す先の要素も添え、ラベルのない矢印でも両端の意味が分かるようにする。
  const endpointIds = new Set<string>();
  for (const element of selectedElements) {
    if (element.type !== "arrow" && element.type !== "line") continue;
    for (const target of [bindingTarget(element.startBinding), bindingTarget(element.endBinding)]) {
      if (!target) continue;
      const canonical = boundContainerOf.get(target) ?? target;
      const resolved = liveById.get(canonical);
      if (resolved && resolved.type !== "frame" && !selectedIds.has(resolved.id)) {
        endpointIds.add(resolved.id);
      }
    }
  }
  const endpointElements: RawElement[] = [];
  for (const element of live) {
    if (endpointIds.has(element.id)) endpointElements.push(element);
  }

  const formatFocusedLines = (element: RawElement) => {
    const [base, ...hidden] = whiteboardElementLines(element, boundTextByContainer.get(element.id) ?? []);
    const frameId = typeof element.frameId === "string" ? element.frameId : null;
    const frame = frameId ? frameById.get(frameId) : undefined;
    return [frame ? `${base} [in frame: ${frameNameOf(frame)} (${frame.id})]` : base, ...hidden];
  };

  const emittedIds = new Set<string>([...selectedIds, ...endpointIds]);
  const emittedEmptyFrameIds = new Set<string>(selectedEmptyFrames.map((frame) => frame.id));
  const prioritized: WhiteboardSection[] = [
    {
      heading: "## Selected",
      isFrame: false,
      lines: [
        ...selectedElements.flatMap(formatFocusedLines),
        ...selectedEmptyFrames.map((frame) => `- frame (id: ${frame.id}): "${frameNameOf(frame)}" (empty)`),
      ],
    },
  ];
  if (endpointElements.length) {
    prioritized.push({
      heading: "## Connected to selected",
      isFrame: false,
      lines: endpointElements.flatMap(formatFocusedLines),
    });
  }
  for (const frame of frames) {
    if (emittedEmptyFrameIds.has(frame.id)) continue;
    const remainingChildren = (frameChildren.get(frame.id) ?? []).filter((child) => !emittedIds.has(child.id));
    if (!remainingChildren.length && (frameChildren.get(frame.id) ?? []).length > 0) continue;
    prioritized.push({
      heading: `## Frame: ${frameNameOf(frame)} (id: ${frame.id})`,
      isFrame: true,
      frame: { id: frame.id, name: frameNameOf(frame) },
      lines: remainingChildren.flatMap((child) => whiteboardElementLines(child, boundTextByContainer.get(child.id) ?? [])),
    });
  }
  const remainingUnframed = unframed.filter((element) => !emittedIds.has(element.id));
  if (remainingUnframed.length) {
    prioritized.push({
      heading: "## Unframed",
      isFrame: false,
      unframed: true,
      lines: remainingUnframed.flatMap((element) => whiteboardElementLines(element, boundTextByContainer.get(element.id) ?? [])),
    });
  }

  return renderWhiteboardSections(prioritized, budget).text;
}

// ---- スライド ----

// 文字は、編集の body / title と同じ Markdown で見せる（太字・斜体・取り消し線・コード・リンク・数式・コードの言語。
// 文字としての * ` [ ] $ \ は \ で退避）。そのまま書き戻せば書式が残る。空の段落の行は出さない（コードの中は残す）。
function formatRichLines(doc: RichDoc): string[] {
  const lines: string[] = [];
  let inFence = false;
  for (const line of richDocToMarkdown(doc).split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && !line.trim()) continue;
    lines.push(line.replace(/\s+$/, ""));
  }
  return lines;
}

function formatSlideRichDoc(doc: RichDoc): string {
  const lines = formatRichLines(doc);
  if (!lines.length) return "";
  if (lines.length === 1) return lines[0];
  return `\n${lines.map((line) => `  ${line}`).join("\n")}`;
}

// Markdown で書けない書式（下線・文字色・文字サイズ）と、固定した文字色（取り込んだスライドなど）を見出しに添える。
function styleNotes(element: TextElement | ShapeElement): string {
  const notes: string[] = [];
  const unwritable = unwritableMarkTypes(element.doc);
  if (unwritable.length) notes.push(`formatting not shown: ${unwritable.join(", ")}; kept on unchanged text`);
  if (element.type === "text" && isPinnedColor(element.style.color)) notes.push(`text color ${element.style.color}`);
  // 見えて困るあふれ（スライドの端で切れる・塗りのある枠からはみ出す）。短くするか、スライドを分けるきっかけにする。
  const overflow = element.type === "text" ? textOverflow(element) : null;
  if (overflow) notes.push(overflow.cut ? `text runs past the slide edge and is cut off: needs about ${overflow.need}px` : `text spills out of its filled box: needs about ${overflow.need}px, box has ${overflow.have}px`);
  return notes.length ? ` [${notes.join("; ")}]` : "";
}

const isPinnedColor = (value: unknown): value is string => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);

function slideHasPinnedColors(slide: Slide): boolean {
  return isPinnedColor(slide.background) || slide.elements.some((el) => el.type === "text" && isPinnedColor(el.style.color));
}

function formatSlideElement(element: SlideElement): string {
  const role = element.role ? ` [role: ${element.role}]` : "";
  switch (element.type) {
    case "text": {
      const content = formatSlideRichDoc(element.doc);
      return `- text (id: ${element.id})${role}${styleNotes(element)}${content ? (content.startsWith("\n") ? `:${content}` : `: ${content}`) : ""}`;
    }
    case "shape": {
      const content = formatSlideRichDoc(element.doc);
      return `- shape/${element.shape} (id: ${element.id})${role}${styleNotes(element)}${content ? (content.startsWith("\n") ? `:${content}` : `: ${content}`) : ""}`;
    }
    case "table": {
      const rows = element.rows.map((row) => `  ${row.cells.map((cell) => cell.text.replace(/\r?\n/g, " ").trim()).join(" | ")}`);
      return `- table (id: ${element.id})${role}:\n${rows.join("\n")}`;
    }
    case "image":
      // NoteCanvas の画像ファイルパス（src）は出さず、説明文だけを渡す。画像の無い置き場所は、作る予定の画像か空きかを分けて見せる。
      if (element.src) return `- image (id: ${element.id})${role}: [Image: ${element.alt.trim() || "image"}]`;
      return element.pendingImagePrompt?.trim()
        ? `- image (id: ${element.id})${role}: [Image to generate after the user starts it in the editor: ${clipWithEllipsis(element.pendingImagePrompt.trim(), 200)}]`
        : `- image (id: ${element.id})${role}: [Empty image slot: blank when presenting]`;
    case "whiteboard":
      return `- whiteboard (id: ${element.id})${role}: [Whiteboard frame: ${element.frameName.trim() || "whiteboard"}]`;
    case "line":
      return `- line (id: ${element.id})${role}`;
  }
}

function readSlidesSegments(segments: CanvasSegment[], budget: number, focusIds?: readonly string[]): string {
  const entries = segments.map(
    (segment, index) => ({ id: segment.id, block: `Slide ${index + 1} (id: ${segment.id}): ${segmentText(segment) || "(no text)"}` }),
  );
  if (!entries.length) return "";
  const fullLength = entries.reduce((sum, entry, index) => sum + entry.block.length + (index ? 1 : 0), 0);
  const focus = focusIdSet(focusIds);
  const ordered = fullLength > budget && focus.size > 0
    ? [...entries.filter((entry) => focus.has(entry.id)), ...entries.filter((entry) => !focus.has(entry.id))]
    : entries;
  const blocks = ordered.map((entry) => entry.block);
  const noticeReserve = 110;
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const sep = out.length ? 1 : 0;
    const isLast = i === blocks.length - 1;
    const limit = isLast ? budget : Math.max(0, budget - noticeReserve);
    if (used + sep + block.length <= limit) {
      out.push(block);
      used += sep + block.length;
    } else {
      if (!out.length) {
        const clipped = clipToBudget(block, Math.max(0, budget - noticeReserve));
        if (clipped) out.push(clipped);
        const omitted = blocks.length - 1;
        return omitted > 0
          ? `${out.join("\n")}\n\n[Truncated: ${omitted} more slide${omitted === 1 ? "" : "s"} omitted (limit: ${MAX_READ_CHARS} characters).]`
          : `${out.join("\n")}\n\n[Truncated: content exceeds ${MAX_READ_CHARS} characters.]`;
      }
      const omitted = blocks.length - i;
      return `${out.join("\n")}\n\n[Truncated: ${omitted} more slide${omitted === 1 ? "" : "s"} omitted (limit: ${MAX_READ_CHARS} characters).]`;
    }
  }
  return out.join("\n");
}

export function readSlides(page: AdapterPage, budget: number): string {
  if (!isRecord(page.data) || !Array.isArray(page.data.slides)) {
    return readSlidesSegments(page.segments ?? [], budget, page.focusIds);
  }

  const deck = normalizeDeck(page.data);
  if (!deck.slides.length) {
    return readSlidesSegments(page.segments ?? [], budget, page.focusIds);
  }

  const segmentById = new Map((page.segments ?? []).map((segment) => [segment.id, segmentText(segment)]));
  const rows = slideRows(deck.slides);
  const sectionOf = new Map<string, string>();
  // 名前の無い章の区切り（2 行目以降の行の先頭）。update_slide の section: "" で外せる。
  const unnamedBreaks = new Set<string>();
  rows.forEach((row, rowIndex) => row.slides.forEach((slide, slideIndex) => {
    if (row.title.trim()) sectionOf.set(slide.id, row.title.trim());
    else if (rowIndex > 0 && slideIndex === 0) unnamedBreaks.add(slide.id);
  }));
  const namedSections = rows.map((row) => row.title.trim()).filter(Boolean);

  // 末尾の告知（省略の行と、続きを読む呼び方の行）のための枠。
  const noticeReserve = 120 + READ_MORE_RESERVE;
  // 主題は ID と画面での名前（例：grotesk は「Bold」）。
  const metaLines = [`Theme: ${deck.theme.id} "${slideTheme(deck.theme.id).name}" (${deck.theme.mode})`];
  const pinned = deck.slides.filter(slideHasPinnedColors).length;
  if (pinned) {
    metaLines.push(`Fixed colors: ${pinned} slide${pinned === 1 ? " uses" : "s use"} fixed background or text colors (e.g. imported from PowerPoint); changing the theme or light/dark mode does not recolor them.`);
  }
  if (namedSections.length) {
    const sectionsLine = clipToBudget(`Sections: ${namedSections.join(" | ")}`, Math.min(1000, Math.max(0, budget - metaLines.join("\n").length - noticeReserve - 1)));
    if (sectionsLine) metaLines.push(sectionsLine);
  }
  const metaHeader = clipToBudget(metaLines.join("\n"), Math.max(0, budget - noticeReserve));
  const focus = focusIdSet(page.focusIds);

  // clipNotes：大きなデッキでは、1 枚の長い発表者ノートがほかのスライドを押し出さないよう、ノートを先頭だけにする。
  const formatSlideBlock = (slide: (typeof deck.slides)[number], index: number, prioritizeElements: boolean, maxBlockBudget?: number, clipNotes = false) => {
    const rawSection = sectionOf.get(slide.id) ?? (unnamedBreaks.has(slide.id) ? "(unnamed break)" : undefined);
    const compactSection = rawSection
      ? (prioritizeElements && rawSection.length > 24 ? `${safeSlice(rawSection, 23)}…` : rawSection)
      : undefined;
    const buildHeader = (sectionLabel?: string) => {
      const meta = [
        `id: ${slide.id}`, `layout: ${slide.layout}`, ...(sectionLabel ? [`section: ${sectionLabel}`] : []),
        ...(slide.transition && slide.transition !== "none" ? [`transition: ${slide.transition}`] : []),
        ...(slide.background ? [`background: ${slide.background}`] : []),
      ].join(", ");
      return `## Slide ${index + 1} (${meta})${slide.hidden ? " [hidden]" : ""}`;
    };
    let headerLine = buildHeader(compactSection);
    if (prioritizeElements && maxBlockBudget !== undefined && compactSection && headerLine.length + 48 > maxBlockBudget) {
      headerLine = buildHeader(undefined);
    }
    const lines = [headerLine];

    if (slide.elements.length) {
      const elements = prioritizeElements && focus.size > 0
        ? [...slide.elements.filter((element) => focus.has(element.id)), ...slide.elements.filter((element) => !focus.has(element.id))]
        : slide.elements;
      for (const element of elements) {
        lines.push(formatSlideElement(element));
      }
    } else {
      const fallback = segmentById.get(slide.id);
      if (fallback) lines.push(`- ${inlineLine(fallback)}`);
      else if (!slide.notes?.trim()) lines.push("(no text)");
    }

    const notes = slide.notes?.trim();
    if (notes) {
      // 短く切っても大して減らないノート（2 倍未満）はそのまま出す。
      lines.push(clipNotes && notes.length > NOTES_PREVIEW_CHARS * 2
        ? `Notes (clipped, ${notes.length} chars; ids: ["${slide.id}"] reads all): ${clipWithEllipsis(notes, NOTES_PREVIEW_CHARS)}`
        : `Notes: ${notes}`);
    }
    return lines.join("\n");
  };

  const slideEntries = deck.slides.map((slide, index) => {
    const titleEl = slide.elements.find((element) => element.type === "text" && element.role === "title")
      ?? slide.elements.find((element) => element.type === "text" && element.role === "quote")
      ?? slide.elements.find((element) => element.type === "text" && !isRichDocEmpty(element.doc));
    const shortTitle = titleEl?.type === "text" ? safeSlice(inlineLine(richDocText(titleEl.doc)), 48) : "";
    const section = sectionOf.get(slide.id);
    const indexLine = `Slide ${index + 1} (id: ${slide.id}, layout: ${slide.layout}${section ? `, section: ${safeSlice(section, 24)}` : ""}${slide.hidden ? ", hidden" : ""})${shortTitle ? `: ${shortTitle}` : ""}`;
    return {
      slide,
      index,
      indexLine,
      focused: focus.size > 0 && (focus.has(slide.id) || slide.elements.some((element) => focus.has(element.id))),
      block: formatSlideBlock(slide, index, false),
    };
  });
  // 全部は入らないデッキでは、選んでいないスライドの発表者ノートを先頭だけにしてから、入るかどうかを決める。
  if (metaHeader.length + slideEntries.reduce((sum, entry) => sum + 2 + entry.block.length, 0) > budget) {
    for (const entry of slideEntries) {
      if (!entry.focused) entry.block = formatSlideBlock(entry.slide, entry.index, false, undefined, true);
    }
  }
  type OrderedEntry = { block: string; indexLine: string; index: number };
  const ordered = (entry: (typeof slideEntries)[number]): OrderedEntry => ({ block: entry.block, indexLine: entry.indexLine, index: entry.index });

  // read_note の fromSlide（1 から）：その枚目から全文を出す。それより前のスライドは（選んだものを除き）索引だけにする。
  // デッキ全体が 1 回に収まるときは fromSlide を使わず、全部を出す（続きを読む必要がない）。
  const wholeLength = metaHeader.length + slideEntries.reduce((sum, entry) => sum + 2 + entry.block.length, 0);
  const start = wholeLength <= budget ? 0 : Math.min(Math.max(1, Math.trunc(page.fromSlide ?? 1) || 1), deck.slides.length) - 1;
  // fromSlide より前の（選んでいない）スライドは索引だけに出し、全文の候補から外す。
  const skippedEntries = slideEntries.filter((entry) => entry.index < start && !entry.focused);
  const candidateEntries = start > 0 ? slideEntries.filter((entry) => entry.index >= start || entry.focused) : slideEntries;
  const fullLength = metaHeader.length + candidateEntries.reduce((sum, entry) => sum + 2 + entry.block.length, 0);
  const largeIndexReserve = Math.min(2400, Math.max(noticeReserve, Math.floor(budget * 0.14)));
  // fromSlide で前を飛ばしたときは索引枠が必ず要るので、その枠を除いた残りに収まるかで判定する
  // （収まらないのに選択スライドを優先しないと、選んだスライドが索引側へ追い出される）。
  const overBudget = fullLength > budget - (skippedEntries.length > 0 ? largeIndexReserve : 0);
  // 20,000 文字を超える大きなデッキ（と fromSlide で前を飛ばしたとき）は、省略されたスライドの安定 ID 一覧を残すための枠を先に確保する。
  // 先に確保してから選択スライドに配分することで、索引枠によって選択済みスライドが追い出されるのを防ぐ。
  const indexReserve = overBudget || skippedEntries.length > 0 ? largeIndexReserve : noticeReserve;
  const focusedEntries = candidateEntries.filter((entry) => entry.focused);
  const unfocusedEntries = candidateEntries.filter((entry) => !entry.focused);
  const focusedReserve = unfocusedEntries.length > 0 || skippedEntries.length > 0 ? indexReserve : noticeReserve;
  let clippedAnyFocused = false;
  let usedFocusedFairShare = false;

  // 複数枚が選ばれているときは、先頭の 1 枚（長い発表者ノートなど）が枠を使い切らないよう短い選択スライドをそのまま残し、
  // 余った枠を長い選択スライドへ均等に配分してから残りを未選択スライドに回す。
  const orderedEntries: OrderedEntry[] = (() => {
    if (!overBudget || !focusedEntries.length) {
      return candidateEntries.map(ordered);
    }
    const availableForFocused = Math.max(0, budget - metaHeader.length - focusedReserve);
    const minEqualShare = Math.floor(availableForFocused / focusedEntries.length) - 2;
    if (minEqualShare < 140) {
      return [...focusedEntries, ...unfocusedEntries].map(ordered);
    }
    usedFocusedFairShare = true;

    const prepared = new Array<OrderedEntry>(focusedEntries.length);
    let remainingBudget = availableForFocused;
    let unresolved = focusedEntries.map((entry, idx) => ({ idx, entry }));

    while (unresolved.length > 0) {
      const share = Math.max(0, Math.floor(remainingBudget / unresolved.length) - 2);
      const nextUnresolved: typeof unresolved = [];
      let consumed = false;
      for (const item of unresolved) {
        if (item.entry.block.length <= share) {
          prepared[item.idx] = ordered(item.entry);
          remainingBudget -= item.entry.block.length + 2;
          consumed = true;
        } else {
          nextUnresolved.push(item);
        }
      }
      if (!consumed || !nextUnresolved.length) {
        unresolved = nextUnresolved;
        break;
      }
      unresolved = nextUnresolved;
    }

    for (let k = 0; k < unresolved.length; k++) {
      const item = unresolved[k];
      const leftCount = unresolved.length - k;
      const share = Math.max(0, Math.floor(remainingBudget / leftCount) - 2);
      const compact = formatSlideBlock(item.entry.slide, item.entry.index, true, share);
      let block: string;
      if (compact.length <= share) {
        block = compact;
      } else {
        block = clipToBudget(compact, share) || safeSlice(compact, share);
        clippedAnyFocused = true;
      }
      prepared[item.idx] = { block, indexLine: item.entry.indexLine, index: item.entry.index };
      remainingBudget = Math.max(0, remainingBudget - (block.length + 2));
    }

    return [
      ...prepared,
      ...(clippedAnyFocused ? [] : unfocusedEntries.map(ordered)),
    ];
  })();

  // limitOmitted は上限で全文を出せなかったスライド。fromSlide で飛ばしたスライドと合わせて、デッキの順に索引へ並べ、
  // 最後に続きを読む呼び方（fromSlide と ids）を必ず添える。
  const buildTruncationSuffix = (limitOmitted: readonly { indexLine: string; index: number }[], maxSuffixBudget: number): string => {
    const omitted = [...skippedEntries, ...limitOmitted].sort((a, b) => a.index - b.index);
    if (!omitted.length) return `[Truncated: content exceeds ${MAX_READ_CHARS} characters.]`;
    const notices: string[] = [];
    if (limitOmitted.length) {
      notices.push(`[Truncated: ${limitOmitted.length} more slide${limitOmitted.length === 1 ? "" : "s"} omitted (limit: ${MAX_READ_CHARS} characters).]`);
    }
    if (skippedEntries.length) notices.push(`[Slides before slide ${start + 1} are listed by ID only because fromSlide is ${start + 1}.]`);
    const baseNotice = notices.join("\n");
    // 続きは、上限で落ちたうち fromSlide 以降で最初のスライドから（無ければ省略した中で最初のスライドから）。
    let next = Infinity;
    for (const entry of limitOmitted) if (entry.index >= start && entry.index < next) next = entry.index;
    if (next === Infinity) for (const entry of omitted) if (entry.index < next) next = entry.index;
    const footer = `\n${readMoreSlidesLine(next + 1)}`;
    const header = "\nOmitted slides (stable IDs):";
    const listBudget = maxSuffixBudget - footer.length;
    if (listBudget < baseNotice.length + header.length + 24) return `${baseNotice}${footer}`;
    const lines: string[] = [baseNotice + header];
    let len = lines[0].length;
    let listed = 0;
    for (const entry of omitted) {
      const line = `\n- ${entry.indexLine}`;
      const tailReserve = listed + 1 < omitted.length ? 28 : 0;
      if (len + line.length + tailReserve > listBudget) break;
      lines.push(line);
      len += line.length;
      listed++;
    }
    if (listed < omitted.length) {
      const more = `\n- … (+${omitted.length - listed} more)`;
      if (len + more.length <= listBudget) lines.push(more);
    }
    return `${listed > 0 ? lines.join("") : baseNotice}${footer}`;
  };

  const out: string[] = metaHeader ? [metaHeader] : [];
  let used = metaHeader.length;

  for (let i = 0; i < orderedEntries.length; i++) {
    const block = orderedEntries[i].block;
    const sep = out.length ? 2 : 0; // "\n\n"
    const isLast = i === orderedEntries.length - 1;
    const reserve = isLast
      ? (clippedAnyFocused ? noticeReserve : skippedEntries.length ? indexReserve : 0)
      : (i < focusedEntries.length && usedFocusedFairShare ? focusedReserve : indexReserve);
    const limit = Math.max(0, budget - reserve);
    if (used + sep + block.length <= limit) {
      out.push(block);
      used += sep + block.length;
    } else {
      if (i === 0) {
        const omittedEntries = orderedEntries.slice(1);
        const remaining = Math.max(0, budget - used - sep - (omittedEntries.length || skippedEntries.length ? indexReserve : noticeReserve));
        const clipped = clipToBudget(block, remaining);
        if (clipped) {
          out.push(clipped);
          used += sep + clipped.length;
        }
        const suffix = buildTruncationSuffix(omittedEntries, Math.max(noticeReserve, budget - used - sep));
        return `${out.join("\n\n")}\n\n${suffix}`;
      }
      const omittedEntries = orderedEntries.slice(i);
      const suffix = buildTruncationSuffix(omittedEntries, Math.max(noticeReserve, budget - used - sep));
      return `${out.join("\n\n")}\n\n${suffix}`;
    }
  }

  const joined = out.join("\n\n");
  if (clippedAnyFocused) {
    if (unfocusedEntries.length > 0 || skippedEntries.length > 0) {
      const suffix = buildTruncationSuffix(unfocusedEntries.map(ordered), Math.max(noticeReserve, budget - used - (out.length ? 2 : 0)));
      return out.length ? `${joined}\n\n${suffix}` : suffix;
    }
    const notice = `\n\n[Truncated: content exceeds ${MAX_READ_CHARS} characters.]\nSome selected slides were shortened to fit; call read_note again with fewer ids to read them in full.`;
    if (joined.length + notice.length <= budget) return `${joined}${notice}`;
    const maxBody = Math.max(0, budget - notice.length);
    const clippedBody = clipToBudget(joined, maxBody) || safeSlice(joined, maxBody);
    return clippedBody ? `${clippedBody}${notice}` : safeSlice(notice.trimStart(), budget);
  }
  if (skippedEntries.length) {
    const suffix = buildTruncationSuffix([], Math.max(noticeReserve, budget - used - (out.length ? 2 : 0)));
    return out.length ? `${joined}\n\n${suffix}` : suffix;
  }
  return joined;
}

export function canvasTextAdapter(kind: CanvasKind): PageAdapter {
  return {
    kind,
    needsData: true,
    ...canvasStorage(kind),
    read(page) {
      const header = `# ${page.title}\n\n`;
      const budget = Math.max(0, MAX_READ_CHARS - header.length);
      const body = kind === "whiteboard" ? readWhiteboard(page, budget) : readSlides(page, budget);
      return `${header}${body || "(This page has no text.)"}`;
    },
    readNote() {
      return kind === "whiteboard"
        ? `This page is ${KIND_NAMES[kind]}, not a note. You can read its structured frames, elements (with IDs, types, text, groups and page links) and arrow/line connections; the tools cannot change it yet, so tell the user it can't be edited from chat yet.`
        : `This page is ${KIND_NAMES[kind]}, not a note. You can read its theme, sections, slides (with stable slide IDs and layouts), elements (with IDs, roles, rich text, tables and image descriptions) and speaker notes; the tools cannot change it yet, so tell the user it can't be edited from chat yet.`;
    },
  };
}
