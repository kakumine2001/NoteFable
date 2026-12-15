import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findFirst: vi.fn(), read: vi.fn(), write: vi.fn(), discard: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ databaseSchema: "notefable", prisma: { attachment: { findFirst: mocks.findFirst } } }));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.read }));
vi.mock("@/lib/stored-files", () => ({
  storeFile: async (_owner: unknown, file: { path: string; buffer: Buffer; mimeType: string }) => { await mocks.write(file.path); return file.path; },
  discardStoredFiles: mocks.discard,
}));
import { validateCanvasPage } from "@/lib/canvas-document";
import { ATTACHMENT_IMAGE_LINE } from "@/lib/note-attachment-reference";
import { noteFileUrl, parseNoteFileUrl } from "@/lib/note-file-keys";
import { AdapterError, type AdapterPage } from "@/lib/page-ai/adapter";
import { slidesAdapter } from "@/lib/page-ai/slides-adapter";
import { slideBodyImageLines } from "@/lib/slides/ai-edit";
import { createSlide } from "@/lib/slides/layouts";
import { DECK_FORMAT, DEFAULT_TEXT_STYLE, normalizeDeck, type Deck, type Slide, type TextElement } from "@/lib/slides/model";
import { richDocFromText } from "@/lib/slides/rich-text";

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
const nonImageJson = (deck: unknown) => JSON.stringify(((deck as Deck).slides ?? []).flatMap((slide) => slide.elements).filter((el) => el.type !== "image"));

function pageWithSlides(slides: Slide[]): AdapterPage {
  const deck: Deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides });
  return { id: "p1", kind: "slides", title: "Deck", icon: null, version: 1, updatedAt: new Date("2026-12-01T00:00:00Z"), data: deck, locked: false } as unknown as AdapterPage;
}

// コピーしたファイル集合・スライド上の画像要素の src パス集合・validateCanvasPage の filePaths 集合が一致し、
// 内部マークやコピー URL の本文漏れが無いことを確かめる。
function assertSlideImageInvariant(
  draft: { proposed: { title: string; data?: unknown }; copiedFiles?: string[] },
  label: string,
  { allowOwnFileUrls = false }: { allowOwnFileUrls?: boolean } = {},
) {
  const deck = draft.proposed.data as Deck;
  const placedPaths = images(deck)
    .filter((el) => el.src)
    .map((el) => {
      const parsed = parseNoteFileUrl(el.src);
      expect(parsed && parsed !== "empty", label).toBe(true);
      return parsed && parsed !== "empty" ? parsed.path : "";
    });
  const checked = validateCanvasPage("slides", { title: draft.proposed.title, icon: null, data: deck });
  const placedSet = new Set(placedPaths);
  const checkedSet = new Set(checked.filePaths);
  expect([...placedSet].sort(), label).toEqual([...checkedSet].sort());
  if (!allowOwnFileUrls) {
    const copiedSet = new Set(draft.copiedFiles ?? []);
    expect([...copiedSet].sort(), label).toEqual([...placedSet].sort());
    expect(nonImageJson(deck), label).not.toContain("/api/pages/files");
  }
  expect(JSON.stringify(deck), label).not.toContain("NFSLIDEIMAGE");
  return { placedPaths, checked };
}

describe("slides tools: chat images", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => (where.id === "att1" ? { filename: "chart.png", size: 1000, imageStoragePath: "images/2026/12/01/a.png" } : null));
    mocks.read.mockResolvedValue(png);
    mocks.write.mockResolvedValue(undefined);
  });

  it("resolves precisely placed images during creation and editing without changing the raw tool arguments", async () => {
    const element = { elementType: "image", body: "![Chart (2026)](attachment:att1)", x: 20, y: 40, w: 500, h: 300 };
    const draft = await slidesAdapter.create!.propose(ctx, {
      title: "Charts", icon: null, parentId: null, theme: { themeId: null, mode: null },
      slides: [{ layout: "blank", elements: [element] }],
    });
    expect(element.body).toBe("![Chart (2026)](attachment:att1)");
    assertSlideImageInvariant(draft, "create elements");
    expect(images(draft.proposed.data)[0]).toMatchObject({ alt: "Chart (2026)", x: 20, y: 40, w: 500, h: 300 });
    const edit = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, ...element, op: "add_element", slideId: "cover", ref: "photo" },
        { ...NULL_OP, op: "update_element", slideId: "cover", elementId: "photo", style: [{ property: "fit", value: "contain" }], alt: "Chart" },
      ],
    });
    assertSlideImageInvariant(edit, "edit elements");
    expect(images(edit.proposed.data)[0]).toMatchObject({ fit: "contain", alt: "Chart" });
    expect(edit.summary).toMatchObject({ createdElements: [{ slideId: "cover", ref: "photo" }] });
  });

  it("replaces a specific image, clears old provenance, and discards unreferenced attachment copies", async () => {
    const saved = noteFileUrl("note-files/mine/123e4567-e89b-12d3-a456-426614174000.png", "before.png");
    const page = pageWithSlides([{
      id: "s", layout: "blank",
      elements: [{ type: "image", id: "im", x: 10, y: 20, w: 500, h: 300, rotation: 4, src: saved, alt: "Old", generated: { prompt: "old" }, fit: "contain", radius: 12 }],
    }]);
    const replace = { ...NULL_OP, op: "update_element", slideId: "s", elementId: "im", body: "![New](attachment:att1)" };
    const edit = await slidesAdapter.edit!.propose(ctx, page, { operations: [replace] });
    assertSlideImageInvariant(edit, "replace");
    expect(images(edit.proposed.data)[0]).toMatchObject({ id: "im", alt: "New", rotation: 4, radius: 12, fit: "contain" });
    expect(images(edit.proposed.data)[0]).not.toHaveProperty("generated");
    expect(edit.changes[0].dropsMedia).toBeUndefined();
    expect(edit.changes[0].before).toContain("[Remove · Image × 1]");
    const removed = await slidesAdapter.edit!.propose(ctx, page, {
      operations: [replace, { ...NULL_OP, op: "delete_element", slideId: "s", elementId: "im" }],
    });
    expect(removed.copiedFiles).toBeUndefined();
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[1][0]]);
  });

  it("rejects other users' files, missing chat assets and bad precise edits and cleans up their copies", async () => {
    const other = noteFileUrl("note-files/other/123e4567-e89b-12d3-a456-426614174000.png", "other.png");
    const image = { elementType: "image", body: "![ok](attachment:att1)", x: 0, y: 0, w: 400, h: 300 };
    await expect(slidesAdapter.create!.propose(ctx, {
      title: "Chart", slides: [{ layout: "blank", elements: [image, { ...image, body: `![bad](${other})` }] }],
    })).rejects.toMatchObject({ meta: { code: "validation" } });
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[0][0]]);
    const add = { ...NULL_OP, ...image, op: "add_element", slideId: "cover" };
    await expect(slidesAdapter.edit!.propose(ctx, deckPage(), { operations: [{ ...add, body: `![bad](${other})` }] }))
      .rejects.toMatchObject({ meta: { code: "validation" } });
    await expect(slidesAdapter.edit!.propose(ctx, deckPage(), { operations: [{ ...add, body: "![missing](attachment:bad)" }] }))
      .rejects.toMatchObject({ meta: { code: "attachment" } });
    await expect(slidesAdapter.edit!.propose(ctx, deckPage(), { operations: [add, { ...add, body: null, imagePrompt: "later", y: -100 }] }))
      .rejects.toMatchObject({ meta: { code: "slides_edit", opIndex: 1 } });
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[1][0]]);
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

  it("matches trim and cleanText between attachment resolution and slide body parsing", async () => {
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Sales", body }],
    });
    const nonImageJson = (deck: unknown) => JSON.stringify(((deck as Deck).slides ?? []).flatMap((slide) => slide.elements).filter((el) => el.type !== "image"));

    // 先頭の空白・空行・NUL を整えた後にコード囲みになる行では、画像を写さずコードの文字のまま残す。
    for (const body of [
      "    const a = 1;\n    ```\n\n![Chart](attachment:att1)",
      "\n\n    const a = 1;\n    ```\n\n![Chart](attachment:att1)",
      "\tconst a = 1;\n\t```\n\n![Chart](attachment:att1)",
      "\u0000```\n![Chart](attachment:att1)\n```",
      "Intro\n\n    \u0000\n    ```\n\n![Chart](attachment:att1)",
    ]) {
      mocks.write.mockClear();
      mocks.findFirst.mockClear();
      const draft = await propose(body);
      expect(images(draft.proposed.data), body).toHaveLength(0);
      expect(draft.copiedFiles?.length ?? 0, body).toBe(0);
      expect(mocks.write, body).not.toHaveBeenCalled();
      expect(mocks.findFirst, body).not.toHaveBeenCalled();
      const saved = JSON.stringify(draft.proposed.data);
      expect(saved, body).not.toContain("NFSLIDEIMAGE");
      expect(saved, body).not.toContain("/api/pages/files");
      expect(saved, body).toContain("![Chart](attachment:att1)");
      expect(saved, body).toContain('"code_block"');
    }

    // 先頭の空白や NUL を整えた後に独立した画像の行になるものは、写して画像として置く。
    for (const body of [
      "    - ```\ncode\n```\n\n![Chart](attachment:att1)",
      "    ![Chart](attachment:att1)",
      "  \t![Chart](attachment:att1)\t  ",
      "![Chart](attach\u0000ment:att1)",
    ]) {
      mocks.write.mockClear();
      const draft = await propose(body);
      expect(images(draft.proposed.data), body).toHaveLength(1);
      expect(draft.copiedFiles?.length ?? 0, body).toBe(1);
      expect(mocks.write, body).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(draft.proposed.data), body).not.toContain("NFSLIDEIMAGE");
      expect(nonImageJson(draft.proposed.data), body).not.toContain("/api/pages/files");
    }

    // 新規デッキ作成でも同じく一致する。
    mocks.write.mockClear();
    const created = await slidesAdapter.create!.propose(ctx, {
      title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
      slides: [
        { title: "Trimmed code", body: "    const a = 1;\n    ```\n\n![Chart](attachment:att1)", notes: null, layout: null, section: null, imagePrompt: null },
        { title: "Trimmed image", body: "    ![Chart](attachment:att1)", notes: null, layout: null, section: null, imagePrompt: null },
      ],
    });
    expect(images(created.proposed.data)).toHaveLength(1);
    expect(created.copiedFiles?.length ?? 0).toBe(1);
    expect(nonImageJson(created.proposed.data)).not.toContain("/api/pages/files");
    expect(JSON.stringify(created.proposed.data)).not.toContain("NFSLIDEIMAGE");
  });

  it("does not copy chat image references inside multi-line $$ or \\[...\\] display math blocks", async () => {
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Math", body }],
    });
    const cases = [
      "$$\n![Chart](attachment:att1)\n$$",
      "$$x = 1\n![Chart](attachment:att1)\ny = 2$$",
      "$$\na + b\n\n![Chart](attachment:att1)\n\n$$",
      "Note $x$\n$$\n![Chart](attachment:att1)\n$$",
      "> $$\n> ![Chart](attachment:att1)\n> $$",
      "\\[\n![Chart](attachment:att1)\n\\]",
    ];
    for (const body of cases) {
      mocks.write.mockClear();
      mocks.findFirst.mockClear();
      const draft = await propose(body);
      expect(images(draft.proposed.data), body).toHaveLength(0);
      expect(draft.copiedFiles?.length ?? 0, body).toBe(0);
      expect(mocks.write, body).not.toHaveBeenCalled();
      expect(mocks.findFirst, body).not.toHaveBeenCalled();
      const saved = JSON.stringify(draft.proposed.data);
      expect(saved, body).not.toContain("NFSLIDEIMAGE");
      expect(saved, body).not.toContain("/api/pages/files");
      expect(saved, body).toContain('"math_block"');
      expect(saved, body).toContain("![Chart](attachment:att1)");
      if (body.includes("Note $x$")) expect(saved, body).toContain('"math_inline","attrs":{"latex":"x"}');
    }

    // update_element でも数式ブロックの中の参照はコピーせず、孤立ファイルを残さない。
    const bulletsDeck: Deck = normalizeDeck({ format: DECK_FORMAT, theme: { id: "simple", mode: "light" }, slides: [{ ...createSlide("bullets", { title: "Math", body: "Old" }), id: "s1" }] });
    const bulletsPage = { id: "p1", kind: "slides", title: "Deck", icon: null, version: 1, updatedAt: new Date("2026-12-01T00:00:00Z"), data: bulletsDeck, locked: false } as unknown as AdapterPage;
    const bodyEl = bulletsDeck.slides[0].elements.find((el) => el.role === "body")!;
    mocks.write.mockClear();
    const updated = await slidesAdapter.edit!.propose(ctx, bulletsPage, {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "update_element", slideId: "s1", elementId: bodyEl.id, body: "$$\n![Chart](attachment:att1)\n$$" }],
    });
    expect(updated.copiedFiles).toBeUndefined();
    expect(mocks.write).not.toHaveBeenCalled();
    expect(JSON.stringify(updated.proposed.data)).not.toContain("/api/pages/files");
    expect(JSON.stringify(updated.proposed.data)).not.toContain("NFSLIDEIMAGE");
    expect(JSON.stringify(updated.proposed.data)).toContain('"math_block"');
  });

  it("prevents dropped external images from turning following lines into code or math blocks", async () => {
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Mix", body }],
    });
    const nonImageJson = (deck: unknown) => JSON.stringify(((deck as Deck).slides ?? []).flatMap((slide) => slide.elements).filter((el) => el.type !== "image"));

    // 外部画像を落とした後の ``` や空行つき $$ はコード囲みや数式ブロックにならないので、後ろの画像がそのまま置かれる。
    for (const body of [
      "![ext](https://example.com/a.png)```\n![Chart](attachment:att1)",
      "![ext](https://example.com/a.png) ```js\n![Chart](attachment:att1)\n```",
      "![ext](https://example.com/a.png)$$\n\n![Chart](attachment:att1)\n$$",
      "> ![ext](https://example.com/a.png)$$\n> \n> after\n> $$\n\n![Chart](attachment:att1)",
    ]) {
      mocks.write.mockClear();
      const draft = await propose(body);
      expect(images(draft.proposed.data), body).toHaveLength(1);
      expect(draft.copiedFiles?.length ?? 0, body).toBe(1);
      expect(mocks.write, body).toHaveBeenCalledTimes(1);
      const saved = JSON.stringify(draft.proposed.data);
      expect(saved, body).not.toContain("NFSLIDEIMAGE");
      expect(nonImageJson(draft.proposed.data), body).not.toContain("/api/pages/files");
      expect(saved, body).not.toContain('"code_block"');
      expect(saved, body).not.toContain('"math_block"');
    }

    // 空行の無い ![ext](...)$$\n...\n$$ は prepareMath が行内数式にまとめるため、コピー数・配置数とも 0 で一致する。
    mocks.write.mockClear();
    const inlineMath = await propose("![ext](https://example.com/a.png)$$\n![Chart](attachment:att1)\n$$");
    expect(images(inlineMath.proposed.data)).toHaveLength(0);
    expect(inlineMath.copiedFiles?.length ?? 0).toBe(0);
    expect(mocks.write).not.toHaveBeenCalled();
    expect(JSON.stringify(inlineMath.proposed.data)).not.toContain("/api/pages/files");
    expect(JSON.stringify(inlineMath.proposed.data)).not.toContain("NFSLIDEIMAGE");
  });

  it("normalizes inline math on a 4-space or tab indented line right after a chat image", async () => {
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Formula", body }],
    });
    const baseline = await propose("Intro\n    \\(a+b\\)");
    expect(JSON.stringify(baseline.proposed.data)).toContain('"math_inline","attrs":{"latex":"a+b"}');

    for (const body of ["![Chart](attachment:att1)\n    \\(a+b\\)", "![Chart](attachment:att1)\n\t\\(a+b\\)"]) {
      mocks.write.mockClear();
      const draft = await propose(body);
      expect(images(draft.proposed.data), body).toHaveLength(1);
      expect(draft.copiedFiles?.length ?? 0, body).toBe(1);
      const saved = JSON.stringify(draft.proposed.data);
      expect(saved, body).toContain('"math_inline","attrs":{"latex":"a+b"}');
      expect(saved, body).not.toContain("NFSLIDEIMAGE");
    }
  });

  it("does not copy or place marks nested under containers via displayMath across slide operations", async () => {
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      /^att\d+$/.test(where.id) ? { filename: `${where.id}.png`, size: 1000, imageStoragePath: `images/2026/12/01/${where.id}.png` } : null);

    // 箇条書き・番号リスト・チェックリスト・引用・コールアウト・トグル・段落の下で \[ … \] が壊れて入れ子に潜った印は、
    // 画像として置かずコピーもしない（元の文字として残す）。
    const containers = ["- item", "1. item", "- [ ] todo", "> quote", "> [!💡] tip", "▸ toggle", "Intro"];
    const patterns = [
      "  ![Chart](attachment:att1)\n  $$x",
      "  a = 1\n  $$\n  ![Chart](attachment:att1)",
    ];
    for (const container of containers) {
      for (const inner of patterns) {
        const body = `${container}\n  \\[\n${inner}\n  \\]`;
        mocks.write.mockClear();
        mocks.findFirst.mockClear();
        const edited = await slidesAdapter.edit!.propose(ctx, deckPage(), {
          noteId: "p1", version: 1, title: null,
          operations: [{ ...NULL_OP, op: "add_slide", title: "Nested", body }],
        });
        assertSlideImageInvariant(edited, `add_slide ${body}`);
        expect(edited.copiedFiles, body).toBeUndefined();
        expect(mocks.write, body).not.toHaveBeenCalled();
        expect(mocks.findFirst, body).not.toHaveBeenCalled();
        expect(images(edited.proposed.data), body).toHaveLength(0);
        const saved = JSON.stringify(edited.proposed.data);
        expect(saved, body).not.toContain("[Image:");
        expect(saved, body).toContain("![Chart](attachment:att1)");

        mocks.write.mockClear();
        mocks.findFirst.mockClear();
        const created = await slidesAdapter.create!.propose(ctx, {
          title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
          slides: [{ title: "Nested", body, notes: null, layout: null, section: null, imagePrompt: null }],
        });
        assertSlideImageInvariant(created, `create ${body}`);
        expect(created.copiedFiles, body).toBeUndefined();
        expect(mocks.write, body).not.toHaveBeenCalled();
        expect(images(created.proposed.data), body).toHaveLength(0);
        expect(JSON.stringify(created.proposed.data), body).not.toContain("[Image:");
      }
    }

    const nestedBody = "- item\n  \\[\n  ![Chart](attachment:att1)\n  $$x\n  \\]";
    const bulletsSlide: Slide = { ...createSlide("bullets", { title: "Main", body: "Old" }), id: "s1" };
    const secondSlide: Slide = { ...createSlide("bullets", { title: "Two", body: "More" }), id: "s2" };
    const bulletsPage = pageWithSlides([bulletsSlide, secondSlide]);
    const bodyEl = bulletsSlide.elements.find((el) => el.role === "body")!;

    // update_slide / set_layout（body 付き）/ split_slide（body と secondBody）/ merge_slides / update_element のすべてで一致する。
    const opCases: { name: string; page: AdapterPage; op: Record<string, unknown> }[] = [
      { name: "update_slide", page: bulletsPage, op: { ...NULL_OP, op: "update_slide", slideId: "s1", body: nestedBody } },
      { name: "set_layout with body", page: bulletsPage, op: { ...NULL_OP, op: "set_layout", slideId: "s1", layout: "bullets", body: nestedBody } },
      { name: "split_slide body", page: bulletsPage, op: { ...NULL_OP, op: "split_slide", slideId: "s1", body: nestedBody, secondTitle: "Next", secondBody: "Plain" } },
      { name: "split_slide secondBody", page: bulletsPage, op: { ...NULL_OP, op: "split_slide", slideId: "s1", body: "Plain", secondTitle: "Next", secondBody: nestedBody } },
      { name: "merge_slides", page: bulletsPage, op: { ...NULL_OP, op: "merge_slides", slideIds: ["s1", "s2"], body: nestedBody } },
      { name: "update_element", page: bulletsPage, op: { ...NULL_OP, op: "update_element", slideId: "s1", elementId: bodyEl.id, body: nestedBody } },
    ];
    for (const { name, page, op } of opCases) {
      mocks.write.mockClear();
      mocks.findFirst.mockClear();
      const draft = await slidesAdapter.edit!.propose(ctx, page, { noteId: "p1", version: 1, title: null, operations: [op] });
      assertSlideImageInvariant(draft, name);
      expect(draft.copiedFiles, name).toBeUndefined();
      expect(mocks.write, name).not.toHaveBeenCalled();
      expect(images(draft.proposed.data), name).toHaveLength(0);
      expect(JSON.stringify(draft.proposed.data), name).not.toContain("[Image:");
      expect(JSON.stringify(draft.proposed.data), name).toContain("![Chart](attachment:att1)");
    }

    // PowerPoint 由来の大きい自由テキスト枠に書く update_slide も、入れ子マークは文字のまま受け入れ、本物の画像行は断る。
    const freeSlide: Slide = {
      id: "free1",
      layout: "blank",
      elements: [{
        id: "free-box", type: "text", x: 100, y: 120, w: 1720, h: 760, rotation: 0, fill: null, autoHeight: true,
        doc: richDocFromText("Old free text"),
        style: { ...DEFAULT_TEXT_STYLE, size: 32, color: "text", align: "left", valign: "top" },
      }],
    };
    mocks.write.mockClear();
    const freeDraft = await slidesAdapter.edit!.propose(ctx, pageWithSlides([freeSlide]), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "update_slide", slideId: "free1", body: nestedBody }],
    });
    assertSlideImageInvariant(freeDraft, "free text box update_slide");
    expect(freeDraft.copiedFiles).toBeUndefined();
    expect(mocks.write).not.toHaveBeenCalled();

    // 一方で update_element に本物の最上位画像行を渡したときは従来どおり断り、コピーを破棄する。
    mocks.write.mockClear();
    mocks.discard.mockClear();
    await expect(slidesAdapter.edit!.propose(ctx, bulletsPage, {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "update_element", slideId: "s1", elementId: bodyEl.id, body: "![Chart](attachment:att1)" }],
    })).rejects.toBeInstanceOf(AdapterError);
    expect(mocks.discard).toHaveBeenCalledWith([expect.stringMatching(/^note-files\/mine\//)]);

    // 最上位の画像行の直下に壊れた入れ子 \[ … \] があるときは、最上位の 1 枚だけを写して置き、入れ子側は文字のまま残す。
    mocks.write.mockClear();
    const mixed = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Mix", body: "![Top](attachment:att1)\n  \\[\n  ![Nested](attachment:att2)\n  $$x\n  \\]" }],
    });
    assertSlideImageInvariant(mixed, "top + nested");
    expect(mixed.copiedFiles).toHaveLength(1);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mixed.proposed.data)).toContain("![Nested](attachment:att2)");
  });

  it("discards copied files that do not survive in the final deck and reports only kept ones", async () => {
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      /^att\d+$/.test(where.id) ? { filename: `${where.id}.png`, size: 1000, imageStoragePath: `images/2026/12/01/${where.id}.png` } : null);

    // 1) 追加して同じ呼び出しで削除 + 別スライドを編集（変更あり、コピーは全部未使用 → 破棄して copiedFiles なし）。
    const placedThenDeleted = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "add_slide", ref: "tmp", title: "Temp", body: "![Chart](attachment:att1)" },
        { ...NULL_OP, op: "delete_slides", slideIds: ["tmp"] },
        { ...NULL_OP, op: "update_slide", slideId: "cover", title: "Renamed" },
      ],
    });
    assertSlideImageInvariant(placedThenDeleted, "place then delete");
    expect(placedThenDeleted.unchanged).toBe(false);
    expect(placedThenDeleted.copiedFiles).toBeUndefined();
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.discard).toHaveBeenCalledTimes(1);
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[0][0]]);

    // 2) 既存スライドへ画像を置いてからそのスライドを削除。
    mocks.write.mockClear();
    mocks.discard.mockClear();
    const twoSlidePage = pageWithSlides([
      { ...createSlide("title", { title: "Deck" }), id: "cover" },
      { ...createSlide("bullets", { title: "S1", body: "Old" }), id: "s1" },
    ]);
    const updatedThenDeleted = await slidesAdapter.edit!.propose(ctx, twoSlidePage, {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "update_slide", slideId: "s1", body: "![Chart](attachment:att1)" },
        { ...NULL_OP, op: "delete_slides", slideIds: ["s1"] },
      ],
    });
    assertSlideImageInvariant(updatedThenDeleted, "update then delete");
    expect(updatedThenDeleted.unchanged).toBe(false);
    expect(updatedThenDeleted.copiedFiles).toBeUndefined();
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[0][0]]);

    // 3) 同じ添付を 2 枚に置いて片方だけ削除 → 残る 1 枚が使うので破棄せずそのまま報告する。
    mocks.write.mockClear();
    mocks.discard.mockClear();
    const sharedOneDeleted = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "add_slide", ref: "a", title: "A", body: "![A](attachment:att1)" },
        { ...NULL_OP, op: "add_slide", ref: "b", title: "B", body: "![B](attachment:att1)" },
        { ...NULL_OP, op: "delete_slides", slideIds: ["a"] },
      ],
    });
    assertSlideImageInvariant(sharedOneDeleted, "shared attachment one deleted");
    expect(mocks.write).toHaveBeenCalledTimes(1);
    expect(mocks.discard).not.toHaveBeenCalled();
    expect(sharedOneDeleted.copiedFiles).toEqual([mocks.write.mock.calls[0][0]]);

    // 4) 別の添付 2 つを 2 枚に置いて片方だけ削除 → 消えた側だけを破棄し、残る側だけを copiedFiles に返す。
    mocks.write.mockClear();
    mocks.discard.mockClear();
    const twoOneDeleted = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "add_slide", ref: "a", title: "A", body: "![A](attachment:att1)" },
        { ...NULL_OP, op: "add_slide", ref: "b", title: "B", body: "![B](attachment:att2)" },
        { ...NULL_OP, op: "delete_slides", slideIds: ["a"] },
      ],
    });
    assertSlideImageInvariant(twoOneDeleted, "two attachments one deleted");
    expect(mocks.write).toHaveBeenCalledTimes(2);
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[0][0]]);
    expect(twoOneDeleted.copiedFiles).toEqual([mocks.write.mock.calls[1][0]]);

    // 5) 追加して削除しただけで結果が変わらない（unchanged: true）場合も未使用コピーを破棄し、copiedFiles は返さない。
    mocks.write.mockClear();
    mocks.discard.mockClear();
    const unchangedDraft = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "add_slide", ref: "tmp", title: "Temp", body: "![Chart](attachment:att1)" },
        { ...NULL_OP, op: "delete_slides", slideIds: ["tmp"] },
      ],
    });
    assertSlideImageInvariant(unchangedDraft, "unchanged place then delete");
    expect(unchangedDraft.unchanged).toBe(true);
    expect(unchangedDraft.copiedFiles).toBeUndefined();
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[0][0]]);

    // 6) split_slide の secondBody で追加したスライドを同じ呼び出しで削除したときも未使用コピーを破棄する。
    mocks.write.mockClear();
    mocks.discard.mockClear();
    const splitThenDeleted = await slidesAdapter.edit!.propose(ctx, twoSlidePage, {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "split_slide", slideId: "s1", ref: "sec", title: "Part 1", body: "Text", secondTitle: "Part 2", secondBody: "![Chart](attachment:att1)" },
        { ...NULL_OP, op: "delete_slides", slideIds: ["sec"] },
      ],
    });
    assertSlideImageInvariant(splitThenDeleted, "split secondBody then deleted");
    expect(splitThenDeleted.copiedFiles).toBeUndefined();
    expect(mocks.discard).toHaveBeenCalledWith([mocks.write.mock.calls[0][0]]);

    // 7) merge_slides は統合元の画像を保つので、コピーは破棄せず copiedFiles に残す。
    mocks.write.mockClear();
    mocks.discard.mockClear();
    const mergedKept = await slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "add_slide", ref: "tmp", title: "Temp", body: "![Chart](attachment:att1)" },
        { ...NULL_OP, op: "merge_slides", slideIds: ["cover", "tmp"], body: "Plain summary" },
      ],
    });
    assertSlideImageInvariant(mergedKept, "merge_slides preserves image");
    expect(mergedKept.copiedFiles).toEqual([mocks.write.mock.calls[0][0]]);
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("accepts NBSP, full-width space and other non-linebreak whitespace around image lines without changing indentation rules", async () => {
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Whitespace", body }],
    });
    const ownFileUrl = noteFileUrl("note-files/mine/00000000-0000-0000-0000-000000000001.png", "chart.png");
    const spaces = ["\u00A0", "\u3000", "\u2003", "\uFEFF", "\u2028"];

    // 先頭行・中間行・末尾行それぞれの前・後・両側に NBSP や全角空白が付いた添付画像行と自分のファイル画像行をすべて画像として置く。
    for (const sp of spaces) {
      const variants = [
        `${sp}![Chart](REF)\nAfter`,
        `![Chart](REF)${sp}\nAfter`,
        `${sp}![Chart](REF)${sp}\nAfter`,
        `Intro\n${sp}![Chart](REF)\nAfter`,
        `Intro\n![Chart](REF)${sp}\nAfter`,
        `Intro\n${sp}![Chart](REF)${sp}\nAfter`,
        `Intro\n${sp}![Chart](REF)`,
        `Intro\n![Chart](REF)${sp}`,
      ];
      for (const template of variants) {
        const attBody = template.replace("REF", "attachment:att1");
        mocks.write.mockClear();
        const draft = await propose(attBody);
        assertSlideImageInvariant(draft, `att ${JSON.stringify(attBody)}`);
        expect(images(draft.proposed.data), JSON.stringify(attBody)).toHaveLength(1);
        expect(draft.copiedFiles, JSON.stringify(attBody)).toHaveLength(1);
        expect(mocks.write, JSON.stringify(attBody)).toHaveBeenCalledTimes(1);

        const ownBody = template.replace("REF", ownFileUrl);
        mocks.write.mockClear();
        const ownDraft = await propose(ownBody);
        assertSlideImageInvariant(ownDraft, `own ${JSON.stringify(ownBody)}`, { allowOwnFileUrls: true });
        expect(images(ownDraft.proposed.data), JSON.stringify(ownBody)).toHaveLength(1);
        expect(ownDraft.copiedFiles, JSON.stringify(ownBody)).toBeUndefined();
        expect(mocks.write, JSON.stringify(ownBody)).not.toHaveBeenCalled();
      }
    }

    // 新規作成と直接呼び出し（slideBodyImageLines + ATTACHMENT_IMAGE_LINE）でも一致する。
    mocks.write.mockClear();
    const created = await slidesAdapter.create!.propose(ctx, {
      title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
      slides: [{ title: "S", body: "Intro\n\u3000![Chart](attachment:att1)\u00A0\nAfter", notes: null, layout: null, section: null, imagePrompt: null }],
    });
    assertSlideImageInvariant(created, "create with full-width and NBSP");
    expect(created.copiedFiles).toHaveLength(1);

    expect([...slideBodyImageLines(["\u3000![Chart](attachment:att1)"])]).toEqual([0]);
    expect(ATTACHMENT_IMAGE_LINE.test("\u3000![Chart](attachment:att1)")).toBe(true);
    expect(ATTACHMENT_IMAGE_LINE.test("![Chart](attachment:att1)\u00A0")).toBe(true);

    // 全角空白 4 つは字下げコードではない（画像になる）。一方、半角 4 スペース＋全角空白は空行後なら字下げコードのまま。
    mocks.write.mockClear();
    const notIndented = await propose("Intro\n\n\u3000\u3000\u3000\u3000![Chart](attachment:att1)");
    assertSlideImageInvariant(notIndented, "4 full-width spaces");
    expect(notIndented.copiedFiles).toHaveLength(1);

    mocks.write.mockClear();
    const realIndented = await propose("Intro\n\n    \u3000![Chart](attachment:att1)");
    assertSlideImageInvariant(realIndented, "4 ASCII spaces then full-width");
    expect(realIndented.copiedFiles).toBeUndefined();
    expect(images(realIndented.proposed.data)).toHaveLength(0);
    expect(JSON.stringify(realIndented.proposed.data)).toContain('"code_block"');

    // trim() が削らない U+0085 は画像行にしない。
    mocks.write.mockClear();
    const nel = await propose("Intro\n\u0085![Chart](attachment:att1)\nAfter");
    assertSlideImageInvariant(nel, "U+0085");
    expect(nel.copiedFiles).toBeUndefined();
    expect(images(nel.proposed.data)).toHaveLength(0);
  });

  it("keeps list indentation tracking across indented image lines for following indented math", async () => {
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      /^att\d+$/.test(where.id) ? { filename: `${where.id}.png`, size: 1000, imageStoragePath: `images/2026/12/01/${where.id}.png` } : null);
    const propose = (body: string) => slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "ListMath", body }],
    });

    // 1) リスト内で字下げした画像行の後に空行＋4 スペース字下げの \(a+b\) → 同じ字下げの "  Intro" と同じく行内数式になる。
    const base1 = await propose("- item\n  Intro\n\n    \\(a+b\\)");
    expect(JSON.stringify(base1.proposed.data)).toContain('"math_inline","attrs":{"latex":"a+b"}');

    const img1 = await propose("- item\n  ![Chart](attachment:att1)\n\n    \\(a+b\\)");
    assertSlideImageInvariant(img1, "list indented image + inline math");
    expect(img1.copiedFiles).toHaveLength(1);
    expect(JSON.stringify(img1.proposed.data)).toContain('"math_inline","attrs":{"latex":"a+b"}');

    // 2) リスト内で字下げした画像行の後に空行＋4 スペース字下げの \[ … \] → 基準と同じく math_block になり中の att2 はコピーしない。
    mocks.write.mockClear();
    const base2 = await propose("- item\n  Intro\n\n    \\[\n    ![Chart2](attachment:att2)\n    \\]");
    assertSlideImageInvariant(base2, "list indented baseline display math");
    expect(base2.copiedFiles).toBeUndefined();
    expect(JSON.stringify(base2.proposed.data)).toContain('"math_block"');

    mocks.write.mockClear();
    const img2 = await propose("- item\n  ![Chart](attachment:att1)\n\n    \\[\n    ![Chart2](attachment:att2)\n    \\]");
    assertSlideImageInvariant(img2, "list indented image + display math");
    expect(img2.copiedFiles).toHaveLength(1);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    const saved2 = JSON.stringify(img2.proposed.data);
    expect(saved2).toContain('"math_block"');
    expect(saved2).toContain("![Chart2](attachment:att2)");

    // タブ字下げ・番号リスト・自分のファイル画像でも同じ。
    const ownFileUrl = noteFileUrl("note-files/mine/00000000-0000-0000-0000-000000000001.png", "chart.png");
    for (const [body, own] of [
      ["- item\n\t![Chart](attachment:att1)\n\n\t\\(a+b\\)", false],
      ["1. item\n  ![Chart](attachment:att1)\n\n    \\(a+b\\)", false],
      [`- item\n  ![Chart](${ownFileUrl})\n\n    \\(a+b\\)`, true],
    ] as const) {
      mocks.write.mockClear();
      const draft = await propose(body);
      assertSlideImageInvariant(draft, body, { allowOwnFileUrls: own });
      expect(images(draft.proposed.data), body).toHaveLength(1);
      expect(JSON.stringify(draft.proposed.data), body).toContain('"math_inline","attrs":{"latex":"a+b"}');
    }
  });

  it("leaves body slots untouched when no attachment reference was resolved", async () => {
    // update_element の role="title" と role="attribution" で、attachment: の語を含むだけの本文が勝手に trim されない。
    const titleSlide: Slide = { ...createSlide("bullets", { title: "Heading", body: "Body" }), id: "s1" };
    const quoteSlide: Slide = { ...createSlide("quote", { quote: "Quote text", attribution: "Author" }), id: "s2" };
    const page = pageWithSlides([titleSlide, quoteSlide]);
    const titleEl = titleSlide.elements.find((el) => el.role === "title")!;
    const attrEl = quoteSlide.elements.find((el) => el.role === "attribution")!;

    for (const [slideId, elementId] of [["s1", titleEl.id], ["s2", attrEl.id]] as const) {
      const plain = await slidesAdapter.edit!.propose(ctx, page, {
        noteId: "p1", version: 1, title: null,
        operations: [{ ...NULL_OP, op: "update_element", slideId, elementId, body: "\n- item about foo\n" }],
      });
      const withWord = await slidesAdapter.edit!.propose(ctx, page, {
        noteId: "p1", version: 1, title: null,
        operations: [{ ...NULL_OP, op: "update_element", slideId, elementId, body: "\n- item about attachment:foo\n" }],
      });
      const typesOf = (draft: { proposed: { data?: unknown } }) =>
        ((draft.proposed.data as Deck).slides.find((s) => s.id === slideId)!.elements.find((e) => e.id === elementId) as TextElement).doc.content.map((b) => b.type);
      expect(typesOf(plain), `${slideId} plain`).toEqual(["bullet_list"]);
      expect(typesOf(withWord), `${slideId} with attachment: word`).toEqual(typesOf(plain));
      expect(withWord.copiedFiles).toBeUndefined();
    }

    // 前後空白だけで 60,000 文字を超える本文も、"attachment:" の有無にかかわらず同じように文字数上限で断る。
    const overPlain = `${" ".repeat(60_000)}foo`;
    const overWord = `${" ".repeat(60_000)}attachment:foo`;
    await expect(slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Long", body: overPlain }],
    })).rejects.toThrow(/at most 60000 characters/);
    await expect(slidesAdapter.edit!.propose(ctx, deckPage(), {
      noteId: "p1", version: 1, title: null,
      operations: [{ ...NULL_OP, op: "add_slide", title: "Long", body: overWord }],
    })).rejects.toThrow(/at most 60000 characters/);

    // 同じ呼び出しに本物の添付参照がある別スロットが混ざっていても、参照のあるスロットだけ解決し、無いスロットは元のまま保つ。
    mocks.write.mockClear();
    const mixed = await slidesAdapter.edit!.propose(ctx, page, {
      noteId: "p1", version: 1, title: null,
      operations: [
        { ...NULL_OP, op: "update_element", slideId: "s1", elementId: titleEl.id, body: "\n- item about attachment:foo\n" },
        { ...NULL_OP, op: "add_slide", title: "Chart", body: "\n\n  ![Chart](attachment:att1)\n\n" },
      ],
    });
    assertSlideImageInvariant(mixed, "mixed real + plain attachment word");
    expect(mixed.copiedFiles).toHaveLength(1);
    const updatedTitle = (mixed.proposed.data as Deck).slides.find((s) => s.id === "s1")!.elements.find((e) => e.id === titleEl.id) as TextElement;
    expect(updatedTitle.doc.content.map((b) => b.type)).toEqual(["bullet_list"]);
  });

  it("keeps copied files equal to placed images across randomized Markdown bodies and operations", async () => {
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
      /^att\d+$/.test(where.id) ? { filename: `${where.id}.png`, size: 1000, imageStoragePath: `images/2026/12/01/${where.id}.png` } : null);

    let seed = 0x51a7e5;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)];
    const fragments = [
      "", "   ", "\t", "Intro", "    const a = 1;", "\tconst a = 1;", "    ```",
      "```", "```js", "```\u2028", "```x``` inline", "~~~", "~~~ a | b",
      "- ```", "    - ```", "1. ~~~",
      "- item", "1. item", "- [ ] todo", "> quote", "> [!💡] tip", "▸ toggle",
      "  - nested", "  \\[", "  \\]", "  $$", "  $$x", "  a = 1",
      "    \\[", "    \\]", "    \\(a+b\\)", "\t\\(a+b\\)",
      "> \\[", "> \\]", "> $$", "> $$x",
      "| A | B |", "| --- | --- |", "| 1 | 2 |",
      "$$", "$$x = 1", "y = 2$$", "Note $x$", "\\[", "\\]",
      "![ext](https://example.com/a.png)```", "![ext](https://example.com/a.png) ```js",
      "![ext](https://example.com/a.png)$$", "> ![ext](https://example.com/a.png)$$",
      "\u0000```", "    \u0000", "\u2028", "x\uD800y",
    ];
    const attLines = [
      (id: string) => `![Chart](attachment:${id})`,
      (id: string) => `  ![Chart](attachment:${id})`,
      (id: string) => `    ![Chart](attachment:${id})`,
      (id: string) => `  \t![Chart](attachment:${id})\t  `,
      (id: string) => `\u3000![Chart](attachment:${id})`,
      (id: string) => `![Chart](attachment:${id})\u3000`,
      (id: string) => `\u00A0![Chart](attachment:${id})\u00A0`,
      (id: string) => `![Revenue (Q4)](attachment:${id})`,
      (id: string) => `![a | b](attachment:${id})`,
      (id: string) => `![Cost $5](attachment:${id})`,
      (id: string) => `![Chart](attach\u0000ment:${id})`,
      (id: string) => `> ![Chart](attachment:${id})`,
    ];
    const randomBody = (maxAttachments: number) => {
      const count = 1 + Math.floor(next() * 8);
      const lines: string[] = [];
      let used = 0;
      const seenIds: string[] = [];
      for (let i = 0; i < count; i++) {
        if (next() < 0.3 && used < maxAttachments) {
          // 同じ添付 ID の重複参照も混ぜる。
          const id = seenIds.length && next() < 0.35 ? pick(seenIds) : `att${used++}`;
          if (!seenIds.includes(id)) seenIds.push(id);
          lines.push(pick(attLines)(id));
        } else {
          lines.push(pick(fragments));
        }
      }
      if (!seenIds.length) lines.push(pick(attLines)("att0"));
      return lines.join(next() < 0.15 ? "\r\n" : "\n");
    };

    let sawPlaced = 0;
    let sawZero = 0;
    const opKinds = ["add_slide", "update_slide", "split_slide", "add_and_delete"] as const;
    for (let trial = 0; trial < 280; trial++) {
      const kind = opKinds[trial % opKinds.length];
      const body = randomBody(kind === "split_slide" || kind === "add_and_delete" ? 3 : 5);
      const base = kind === "update_slide" || kind === "split_slide"
        ? pageWithSlides([{ ...createSlide("bullets", { title: "Existing", body: "Start" }), id: "s1" }])
        : deckPage();
      const operations = kind === "add_slide"
        ? [{ ...NULL_OP, op: "add_slide", title: "Rand", body }]
        : kind === "update_slide"
          ? [{ ...NULL_OP, op: "update_slide", slideId: "s1", body }]
          : kind === "split_slide"
            ? [{ ...NULL_OP, op: "split_slide", slideId: "s1", title: "Part 1", body, secondTitle: "Part 2", secondBody: randomBody(2) }]
            : [
              { ...NULL_OP, op: "add_slide", ref: "drop", title: "Temp", body },
              { ...NULL_OP, op: "add_slide", title: "Keep", body: randomBody(2) },
              { ...NULL_OP, op: "delete_slides", slideIds: ["drop"] },
            ];

      mocks.write.mockClear();
      mocks.discard.mockClear();
      const draft = await slidesAdapter.edit!.propose(ctx, base, {
        noteId: "p1", version: 1, title: null, operations,
      });
      const { placedPaths } = assertSlideImageInvariant(draft, `trial ${trial} (${kind}): ${JSON.stringify(body)}`);
      if (placedPaths.length > 0) sawPlaced++; else sawZero++;
      // 削除を伴わない単一操作では余計な破棄も起きない。
      if (kind !== "add_and_delete") {
        expect(mocks.discard, `trial ${trial} (${kind})`).not.toHaveBeenCalled();
        expect(mocks.write, `trial ${trial} (${kind})`).toHaveBeenCalledTimes(draft.copiedFiles?.length ?? 0);
      }
    }
    expect(sawPlaced).toBeGreaterThan(20);
    expect(sawZero).toBeGreaterThan(20);
  });

  // 長さの上限は、画像の参照があっても無くても同じ文字（モデルが渡した本文）で測る。長すぎる本文は画像を写す前に断る。
  it("rejects an over-long body before copying, also when it holds a real image reference", async () => {
    for (const body of [
      `${" ".repeat(60_000)}![Chart](attachment:att1)`,
      `![Chart](attachment:att1)${"\n".repeat(60_000)}`,
      `Intro${"\r\n".repeat(30_000)}![Chart](attachment:att1)`,
    ]) {
      await expect(slidesAdapter.edit!.propose(ctx, deckPage(), {
        noteId: "p1", version: 1, title: null,
        operations: [{ ...NULL_OP, op: "add_slide", title: "Long", body }],
      })).rejects.toThrow(/at most 60000 characters/);
      await expect(slidesAdapter.create!.propose(ctx, {
        title: "Deck", icon: null, parentId: null, theme: { themeId: null, mode: null },
        slides: [{ title: "Long", body, notes: null, layout: null, section: null, imagePrompt: null }],
      })).rejects.toThrow(/at most 60000 characters/);
    }
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.findFirst).not.toHaveBeenCalled();
  });

  // 自分のファイルでも画像でないもの（PDF など）の行は画像の行として数えない（画像にならないのに、下の行を箇条書きから外さない）。
  it("does not read an own-file line that is not an image as an image line", async () => {
    const pdfUrl = noteFileUrl("note-files/mine/00000000-0000-0000-0000-000000000002.pdf", "report.pdf");
    const pngUrl = noteFileUrl("note-files/mine/00000000-0000-0000-0000-000000000001.png", "chart.png");
    expect([...slideBodyImageLines(["- item", `  ![Report](${pdfUrl})`, "  nested child"])]).toEqual([]);
    expect([...slideBodyImageLines(["- item", `  ![Chart](${pngUrl})`, "  nested child"])]).toEqual([1]);
    const bodyDoc = async (line: string) => {
      const draft = await slidesAdapter.edit!.propose(ctx, deckPage(), {
        noteId: "p1", version: 1, title: null,
        operations: [{ ...NULL_OP, op: "add_slide", title: "Files", body: `- item\n  ${line}\n  nested child` }],
      });
      expect(images(draft.proposed.data)).toHaveLength(0);
      const texts = ((draft.proposed.data as Deck).slides.at(-1)?.elements ?? []).filter((el): el is TextElement => el.type === "text" && el.role === "body");
      // ブロックの ID は毎回ちがうので、形だけを比べる。
      return JSON.stringify(texts.map((el) => el.doc), (key, value) => (key === "id" ? undefined : value));
    };
    // 外部の画像の行（落とされる）と同じ形になる：下の行は箇条書きの中に残る。
    expect(await bodyDoc(`![Report](${pdfUrl})`)).toBe(await bodyDoc("![Report](https://example.com/report.pdf)"));
  });
});
