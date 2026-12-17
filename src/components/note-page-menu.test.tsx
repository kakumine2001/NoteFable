import type { ReactElement, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ menuOpen: true }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
    useEffect: () => {},
    useId: () => "page-menu-test-id",
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => {
      if (initial === null && hooks.menuOpen) {
        hooks.menuOpen = false;
        return [{ anchor: { left: 0, right: 40, top: 0, bottom: 40 } as DOMRect, trigger: {} as HTMLButtonElement, focusLast: false }, vi.fn()];
      }
      return [initial, vi.fn()];
    },
  };
});
vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));
vi.mock("@/components/draw-diagram-dialog", () => ({
  useDiagramJob: () => null,
}));
vi.mock("@/components/slides-wizard", () => ({
  useSlidesJobState: () => null,
}));

import { NotePageMenu } from "./note-page-menu";
import type { NotePageSummary } from "@/types/notes";

type AnyElement = ReactElement<Record<string, unknown>>;

function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  const el = node as AnyElement;
  return textOf(el.props?.children as ReactNode);
}

function menuTokens(node: ReactNode): string[] {
  const tokens: string[] = [];
  const visit = (item: ReactNode) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) { item.forEach(visit); return; }
    const el = item as AnyElement;
    if (el.type === "hr") { tokens.push("---"); return; }
    if (el.type === "div" && el.props?.className === "notes-menu-label") {
      tokens.push(`[${textOf(el).trim()}]`);
      return;
    }
    if (el.type === "button" && typeof el.props?.role === "string" && el.props.role.startsWith("menuitem")) {
      const label = textOf(el).replace(/^Ag\s+/, "").replace(/\s+/g, " ").trim();
      tokens.push(label);
      return;
    }
    if (typeof el.type === "function" && el.type.name === "ToggleItem") {
      visit((el.type as (props: unknown) => ReactNode)(el.props));
      return;
    }
    visit(el.props?.children as ReactNode);
  };
  visit(node);
  return tokens;
}

const makePage = (kind: NotePageSummary["kind"], extra: Partial<NotePageSummary> = {}): NotePageSummary => ({
  id: `p-${kind}`,
  kind,
  title: "Test",
  icon: null,
  version: 1,
  groupId: null,
  parentId: null,
  position: 0,
  favoritedAt: null,
  createdAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  ...extra,
});

function renderMenu(page: NotePageSummary, extra?: { slidesReady?: boolean }) {
  hooks.menuOpen = true;
  return NotePageMenu({
    page,
    busy: false,
    error: "",
    onSettings: vi.fn(),
    onPresent: vi.fn(),
    onExportSlides: vi.fn(),
    slidesReady: extra?.slidesReady,
    onShare: vi.fn(),
    onHistory: vi.fn(),
    onFavorite: vi.fn(),
    onDuplicate: vi.fn(),
    onAddSubpage: vi.fn(),
    onDrawDiagram: vi.fn(),
    onGenerateSlides: vi.fn(),
    onImportPptx: vi.fn(),
    onMove: vi.fn(),
    onCopyMarkdown: vi.fn(),
    onExport: vi.fn(),
    onTrash: vi.fn(),
  });
}

function menuButtons(node: ReactNode): AnyElement[] {
  const buttons: AnyElement[] = [];
  const visit = (item: ReactNode) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) { item.forEach(visit); return; }
    const el = item as AnyElement;
    if (el.type === "button" && typeof el.props?.role === "string" && el.props.role.startsWith("menuitem")) {
      buttons.push(el);
      return;
    }
    if (typeof el.type === "function" && el.type.name === "ToggleItem") {
      visit((el.type as (props: unknown) => ReactNode)(el.props));
      return;
    }
    visit(el.props?.children as ReactNode);
  };
  visit(node);
  return buttons;
}

describe("NotePageMenu reorganized grouping", () => {
  beforeEach(() => {
    hooks.menuOpen = true;
  });

  it("groups note actions cleanly: Favorites/Lock, unified Style, Present/Share, History/Organize, AI, Export, Report/Trash", () => {
    const tokens = menuTokens(renderMenu(makePage("note", { aiUpdatedAt: "2026-11-28T00:00:00.000Z" })));
    expect(tokens).toEqual([
      "Add to Favorites",
      "Lock page",
      "---",
      "[Style]",
      "Default",
      "Serif",
      "Mono",
      "Small text",
      "Full width",
      "---",
      "Present",
      "Share",
      "---",
      "Version history",
      "Duplicate",
      "Add a page inside",
      "Move to",
      "---",
      "Generate whiteboard",
      "Generate slides",
      "---",
      "Copy as Markdown",
      "Export Markdown",
      "---",
      "Report AI content",
      "Move to Trash",
    ]);
    expect(tokens).not.toContain("Find in page");
  });

  it("omits typography, presentation, AI convert, and Markdown export for whiteboards", () => {
    const tokens = menuTokens(renderMenu(makePage("whiteboard")));
    expect(tokens).toEqual([
      "Add to Favorites",
      "Lock page",
      "---",
      "Share",
      "---",
      "Version history",
      "Duplicate",
      "Add a page inside",
      "Move to",
      "---",
      "Move to Trash",
    ]);
  });

  it("shows Present, Import PowerPoint, and slide exports for slides without typography or AI note tools", () => {
    const tokens = menuTokens(renderMenu(makePage("slides")));
    expect(tokens).toEqual([
      "Add to Favorites",
      "Lock page",
      "---",
      "Present",
      "Share",
      "---",
      "Version history",
      "Duplicate",
      "Add a page inside",
      "Move to",
      "---",
      "Import PowerPoint",
      "Export PDF",
      "Export PDF with speaker notes",
      "Export PNG images",
      "Export PowerPoint (PPTX)",
      "---",
      "Move to Trash",
    ]);
  });

  it("disables Present and slide export actions until the Slides editor is ready", () => {
    const buttons = menuButtons(renderMenu(makePage("slides"), { slidesReady: false }));
    const disabledByLabel = Object.fromEntries(
      buttons.map((button) => [textOf(button).replace(/\s+/g, " ").trim(), Boolean(button.props.disabled)]),
    );
    expect(disabledByLabel["Present"]).toBe(true);
    expect(disabledByLabel["Export PDF"]).toBe(true);
    expect(disabledByLabel["Export PDF with speaker notes"]).toBe(true);
    expect(disabledByLabel["Export PNG images"]).toBe(true);
    expect(disabledByLabel["Export PowerPoint (PPTX)"]).toBe(true);
    expect(disabledByLabel["Share"]).toBe(false);
    expect(disabledByLabel["Import PowerPoint"]).toBe(false);
  });
});
