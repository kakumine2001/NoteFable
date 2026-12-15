import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// 常駐 WebView の中で出す提案プレビュー（notefableEmbed.proposalPreview）。エディターなど重い部品は差し替え、
// 「ページを開いていない空の画面でだけ出す・close() / openPage() で消す・開いている窓は乱さない」を確かめる。
const panels = vi.hoisted(() => ({ wizard: null as unknown, aiGenerate: null as unknown, pptx: null as unknown }));
const select = vi.hoisted(() => vi.fn(async () => true));
// 提案プレビューの部品（遅延読み込み）をこのページで読めなかった、の切り替え。
const loader = vi.hoisted(() => ({ unavailable: false }));

vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: "en", setPreference: async () => true, changeError: null }),
}));
vi.mock("@/components/models-provider", () => ({
  useModels: () => ({ defaultModel: "m1", getModelOption: () => ({ defaultReasoning: "low" }), options: [] }),
}));
vi.mock("@/lib/model-preference", () => ({
  readEmbedModelPreference: () => ({}),
  readModelPreference: () => null,
  resolveModelPreference: () => null,
}));
vi.mock("@/lib/use-note-pages", () => ({
  useNotePages: () => ({ active: null, activeId: null, loading: false, select, deactivate: () => {}, prefetchPages: async () => {}, backupError: null }),
}));
vi.mock("@/components/notes-workspace", () => ({ NotesWorkspace: () => <div data-testid="workspace" /> }));
vi.mock("@/components/proposal-embed-preview", () => ({
  ProposalEmbedPreview: ({ proposalId }: { proposalId: string }) => <div data-preview={proposalId} />,
}));
vi.mock("@/components/proposal-embed-preview-loader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/proposal-embed-preview-loader")>()),
  proposalEmbedPreviewUnavailable: () => loader.unavailable,
}));
vi.mock("@/components/draw-diagram-dialog", () => ({ DrawDiagramHost: () => null }));
vi.mock("@/lib/lazy-dialogs", () => ({ LazyNoteHistoryDialog: () => null, useIdlePreloadLazyDialogs: () => {} }));
vi.mock("@/lib/i18n/blocknote-locales", () => ({ loadBlockNoteDictionary: async () => ({}) }));
vi.mock("@/lib/preload-editor", () => ({ preloadPageEditor: () => {} }));
vi.mock("@/lib/page-find", () => ({ PageFindSession: class { close() {} setQuery() {} step() {} } }));
vi.mock("@/lib/search-reveal", () => ({ cancelCanvasReveal: () => {}, revealNoteBlock: async () => {} }));
vi.mock("@/lib/whiteboard/reveal", () => ({ cancelWhiteboardReveal: () => {}, requestWhiteboardReveal: () => {} }));
vi.mock("@/lib/canvas-flush", () => ({ flushCanvasEditors: async () => true }));
vi.mock("@/lib/export-file", () => ({ cancelNativeExports: () => {} }));
vi.mock("@/lib/draw-diagram-jobs", () => ({ closeDiagramDialog: () => {} }));
vi.mock("@/components/slides-wizard", () => ({ SlidesWizardHost: () => null }));
vi.mock("@/components/ai-generate-panel", () => ({ AiGenerateHost: () => null }));
vi.mock("@/components/pptx-import-dialog", () => ({ PptxImportHost: () => null }));
vi.mock("@/lib/slides-wizard-jobs", () => ({
  getSlidesWizard: () => panels.wizard,
  hideSlidesWizard: () => false,
  openSlidesWizard: () => {},
  slidesWizardBack: () => false,
}));
vi.mock("@/lib/ai-generate-jobs", () => ({
  getAiGenerate: () => panels.aiGenerate,
  resetAiGenerate: () => { panels.aiGenerate = null; },
  hideAiGenerate: () => false,
  openAiGenerate: () => {},
  aiGenerateBack: () => false,
}));
vi.mock("@/lib/pptx-import-jobs", () => ({
  getPptxImport: () => panels.pptx,
  hidePptxImport: () => false,
  openPptxImport: () => {},
  pptxImportBack: () => false,
}));
vi.mock("@/lib/use-back-to-close", () => ({ afterSheetHistory: (run: () => void) => run(), useBackToClose: () => {} }));

import { NoteEmbed } from "./note-embed";
import { resetProposalContentPrefetchForTests } from "@/lib/proposal-content-prefetch";

type Embed = { proposalPreview: (request: unknown) => boolean; close: () => boolean; openPage: (request: unknown) => boolean };

describe("note-embed in-place proposal preview", () => {
  let root: Root | null = null;
  let container: HTMLElement;
  let scrollTo: ReturnType<typeof vi.fn>;
  let fetched: string[];

  const settle = async () => {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  async function mount(search: string) {
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    const win = dom.window as unknown as Record<string, unknown>;
    win.location = new URL(`https://app.test/note-embed${search}`);
    win.history = { state: null, pushState: () => {}, replaceState: () => {}, back: () => {} };
    scrollTo = vi.fn();
    win.scrollTo = scrollTo;
    win.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("CustomEvent", dom.window.CustomEvent);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      fetched.push(url);
      return Response.json({ status: "pending", kind: "edit", pageKind: "whiteboard", title: "Board", changes: [] });
    }));
    container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => { root!.render(<NoteEmbed />); });
    await settle();
    return (dom.window as unknown as { notefableEmbed: Embed }).notefableEmbed;
  }

  const shownPreview = () => container.querySelector("[data-preview]")?.getAttribute("data-preview") ?? null;

  beforeEach(() => {
    fetched = [];
    loader.unavailable = false;
    resetProposalContentPrefetchForTests();
    panels.wizard = null;
    panels.aiGenerate = null;
    panels.pptx = null;
    select.mockClear();
  });

  afterEach(async () => {
    if (root) await act(async () => { root!.unmount(); });
    root = null;
    vi.unstubAllGlobals();
  });

  it("shows the preview on the warmed shell without reloading, and close() removes it", async () => {
    const embed = await mount("?warm=1");
    expect(shownPreview()).toBeNull();
    let shown = false;
    await act(async () => { shown = embed.proposalPreview({ action: "open", id: "prop_1" }); });
    expect(shown).toBe(true);
    // 改前・改後の中身は、部品の読み込みを待たずに受けた時点で取り始める。
    expect(fetched).toEqual(["/api/proposals/prop_1/content?side=before", "/api/proposals/prop_1/content?side=after"]);
    await settle();
    expect(shownPreview()).toBe("prop_1");
    // 部品はもう読んであるので、続けて別の提案を開くと同じ描画で差し替わる。
    await act(async () => { embed.proposalPreview(JSON.stringify({ action: "open", id: "prop_2" })); });
    expect(shownPreview()).toBe("prop_2");
    await act(async () => { embed.close(); });
    expect(shownPreview()).toBeNull();
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    // close() の後の空の画面でもまた出せる。
    await act(async () => { embed.proposalPreview({ action: "open", id: "prop_3" }); });
    expect(shownPreview()).toBe("prop_3");
  });

  it("drops unconsumed content on replacement and clears the preview when the native identity changes", async () => {
    const embed = await mount("?warm=1");
    const open = (id: string) => embed.proposalPreview({ action: "open", id });
    await act(async () => { open("first"); open("second"); open("first"); });
    await settle();
    expect(fetched).toHaveLength(6);
    expect(shownPreview()).toBe("first");
    panels.aiGenerate = { key: "root", draft: { prompt: "Private draft from this account" } };
    await act(async () => { window.dispatchEvent(new Event("notefable:cache-scope")); });
    expect(shownPreview()).toBeNull();
    expect(panels.aiGenerate).toBeNull();
    await act(async () => { open("first"); });
    expect(fetched).toHaveLength(8);
  });

  it("openPage replaces the preview, and the preview is refused while a page is open", async () => {
    const embed = await mount("?warm=1");
    await act(async () => { embed.proposalPreview({ action: "open", id: "prop_1" }); });
    await settle();
    expect(shownPreview()).toBe("prop_1");
    await act(async () => { embed.openPage({ id: "page_1" }); });
    await settle();
    expect(shownPreview()).toBeNull();
    expect(select).toHaveBeenCalledWith("page_1", "none", { keepCurrent: false });
    let shown = true;
    await act(async () => { shown = embed.proposalPreview({ action: "open", id: "prop_2" }); });
    expect(shown).toBe(false);
    expect(shownPreview()).toBeNull();
  });

  it("refuses when the page was loaded for a page, when a panel is showing, or for malformed requests", async () => {
    const opened = await mount("?page=page_1");
    expect(opened.proposalPreview({ action: "open", id: "prop_1" })).toBe(false);
    await act(async () => { root!.unmount(); });
    root = null;
    vi.unstubAllGlobals();

    const embed = await mount("?warm=1");
    for (const panel of ["wizard", "aiGenerate", "pptx"] as const) {
      panels[panel] = { key: "k" };
      expect(embed.proposalPreview({ action: "open", id: "prop_1" })).toBe(false);
      panels[panel] = null;
    }
    for (const bad of [null, "{broken", { action: "close" }, { action: "open" }, { action: "open", id: "bad id" }]) {
      expect(embed.proposalPreview(bad)).toBe(false);
    }
    await settle();
    expect(shownPreview()).toBeNull();
    expect(fetched).toEqual([]);
  });

  it("refuses in place once the preview chunk could not be downloaded, so the app opens a separate WebView", async () => {
    const embed = await mount("?warm=1");
    loader.unavailable = true;
    expect(embed.proposalPreview({ action: "open", id: "prop_1" })).toBe(false);
    await settle();
    expect(shownPreview()).toBeNull();
    expect(fetched).toEqual([]);
  });

  it("?proposal= starts fetching both sides of the content together with the preview chunk", async () => {
    await mount("?proposal=prop_9");
    expect(fetched).toEqual(["/api/proposals/prop_9/content?side=before", "/api/proposals/prop_9/content?side=after"]);
    expect(shownPreview()).toBe("prop_9");
    expect(container.querySelector("[data-testid='workspace']")).toBeNull();
  });
});
