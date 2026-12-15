import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ open: true, setOpen: vi.fn() }));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useEffect: vi.fn(),
  useRef: vi.fn(() => ({ current: null })),
  useState: () => [state.open, state.setOpen],
}));
vi.mock("react-dom", () => ({
  createPortal: (node: unknown) => node,
}));
vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: vi.fn() }));
vi.mock("@/lib/use-swipe-dismiss", () => ({
  useSwipeDismiss: () => ({ attach: vi.fn(), bind: {} }),
}));

import { AttachMenu, AttachSheet, computeAttachMenuPlacement } from "./attach-sheet";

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

function findButton(node: unknown, label: string): ElementLike | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findButton(child, label);
      if (found) return found;
    }
    return null;
  }
  const el = node as ElementLike;
  if (el.type === "button" && collectText(el.props?.children).includes(label)) return el;
  return el.props && "children" in el.props ? findButton(el.props.children, label) : null;
}

describe("AttachMenu and AttachSheet Create page item", () => {
  beforeEach(() => {
    state.open = true;
    state.setOpen.mockReset();
    vi.stubGlobal("document", { body: {} });
  });

  it("keeps files discoverable without offering an empty page picker", () => {
    const menu = AttachMenu({ disabled: false, onFilesChange: vi.fn(), showFileLabel: true });
    expect(findButton(menu, "Add files or photos")?.props?.["aria-haspopup"]).toBe("menu");
    const sheet = AttachSheet({
      open: true, onClose: vi.fn(), onFilesChange: vi.fn(), imageMode: false, onToggleImageMode: vi.fn(),
    });
    expect(findButton(sheet, "Attach pages")).toBeNull();
    expect(collectText(sheet)).toContain("Add files or photos");
  });

  it("omits Create page from AttachMenu when onCreatePage is not provided", () => {
    const tree = AttachMenu({ disabled: false, onFilesChange: vi.fn(), onToggleImageMode: vi.fn() });
    expect(findButton(tree, "Create page")).toBeNull();
    expect(findButton(tree, "Generate an image")).toBeNull();
  });

  it("renders Generate an image in AttachMenu when onGenerateImage is provided", () => {
    const onGenerateImage = vi.fn();
    const tree = AttachMenu({ disabled: false, onFilesChange: vi.fn(), onGenerateImage });
    const button = findButton(tree, "Generate an image");
    expect(button?.props?.["aria-haspopup"]).toBe("dialog");
    (button?.props?.onClick as () => void)();
    expect(state.setOpen).toHaveBeenCalledWith(false);
    expect(onGenerateImage).toHaveBeenCalledTimes(1);
  });

  it("renders Create page in AttachMenu when onCreatePage is provided and respects createPageDisabled", () => {
    const onCreatePage = vi.fn();
    const disabledTree = AttachMenu({
      disabled: false,
      onFilesChange: vi.fn(),
      onCreatePage,
      createPageDisabled: true,
    });
    const disabledButton = findButton(disabledTree, "Create page");
    expect(disabledButton?.props?.disabled).toBe(true);
    expect(disabledButton?.props?.["aria-haspopup"]).toBe("dialog");

    const enabledTree = AttachMenu({
      disabled: false,
      onFilesChange: vi.fn(),
      onCreatePage,
      createPageDisabled: false,
    });
    const enabledButton = findButton(enabledTree, "Create page");
    expect(enabledButton?.props?.disabled).toBe(false);
    (enabledButton?.props?.onClick as () => void)();
    expect(state.setOpen).toHaveBeenCalledWith(false);
    expect(onCreatePage).toHaveBeenCalledTimes(1);
  });

  it("omits Create page from AttachSheet when onCreatePage is not provided", () => {
    const tree = AttachSheet({
      open: true,
      onClose: vi.fn(),
      onFilesChange: vi.fn(),
      imageMode: false,
      onToggleImageMode: vi.fn(),
      onAttachPages: vi.fn(),
    });
    expect(findButton(tree, "Create page")).toBeNull();
  });

  it("renders Create page in AttachSheet when onCreatePage is provided and closes before opening dialog", () => {
    const onClose = vi.fn();
    const onCreatePage = vi.fn();
    const tree = AttachSheet({
      open: true,
      onClose,
      onFilesChange: vi.fn(),
      imageMode: false,
      onToggleImageMode: vi.fn(),
      onAttachPages: vi.fn(),
      onCreatePage,
      createPageDisabled: false,
    });
    const button = findButton(tree, "Create page");
    expect(button?.props?.disabled).toBe(false);
    expect(button?.props?.["aria-haspopup"]).toBe("dialog");
    (button?.props?.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCreatePage).toHaveBeenCalledTimes(1);
  });

  it("offers Generate slides next to Create page, disabled while the chat is busy", () => {
    const onClose = vi.fn();
    const onGenerateSlides = vi.fn();
    const sheet = AttachSheet({
      open: true, onClose, onFilesChange: vi.fn(), imageMode: false, onToggleImageMode: vi.fn(), onAttachPages: vi.fn(), onGenerateSlides,
    });
    (findButton(sheet, "Generate slides")?.props?.onClick as () => void)();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onGenerateSlides).toHaveBeenCalledTimes(1);

    const busy = AttachMenu({ disabled: false, onFilesChange: vi.fn(), onGenerateSlides, createPageDisabled: true });
    expect(findButton(busy, "Generate slides")?.props?.disabled).toBe(true);
    expect(findButton(AttachMenu({ disabled: false, onFilesChange: vi.fn() }), "Generate slides")).toBeNull();
  });
});

describe("computeAttachMenuPlacement", () => {
  it("anchors above + when the menu fits inside the panel above the trigger (en 390x844 @ 200%)", () => {
    const p = computeAttachMenuPlacement({
      triggerRect: { top: 737, bottom: 821, left: 20, right: 100 },
      panelRect: { top: 127, bottom: 844, left: 0, right: 390 },
      viewport: { top: 0, bottom: 844, left: 0, right: 390 },
      windowHeight: 844,
      naturalHeight: 445,
      preferredWidth: 544,
      isRtl: false,
    });
    expect(p).toEqual({
      left: 8,
      width: 374,
      bottom: 844 - (737 - 8),
      maxHeight: (737 - 8) - (127 + 8),
      transformOrigin: "bottom left",
    });
  });

  it("caps height inside the panel above + so tall German menus scroll instead of clipping at the top (320x568 @ 200%)", () => {
    const p = computeAttachMenuPlacement({
      triggerRect: { top: 462, bottom: 545, left: 16, right: 96 },
      panelRect: { top: 34, bottom: 568, left: 0, right: 320 },
      viewport: { top: 0, bottom: 568, left: 0, right: 320 },
      windowHeight: 568,
      naturalHeight: 631,
      preferredWidth: 544,
      isRtl: false,
    });
    expect(p).not.toBeNull();
    expect(p!.left).toBe(8);
    expect(p!.width).toBe(304);
    expect(p!.bottom).toBe(568 - 454);
    expect(p!.maxHeight).toBe(454 - 42);
    // Top of the constrained menu stays strictly at panelTop + pad (42 >= 34).
    expect(568 - p!.bottom! - p!.maxHeight).toBe(42);
  });

  it("keeps menu inside a very short 320x380 panel and updates safely when the panel scrolls to top", () => {
    const atBottom = computeAttachMenuPlacement({
      triggerRect: { top: 273, bottom: 356, left: 16, right: 96 },
      panelRect: { top: 23, bottom: 380, left: 0, right: 320 },
      viewport: { top: 0, bottom: 380, left: 0, right: 320 },
      windowHeight: 380,
      naturalHeight: 631,
      preferredWidth: 544,
      isRtl: false,
    });
    expect(atBottom).not.toBeNull();
    expect(atBottom!.maxHeight).toBe(265 - 31);
    expect(380 - atBottom!.bottom! - atBottom!.maxHeight).toBe(31);

    const scrolledToTop = computeAttachMenuPlacement({
      triggerRect: { top: 520, bottom: 600, left: 16, right: 96 },
      panelRect: { top: 23, bottom: 380, left: 0, right: 320 },
      viewport: { top: 0, bottom: 380, left: 0, right: 320 },
      windowHeight: 380,
      naturalHeight: 631,
      preferredWidth: 544,
      isRtl: false,
    });
    expect(scrolledToTop).not.toBeNull();
    expect(scrolledToTop!.bottom).toBe(8);
    expect(scrolledToTop!.maxHeight).toBe(372 - 31);
  });

  it("aligns to the trigger's right edge in RTL and clamps inside panel bounds (ar 390x440 @ 200%)", () => {
    const p = computeAttachMenuPlacement({
      triggerRect: { top: 334, bottom: 417, left: 290, right: 370 },
      panelRect: { top: 26, bottom: 440, left: 0, right: 390 },
      viewport: { top: 0, bottom: 440, left: 0, right: 390 },
      windowHeight: 440,
      naturalHeight: 442,
      preferredWidth: 544,
      isRtl: true,
    });
    expect(p).not.toBeNull();
    expect(p!.left).toBe(8);
    expect(p!.width).toBe(374);
    expect(p!.transformOrigin).toBe("bottom right");
    expect(p!.maxHeight).toBe((334 - 8) - (26 + 8));
  });

  it("uses the full visible panel height when neither above nor below + has comfortable room", () => {
    const p = computeAttachMenuPlacement({
      triggerRect: { top: 150, bottom: 210, left: 16, right: 64 },
      panelRect: { top: 20, bottom: 320, left: 0, right: 320 },
      viewport: { top: 0, bottom: 320, left: 0, right: 320 },
      windowHeight: 320,
      naturalHeight: 500,
      preferredWidth: 544,
      isRtl: false,
    });
    expect(p).toEqual({
      left: 8,
      width: 304,
      top: 28,
      maxHeight: 284,
      transformOrigin: "center left",
    });
  });

  it("returns null when panel bounds are empty (e.g. non-layout test DOM)", () => {
    expect(computeAttachMenuPlacement({
      triggerRect: { top: 0, bottom: 0, left: 0, right: 0 },
      panelRect: { top: 0, bottom: 0, left: 0, right: 0 },
      viewport: { top: 0, bottom: 0, left: 0, right: 0 },
      windowHeight: 0,
      naturalHeight: 0,
      preferredWidth: 272,
      isRtl: false,
    })).toBeNull();
  });
});
