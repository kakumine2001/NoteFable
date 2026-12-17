import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const capturedProps = vi.hoisted(() => ({
  emojiData: null as unknown,
  emojiStyle: null as unknown,
  getEmojiUrl: null as ((unified: string) => string) | null,
  suggestedEmojisMode: null as unknown,
  colorScheme: null as unknown,
  categories: null as unknown,
}));
const mockJaDataset = vi.hoisted(() => ({ emojis: { smileys_people: [{ n: ["笑顔"], u: "1f600", v: ["1.0"] }] } }));

vi.mock("emoji-picker-react/primitives", () => ({
  Root: (props: {
    emojiData?: unknown;
    emojiStyle?: unknown;
    getEmojiUrl?: (unified: string) => string;
    suggestedEmojisMode?: unknown;
    colorScheme?: unknown;
    categories?: unknown;
    children?: ReactNode;
  }) => {
    capturedProps.emojiData = props.emojiData;
    capturedProps.emojiStyle = props.emojiStyle;
    capturedProps.getEmojiUrl = props.getEmojiUrl ?? null;
    capturedProps.suggestedEmojisMode = props.suggestedEmojisMode;
    capturedProps.colorScheme = props.colorScheme;
    capturedProps.categories = props.categories;
    return <aside data-mock-root="">{props.children}</aside>;
  },
  SearchInput: (props: { className?: string }) => <input data-mock-search="" className={props.className} />,
  SkinTone: (props: { className?: string }) => <div data-mock-skin-tone="" className={props.className} />,
  Viewport: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div data-mock-viewport="" className={className}>{children}</div>
  ),
  List: () => <div data-mock-list="" />,
  Empty: ({ className }: { className?: string }) => <div data-mock-empty="" className={className} />,
  Loading: ({ className }: { className?: string }) => <div data-mock-loading="" className={className} />,
  LoadError: ({ className }: { className?: string }) => <div data-mock-error="" className={className} />,
  CategoryNav: ({ className }: { className?: string }) => <nav data-mock-category-nav="" className={className} />,
  useSearchState: () => ({ search: "", resultCount: null }),
  useSearchActions: () => ({ setValue: () => {}, clear: () => {} }),
  Categories: {
    SUGGESTED: "suggested",
    SMILEYS_PEOPLE: "smileys_people",
    ANIMALS_NATURE: "animals_nature",
    FOOD_DRINK: "food_drink",
    TRAVEL_PLACES: "travel_places",
    ACTIVITIES: "activities",
    OBJECTS: "objects",
    SYMBOLS: "symbols",
    FLAGS: "flags",
  },
  EmojiStyle: { NATIVE: "native", TWITTER: "twitter" },
  SuggestionMode: { RECENT: "recent" },
  Theme: { DARK: "dark", LIGHT: "light" },
}));

vi.mock("emoji-picker-react/data/emojis-en", () => ({
  default: { emojis: { smileys_people: [{ n: ["grinning"], u: "1f600", v: ["1.0"] }] } },
}));

vi.mock("emoji-picker-react/data/emojis-ja", () => ({
  default: mockJaDataset,
}));

vi.mock("@/components/i18n-provider", () => ({
  useI18n: () => ({ t: (key: string) => key, locale: "ja" }),
}));

vi.mock("@/lib/theme", () => ({
  useTheme: () => ({ resolved: "light" }),
}));

describe("FullEmojiPicker", () => {
  beforeEach(() => {
    vi.resetModules();
    capturedProps.emojiData = null;
    capturedProps.emojiStyle = null;
    capturedProps.getEmojiUrl = null;
    capturedProps.suggestedEmojisMode = null;
    capturedProps.colorScheme = null;
    capturedProps.categories = null;
  });

  it("passes an async loader before preload and the resolved dataset object synchronously after preload", async () => {
    const { default: FullEmojiPicker, preloadEmojiLocaleData } = await import("./full-emoji-picker");

    renderToStaticMarkup(
      <FullEmojiPicker current={null} removeLabel="Remove" onChange={() => {}} onClose={() => {}} />,
    );
    expect(typeof capturedProps.emojiData).toBe("function");

    await preloadEmojiLocaleData("ja");
    capturedProps.emojiData = null;

    renderToStaticMarkup(
      <FullEmojiPicker current={null} removeLabel="Remove" onChange={() => {}} onClose={() => {}} />,
    );
    expect(capturedProps.emojiData).toBe(mockJaDataset);
  });

  it("uses local Twemoji SVG URLs, keeps Recent, renders search+shuffle+skin-tone above grid and sticky categories at bottom, without a current emoji row", async () => {
    const { default: FullEmojiPicker } = await import("./full-emoji-picker");

    const html = renderToStaticMarkup(
      <FullEmojiPicker current="📝" removeLabel="Remove" hideRemove onChange={() => {}} onClose={() => {}} />,
    );

    expect(capturedProps.emojiStyle).toBe("twitter");
    expect(capturedProps.suggestedEmojisMode).toBe("recent");
    expect(capturedProps.getEmojiUrl?.("1f4dd")).toBe("/emoji/twemoji/1f4dd.svg");
    expect(capturedProps.getEmojiUrl?.("2764-fe0f")).toBe("/emoji/twemoji/2764.svg");
    expect(capturedProps.getEmojiUrl?.("0031-fe0f-20e3")).toBe("/emoji/twemoji/31-20e3.svg");

    // No redundant current emoji row and no duplicate Remove button when hosted inside EmojiPopover.
    expect(html).not.toContain("emoji-picker-current");
    expect(html).not.toContain("Current emoji");
    expect(html).not.toContain("nf-emoji-standalone-bar");

    // Layout order: toolbar (search + shuffle + skin tone) -> viewport -> bottom category nav.
    const toolbarIdx = html.indexOf("nf-emoji-toolbar");
    const searchIdx = html.indexOf("data-mock-search");
    const shuffleIdx = html.indexOf('aria-label="Random"');
    const skinToneIdx = html.indexOf("data-mock-skin-tone");
    const viewportIdx = html.indexOf("data-mock-viewport");
    const navIdx = html.indexOf("data-mock-category-nav");
    expect(toolbarIdx).toBeGreaterThan(-1);
    expect(searchIdx).toBeGreaterThan(toolbarIdx);
    expect(shuffleIdx).toBeGreaterThan(searchIdx);
    expect(skinToneIdx).toBeGreaterThan(shuffleIdx);
    expect(viewportIdx).toBeGreaterThan(skinToneIdx);
    expect(navIdx).toBeGreaterThan(viewportIdx);
  });

  it("shows standalone removeLabel when hideRemove is false (e.g. ProfileSettings)", async () => {
    const { default: FullEmojiPicker } = await import("./full-emoji-picker");

    const html = renderToStaticMarkup(
      <FullEmojiPicker current="🎉" removeLabel="Use Google photo" onChange={() => {}} onClose={() => {}} />,
    );
    expect(html).toContain("nf-emoji-standalone-bar");
    expect(html).toContain("Use Google photo");
    expect(html).not.toContain("🎉");
  });
});
