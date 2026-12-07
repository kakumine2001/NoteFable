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

  it("finds chat images outside code fences the same way the slide body is read, and never copies one inside a fence", async () => {
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Sales", body }],
    });
    // 同じ行で閉じるインラインのコード・箇条書きの行で開く囲み・~~~ の囲みの後ろの画像も、写してスライドに置く。
    for (const body of [
      "```x``` is inline code.\n\n![Sales](attachment:att1)",
      "- ```\n  const a = 1;\n  ```\n\n![Sales](attachment:att1)",
      "~~~\nconst a = 1;\n~~~\n\n![Sales](attachment:att1)",
    ]) {
      mocks.write.mockClear();
      const draft = await propose(body);
      expect(images(draft.proposed.data)).toHaveLength(1);
      expect(draft.copiedFiles).toHaveLength(1);
      expect(mocks.write).toHaveBeenCalledTimes(1);
      const saved = JSON.stringify(draft.proposed.data);
      expect(saved).not.toContain("attachment:att1");
      expect(saved).not.toContain("NFSLIDEIMAGE");
      if (body.includes("const a")) expect(saved).toMatch(/"code_block","content":\[\{"type":"text","text":"const a = 1;"/);
    }
    // 囲み（~~~ も）の中の参照は写さず、コードの文字のまま残す。
    for (const body of ["~~~\n![example](attachment:att1)\n~~~", "- ```\n  ![example](attachment:att1)\n  ```"]) {
      mocks.write.mockClear();
      mocks.findFirst.mockClear();
      const draft = await propose(body);
      expect(mocks.findFirst).not.toHaveBeenCalled();
      expect(mocks.write).not.toHaveBeenCalled();
      expect(draft.copiedFiles).toBeUndefined();
      expect(images(draft.proposed.data)).toHaveLength(0);
      const saved = JSON.stringify(draft.proposed.data);
      expect(saved).toContain("![example](attachment:att1)");
      expect(saved).not.toContain("/api/pages/files");
    }
  });

  it("copies exactly the chat images the slide body reads as images: indented code, tables, line separators and list fences", async () => {
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Sales", body }],
    });
    // [本文, 写して置く画像の数, コードに残る文字]
    const cases: [string, number, string | null][] = [
      // 行の中の U+2028/U+2029 で終わる囲みの行も囲み（markdownToBlocks は前後の空白として除いて囲みと読む）。
      ["``` \ncode\n```\n\n![real](attachment:att1)", 1, "code"],
      ["```js \ncode\n```\n\n![real](attachment:att1)", 1, "code"],
      ["``` \n![img](attachment:att1)\n```", 0, "![img](attachment:att1)"],
      // 空行の後の 4 スペース字下げはコード（中の ``` は囲みを開かない）。
      ["Intro\n\n    const a = 1;\n    ```\n\n![real](attachment:att1)", 1, "const a = 1;\n```"],
      ["Intro\n\n    const a = 1;\n    ![example](attachment:att1)\n    const b = 2;", 0, "![example](attachment:att1)"],
      ["Intro\n\n\t\tconst a = 1;\n\t\t![example](attachment:att1)", 0, "![example](attachment:att1)"],
      // 字下げしたコードの中の「- ```」は囲みを開かない。その後ろで開いた囲みは閉じないので、画像の行もコード。
      ["Intro\n\n    - ```\ncode\n```\n\n![real](attachment:att1)", 0, "![real](attachment:att1)"],
      // 表は囲みを開く行で終わる（| を含む言語名の行も表の行にしない）。
      ["| A | B |\n| --- | --- |\n| 1 | 2 |\n~~~ a | b\ncode\n~~~\n\n![real](attachment:att1)", 1, "code"],
      ["| A | B |\n| --- | --- |\n| 1 | 2 |\n```js | ts\ncode\n```\n\n![real](attachment:att1)", 1, "code"],
      ["| A | B |\n| --- | --- |\n- ```js | ts\n  code\n  ```\n\n![real](attachment:att1)", 1, "code"],
    ];
    for (const [body, expected, code] of cases) {
      mocks.write.mockClear();
      const draft = await propose(body);
      const saved = JSON.stringify(draft.proposed.data);
      expect(images(draft.proposed.data), body).toHaveLength(expected);
      expect(draft.copiedFiles?.length ?? 0, body).toBe(expected);
      expect(mocks.write, body).toHaveBeenCalledTimes(expected);
      expect(saved, body).not.toContain("NFSLIDEIMAGE");
      if (!expected) expect(saved, body).not.toContain("/api/pages/files");
      if (code) {
        const blocks = (draft.proposed.data as Deck).slides.flatMap((slide) => slide.elements).flatMap((el) => (el.type === "text" ? JSON.stringify(el.doc) : []));
        expect(blocks.some((doc) => doc.includes(JSON.stringify(code).slice(1, -1)) && doc.includes("code_block")), body).toBe(true);
      }
    }
  });

  it("keeps lines indented under a chat image line", async () => {
    const draft = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Sales", body: "![Chart](attachment:att1)\n  - Q4 doubled\n    more detail" }],
    });
    expect(images(draft.proposed.data)).toHaveLength(1);
    const saved = JSON.stringify(draft.proposed.data);
    expect(saved).toContain("Q4 doubled");
    expect(saved).toContain("more detail");
  });

  it("reads a new deck's bodies the same way", async () => {
    const draft = await slidesAdapter.create!.propose(ctx, {
      title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
      slides: [
        { title: "Code", body: "Intro\n\n    const a = 1;\n    ```\n\n![Chart](attachment:att1)", notes: null, layout: null, section: null, imagePrompt: null },
        { title: "Kept as code", body: "``` \n![img](attachment:att1)\n```", notes: null, layout: null, section: null, imagePrompt: null },
      ],
    });
    expect(images(draft.proposed.data)).toHaveLength(1);
    expect(draft.copiedFiles).toHaveLength(1);
    expect(JSON.stringify(draft.proposed.data)).not.toContain("NFSLIDEIMAGE");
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
