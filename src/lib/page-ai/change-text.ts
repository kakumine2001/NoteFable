import { createTranslator, type Translate } from "@/lib/i18n/translate";
import type { NoteInlineStyle } from "./note-schema";
import type { ProposalChange } from "./types";

// These strings are the content of a generated proposal, saved in the
// language of the request. The card, buttons and status remain client-side.
export const english = createTranslator({});

const marks: Record<NoteInlineStyle, string> = {
  bold: "Bold", italic: "Italic", underline: "Underline", strike: "Strikethrough", code: "Code",
};
export const markLabel = (key: NoteInlineStyle, t: Translate) => t(marks[key]);

export function propertyText(key: string, value: unknown, t: Translate) {
  switch (key) {
    case "previewWidth": return `${t("Width")} · ${typeof value === "number" ? `${value}px` : t("Auto")}`;
    case "showPreview": return `${t("Image")} · ${value === false ? "−" : "✓"}`;
    case "textColor": case "backgroundColor": {
      const color = typeof value === "string" && value ? value : "default";
      return `${key === "textColor" ? t("Text color") : t("Background color")} · ${t(color[0].toUpperCase() + color.slice(1))}`;
    }
    case "textAlignment": {
      const align = value === "center" ? t("Center") : value === "right" ? t("Right") : value === "justify" ? t("Justify") : t("Left");
      return `${t("Text align")} · ${align}`;
    }
    default: return "";
  }
}

// Existing clients localize the older Excalidraw names. Give new shapes and
// assets readable names without interpreting arbitrary page or label text.
function drawingName(type: string, t: Translate) {
  switch (type) {
    case "square": return t("Square");
    case "circle": return t("Circle");
    case "formula": return t("Equation");
    case "image": return t("Image");
    case "pageCard": return t("Linked page");
    default: return null;
  }
}

export function describeDrawingChange(change: ProposalChange, t = english) {
  if (change.op !== "add" || change.target?.type !== "elements" || !change.after) return change;
  const match = /^(square|circle|formula|image|pageCard): ([\s\S]+)$/.exec(change.after);
  if (!match) return change;
  const type = drawingName(match[1], t);
  if (!type) return change;
  const empty = match[2] === "(empty)" && change.target.name === match[1];
  return {
    ...change, target: { ...change.target, ...(empty ? { name: type } : {}) },
    after: empty ? undefined : `${type} · ${match[2]}`,
  };
}

export function describeDrawingSummary(line: string, t = english) {
  return line.replace(/^- (square|circle|formula|image|pageCard): /, (_, type: string) => `- ${drawingName(type, t)} · `);
}
