import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const preloadEmojiLocaleData = vi.hoisted(() => vi.fn(async () => {}));
const fullPickerRender = vi.hoisted(() => vi.fn((props?: Record<string, unknown>) => {
  void props;
  return "FULL_PICKER";
}));
const dynamicFallbackRender = vi.hoisted(() => vi.fn(() => "DYNAMIC_FALLBACK"));

vi.mock("next/dynamic", () => ({
  default: () => function MockDynamicPicker() {
    return dynamicFallbackRender();
  },
}));

vi.mock("@/components/full-emoji-picker", () => ({
  default: function MockFullEmojiPicker(props: Record<string, unknown>) {
    return fullPickerRender(props);
  },
  preloadEmojiLocaleData,
}));

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));

describe("emoji-picker", () => {
  beforeEach(() => {
    vi.resetModules();
    preloadEmojiLocaleData.mockClear();
    fullPickerRender.mockClear();
    dynamicFallbackRender.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is a safe no-op during SSR and uses the lazy wrapper before preloading", async () => {
    const { EmojiPickerBody, isEmojiPickerLoaded, preloadEmojiPicker } = await import("./emoji-picker");
    await preloadEmojiPicker("ja");
    expect(isEmojiPickerLoaded()).toBe(false);
    expect(preloadEmojiLocaleData).not.toHaveBeenCalled();

    const html = renderToStaticMarkup(
      <EmojiPickerBody current={null} onChange={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain("DYNAMIC_FALLBACK");
    expect(fullPickerRender).not.toHaveBeenCalled();
  });

  it("preloads the full picker and locale dataset in the browser, then renders synchronously without lazy fallback", async () => {
    vi.stubGlobal("window", {});
    const { EmojiPickerBody, isEmojiPickerLoaded, preloadEmojiPicker } = await import("./emoji-picker");

    await preloadEmojiPicker("ja");
    expect(isEmojiPickerLoaded()).toBe(true);
    expect(preloadEmojiLocaleData).toHaveBeenCalledWith("ja");

    // Once preloaded, EmojiPickerBody bypasses next/dynamic so there is no Loading emoji… flash.
    const html = renderToStaticMarkup(
      <EmojiPickerBody current="🎉" onChange={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain("FULL_PICKER");
    expect(fullPickerRender).toHaveBeenCalledTimes(1);
    expect(dynamicFallbackRender).not.toHaveBeenCalled();
  });

  it("swallows locale preload failures without breaking subsequent retries", async () => {
    vi.stubGlobal("window", {});
    preloadEmojiLocaleData.mockRejectedValueOnce(new Error("chunk failed"));
    const { isEmojiPickerLoaded, preloadEmojiPicker } = await import("./emoji-picker");

    await expect(preloadEmojiPicker("ja")).resolves.toBeUndefined();
    expect(isEmojiPickerLoaded()).toBe(true);

    await expect(preloadEmojiPicker("fr")).resolves.toBeUndefined();
    expect(preloadEmojiLocaleData).toHaveBeenCalledWith("fr");
  });

  it("renders tidy Emoji/Upload tabs with Remove on the right and no icon library tab or current emoji row", async () => {
    vi.stubGlobal("window", {});
    const { EmojiPopover, preloadEmojiPicker } = await import("./emoji-picker");
    await preloadEmojiPicker("en");

    const html = renderToStaticMarkup(
      <EmojiPopover className="notes-icon-picker" current="📄" allowUpload onChange={() => {}} onClose={() => {}} />,
    );

    expect(html).toContain('role="tablist"');
    expect(html).toContain(">Emoji</button>");
    expect(html).toContain(">Upload</button>");
    expect(html).toContain(">Remove</button>");
    expect(html).not.toContain(">Icons</button>");
    expect(html).not.toContain("📄");
    expect(fullPickerRender).toHaveBeenCalledWith(expect.objectContaining({ hideRemove: true }));
  });

  it("computes wider popover bounds and clamps inside narrow viewports and RTL", async () => {
    const { floatingPositionFor } = await import("./emoji-picker");

    vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800 });
    vi.stubGlobal("document", { documentElement: { dir: "ltr" } });
    const desktop = floatingPositionFor({ left: 100, right: 140, top: 80, bottom: 112 } as DOMRect);
    expect(desktop.width).toBe(472);
    expect(desktop.left).toBe(100);
    expect(desktop.top).toBe(118);

    vi.stubGlobal("window", { innerWidth: 360, innerHeight: 640 });
    const narrow = floatingPositionFor({ left: 280, right: 320, top: 80, bottom: 112 } as DOMRect);
    expect(narrow.width).toBe(336);
    expect(narrow.left).toBe(12);

    vi.stubGlobal("window", { innerWidth: 1280, innerHeight: 800 });
    vi.stubGlobal("document", { documentElement: { dir: "rtl" } });
    const rtl = floatingPositionFor({ left: 600, right: 640, top: 80, bottom: 112 } as DOMRect);
    expect(rtl.width).toBe(472);
    expect(rtl.left).toBe(640 - 472);
  });
});
