import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { EmojiGlyph } from "./emoji-glyph";
import { NoteIcon } from "./note-icon";

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string) => key,
}));

describe("NoteIcon and EmojiGlyph", () => {
  it("renders page emojis using the local Twemoji SVG matching the emoji picker", () => {
    const html = renderToStaticMarkup(<NoteIcon icon="📄" />);
    expect(html).toContain('src="/emoji/twemoji/1f4c4.svg"');
    expect(html).toContain('alt="📄"');
    expect(html).toContain('data-emoji="📄"');
  });

  it("normalizes FE0F and skin tone emojis identically for page icons", () => {
    const heart = renderToStaticMarkup(<NoteIcon icon="❤️" />);
    expect(heart).toContain('src="/emoji/twemoji/2764.svg"');

    const wave = renderToStaticMarkup(<EmojiGlyph emoji="👋🏽" />);
    expect(wave).toContain('src="/emoji/twemoji/1f44b-1f3fd.svg"');
  });

  it("renders uploaded page icons via the cover API and falls back when icon is empty", () => {
    const uploaded = renderToStaticMarkup(<NoteIcon icon="upload:page-covers/u1/0e111e3a-9e25-4944-ade7-b460580fa921.png" />);
    expect(uploaded).toContain("/api/pages/covers?key=");
    expect(uploaded).toContain('class="note-icon-image"');

    const empty = renderToStaticMarkup(<NoteIcon icon={null} fallback={<span data-fb="">FB</span>} />);
    expect(empty).toContain("data-fb");
  });
});
