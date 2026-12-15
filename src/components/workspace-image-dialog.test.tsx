import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageImage } from "@/lib/page-images";
import { StorageLimitError, UsageLimitError } from "@/lib/usage-plans";

const hooks = vi.hoisted(() => ({
  values: [] as unknown[],
  index: 0,
  generatePageImage: vi.fn(),
  savePendingDraft: vi.fn(),
  takePendingDraft: vi.fn(() => ""),
  keepRejectedDraft: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useId: () => "ws-img-id",
  useEffect: vi.fn(),
  useLayoutEffect: vi.fn(),
  useRef: (initial: unknown) => ({ current: initial }),
  useState: (initial: unknown) => {
    const slot = hooks.index++;
    if (!(slot in hooks.values)) {
      hooks.values[slot] = typeof initial === "function" ? (initial as () => unknown)() : initial;
    }
    return [hooks.values[slot], (next: unknown) => {
      hooks.values[slot] = typeof next === "function" ? (next as (prev: unknown) => unknown)(hooks.values[slot]) : next;
    }];
  },
}));
vi.mock("@/components/i18n-provider", async () => {
  const { createTranslator } = await import("@/lib/i18n/translate");
  return { useT: () => createTranslator({}) };
});
vi.mock("@/lib/account-store", () => ({ useAccount: () => ({ account: { configured: true, billing: false, user: null } }) }));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: vi.fn() }));
vi.mock("@/lib/native-bridge", () => ({ nativeCanShowUsageLimit: () => false, postToNative: vi.fn() }));
vi.mock("@/lib/pending-draft", () => ({
  keepRejectedDraft: hooks.keepRejectedDraft,
  savePendingDraft: hooks.savePendingDraft,
  takePendingDraft: hooks.takePendingDraft,
  useKeepDraftOnLeave: () => ({ current: true }),
}));
vi.mock("@/lib/page-images", async (original) => ({
  ...await original<typeof import("@/lib/page-images")>(),
  generatePageImage: hooks.generatePageImage,
}));

import { WorkspaceImageDialog } from "./workspace-image-dialog";

type ElementLike = { type?: unknown; props?: Record<string, unknown> };

function collectText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as ElementLike).props;
    return props && "children" in props ? collectText(props.children) : "";
  }
  return "";
}

function findNode(node: unknown, predicate: (el: ElementLike) => boolean): ElementLike | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return null;
  }
  const el = node as ElementLike;
  if (predicate(el)) return el;
  return el.props && "children" in el.props ? findNode(el.props.children, predicate) : null;
}

describe("WorkspaceImageDialog", () => {
  beforeEach(() => {
    hooks.values = [];
    hooks.index = 0;
    hooks.generatePageImage.mockReset();
    hooks.savePendingDraft.mockReset();
    hooks.takePendingDraft.mockReturnValue("");
    hooks.keepRejectedDraft.mockReset();
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it("offers an optional ratio menu, supports keyboard navigation and submits the chosen preset", async () => {
    const onClose = vi.fn();
    hooks.takePendingDraft.mockReturnValue("coast");
    hooks.generatePageImage.mockResolvedValue({ url: "/coast" });
    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({ pageId: "s1", pageKind: "slides", mode: "replace", onInsert: vi.fn(), onClose });
    };
    const trigger = () => findNode(render(), (el) => el.props?.["aria-haspopup"] === "menu")!;
    const initial = render();
    expect(initial.props["aria-labelledby"]).toBe(findNode(initial, (el) => el.type === "h2")?.props?.id);
    expect(findNode(initial, (el) => el.type === "footer" || el.type === "input")).toBeNull();
    expect(findNode(initial, (el) => el.props?.["aria-label"] === "Close")).not.toBeNull();
    expect(collectText(initial)).not.toContain("Cancel");
    expect(collectText(trigger())).toContain("Auto");
    expect(trigger().props).toMatchObject({ "aria-label": "Aspect ratio", "aria-expanded": false });
    (trigger().props?.onClick as () => void)();
    expect(trigger().props?.["aria-expanded"]).toBe(true);
    const menu = findNode(render(), (el) => el.props?.role === "menu")!;
    expect(menu.props?.["aria-label"]).toBe("Aspect ratio");
    const items = menu.props?.children as ElementLike[];
    expect(items.map((item) => item.props?.role)).toEqual(Array(4).fill("menuitemradio"));
    expect(items.map((item) => item.props?.["aria-checked"])).toEqual([true, false, false, false]);
    expect(items.map((item) => collectText(item).trim().replace(/\s+/g, " "))).toEqual([
      "Auto", "Landscape 3:2", "Square 1:1", "Portrait 2:3",
    ]);
    for (const item of items.slice(1)) {
      expect(findNode(item, (el) => el.props?.dir === "ltr")).not.toBeNull();
    }
    const buttons = items.map(() => ({ focus: vi.fn() }));
    for (const [key, start, end] of [["ArrowUp", 0, 3], ["ArrowDown", 3, 0], ["End", 1, 3], ["Home", 2, 0]] as const) {
      const preventDefault = vi.fn();
      buttons[end].focus.mockClear();
      (menu.props?.onKeyDown as (event: unknown) => void)({
        key, target: buttons[start], currentTarget: { querySelectorAll: () => buttons }, preventDefault,
      });
      expect(preventDefault).toHaveBeenCalled();
      expect(buttons[end].focus).toHaveBeenCalled();
    }
    (items[3].props?.onClick as () => void)();
    expect(collectText(trigger())).toContain("Portrait");
    expect(trigger().props?.className).toContain("is-custom");
    expect(trigger().props?.["aria-expanded"]).toBe(false);
    const form = findNode(render(), (el) => el.type === "form");
    await (form?.props?.onSubmit as (event: unknown) => void)({ preventDefault: vi.fn() });
    expect(hooks.generatePageImage).toHaveBeenCalledWith("coast", "1024x1536");
    expect(collectText(findNode(render(), (el) => el.type === "footer"))).toContain("Replace");
  });

  it("dismisses the menu before the dialog on cancel and outside clicks, and prevents dismissal while generating", () => {
    const onClose = vi.fn();
    hooks.takePendingDraft.mockReturnValue("a tree");
    hooks.generatePageImage.mockReturnValue(new Promise(() => {}));
    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({ pageId: "n1", pageKind: "note", onInsert: vi.fn(), onClose });
    };
    const toggle = () => (findNode(render(), (el) => el.props?.["aria-haspopup"] === "menu")?.props?.onClick as () => void)();
    const dialog = { getBoundingClientRect: () => ({ top: 20, left: 20, bottom: 300, right: 300 }) };
    const outside = { target: dialog, currentTarget: dialog, clientX: 15, clientY: 60, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    toggle();
    render().props.onCancel(outside);
    expect(findNode(render(), (el) => el.props?.role === "menu")).toBeNull();
    toggle();
    render().props.onClickCapture(outside);
    expect(outside.stopPropagation).toHaveBeenCalledOnce();
    expect(findNode(render(), (el) => el.props?.role === "menu")).toBeNull();
    render().props.onClick({ ...outside, clientX: 25 });
    expect(onClose).not.toHaveBeenCalled();
    render().props.onClick(outside);
    expect(onClose).toHaveBeenCalledOnce();

    const form = findNode(render(), (el) => el.type === "form");
    (form?.props?.onSubmit as (event: unknown) => void)(outside);
    const busy = render();
    expect(collectText(busy)).toContain("Generating…");
    expect(findNode(busy, (el) => el.props?.["aria-label"] === "Close")?.props?.disabled).toBe(true);
    busy.props.onClick(outside);
    busy.props.onCancel(outside);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each([
    { touch: false, keys: {}, submits: true },
    { touch: false, keys: { shiftKey: true }, submits: false },
    { touch: false, keys: { nativeEvent: { isComposing: true } }, submits: false },
    { touch: false, keys: { nativeEvent: { keyCode: 229 } }, submits: false },
    { touch: true, keys: {}, submits: false },
    { touch: true, keys: { ctrlKey: true }, submits: true },
    { touch: true, keys: { metaKey: true }, submits: true },
  ])("handles Enter with touch=$touch and keys=$keys", async ({ touch, keys, submits }) => {
    vi.stubGlobal("window", { matchMedia: () => ({ matches: touch }) });
    hooks.takePendingDraft.mockReturnValue("  a lighthouse  ");
    hooks.generatePageImage.mockResolvedValue({ url: "/lighthouse" });
    const tree = WorkspaceImageDialog({ pageId: "p1", pageKind: "note", onInsert: vi.fn(), onClose: vi.fn() });
    const field = findNode(tree, (el) => el.type === "textarea")!;
    expect(field.props).toMatchObject({ dir: "auto", maxLength: 4000, rows: 3, "aria-label": "Image description" });
    const preventDefault = vi.fn();
    await (field.props?.onKeyDown as (event: unknown) => void)({ key: "Enter", nativeEvent: {}, preventDefault, ...keys });
    expect(preventDefault).toHaveBeenCalledTimes(submits ? 1 : 0);
    expect(hooks.generatePageImage).toHaveBeenCalledTimes(submits ? 1 : 0);
    if (submits) expect(hooks.generatePageImage).toHaveBeenCalledWith("a lighthouse", "auto");
  });

  it("keeps the guest sign-in prompt outside the generation form", async () => {
    hooks.takePendingDraft.mockReturnValue("a tree");
    hooks.generatePageImage.mockRejectedValue(new UsageLimitError("Limit reached", "guest", "image"));
    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({ pageId: "p1", pageKind: "note", onInsert: vi.fn(), onClose: vi.fn() });
    };
    const form = findNode(render(), (el) => el.type === "form");
    await (form?.props?.onSubmit as (event: unknown) => void)({ preventDefault: vi.fn() });
    const tree = render();
    const isPrompt = (el: ElementLike) => el.props?.kind === "image" && Boolean(el.props?.onBeforeSignIn);
    expect(findNode(tree, isPrompt)).not.toBeNull();
    expect(findNode(findNode(tree, (el) => el.type === "form"), isPrompt)).toBeNull();
  });

  it("shows preview after generation and inserts only when user confirms", async () => {
    const generated: PageImage = {
      url: "/api/pages/files?key=note-files%2Fu1%2Fpic.png&name=ai-image.png",
      name: "ai-image.png",
      width: 1536,
      height: 1024,
      mimeType: "image/png",
      prompt: "A sunny garden",
      modelLabel: "GPT Image 2.6 Sunburst",
    };
    hooks.generatePageImage.mockResolvedValueOnce(generated);
    const onInsert = vi.fn();
    const onClose = vi.fn();

    const render = (mode: "insert" | "replace" = "insert") => {
      hooks.index = 0;
      return WorkspaceImageDialog({
        pageId: "p1",
        pageKind: "note",
        mode,
        onInsert,
        onClose,
      });
    };

    const initialTree = render();
    const textarea = findNode(initialTree, (el) => el.type === "textarea");
    (textarea?.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "A sunny garden" } });

    const withPrompt = render();
    const form = findNode(withPrompt, (el) => el.type === "form");
    await (form?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });

    expect(hooks.generatePageImage).toHaveBeenCalledWith("A sunny garden", "auto");
    expect(onInsert).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    const previewTree = render();
    const img = findNode(previewTree, (el) => el.type === "img");
    expect(img?.props?.src).toBe(generated.url);
    expect(findNode(previewTree, (el) => el.type === "button" && collectText(el.props?.children).includes("Generate again"))).not.toBeNull();
    expect(findNode(previewTree, (el) => el.type === "button" && collectText(el.props?.children).includes("Insert"))?.props?.disabled).toBe(true);
    (img?.props?.onError as () => void)();
    const failed = render();
    expect(collectText(failed)).not.toContain("GPT Image 2.6 Sunburst");
    const retry = findNode(failed, (el) => el.type === "button" && collectText(el.props?.children).trim() === "Retry");
    (retry?.props?.onClick as () => void)();
    const reloaded = findNode(render(), (el) => el.type === "img");
    expect(reloaded?.props?.src).toBe(generated.url);
    expect(hooks.generatePageImage).toHaveBeenCalledTimes(1);
    (reloaded?.props?.onLoad as () => void)();
    expect(collectText(render())).toContain("Generated by GPT Image 2.6 Sunburst");
    const insertButton = findNode(render(), (el) => el.type === "button" && collectText(el.props?.children).includes("Insert"));
    expect(insertButton).not.toBeNull();

    (insertButton?.props?.onClick as () => void)();
    expect(onInsert).toHaveBeenCalledWith(generated);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the prompt and displays an error when generation fails", async () => {
    hooks.generatePageImage.mockRejectedValueOnce(new Error("Could not create the image. Try again."));
    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({
        pageId: "p2",
        pageKind: "whiteboard",
        onInsert: vi.fn(),
        onClose: vi.fn(),
      });
    };

    const initialTree = render();
    const textarea = findNode(initialTree, (el) => el.type === "textarea");
    (textarea?.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "Architecture diagram" } });

    const withPrompt = render();
    const form = findNode(withPrompt, (el) => el.type === "form");
    await (form?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });

    const errorTree = render();
    const afterTextarea = findNode(errorTree, (el) => el.type === "textarea");
    expect(afterTextarea?.props?.value).toBe("Architecture diagram");
    const alert = findNode(errorTree, (el) => el.props?.role === "alert");
    expect(collectText(alert)).toContain("Could not create the image. Try again.");
  });

  it("keeps the existing preview and rejected prompt when regenerating hits the storage limit, and allows reporting the preview", async () => {
    const generated: PageImage = {
      url: "/api/pages/files?key=note-files%2Fu1%2Fpic2.png&name=ai-image.png",
      name: "ai-image.png",
      width: 1024,
      height: 1024,
      mimeType: "image/png",
      prompt: "Mountain lake",
      reportToken: "signed-report-token",
    };
    hooks.generatePageImage
      .mockResolvedValueOnce(generated)
      .mockRejectedValueOnce(new StorageLimitError("Storage is full.", "member", 500, 500));

    const onInsert = vi.fn();
    const onClose = vi.fn();
    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({
        pageId: "wb1",
        pageKind: "whiteboard",
        onInsert,
        onClose,
      });
    };

    const initialTree = render();
    const textarea = findNode(initialTree, (el) => el.type === "textarea");
    (textarea?.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "Mountain lake" } });

    const withPrompt = render();
    const form = findNode(withPrompt, (el) => el.type === "form");
    await (form?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });

    const previewTree = render();
    expect(findNode(previewTree, (el) => el.type === "button" && collectText(el.props?.children).includes("Report image"))).not.toBeNull();

    (findNode(previewTree, (el) => el.type === "img")?.props?.onLoad as () => void)();
    // User edits prompt and regenerates -> hits storage limit -> dialog stays open with previous preview still insertable.
    const editTextarea = findNode(previewTree, (el) => el.type === "textarea");
    (editTextarea?.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "New rejected prompt" } });
    const editedTree = render();
    const retryForm = findNode(editedTree, (el) => el.type === "form");
    await (retryForm?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });

    expect(onClose).not.toHaveBeenCalled();
    const afterRetry = render();
    expect(findNode(afterRetry, (el) => el.type === "img")?.props?.src).toBe(generated.url);
    expect(collectText(findNode(afterRetry, (el) => el.props?.role === "alert"))).toContain("Storage is full.");

    // Inserting the older preview must NOT clear the rejected regeneration prompt draft.
    hooks.savePendingDraft.mockClear();
    expect(findNode(afterRetry, (el) => el.props?.failed === true)?.props?.ready).toBe(true);
    const insertButton = findNode(render(), (el) => el.type === "button" && collectText(el.props?.children).includes("Insert"));
    (insertButton?.props?.onClick as () => void)();
    expect(onInsert).toHaveBeenCalledWith(generated);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(hooks.savePendingDraft).not.toHaveBeenCalledWith(expect.any(String), "", expect.anything());
  });

  it("supports sketch-to-image mode with optional description and sketch preview", async () => {
    const sketchBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    const generated: PageImage = {
      url: "/api/pages/files?key=note-files%2Fu1%2Fsketch-gen.png&name=ai-image.png",
      name: "ai-image.png",
      width: 1536,
      height: 1024,
      mimeType: "image/png",
      prompt: "Turn this whiteboard sketch into a clean illustration.",
      reportToken: "tok-sketch",
    };
    hooks.generatePageImage.mockResolvedValueOnce(generated);
    const onInsert = vi.fn();
    const onClose = vi.fn();

    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({
        pageId: "wb2",
        pageKind: "whiteboard",
        referenceImage: { blob: sketchBlob, previewUrl: "blob:sketch-preview" },
        onInsert,
        onClose,
      });
    };

    const initialTree = render();
    expect(collectText(initialTree)).toContain("Turn sketch into image");
    const sketchImg = findNode(initialTree, (el) => el.type === "img" && el.props?.src === "blob:sketch-preview");
    expect(sketchImg).not.toBeNull();
    const composer = findNode(initialTree, (el) => el.props?.className === "ws-image-composer");
    expect(findNode(composer, (el) => el.props?.className === "ws-image-reference")).not.toBeNull();
    expect(findNode(composer, (el) => el.type === "textarea")?.props?.rows).toBe(2);
    const generateBtn = findNode(initialTree, (el) => el.type === "button" && collectText(el.props?.children).includes("Generate"));
    expect(generateBtn?.props?.disabled).toBe(false);

    const form = findNode(initialTree, (el) => el.type === "form");
    await (form?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });

    expect(hooks.generatePageImage).toHaveBeenCalledWith("", "auto", { referenceImage: sketchBlob });
    const previewTree = render();
    expect(findNode(previewTree, (el) => el.type === "img")?.props?.src).toBe(generated.url);
    expect(findNode(previewTree, (el) => el.props?.className === "ws-image-reference is-compact")).not.toBeNull();
    (findNode(previewTree, (el) => el.type === "img" && el.props?.src === generated.url)?.props?.onLoad as () => void)();
    const insertButton = findNode(render(), (el) => el.type === "button" && collectText(el.props?.children).includes("Insert"));
    (insertButton?.props?.onClick as () => void)();
    expect(onInsert).toHaveBeenCalledWith(generated);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("stays idle without showing an error when third-party AI consent is declined", async () => {
    hooks.generatePageImage.mockRejectedValueOnce(new DOMException("AI consent declined", "AbortError"));
    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({
        pageId: "n1",
        pageKind: "note",
        defaultSize: "1024x1024",
        embedded: true,
        onInsert: vi.fn(),
        onClose: vi.fn(),
      });
    };

    const initialTree = render();
    const textarea = findNode(initialTree, (el) => el.type === "textarea");
    (textarea?.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "Solar system diagram" } });

    const readyTree = render();
    const form = findNode(readyTree, (el) => el.type === "form");
    await (form?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });

    const afterTree = render();
    expect(findNode(afterTree, (el) => el.type === "textarea")?.props?.value).toBe("Solar system diagram");
    expect(collectText(afterTree)).not.toContain("AI consent declined");
    expect(collectText(afterTree)).not.toContain("Could not create the image");
  });

  it("ignores backdrop clicks that started from a pointer drag inside the dialog, and gates spinner motion with motion-safe", () => {
    const onClose = vi.fn();
    let resolveImage!: (image: PageImage) => void;
    hooks.generatePageImage.mockReturnValueOnce(new Promise<PageImage>((resolve) => { resolveImage = resolve; }));

    const render = () => {
      hooks.index = 0;
      return WorkspaceImageDialog({
        pageId: "wb3",
        pageKind: "whiteboard",
        onInsert: vi.fn(),
        onClose,
      });
    };

    const initial = render();
    const dialog = findNode(initial, (el) => el.type === "dialog")!;
    const rect = { left: 100, right: 500, top: 100, bottom: 400 };
    const currentTarget = { getBoundingClientRect: () => rect };

    // Drag starts inside dialog and ends outside on backdrop -> must NOT close.
    (dialog.props?.onPointerDown as (e: unknown) => void)({ target: {}, currentTarget, clientX: 200, clientY: 200 });
    (dialog.props?.onClick as (e: unknown) => void)({ target: currentTarget, currentTarget, clientX: 10, clientY: 10 });
    expect(onClose).not.toHaveBeenCalled();

    // Pointer starts and ends on backdrop -> closes cleanly.
    (dialog.props?.onPointerDown as (e: unknown) => void)({ target: currentTarget, currentTarget, clientX: 10, clientY: 10 });
    (dialog.props?.onClick as (e: unknown) => void)({ target: currentTarget, currentTarget, clientX: 10, clientY: 10 });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Pending spinner uses motion-safe:animate-spin.
    const textarea = findNode(render(), (el) => el.type === "textarea");
    (textarea?.props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "Map" } });
    const form = findNode(render(), (el) => el.type === "form");
    void (form?.props?.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({ preventDefault: vi.fn() });
    const pendingTree = render();
    expect(findNode(pendingTree, (el) => el.props?.className === "motion-safe:animate-spin")).not.toBeNull();
    resolveImage({
      url: "/api/pages/files?key=note-files%2Fu1%2Fmap.png&name=ai-image.png",
      name: "ai-image.png",
      width: 1024,
      height: 1024,
      mimeType: "image/png",
    });
  });
});
