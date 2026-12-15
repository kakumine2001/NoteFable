import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateCanvasPage } from "@/lib/canvas-document";
import { noteFileUrl } from "@/lib/note-file-keys";
import { PageEditError } from "@/lib/page-edit";
import { formulaDataOf } from "@/lib/whiteboard/formula";
import type { StoredWhiteboard } from "@/lib/whiteboard/scene";
import { parseWhiteboardReply } from "@/lib/whiteboard/ai-generate";
import { AdapterError, type AdapterPage } from "./adapter";
import { whiteboardAdapter } from "./whiteboard-adapter";

const mocks = vi.hoisted(() => ({
  pages: vi.fn(), attachment: vi.fn(), store: vi.fn(), read: vi.fn(), discard: vi.fn(), render: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  databaseSchema: "notefable", prisma: { notePage: { findMany: mocks.pages }, attachment: { findFirst: mocks.attachment } },
}));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.read }));
vi.mock("@/lib/stored-files", () => ({ storeFile: mocks.store, discardStoredFiles: mocks.discard }));
vi.mock("./formula-file", () => ({ renderFormulaFile: mocks.render }));

const ctx = { userId: "owner", sessionId: "chat", excludeMessageIds: ["regen"] };
const page: AdapterPage = {
  id: "p", kind: "whiteboard", title: "Board", icon: null, updatedAt: new Date(0),
  version: 1, blocks: [], data: { elements: [] },
};
const create = (elements: object[]) => whiteboardAdapter.create!.propose(ctx, { title: "Board", elements });
const edit = (operations: object[], data = page.data) => whiteboardAdapter.edit!.propose(ctx, { ...page, data }, { operations });
const image = { type: "image", attachmentId: "a" };
const formula = { type: "formula", latex: "x^2" };
const card = { type: "pageCard", pageId: "source" };
function file(index: number) {
  const path = `note-files/owner/aaaaaaaa-aaaa-4aaa-aaaa-${String(index).padStart(12, "0")}.png`;
  return { path, url: noteFileUrl(path, "formula.png"), mimeType: "image/png", width: 180, height: 64 };
}

describe("trusted whiteboard assets", () => {
  beforeEach(async () => {
    vi.resetAllMocks();
    const png = await sharp({ create: { width: 400, height: 200, channels: 3, background: "red" } }).png().toBuffer();
    mocks.pages.mockResolvedValue([{ id: "source", title: "Owned", icon: "upload:private/path", kind: "slides" }]);
    mocks.attachment.mockImplementation(async ({ where }) => where.id === "a"
      ? { filename: "class notes.png", imageStoragePath: "test/source.png", size: png.length } : null);
    mocks.read.mockResolvedValue(png);
    mocks.render.mockImplementation(async () => file(mocks.render.mock.calls.length));
  });

  it("creates images, editable formulas and verified page cards with no raw model metadata", async () => {
    const draft = await create([
      { ...card, ref: "c", text: "untrusted", link: "https://example.org" },
      { ...image, ref: "i", x: 30, y: 40, width: 200 },
      { ...image, x: 40, y: 200, height: 240, locked: true, angle: 20 },
      { ...formula, ref: "f" }, { ...formula, width: 90 },
      { type: "arrow", fromRef: "i", toRef: "f" },
    ]);
    expect(mocks.pages).toHaveBeenCalledWith({
      where: { id: { in: ["source"] }, userId: "owner", deletedAt: null },
      select: { id: true, title: true, icon: true, kind: true },
    });
    expect(mocks.attachment).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "a", imageStoragePath: { not: null }, message: { active: true, id: { notIn: ["regen"] }, session: { id: "chat", userId: "owner" } } },
    }));
    expect(mocks.store).toHaveBeenCalledExactlyOnceWith("owner", expect.objectContaining({ kind: "NOTE_FILE" }), { held: true });
    expect(mocks.render).toHaveBeenCalledExactlyOnceWith(ctx, "x^2");
    const board = draft.proposed.data as StoredWhiteboard;
    const [pageCard, label, first, second, math, repeat, arrow] = board.elements;
    expect(pageCard).toMatchObject({ link: "/app?view=pages&page=source", customData: { notefablePage: { id: "source", kind: "slides" } } });
    expect(label.originalText).toContain("Owned");
    expect(JSON.stringify(board)).not.toMatch(/private\/path|untrusted|example\.org|test\/source/);
    expect(first).toMatchObject({ type: "image", status: "saved", x: 30, y: 40, width: 200, height: 100 });
    expect(second).toMatchObject({ fileId: first.fileId, width: 480, height: 240, locked: true });
    expect(second.angle).toBeCloseTo(20 * Math.PI / 180, 4);
    expect(math).toMatchObject({ type: "image", status: "saved", width: 180, height: 64 });
    expect(repeat).toMatchObject({ fileId: math.fileId, width: 90, height: 32 });
    expect(formulaDataOf(math.customData)).toEqual({ v: 1, latex: "x^2" });
    expect(arrow).toMatchObject({ startBinding: { elementId: first.id }, endBinding: { elementId: math.id } });
    expect(Object.keys(board.files!)).toHaveLength(2);
    expect(new Set(draft.copiedFiles)).toEqual(new Set(validateCanvasPage("whiteboard", draft.proposed).filePaths));
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("resolves page links for new and existing shapes without accepting raw internal URLs", async () => {
    const made = await create([{ type: "circle", pageId: "source" }]);
    const circle = (made.proposed.data as StoredWhiteboard).elements[0];
    expect(circle.link).toBe("/app?view=pages&page=source");
    const edited = await edit([{ op: "update_element", elementId: circle.id, pageId: "source" }], { elements: [{ ...circle, link: null }] });
    expect((edited.proposed.data as StoredWhiteboard).elements[0].link).toBe(circle.link);
    await expect(create([{ type: "square", pageId: "source", link: "https://example.org" }])).rejects.toThrow(AdapterError);
    mocks.pages.mockResolvedValue([]);
    await expect(edit([{ op: "update_element", elementId: circle.id, pageId: "deleted" }], { elements: [circle] })).rejects.toThrow(AdapterError);
  });

  it("places assets by ref and updates a formula in place, retaining only referenced files", async () => {
    const out = await edit([
      { op: "add_frame", text: "Group", ref: "f" },
      { op: "draw", elementType: "image", attachmentId: "a", ref: "photo", frameId: "f" },
      { op: "draw", elementType: "pageCard", pageId: "source", ref: "card", nearId: "photo" },
      { op: "draw", elementType: "formula", latex: "a^2", ref: "eq", nearId: "card" },
      { op: "connect", fromId: "eq", toId: "card" },
      { op: "update_formula", elementId: "eq", latex: "a^3", width: 360 },
      { op: "delete_elements", elementIds: ["photo"] },
    ]);
    const refs = out.summary!.created as Record<string, string>;
    const board = out.proposed.data as StoredWhiteboard;
    const eq = board.elements.find((el) => el.id === refs.eq)!;
    expect(eq).toMatchObject({ type: "image", width: 360, height: 128, frameId: refs.f, customData: { notefableFormula: { v: 1, latex: "a^3" } } });
    expect(board.elements.find((el) => el.type === "arrow")!.startBinding).toMatchObject({ elementId: refs.eq });
    expect(board.elements.find((el) => el.id === refs.card)?.frameId).toBe(refs.f);
    expect(Object.values(board.files!)).toMatchObject([{ id: eq.fileId, dataURL: file(2).url }]);
    expect(out.copiedFiles).toEqual([file(2).path]);
    expect(mocks.discard).toHaveBeenCalledExactlyOnceWith([mocks.store.mock.calls[0][1].path, file(1).path]);
    const follow = await edit([{ op: "update_formula", elementId: eq.id, latex: "y" }], board);
    expect(follow.copiedFiles).toEqual([file(3).path]);
    expect((follow.proposed.data as StoredWhiteboard).elements.find((el) => el.id === eq.id)).toMatchObject({ x: eq.x, y: eq.y, customData: { notefableFormula: { latex: "y" } } });
    expect(mocks.discard).toHaveBeenCalledTimes(1);
  });

  it("replaces the entire card identity on retarget, clears inherited labels on external links, and respects label locks", async () => {
    const initial = (await create([card])).proposed.data as StoredWhiteboard;
    const elementId = initial.elements[0].id;
    const retarget = (attrs: object) => edit([{ op: "update_element", elementId, ...attrs }], initial);
    const external = (await retarget({ link: "https://example.org/guide" })).proposed.data as StoredWhiteboard;
    expect(external.elements[0].link).toBe("https://example.org/guide");
    expect(external.elements[1].originalText).toBe("example.org");
    expect(JSON.stringify(external)).not.toMatch(/Owned|notefablePage/);
    const removed = (await retarget({ link: "" })).proposed.data as StoredWhiteboard;
    expect(removed.elements).toHaveLength(1);
    expect(JSON.stringify(removed)).not.toMatch(/Owned|notefablePage/);
    mocks.pages.mockResolvedValue([{ id: "new", title: "Target", icon: "📕", kind: "note" }]);
    const updated = (await retarget({ pageId: "new" })).proposed.data as StoredWhiteboard;
    expect(updated.elements[0].customData).toEqual({ notefablePage: { id: "new", kind: "note" } });
    expect(updated.elements[1].originalText).toBe("📕 Target");
    initial.elements[1].locked = true;
    await expect(retarget({ link: "https://example.org" })).rejects.toThrow(/locked/);
  });

  it("verifies access before copying and rejects file path injection and over-limit proposals", async () => {
    mocks.pages.mockResolvedValue([]);
    await expect(create([image, card])).rejects.toThrow(AdapterError);
    await expect(create([image, { ...image, attachmentId: "foreign" }])).rejects.toThrow(AdapterError);
    for (const spec of [
      { ...image, attachmentId: "a)\n![](attachment:b" }, { ...image, path: "test.png" }, { ...image, fileId: "a" },
      { ...image, dataURL: "data:image/png,abc" }, { ...image, attachmentId: file(1).url },
      { ...image, url: file(1).url }, { ...image, customData: { notefableFormula: "abc" } }, { ...formula, latex: "\u0000" },
      { ...card, pageId: "../raw/path" }, { type: "rectangle", attachmentId: "a" },
    ]) await expect(create([spec])).rejects.toThrow(AdapterError);
    await expect(create([image, ...Array.from({ length: 5 }, (_, i) => ({ ...formula, latex: String(i) }))])).rejects.toThrow(/at most 5/);
    expect(mocks.render).not.toHaveBeenCalled();
    expect(mocks.store).not.toHaveBeenCalled();
    expect(mocks.discard).not.toHaveBeenCalled();
  });

  it("releases held files when the image, formula, operation or final page fails", async () => {
    mocks.read.mockResolvedValueOnce(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0])).mockResolvedValueOnce(Buffer.from("bad"));
    await expect(create([image])).rejects.toThrow(/decoded/);
    expect(mocks.discard).toHaveBeenLastCalledWith([mocks.store.mock.calls[0][1].path]);
    mocks.render.mockRejectedValueOnce(new PageEditError("Invalid equation"));
    await expect(create([image, formula])).rejects.toThrow(AdapterError);
    expect(mocks.discard).toHaveBeenLastCalledWith([mocks.store.mock.calls[1][1].path]);
    await expect(create([image, formula, { type: "ellipse", width: -1 }])).rejects.toThrow(AdapterError);
    expect(mocks.discard).toHaveBeenLastCalledWith([mocks.store.mock.calls[2][1].path, file(2).path]);
    await expect(edit([{ op: "update_formula", elementId: "locked", latex: "x" }], {
      elements: [{ id: "locked", type: "image", locked: true, customData: { notefableFormula: { v: 1, latex: "y" } } }],
    })).rejects.toThrow(/locked/);
    expect(mocks.discard).toHaveBeenLastCalledWith([file(3).path]);
    await expect(edit([{ op: "update_formula", elementId: "photo", latex: "x" }], { elements: [{ id: "photo", type: "image" }] })).rejects.toThrow(/existing formula/);
    expect(mocks.discard).toHaveBeenLastCalledWith([file(4).path]);
    await expect(whiteboardAdapter.create!.propose(ctx, { title: "x".repeat(201), elements: [formula] })).rejects.toThrow(AdapterError);
    expect(mocks.discard).toHaveBeenLastCalledWith([file(5).path]);
  });

  it("keeps one-shot generation restricted to supplied pages and no binary assets", async () => {
    for (const spec of [image, formula, card]) await expect(parseWhiteboardReply(JSON.stringify({ elements: [spec] }))).rejects.toThrow();
    expect(mocks.pages).not.toHaveBeenCalled();
    expect(mocks.attachment).not.toHaveBeenCalled();
    expect(mocks.render).not.toHaveBeenCalled();
  });
});
