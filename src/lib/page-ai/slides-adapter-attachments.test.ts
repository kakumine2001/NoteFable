import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), read: vi.fn(), write: vi.fn(), discard: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ databaseSchema: "notefable", prisma: { attachment: { findFirst: mocks.findFirst } } }));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.read }));
vi.mock("@/lib/stored-files", () => ({
  storeFile: async (_owner: unknown, file: { path: string; buffer: Buffer; mimeType: string }) => { await mocks.write(file.path); return file.path; },
  discardStoredFiles: mocks.discard,
}));
import { AdapterError, type AdapterPage } from "@/lib/page-ai/adapter";
import { slidesAdapter } from "@/lib/page-ai/slides-adapter";
import { createSlide } from "@/lib/slides/layouts";
import { DECK_FORMAT, normalizeDeck, type Deck } from "@/lib/slides/model";

// スライドの本文に書いたチャットの画像（![説明](attachment:ID)）を、ノート用のファイルに写してスライドに置く。
const ctx = { userId: "mine", sessionId: "s1", excludeMessageIds: [] };
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

const NULL_OP = {
  slideId: null, elementId: null, slideIds: null, afterSlideId: null, atStart: null, ref: null,
  title: null, body: null, notes: null, layout: null, hidden: null, transition: null, section: null,
  secondTitle: null, secondBody: null, secondNotes: null, secondLayout: null,
  themeId: null, themeMode: null, slideLayouts: null, imagePrompt: null,
};

function deckPage(): AdapterPage {
  const deck: Deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide("title", { title: "Deck" }), id: "cover" }] });
  return { id: "p1", kind: "slides", title: "Deck", icon: null, version: 1, updatedAt: new Date("2026-12-01T00:00:00Z"), data: deck, locked: false } as unknown as AdapterPage;
}

const images = (deck: unknown) => ((deck as Deck).slides ?? []).flatMap((slide) => slide.elements).filter((el) => el.type === "image");

describe("slides tools: chat images", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === "att1" ? { filename: "chart.png", size: 1000, imageStoragePath: "images/2026/12/01/a.png" } : null));
    mocks.read.mockResolvedValue(png);
    mocks.write.mockResolvedValue(undefined);
  });

  it("copies an attached image into a new slide and returns the copy with the proposal", async () => {
    const draft = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Sales", body: "Up and to the right.\n\n![Sales chart](attachment:att1)" }],
    });
    const placed = images(draft.proposed.data);
    expect(placed).toHaveLength(1);
    expect(placed[0].type === "image" && placed[0].src).toMatch(/^\/api\/pages\/files\?key=note-files%2Fmine%2F[0-9a-f-]{36}\.png/);
    expect(draft.copiedFiles).toHaveLength(1);
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("does the same for a new deck", async () => {
    const draft = await slidesAdapter.create!.propose(ctx, {
      title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
      slides: [{ title: "Chart", body: "![Chart](attachment:att1)", notes: null, layout: null, section: null, imagePrompt: null }],
    });
    expect(images(draft.proposed.data)).toHaveLength(1);
    expect(draft.copiedFiles).toHaveLength(1);
  });

  it("rejects an unknown attachment and removes copies when the edit itself fails", async () => {
    await expect(slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "X", body: "![x](attachment:nope)" }],
    })).rejects.toThrow(/attachment:nope is not an image the user sent in this chat/);

    await expect(slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "add_slide", title: "Chart", body: "![Chart](attachment:att1)" },
        { ...NULL_OP, op: "update_slide", slideId: "missing", title: "Nope" },
      ],
    })).rejects.toBeInstanceOf(AdapterError);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.discard).toHaveBeenCalledWith([expect.stringMatching(/^note-files\/mine\//)]);
  });
});
