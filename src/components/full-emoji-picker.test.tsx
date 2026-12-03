import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const capturedProps = vi.hoisted(() => ({ emojiData: null as unknown }));
const mockJaDataset = vi.hoisted(() => ({ emojis: { smileys_people: [{ n: ["笑顔"], u: "1f600", v: ["1.0"] }] } }));

vi.mock("emoji-picker-react", () => ({
  default: (props: { emojiData?: unknown }) => {
    capturedProps.emojiData = props.emojiData;
    return "MOCK_EMOJI_PICKER";
  },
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
  EmojiStyle: { NATIVE: "native" },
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

describe("FullEmojiPicker locale data preload", () => {
  beforeEach(() => {
    vi.resetModules();
    capturedProps.emojiData = null;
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
});
