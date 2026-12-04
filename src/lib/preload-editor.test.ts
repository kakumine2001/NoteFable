import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const loadBlockNoteDictionary = vi.hoisted(() => vi.fn(() => Promise.resolve({})));
const noteEditorLoaded = vi.hoisted(() => vi.fn());
const whiteboardLoaded = vi.hoisted(() => vi.fn());
const slidesLoaded = vi.hoisted(() => vi.fn());

vi.mock("@/lib/i18n/blocknote-locales", () => ({
  loadBlockNoteDictionary,
}));
vi.mock("@/components/note-editor", () => {
  noteEditorLoaded();
  return { default: () => null };
});
vi.mock("@/components/whiteboard/whiteboard-canvas", () => {
  whiteboardLoaded();
  return { default: () => null };
});
vi.mock("@/components/slides/slides-editor", () => {
  slidesLoaded();
  return { default: () => null };
});

describe("preloadPageEditor", () => {
  beforeEach(() => {
    vi.resetModules();
    loadBlockNoteDictionary.mockClear();
    noteEditorLoaded.mockClear();
    whiteboardLoaded.mockClear();
    slidesLoaded.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("preloads both the note editor chunk and the explicit BlockNote locale dictionary", async () => {
    vi.stubGlobal("window", {});
    const { preloadPageEditor, isPageEditorPreloaded, loadedPageEditor } = await import("./preload-editor");

    preloadPageEditor("note", "ja");

    expect(isPageEditorPreloaded("note")).toBe(true);
    await vi.waitFor(() => {
      expect(loadBlockNoteDictionary).toHaveBeenCalledWith("ja");
      expect(noteEditorLoaded).toHaveBeenCalledTimes(1);
      expect(loadedPageEditor("note")).not.toBeNull();
    });

    // Switching locale later still preloads the new BlockNote dictionary without reloading the editor chunk.
    preloadPageEditor("note", "zh-Hant");
    await vi.waitFor(() => {
      expect(loadBlockNoteDictionary).toHaveBeenCalledWith("zh-Hant");
    });
    expect(noteEditorLoaded).toHaveBeenCalledTimes(1);

    // English uses the built-in @blocknote/core dictionary so no extra locale chunk is requested.
    loadBlockNoteDictionary.mockClear();
    preloadPageEditor("note", "en");
    await Promise.resolve();
    await Promise.resolve();
    expect(loadBlockNoteDictionary).not.toHaveBeenCalled();
  });

  it("resolves the active locale from [data-locale-root] or documentElement.lang when locale is omitted", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("document", {
      querySelector: (selector: string) =>
        selector === "[data-locale-root]" ? { getAttribute: (name: string) => (name === "lang" ? "zh-CN" : null) } : null,
      documentElement: { lang: "en" },
    });

    const { preloadPageEditor } = await import("./preload-editor");
    preloadPageEditor("note");

    await vi.waitFor(() => {
      expect(loadBlockNoteDictionary).toHaveBeenCalledWith("zh");
    });
  });

  it("does not preload BlockNote dictionaries for whiteboard or slides editors", async () => {
    vi.stubGlobal("window", {});
    const { preloadPageEditor, loadedPageEditor } = await import("./preload-editor");

    preloadPageEditor("whiteboard");
    preloadPageEditor("slides");

    expect(loadBlockNoteDictionary).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(whiteboardLoaded).toHaveBeenCalledTimes(1);
      expect(slidesLoaded).toHaveBeenCalledTimes(1);
      expect(loadedPageEditor("whiteboard")).not.toBeNull();
      expect(loadedPageEditor("slides")).not.toBeNull();
    });
  });

  it("is a safe no-op during SSR", async () => {
    const { preloadPageEditor, isPageEditorPreloaded } = await import("./preload-editor");
    preloadPageEditor("note", "ja");
    expect(isPageEditorPreloaded("note")).toBe(false);
    expect(loadBlockNoteDictionary).not.toHaveBeenCalled();
  });
});
