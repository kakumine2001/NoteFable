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

  it("keeps copied files equal to placed images across randomized Markdown bodies", async () => {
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
      "- ```", "    - ```", "1. ~~~", "- item", "  - nested",
      "| A | B |", "| --- | --- |", "| 1 | 2 |",
      "$$", "$$x = 1", "y = 2$$", "Note $x$", "    \\(a+b\\)", "\\[", "\\]", "> $$", "> quote",
      "![ext](https://example.com/a.png)```", "![ext](https://example.com/a.png) ```js",
      "![ext](https://example.com/a.png)$$", "> ![ext](https://example.com/a.png)$$",
      "\u0000```", "    \u0000", "\u2028",
    ];
    const attLines = [
      (id: string) => `![Chart](attachment:${id})`,
      (id: string) => `    ![Chart](attachment:${id})`,
      (id: string) => `  \t![Chart](attachment:${id})\t  `,
      (id: string) => `![Revenue (Q4)](attachment:${id})`,
      (id: string) => `![a | b](attachment:${id})`,
      (id: string) => `![Cost $5](attachment:${id})`,
      (id: string) => `![Chart](attach\u0000ment:${id})`,
      (id: string) => `> ![Chart](attachment:${id})`,
    ];

    let sawPlaced = 0;
    let sawZero = 0;
    for (let trial = 0; trial < 250; trial++) {
      const count = 1 + Math.floor(next() * 8);
      const lines: string[] = [];
      let attSeq = 0;
      for (let i = 0; i < count; i++) {
        if (next() < 0.28 && attSeq < 5) lines.push(pick(attLines)(`att${attSeq++}`));
        else lines.push(pick(fragments));
      }
      if (attSeq === 0) lines.push(pick(attLines)("att0"));
      const body = lines.join(next() < 0.15 ? "\r\n" : "\n");

      mocks.write.mockClear();
      const draft = await slidesAdapter.edit!.propose(ctx, deckPage(), {
        noteId: "p1", version: 1, title: null,
        operations: [{ ...NULL_OP, op: "add_slide", title: "Rand", body }],
      });
      const placed = images(draft.proposed.data);
      const copied = draft.copiedFiles?.length ?? 0;
      if (placed.length > 0) sawPlaced++; else sawZero++;
      expect(copied, `trial ${trial}: ${JSON.stringify(body)}`).toBe(placed.length);
      expect(mocks.write, `trial ${trial}`).toHaveBeenCalledTimes(copied);
      const saved = JSON.stringify(draft.proposed.data);
      expect(saved, `trial ${trial}`).not.toContain("NFSLIDEIMAGE");
      const nonImage = JSON.stringify(((draft.proposed.data as Deck).slides ?? []).flatMap((slide) => slide.elements).filter((el) => el.type !== "image"));
      expect(nonImage, `trial ${trial}: ${JSON.stringify(body)}`).not.toContain("/api/pages/files");
    }
    expect(sawPlaced).toBeGreaterThan(20);
    expect(sawZero).toBeGreaterThan(20);
  });
});
