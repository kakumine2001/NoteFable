import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({ states: [] as unknown[], effects: [] as (() => void | (() => void))[] }));
vi.mock("react", async (original) => {
  const actual = await original<typeof import("react")>();
  return {
    ...actual,
    useCallback: <T,>(fn: T) => fn,
    useEffect: (effect: () => void | (() => void)) => { hooks.effects.push(effect); },
    useId: () => "pptx-test-id",
    useRef: (initial: unknown) => ({ current: initial }),
    useState: (initial: unknown) => [hooks.states.length ? hooks.states.shift() : initial, vi.fn()],
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  };
});
vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string, vars?: Record<string, unknown>) =>
    key.replace(/\{(\w+)\}/g, (match, name: string) => String(vars?.[name] ?? match)),
}));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: vi.fn() }));
const bridge = vi.hoisted(() => ({ canOpen: false, canShowImport: false, canShowStorageLimit: false, posted: [] as unknown[] }));
vi.mock("@/lib/native-bridge", () => ({
  nativeCanOpenPage: () => bridge.canOpen,
  nativeCanShowPptxImport: () => bridge.canShowImport,
  nativeCanShowStorageLimit: () => bridge.canShowStorageLimit,
  postToNative: (message: unknown) => { bridge.posted.push(message); return true; },
}));
const importerMock = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("@/lib/slides/pptx-import", async (original) => {
  const actual = await original<typeof import("@/lib/slides/pptx-import")>();
  return { ...actual, importPptxFile: importerMock.run };
});

import { NewPageButton } from "./new-page-button";
import { NotePageMenu } from "./note-page-menu";
import { PptxImportHost } from "./pptx-import-dialog";
import { preloadAiCreationDialogs } from "@/lib/lazy-dialogs";
import { cancelPptxImport, clearPptxImportError, closePptxImport, getPptxImport, openPptxImport, pptxImportBack, resetPptxImport, startPptxImport } from "@/lib/pptx-import-jobs";
import { StorageLimitError } from "@/lib/usage-plans";
import type { NoteGroupSummary, NotePageSummary } from "@/types/notes";

type AnyElement = ReactElement<Record<string, unknown>>;

function elements(node: ReactNode): AnyElement[] {
  const found: AnyElement[] = [];
  const visit = (item: ReactNode) => {
    if (!item || typeof item !== "object") return;
    if (Array.isArray(item)) { item.forEach(visit); return; }
    const el = item as AnyElement;
    found.push(el);
    visit(el.props?.children as ReactNode);
  };
  visit(node);
  return found;
}
function textOf(node: ReactNode): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(" ");
  return textOf((node as AnyElement).props?.children as ReactNode);
}
const buttons = (tree: ReactNode) => elements(tree).filter((el) => el.type === "button");
const labelOf = (el: AnyElement) => (textOf(el).trim() || String(el.props["aria-label"] ?? ""));
const labels = (tree: ReactNode) => buttons(tree).map(labelOf);
const byLabel = (tree: ReactNode, label: string) => buttons(tree).find((el) => labelOf(el) === label);
const click = (el: AnyElement | undefined) => (el?.props.onClick as () => void)();
const names = (tree: ReactNode) => elements(tree).map((el) => (typeof el.type === "function" ? el.type.name : ""));

function renderDialog(embedded = false, groups: NoteGroupSummary[] = []) {
  const host = PptxImportHost({ embedded, groups }) as AnyElement | null;
  if (!host) return null;
  hooks.states = [];
  hooks.effects = [];
  const lazy = (host.type as (props: unknown) => AnyElement | null)(host.props);
  if (!lazy) return null;
  hooks.states = [];
  hooks.effects = [];
  return (lazy.type as (props: unknown) => ReactNode)(lazy.props);
}

const SLIDE_PAGE = { id: "cslide01", kind: "slides", title: "Deck", icon: null, version: 1, groupId: null } as NotePageSummary;
const NOTE_PAGE = { id: "cnote01", kind: "note", title: "Doc", icon: null, version: 1, groupId: null } as NotePageSummary;

beforeEach(async () => {
  hooks.states = [];
  hooks.effects = [];
  bridge.canOpen = false;
  bridge.canShowImport = false;
  bridge.canShowStorageLimit = false;
  bridge.posted = [];
  importerMock.run.mockReset();
  vi.stubGlobal("window", { dispatchEvent: vi.fn() });
  await preloadAiCreationDialogs();
  resetPptxImport();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("PptxImportHost dialog & entries", () => {
  it("shows compatibility boundary on pick screen, per-slide report after import, and uses zero Sparkles icons", async () => {
    expect(renderDialog()).toBeNull();
    openPptxImport();
    const pick = renderDialog();
    const pickText = textOf(pick);
    expect(pickText).toContain("Import PowerPoint");
    expect(pickText).toContain("Up to 50 MB and 200 slides.");
    expect(names(pick)).not.toContain("Sparkles");

    importerMock.run.mockResolvedValueOnce({
      page: SLIDE_PAGE,
      report: {
        slideCount: 4,
        uploadedImageCount: 2,
        totalUnsupported: 2,
        totalPreviews: 1,
        slides: [
          {
            slideNumber: 2,
            slideTitle: "Revenue",
            issues: [
              { kind: "chart", count: 1, previewCount: 1 },
              { kind: "animation", count: 1, previewCount: 0 },
            ],
          },
        ],
      },
    });

    await startPptxImport(new File([new Uint8Array([1])], "deck.pptx"));
    const done = renderDialog();
    const doneText = textOf(done);
    expect(doneText).toContain("Imported “Deck” (4 slides).");
    expect(doneText).toContain("Unsupported items by slide (2)");
    expect(doneText).toContain("Slide 2");
    expect(doneText).toContain("Revenue");
    expect(doneText).toContain("Chart (static preview placed)");
    expect(doneText).toContain("Animations");
    expect(names(done)).not.toContain("Sparkles");
    click(byLabel(done, "Open slides"));
    expect(getPptxImport()).toBeNull();
  });

  it("posts storageLimit and pptxImport open/closed to native bridge when embedded", async () => {
    openPptxImport();
    bridge.canShowImport = true;
    bridge.canShowStorageLimit = true;
    hooks.effects = [];
    PptxImportHost({ embedded: true });
    const cleanup = hooks.effects[0]() as () => void;
    expect(bridge.posted).toEqual([{ type: "pptxImport", state: "open" }]);

    importerMock.run.mockRejectedValueOnce(new StorageLimitError("Full", "member", 50, 100));
    await startPptxImport(new File([new Uint8Array([1])], "deck.pptx"));
    bridge.posted = [];
    renderDialog(true);
    hooks.effects.forEach((effect) => { if (String(effect).includes("storageLimit")) effect(); });
    expect(bridge.posted).toEqual([{ type: "storageLimit", tier: "member", used: 50, limit: 100 }]);
    cleanup();
  });

  it("shows Import PowerPoint in NewPageButton where slides can be created and in NotePageMenu for slides only", () => {
    const onImportPptx = vi.fn();
    hooks.states = [{ anchor: {}, trigger: {}, focusLast: false }];
    const all = NewPageButton({
      kinds: ["note", "whiteboard", "slides"], busy: false, onCreate: vi.fn(), onGenerate: vi.fn(), onImportPptx,
      className: "c", menuLabel: "New page", children: "+",
    });
    expect(labels(all)).toEqual(["+", "Note", "Whiteboard", "Slides", "Generate with AI", "Import PowerPoint"]);
    click(byLabel(all, "Import PowerPoint"));
    expect(onImportPptx).toHaveBeenCalledTimes(1);

    hooks.states = [{ anchor: {}, trigger: {}, focusLast: false }];
    const slidesOnly = NewPageButton({
      kinds: ["slides"], busy: false, onCreate: vi.fn(), onGenerate: vi.fn(), onImportPptx,
      className: "c", menuLabel: "New slide deck", children: "+",
    });
    expect(labels(slidesOnly)).toEqual(["+", "New slide deck", "Generate with AI", "Import PowerPoint"]);

    hooks.states = [{ anchor: {}, trigger: {}, focusLast: false }, false];
    const slideMenu = NotePageMenu({
      page: SLIDE_PAGE, busy: false, error: "", onSettings: vi.fn(), onFavorite: vi.fn(), onDuplicate: vi.fn(),
      onAddSubpage: vi.fn(), onImportPptx, onMove: vi.fn(), onExport: vi.fn(), onTrash: vi.fn(),
    });
    expect(labels(slideMenu)).toContain("Import PowerPoint");

    hooks.states = [{ anchor: {}, trigger: {}, focusLast: false }, false];
    const noteMenu = NotePageMenu({
      page: NOTE_PAGE, busy: false, error: "", onSettings: vi.fn(), onFavorite: vi.fn(), onDuplicate: vi.fn(),
      onAddSubpage: vi.fn(), onImportPptx, onMove: vi.fn(), onExport: vi.fn(), onTrash: vi.fn(),
    });
    expect(labels(noteMenu)).not.toContain("Import PowerPoint");
  });

  it("retains the project picker after cancel/error and blocks cancel/close during final page creation", async () => {
    const groups = [{ id: "g1", name: "Roadmap" }] as NoteGroupSummary[];
    openPptxImport();
    expect(elements(renderDialog(false, groups)).some((el) => el.type === "select")).toBe(true);

    // プロジェクトを選んで失敗しても、再選択画面でプロジェクト選択は消えない。
    importerMock.run.mockRejectedValueOnce(new Error("Bad file"));
    await startPptxImport(new File([new Uint8Array([1])], "bad.pptx"), "g1");
    clearPptxImportError();
    expect(getPptxImport()?.groupId).toBe("g1");
    expect(getPptxImport()?.fixedTarget).toBe(false);
    expect(elements(renderDialog(false, groups)).some((el) => el.type === "select")).toBe(true);

    // 固定プロジェクトから開いた場合はプロジェクト選択を出さない。
    openPptxImport({ groupId: "g1" });
    expect(getPptxImport()?.fixedTarget).toBe(true);
    expect(elements(renderDialog(false, groups)).some((el) => el.type === "select")).toBe(false);

    // saving 段階中は Cancel / Close / Back が無視され、コミット完了まで閉じない。
    openPptxImport();
    let resolveSave!: (value: unknown) => void;
    importerMock.run.mockImplementationOnce((_file: File, opts: { onProgress?: (p: { stage: string; done: number; total: number }) => void }) => {
      opts.onProgress?.({ stage: "saving", done: 0, total: 1 });
      return new Promise((resolve) => { resolveSave = resolve; });
    });
    const runPromise = startPptxImport(new File([new Uint8Array([1])], "ok.pptx"));
    const savingTree = renderDialog(false, groups);
    expect(byLabel(savingTree, "Cancel")?.props.disabled).toBe(true);
    expect(byLabel(savingTree, "Close")?.props.disabled).toBe(true);
    cancelPptxImport();
    expect(closePptxImport()).toBe(false);
    expect(pptxImportBack()).toBe(true);
    expect(getPptxImport()?.phase).toBe("working");

    resolveSave({
      page: SLIDE_PAGE,
      report: { slideCount: 1, uploadedImageCount: 0, totalUnsupported: 0, totalPreviews: 0, slides: [] },
    });
    await runPromise;
    expect(getPptxImport()?.phase).toBe("done");
  });
});
