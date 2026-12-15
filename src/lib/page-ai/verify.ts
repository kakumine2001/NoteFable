import { flattenBlocks } from "@/lib/note-markdown";
import { blockText } from "@/lib/note-text";
import { normalizeDeck, type SlideElement } from "@/lib/slides/model";
import { richDocText } from "@/lib/slides/rich-text";
import { formulaDataOf } from "@/lib/whiteboard/formula";
import { storedToScene } from "@/lib/whiteboard/scene";
import { AdapterError, type AdapterPage } from "./adapter";

const PROPERTIES = ["exists", "type", "title", "count", "text", "contains", "x", "y", "width", "height", "rotation", "equalSides", "rounded"] as const;
const MAX_CHECKS = 40;
export const DRAFT_CHECKS = {
  type: ["array", "null"],
  description: `On submit, up to ${MAX_CHECKS} requirements from the request, or null. Compared with the actual final draft. Use strings for values, including numbers and true/false. count = blocks, live board elements, slides or elements on one slide. text is exact, contains checks a text fragment. Dimensions are before rotation in px. equalSides compares width and height. Failure keeps the draft editable.`,
  items: {
    type: "object",
    properties: {
      target: { type: ["string", "null"], description: "null for the page, a note block number as a string, or a stable slide/element ID from this draft." },
      property: { type: "string", enum: PROPERTIES },
      expected: { type: "string" },
    },
    required: ["target", "property", "expected"], additionalProperties: false,
  },
};

type Property = typeof PROPERTIES[number];
type Facts = Partial<Record<Property, string | boolean | number>>;
type Targets = Map<string | null, Facts>;

function elementText(element: SlideElement) {
  switch (element.type) {
    case "shape": case "text": return richDocText(element.doc);
    case "image": return element.alt;
    case "table": return element.rows.map(row => row.cells.map(cell => cell.text).join("\t")).join("\n");
    case "whiteboard": return element.frameName;
    case "line": return "";
  }
}

function factsOf(page: AdapterPage): Targets {
  const targets: Targets = new Map();
  const text: string[] = [];
  let count: number;
  if (page.kind === "note") {
    const blocks = flattenBlocks(page.blocks);
    count = blocks.length;
    blocks.forEach((block, index) => {
      const content = blockText(block);
      text.push(content);
      targets.set(String(index + 1), { type: String(block.type), text: content });
    });
  } else if (page.kind === "slides") {
    const { slides } = normalizeDeck(page.data);
    count = slides.length;
    for (const slide of slides) {
      const content = slide.elements.map(elementText);
      text.push(...content);
      targets.set(slide.id, { type: "slide", count: slide.elements.length, text: content.join("\n") });
      slide.elements.forEach((el, index) => {
        targets.set(el.id, {
          type: el.type, text: content[index], x: el.x, y: el.y, width: el.w, height: el.h,
          rotation: el.rotation, equalSides: el.w === el.h,
          ...(el.type === "shape" ? { rounded: el.shape === "roundRect" } : {}),
        });
      });
    }
  } else {
    const { elements } = storedToScene(page.data);
    count = elements.length;
    const labels = new Map<string, string[]>();
    for (const el of elements) {
      const value = formulaDataOf(el.customData)?.latex ?? el.originalText ?? el.text ?? el.name;
      if (typeof value !== "string" || !value) continue;
      text.push(value);
      const id = typeof el.containerId === "string" ? el.containerId : el.id;
      const list = labels.get(id) ?? [];
      list.push(value);
      labels.set(id, list);
    }
    for (const el of elements) {
      const facts: Facts = {
        type: el.type, text: labels.get(el.id)?.join("\n") ?? (typeof el.text === "string" ? el.text : ""),
        rotation: typeof el.angle === "number" ? el.angle * 180 / Math.PI : 0,
        ...(el.type === "rectangle" || el.type === "diamond" ? { rounded: !!el.roundness } : {}),
      };
      for (const key of ["x", "y", "width", "height"] as const) {
        const value = el[key];
        if (typeof value === "number" && Number.isFinite(value)) facts[key] = value;
      }
      if (facts.width !== undefined && facts.height !== undefined) facts.equalSides = facts.width === facts.height;
      targets.set(el.id, facts);
    }
  }
  return targets.set(null, { title: page.title, type: page.kind, text: text.join("\n"), count });
}

// Check only the normalized result. No arbitrary object paths or predicates
// are accepted. Failures identify the test, without echoing private content.
export function verifyDraft(page: AdapterPage, checks: unknown) {
  if (checks == null) return;
  if (!Array.isArray(checks) || checks.length > MAX_CHECKS) throw new AdapterError(`checks must contain at most ${MAX_CHECKS} conditions.`);
  if (!checks.length) return;
  const targets = factsOf(page);
  const failures: string[] = [];
  for (const [index, check] of checks.entries()) {
    const { target, property, expected } = check ?? {};
    if ((target !== null && (typeof target !== "string" || !target || target.length > 120)) ||
        !PROPERTIES.includes(property) || typeof expected !== "string" || expected.length > 2_000) {
      throw new AdapterError(`Invalid draft check #${index + 1}. Use a target, supported property and expected value as a string.`);
    }
    const facts = targets.get(target);
    const actual = property === "exists" ? !!facts : property === "contains" ? facts?.text : facts?.[property as Property];
    // sceneToStored preserves five decimal places in radians and two in px.
    const delta = typeof actual === "number" ? Math.abs(actual - Number(expected)) : NaN;
    const numeric = property === "rotation"
      ? Math.min(delta % 360, 360 - delta % 360) <= (page.kind === "whiteboard" ? 0.000005 * 180 / Math.PI + 1e-8 : 1e-6)
      : delta <= (page.kind === "whiteboard" && property !== "count" ? 0.00500001 : 1e-6);
    const pass = property === "contains" ? !!expected && typeof actual === "string" && actual.includes(expected)
      : typeof actual === "number" ? !!expected.trim() && numeric
      : actual !== undefined && String(actual) === expected;
    if (!pass) {
      const reason = !facts ? "missing target" : actual === undefined ? "unsupported target" : typeof actual === "string" ? "mismatch" : `got ${actual}`;
      failures.push(`#${index + 1} ${property}: ${reason}`);
    }
  }
  if (failures.length) throw new AdapterError(`Draft checks failed (${failures.join(", ")}). Nothing was submitted. Inspect and correct the draft, then retry with the latest version and the original requirements.`, undefined, { code: "draft_check" });
}
