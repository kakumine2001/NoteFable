import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  findMany: vi.fn(), findFirst: vi.fn(), pageFindFirst: vi.fn(), createProposal: vi.fn(), read: vi.fn(), write: vi.fn(), discard: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable",
  prisma: {
    $queryRaw: async () => [await mocks.pageFindFirst()],
    attachment: { findMany: mocks.findMany, findFirst: mocks.findFirst },
    notePage: { findFirst: mocks.pageFindFirst },
    noteProposal: { create: mocks.createProposal, findFirst: async () => null },
  },
}));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.read }));
vi.mock("@/lib/stored-files", () => ({
  storeFile: async (_owner: unknown, file: { path: string; buffer: Buffer; mimeType: string }) => { await mocks.write(file.path, file.buffer, file.mimeType); return file.path; },
  discardStoredFiles: mocks.discard,
}));
import { noteFileUrl, parseNoteFileUrl } from "./note-file-keys";
import { runPageTool } from "./page-ai/tools";

const ctx = { userId: "mine", sessionId: "s1", excludeMessageIds: [] };

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);
type Proposed = { proposed: { blocks: { type: string; props: Record<string, unknown> }[] } };

// 画面へ流すイベントには本文を入れず、保存した提案（payload）にだけ完全なブロックが入る。
function proposedBlocks() {
  const calls = mocks.createProposal.mock.calls;
  return (calls[calls.length - 1][0] as { data: { payload: Proposed } }).data.payload.proposed.blocks;
}

describe("chat attachments in the note tools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createProposal.mockImplementation(async ({ data }: { data: { kind: string; payload: unknown } }) => ({ id: "prop1", kind: data.kind, status: "PENDING", payload: data.payload, appliedPageId: null }));
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => where.id === "att1" ? { filename: "diagram (v2).png", size: 1000, imageStoragePath: "images/2026/10/14/a.png" } : null);
    mocks.read.mockResolvedValue(png);
    mocks.write.mockResolvedValue(undefined);
  });

  it("leaves out the turns a regeneration is replacing", async () => {
    mocks.findMany.mockResolvedValue([]);
    const { listChatAttachments, createAttachmentResolver } = await import("./note-attachments");
    await listChatAttachments("mine", "s1", ["m9"]);
    expect(mocks.findMany.mock.calls.at(-1)?.[0].orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(mocks.findMany.mock.calls.at(-1)?.[0].where).toEqual({ message: { active: true, id: { notIn: ["m9"] }, session: { id: "s1", userId: "mine" } } });
    mocks.findFirst.mockResolvedValue(null);
    await expect(createAttachmentResolver("mine", "s1", ["m9"])(["![x](attachment:att1)"])).rejects.toThrow();
    expect(mocks.findFirst.mock.calls.at(-1)?.[0].where).toMatchObject({ id: "att1", message: { active: true, id: { notIn: ["m9"] } } });
  });

  it("lists only this chat's attachments and says which can go into a note", async () => {
    mocks.findMany.mockResolvedValue([
      { id: "att1", filename: "a.png", mimeType: "image/png", size: 1000, imageStoragePath: "images/x.png" },
      { id: "att2", filename: "n.pdf", mimeType: "application/pdf", size: 5000, imageStoragePath: null },
      { id: "att3", filename: "big.png", mimeType: "image/png", size: 9 * 1024 * 1024, imageStoragePath: "images/y.png" },
    ]);
    const result = await runPageTool("list_chat_attachments", {}, ctx);
    expect(mocks.findMany.mock.calls[0][0].where).toEqual({ message: { active: true, session: { id: "s1", userId: "mine" } } });
    const { attachments } = JSON.parse(result.content);
    expect(attachments.map((a: { id: string; canInsertIntoNote: boolean }) => [a.id, a.canInsertIntoNote])).toEqual([["att1", true], ["att2", false], ["att3", false]]);
    expect(attachments[1].note).toContain("cannot be placed");

    mocks.findMany.mockResolvedValue([]);
    expect(JSON.parse((await runPageTool("list_chat_attachments", {}, ctx)).content).note).toContain("not attached");
  });

  it("copies an attached image into the user's note files when a new note proposal uses it", async () => {
    const result = await runPageTool("propose_note_create", { title: "Diagram", markdown: "Look:\n![Cell diagram](attachment:att1)", icon: null }, ctx);
    expect(result.isError).toBeUndefined();
    // 同じ会話・同じ所有者の添付だけを探す。
    expect(mocks.findFirst.mock.calls[0][0].where).toMatchObject({ id: "att1", message: { active: true, session: { id: "s1", userId: "mine" } } });
    const [path, buffer, mime] = mocks.write.mock.calls[0];
    expect(path).toMatch(/^note-files\/mine\/[0-9a-f-]{36}\.png$/);
    expect(buffer).toBe(png);
    expect(mime).toBe("image/png");
    const [, image] = proposedBlocks();
    expect(image).toMatchObject({ type: "image", props: { caption: "Cell diagram", name: "diagram (v2).png", showPreview: true } });
    expect(parseNoteFileUrl(image.props.url)).toMatchObject({ ownerId: "mine", extension: "png" });
    expect((result.events as { content: string }[])[0].content).toContain("[Image: diagram (v2).png — Cell diagram]");
  });

  it("leaves the image for reference-aware cleanup when a write cannot be confirmed", async () => {
    mocks.createProposal.mockRejectedValueOnce(new Error("database unavailable"));
    await expect(runPageTool("propose_note_create", { title: "Diagram", markdown: "![Cell diagram](attachment:att1)", icon: null }, ctx)).rejects.toThrow("database unavailable");
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("deletes the copied images again when the proposal write rolled back", async () => {
    mocks.createProposal.mockRejectedValueOnce(Object.assign(new Error("rolled back"), { code: "P2034" }));
    await expect(runPageTool("propose_note_create", { title: "Diagram", markdown: "![Cell diagram](attachment:att1)", icon: null }, ctx)).rejects.toThrow("rolled back");
    const [path] = mocks.write.mock.calls[0];
    expect(mocks.discard).toHaveBeenCalledWith([path]);
    // 保存できた提案のコピーは消さない。
    mocks.discard.mockClear();
    expect((await runPageTool("propose_note_create", { title: "Diagram", markdown: "![Cell diagram](attachment:att1)", icon: null }, ctx)).isError).toBeUndefined();
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("fits an emoji filename into a saved image URL without losing its extension", async () => {
    mocks.findFirst.mockResolvedValueOnce({ filename: "a".repeat(119) + "😀.png", size: 1000, imageStoragePath: "images/a.png" });
    await runPageTool("propose_note_create", { title: "Diagram", markdown: "![Cell](attachment:att1)", icon: null }, ctx);
    const [image] = proposedBlocks();
    expect(image.props.name).toBe("a".repeat(116) + ".png");
    expect(parseNoteFileUrl(image.props.url)).toMatchObject({ ownerId: "mine", extension: "png" });
  });

  it("can replace an uploaded image in an existing note with an attached one", async () => {
    const old = { id: "img", type: "image", props: { url: noteFileUrl("note-files/mine/00000000-0000-0000-0000-000000000000.png", "old.png"), name: "old.png" }, children: [] };
    mocks.pageFindFirst.mockResolvedValue({ id: "p1", title: "T", version: 2, blocks: [{ id: "a", type: "paragraph", props: {}, content: [{ type: "text", text: "hi", styles: {} }], children: [] }, old] });
    const result = await runPageTool("propose_note_edit", { noteId: "p1", version: 2, title: null, edits: [{ op: "replace", block: 2, markdown: "![New](attachment:att1)" }] }, ctx);
    expect(result.isError).toBeUndefined();
    const [, image] = proposedBlocks();
    expect(image.props.name).toBe("diagram (v2).png");
    expect(JSON.stringify((result.events as unknown[])[0])).toContain("dropsMedia");
  });

  it("rejects attachments that are not this user's images, and unreadable or oversized ones", async () => {
    const create = (markdown: string) => runPageTool("propose_note_create", { title: "t", markdown, icon: null }, ctx);
    expect(await create("![x](attachment:other)")).toMatchObject({ isError: true, content: expect.stringContaining("not an image the user sent") });
    mocks.read.mockRejectedValueOnce(new Error("gone"));
    expect(await create("![x](attachment:att1)")).toMatchObject({ isError: true, content: expect.stringContaining("could not be read") });
    mocks.read.mockResolvedValueOnce(Buffer.from("not an image at all"));
    expect(await create("![x](attachment:att1)")).toMatchObject({ isError: true, content: expect.stringContaining("not a PNG") });
    mocks.read.mockResolvedValueOnce(Buffer.concat([png, Buffer.alloc(4 * 1024 * 1024)]));
    expect(await create("![x](attachment:att1)")).toMatchObject({ isError: true, content: expect.stringContaining("larger than") });
    expect(mocks.write).not.toHaveBeenCalled();
    expect(mocks.createProposal).not.toHaveBeenCalled();
  });

  it("treats an attachment reference that is not alone on its line as plain text", async () => {
    const result = await runPageTool("propose_note_create", { title: "t", markdown: "see ![x](attachment:att1) here", icon: null }, ctx);
    expect(result.isError).toBeUndefined();
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(proposedBlocks().every((b) => b.type === "paragraph")).toBe(true);
  });

  it("copies one attachment once and limits how many images one proposal may add", async () => {
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => ({ filename: `${where.id}.png`, imageStoragePath: `images/${where.id}.png` }));
    await runPageTool("propose_note_create", { title: "t", markdown: "![a](attachment:x1)\n![b](attachment:x1)", icon: null }, ctx);
    expect(proposedBlocks()).toHaveLength(2);
    expect(mocks.write).toHaveBeenCalledTimes(1);

    mocks.write.mockClear();
    const many = Array.from({ length: 6 }, (_, i) => `![](attachment:y${i})`).join("\n");
    expect(await runPageTool("propose_note_create", { title: "t", markdown: many, icon: null }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining("At most 5") });
  });

  it("checks every edit together: the cap holds across edits and nothing is written when one reference fails", async () => {
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => where.id === "bad" ? null : { filename: `${where.id}.png`, size: 100, imageStoragePath: `images/${where.id}.png` });
    mocks.pageFindFirst.mockResolvedValue({ id: "p1", title: "T", version: 1, blocks: [{ id: "a", type: "paragraph", props: {}, content: [{ type: "text", text: "hi", styles: {} }], children: [] }] });
    const edit = (edits: { op: string; block: number; markdown: string | null }[]) => runPageTool("propose_note_edit", { noteId: "p1", version: 1, title: null, edits }, ctx);
    const six = Array.from({ length: 6 }, (_, i) => ({ op: "insert_after", block: 1, markdown: `![](attachment:z${i})` }));
    expect(await edit(six)).toMatchObject({ isError: true, content: expect.stringContaining("At most 5") });
    // 3 枚目の参照が不正なら、1・2 枚目も書かない。
    const broken = ["a1", "a2", "bad"].map((id) => ({ op: "insert_after", block: 1, markdown: `![](attachment:${id})` }));
    expect(await edit(broken)).toMatchObject({ isError: true, content: expect.stringContaining("not an image the user sent") });
    expect(mocks.write).not.toHaveBeenCalled();

    // 同じ添付を複数の edit が使っても 1 回だけコピーする。
    const same = [1, 2].map(() => ({ op: "insert_after", block: 1, markdown: "![](attachment:dup)" }));
    expect((await edit(same)).isError).toBeUndefined();
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });

  it("leaves code fences alone, understands CRLF, and rejects an oversized image before reading it", async () => {
    mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => ({ filename: "p.png", size: where.id === "huge" ? 9 * 1024 * 1024 : 100, imageStoragePath: "images/p.png" }));
    const fenced = "```\n![x](attachment:att1)\n```";
    const kept = await runPageTool("propose_note_create", { title: "t", markdown: fenced, icon: null }, ctx);
    expect(kept.isError).toBeUndefined();
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(proposedBlocks().map((b) => b.type)).toEqual(["codeBlock"]);

    const crlf = await runPageTool("propose_note_create", { title: "t", markdown: "a\r\n![x](attachment:att1)\r\nb", icon: null }, ctx);
    expect(crlf.isError).toBeUndefined();
    expect(proposedBlocks().map((b) => b.type)).toEqual(["paragraph", "image", "paragraph"]);

    mocks.read.mockClear();
    expect(await runPageTool("propose_note_create", { title: "t", markdown: "![x](attachment:huge)", icon: null }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining("larger than") });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("finds image lines outside code fences the same way the note is read", async () => {
    const create = async (markdown: string) => {
      const result = await runPageTool("propose_note_create", { title: "t", markdown, icon: null }, ctx);
      expect(result.isError).toBeUndefined();
      return proposedBlocks().map((b) => b.type);
    };
    // ```x``` は同じ行で閉じるインラインのコード（ノートでもコードの囲みにならない）。後ろの画像を落とさない。
    expect(await create("```x``` is inline code.\n![x](attachment:att1)")).toEqual(["paragraph", "image"]);
    expect(mocks.write).toHaveBeenCalledTimes(1);
    // 言語名の後ろに説明がある ``` もノートでは囲みにならない（段落のまま）ので、後ろの画像も画像にする。
    expect(await create("```js title\n![x](attachment:att1)")).toEqual(["paragraph", "image"]);
    expect(mocks.write).toHaveBeenCalledTimes(2);
    // ノートが囲みとして読む ``` の中は写さない（閉じていなくても）。
    mocks.findFirst.mockClear();
    expect(await create("```js\n![x](attachment:att1)\n```\n```\n![y](attachment:att1)")).toEqual(["codeBlock", "codeBlock"]);
    expect(mocks.findFirst).not.toHaveBeenCalled();
    expect(mocks.write).toHaveBeenCalledTimes(2);
  });

  it("shortens a very long file name so the result is still an image block", async () => {
    mocks.findFirst.mockResolvedValue({ filename: `${"資料".repeat(28)}.png`, size: 100, imageStoragePath: "images/p.png" });
    const result = await runPageTool("propose_note_create", { title: "t", markdown: "![x](attachment:att1)", icon: null }, ctx);
    expect(result.isError).toBeUndefined();
    const [image] = proposedBlocks();
    expect(image.type).toBe("image");
    expect(String(image.props.name).endsWith(".png")).toBe(true);
    expect(String(image.props.url).length).toBeLessThanOrEqual(600);
  });

  it("refuses a model-written URL that points into another user's files", async () => {
    const foreign = noteFileUrl("note-files/someoneelse/00000000-0000-0000-0000-000000000000.png", "x.png");
    const result = await runPageTool("propose_note_create", { title: "t", markdown: `![x](${foreign})`, icon: null }, ctx);
    expect(result).toMatchObject({ isError: true, content: expect.stringContaining("not yours") });
    expect(mocks.createProposal).not.toHaveBeenCalled();
  });

  it("places chat images wrapped in NBSP, full-width space or other non-linebreak whitespace and preserves the surrounding whitespace", async () => {
    const { createAttachmentResolver } = await import("./note-attachments");
    const spaces = ["\u00A0", "\u3000", "\uFEFF", "\u2028"];
    for (const sp of spaces) {
      const variants = [
        `${sp}![Chart](attachment:att1)\nAfter`,
        `![Chart](attachment:att1)${sp}\nAfter`,
        `Intro\n${sp}![Chart](attachment:att1)\nAfter`,
        `Intro\n![Chart](attachment:att1)${sp}\nAfter`,
        `Intro\n${sp}![Chart](attachment:att1)${sp}\nAfter`,
        `Intro\n${sp}![Chart](attachment:att1)`,
        `Intro\n![Chart](attachment:att1)${sp}`,
      ];
      for (const markdown of variants) {
        mocks.write.mockClear();
        const result = await runPageTool("propose_note_create", { title: "t", markdown, icon: null }, ctx);
        expect(result.isError, JSON.stringify(markdown)).toBeUndefined();
        expect(mocks.write, JSON.stringify(markdown)).toHaveBeenCalledTimes(1);
        const blocks = proposedBlocks();
        const imgs = blocks.filter((b) => b.type === "image");
        expect(imgs, JSON.stringify(markdown)).toHaveLength(1);
        expect(imgs[0].props.caption, JSON.stringify(markdown)).toBe("Chart");
      }
    }

    // 書き換え後の行は元の前後の空白を保つ。
    mocks.write.mockClear();
    const resolver = createAttachmentResolver("mine", "s1");
    const [rewritten] = await resolver(["Intro\n\u3000![Chart](attachment:att1)\u00A0\nAfter"]);
    expect(rewritten).toMatch(/^Intro\n\u3000!\[Chart\]\(\/api\/pages\/files\?[^\s)]*\)\u00A0\nAfter$/);
  });
});
