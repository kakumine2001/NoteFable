import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const preloadEmojiLocaleData = vi.hoisted(() => vi.fn(async () => {}));
const fullPickerRender = vi.hoisted(() => vi.fn(() => "FULL_PICKER"));
const dynamicFallbackRender = vi.hoisted(() => vi.fn(() => "DYNAMIC_FALLBACK"));

vi.mock("next/dynamic", () => ({
  default: () => function MockDynamicPicker() {
    return dynamicFallbackRender();
  },
}));

vi.mock("@/components/full-emoji-picker", () => ({
  default: function MockFullEmojiPicker() {
    return fullPickerRender();
  },
  preloadEmojiLocaleData,
}));

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));

describe("emoji-picker idle preload", () => {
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
});
