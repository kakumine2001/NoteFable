import { useEffect, useState } from "react";
import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Dictionary } from "@blocknote/core";

const { mockLocale, createBlockNoteSpy, sideMenuControllerSpy } = vi.hoisted(() => ({
  mockLocale: { current: "en" as "en" | "ar" | "ja" },
  createBlockNoteSpy: vi.fn<(...args: unknown[]) => unknown>(() => ({ document: [{ id: "b1", type: "paragraph", content: [], children: [] }], focus: vi.fn(), setTextCursorPosition: vi.fn() })),
  sideMenuControllerSpy: vi.fn<(...args: unknown[]) => null>(() => null),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useCallback: vi.fn((fn: unknown) => fn),
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
  useImperativeHandle: vi.fn(),
  useMemo: vi.fn((fn: () => unknown) => fn()),
  useRef: vi.fn(() => ({ current: null })),
  useState: vi.fn(),
}));
vi.mock("@blocknote/ariakit/style.css", () => ({}));
vi.mock("@blocknote/ariakit", () => ({ BlockNoteView: ({ children }: { children: unknown }) => children }));
vi.mock("@blocknote/code-block", () => ({ codeBlockOptions: { supportedLanguages: { text: { name: "Plain Text" } } }, syntaxHighlighter: {} }));
vi.mock("@blocknote/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@blocknote/react")>();
  return {
    ...actual,
    SideMenuController: sideMenuControllerSpy,
    useCreateBlockNote: createBlockNoteSpy,
  };
});
vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ locale: mockLocale.current, dir: mockLocale.current === "ar" ? "rtl" : "ltr", t: (key: string) => key }),
  useT: () => (key: string) => key,
}));
vi.mock("@/lib/theme", () => ({
  useTheme: () => ({ preference: "light", resolved: "light", setPreference: vi.fn() }),
}));

import NoteEditor, { scrollSelectedOptionIntoView } from "./note-editor";
import { cachedBlockNoteDictionary, loadBlockNoteDictionary } from "@/lib/i18n/blocknote-locales";
import { PHONE_MEDIA_QUERY } from "@/lib/breakpoints";

type ElementLike = { type?: unknown; props?: Record<string, unknown> };

function findElement(node: unknown, predicate: (el: ElementLike) => boolean): ElementLike | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ElementLike;
  if (el.type && predicate(el)) return el;
  return el.props && "children" in el.props ? findElement(el.props.children, predicate) : null;
}

describe("NoteEditor per-locale dictionary lazy loading and RTL side-menu placement", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLocale.current = "en";
  });

  it.each([false, true])("opens source links at the exact answer in editable and locked notes (editable: %s)", (editable) => {
    vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => [
      typeof initial === "function" ? initial() : initial, vi.fn(),
    ]);
    const onOpenChat = vi.fn();
    const tree = NoteEditor({ blocks: [], onChange: vi.fn(), editable, editorRef: null, onFocusTitle: vi.fn(), onOpenChat }) as
      { type: (...args: unknown[]) => unknown; props: Record<string, unknown> };
    const wrap = findElement(tree.type(tree.props), (el) => el.props?.className === "notes-block-editor");
    const onClick = wrap?.props?.onClickCapture as (event: unknown) => void;
    const target = parseHTML('<html><body><a href="https://app.test/c/id1?message=cmgx9k2a00001abcd1234efgh"><span>Source</span></a></body></html>').document.querySelector("span");
    const click = { target, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    const open = vi.fn();
    vi.stubGlobal("window", { location: { origin: "https://app.test" }, open });
    try {
      if (editable) {
        const { links } = createBlockNoteSpy.mock.calls[0][0] as { links: { onClick: (event: unknown) => boolean } };
        expect(links.onClick(click)).toBe(true);
        expect(open).not.toHaveBeenCalled();
      }
      onClick({ ...click, metaKey: true });
      expect(onOpenChat).not.toHaveBeenCalled();
      onClick(click);
      expect(onOpenChat).toHaveBeenCalledWith("id1", "cmgx9k2a00001abcd1234efgh");
      expect(click.preventDefault).toHaveBeenCalledOnce();
      expect(click.stopPropagation).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });

  it("renders NoteEditorBody synchronously on the first render for English without an async dictionary fetch", () => {
    vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => [
      typeof initial === "function" ? initial() : initial,
      vi.fn(),
    ]);

    const tree = NoteEditor({ blocks: [], onChange: vi.fn(), editable: true, editorRef: null, onFocusTitle: vi.fn() }) as { type: (...args: unknown[]) => unknown; props: Record<string, unknown> };
    expect(typeof tree.type).toBe("function");
    const bodyTree = tree.type(tree.props);

    expect(createBlockNoteSpy).toHaveBeenCalledOnce();
    const sideMenu = findElement(bodyTree, (el) => el.type === sideMenuControllerSpy);
    expect(sideMenu?.props?.floatingUIOptions).toMatchObject({
      useFloatingOptions: {
        placement: "left-start",
        middleware: [expect.objectContaining({ name: "noteSideMenuOffset" })],
      },
    });
  });

  it("holds a safe loading state on first render for uncached non-English locales, then mounts with the localized dictionary and right-start in RTL", async () => {
    mockLocale.current = "ar";
    expect(cachedBlockNoteDictionary("ar")).toBeNull();

    const saved = { current: null as { locale: string; dictionary: Dictionary } | null };
    vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => [
      saved.current ?? (typeof initial === "function" ? initial() : initial),
      (next: unknown) => { saved.current = next as { locale: string; dictionary: Dictionary }; },
    ]);

    const firstRender = NoteEditor({ blocks: [], onChange: vi.fn(), editable: true, editorRef: null, onFocusTitle: vi.fn() }) as { type: unknown; props: { className?: string; children?: unknown } };
    expect(firstRender.type).toBe("p");
    expect(firstRender.props.className).toBe("notes-loading");
    expect(createBlockNoteSpy).not.toHaveBeenCalled();

    // Run effect to trigger lazy load of Arabic dictionary.
    vi.mocked(useEffect).mock.calls[0][0]();
    const arDict = await loadBlockNoteDictionary("ar");
    await Promise.resolve();
    expect(saved.current?.dictionary).toBe(arDict);

    // Subsequent render mounts NoteEditorBody with Arabic dictionary and right-start side menu.
    const secondRender = NoteEditor({ blocks: [], onChange: vi.fn(), editable: true, editorRef: null, onFocusTitle: vi.fn() }) as { type: (...args: unknown[]) => unknown; props: Record<string, unknown> };
    expect(typeof secondRender.type).toBe("function");
    const bodyTree = secondRender.type(secondRender.props);

    expect(createBlockNoteSpy).toHaveBeenCalledWith(expect.objectContaining({
      dictionary: expect.objectContaining({ slash_menu: arDict.slash_menu }),
    }));
    const sideMenu = findElement(bodyTree, (el) => el.type === sideMenuControllerSpy);
    expect(sideMenu?.props?.floatingUIOptions).toMatchObject({
      useFloatingOptions: {
        placement: "right-start",
        middleware: [expect.objectContaining({ name: "noteSideMenuOffset" })],
      },
    });
  });

  it("leaves the loading screen when prefetch finishes between the first render and its effect", async () => {
    mockLocale.current = "ja";
    expect(cachedBlockNoteDictionary("ja")).toBeNull();
    const setLoaded = vi.fn();
    vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => [
      typeof initial === "function" ? initial() : initial,
      setLoaded,
    ]);
    const first = NoteEditor({ blocks: [], onChange: vi.fn(), editable: true, editorRef: null, onFocusTitle: vi.fn() });
    expect(first.type).toBe("p");
    const dictionary = await loadBlockNoteDictionary("ja");
    vi.mocked(useEffect).mock.calls[0][0]();
    await Promise.resolve();
    expect(setLoaded).toHaveBeenCalledWith({ locale: "ja", dictionary });
  });

  it("keeps independent clipboard text when the HTML representation is only an image", () => {
    vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => [
      typeof initial === "function" ? initial() : initial,
      vi.fn(),
    ]);
    const tree = NoteEditor({ blocks: [], onChange: vi.fn(), editable: true, editorRef: null, onFocusTitle: vi.fn() }) as { type: (...args: unknown[]) => unknown; props: Record<string, unknown> };
    tree.type(tree.props);
    const { pasteHandler } = createBlockNoteSpy.mock.calls[0][0] as { pasteHandler: (args: unknown) => boolean };
    const editor = { pasteMarkdown: vi.fn(), pasteText: vi.fn(), prosemirrorState: { selection: { $from: { parent: { type: { spec: { code: false } } } } } } };
    const clipboardData = {
      types: ["text/plain", "text/html", "Files"], files: [{}],
      getData: (type: string) => type === "text/html" ? '<img src="blob:local">' : "Keep **this** text",
    };
    const defaultPasteHandler = vi.fn();
    vi.stubGlobal("document", parseHTML("<html><body></body></html>").document);
    try {
      expect(pasteHandler({ editor, event: { clipboardData }, defaultPasteHandler })).toBe(true);
      expect(editor.pasteMarkdown).toHaveBeenCalledWith("Keep **this** text");
      editor.prosemirrorState.selection.$from.parent.type.spec.code = true;
      pasteHandler({ editor, event: { clipboardData }, defaultPasteHandler });
      expect(editor.pasteText).toHaveBeenCalledWith("Keep **this** text");
      expect(defaultPasteHandler).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it("hides SideMenuController on coarse-pointer or narrow mobile viewports", () => {
    const prevWindow = globalThis.window;
    try {
      globalThis.window = {
        matchMedia: vi.fn((query: string) => ({
          matches: query === PHONE_MEDIA_QUERY,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      } as unknown as Window & typeof globalThis;

      vi.mocked(useState).mockImplementation((initial?: unknown): ReturnType<typeof useState> => [
        typeof initial === "function" ? initial() : initial,
        vi.fn(),
      ]);

      const tree = NoteEditor({ blocks: [], onChange: vi.fn(), editable: true, editorRef: null, onFocusTitle: vi.fn() }) as { type: (...args: unknown[]) => unknown; props: Record<string, unknown> };
      const bodyTree = tree.type(tree.props);
      const sideMenu = findElement(bodyTree, (el) => el.type === sideMenuControllerSpy);
      expect(sideMenu).toBeNull();
    } finally {
      globalThis.window = prevWindow;
    }
  });
});

describe("scrollSelectedOptionIntoView", () => {
  function fakeList(listRect: { top: number; bottom: number }, itemRect: { top: number; bottom: number }, initialScrollTop = 40) {
    const scrollIntoView = vi.fn();
    const item = {
      getBoundingClientRect: () => itemRect,
      scrollIntoView,
    };
    const list = {
      scrollTop: initialScrollTop,
      getBoundingClientRect: () => listRect,
      querySelector: () => item,
    } as unknown as HTMLElement;
    return { list, scrollIntoView };
  }

  it("scrolls only the menu container down when the selected option is below the visible area", () => {
    const { list, scrollIntoView } = fakeList({ top: 100, bottom: 300 }, { top: 290, bottom: 330 }, 40);
    scrollSelectedOptionIntoView(list);
    expect(list.scrollTop).toBe(70);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("scrolls only the menu container up when the selected option is above the visible area", () => {
    const { list, scrollIntoView } = fakeList({ top: 100, bottom: 300 }, { top: 75, bottom: 105 }, 40);
    scrollSelectedOptionIntoView(list);
    expect(list.scrollTop).toBe(15);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("leaves scrollTop unchanged when the selected option is already fully visible", () => {
    const { list, scrollIntoView } = fakeList({ top: 100, bottom: 300 }, { top: 120, bottom: 150 }, 40);
    scrollSelectedOptionIntoView(list);
    expect(list.scrollTop).toBe(40);
    expect(scrollIntoView).not.toHaveBeenCalled();
  });
});
