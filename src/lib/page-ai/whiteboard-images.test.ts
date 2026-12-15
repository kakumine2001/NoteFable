import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { MAX_NOTE_FILE_BYTES, noteFileUrl } from "@/lib/note-file-keys";
import { createPageImageBudget, type AdapterPage } from "./adapter";
import { readWhiteboardImages } from "./whiteboard-images";

const read = vi.hoisted(() => vi.fn());
vi.mock("@/lib/storage", () => ({ readStoredImage: read }));

const path = (n: number, owner = "mine", extension = "png") =>
  `note-files/${owner}/11111111-1111-1111-1111-${String(n).padStart(12, "0")}.${extension}`;
const file = (n: number) => ({ dataURL: noteFileUrl(path(n), "private.png") });
const picture = (n: number, extra = {}) => ({ id: `pic${n}`, type: "image", fileId: `f${n}`, ...extra });
const board = (elements: object[], files: object, focusIds?: string[]): AdapterPage => ({
  id: "board", title: "Test", kind: "whiteboard", version: 1, icon: null, updatedAt: new Date(), blocks: [],
  data: { elements, files }, focusIds,
});
const context = (bytes?: number) => ({ userId: "mine", budget: createPageImageBudget(bytes) });
const sample = () => sharp({ create: { width: 32, height: 16, channels: 3, background: "red" } }).png().toBuffer();

describe("whiteboard image reads", () => {
  beforeEach(async () => { read.mockReset().mockResolvedValue(await sample()); });

  it("reads locked PDF pages in selected frames and specific images only, in request order", async () => {
    const elements = [
      { id: "pdf", type: "frame", width: 80, height: 120 }, picture(1),
      picture(2, { frameId: "pdf", locked: true, width: 80, height: 120 }), picture(3),
    ];
    const page = board(elements, { f1: file(1), f2: { url: file(2).dataURL }, f3: file(3) }, ["pic3", "pdf"]);
    const media = await readWhiteboardImages(page, context());
    expect(media?.text).toContain('["pic3", "pic2"]');
    expect(media?.images).toHaveLength(2);
    expect(read.mock.calls).toEqual([[path(3), MAX_NOTE_FILE_BYTES, undefined], [path(2), MAX_NOTE_FILE_BYTES, undefined]]);
    read.mockClear();
    await readWhiteboardImages({ ...page, focusIds: ["non-image"] }, context());
    expect(read).not.toHaveBeenCalled();
  });

  it("ignores deleted, invisible, orphaned, formula, foreign, non-image and external files", async () => {
    const media = await readWhiteboardImages(board([
      picture(1, { isDeleted: true }), picture(2, { opacity: 0 }),
      picture(3, { customData: { notefableFormula: { v: 1, latex: "x" } } }),
      picture(4), picture(5), picture(6), picture(7, { crop: {} }), picture(8, { fileId: "__proto__" }),
      picture(9, { id: 'safe"\n\u2028id' }),
    ], {
      f1: file(1), f2: file(2), f3: file(3), f4: { dataURL: noteFileUrl(path(4, "other"), "secret") },
      f5: { dataURL: noteFileUrl(path(5, "mine", "pdf"), "fake.png"), mimeType: "image/png" },
      f6: { dataURL: "https://example.com/private" }, f7: file(7), f9: { ...file(9), url: file(10).dataURL }, orphan: file(11),
    }), context());
    expect(read).toHaveBeenCalledExactlyOnceWith(path(9), MAX_NOTE_FILE_BYTES, undefined);
    expect(media?.images).toHaveLength(1);
    expect(media?.text).toContain('safe\\"\\n\\u2028id');
    expect(media?.text).not.toMatch(/private|note-files|https:|secret|\u2028/);
  });

  it("sends only the displayed crop, removes metadata and distinguishes two crops of one file", async () => {
    const image = await sharp({ create: { width: 64, height: 16, channels: 3, background: "red" } })
      .composite([{ input: { create: { width: 32, height: 16, channels: 3, background: "blue" } }, left: 32, top: 0 }])
      .withMetadata().png().toBuffer();
    read.mockResolvedValue(image);
    const crop = (x: number) => ({ x, y: 0, width: 32, height: 16, naturalWidth: 64, naturalHeight: 16 });
    const page = board([picture(1, { crop: crop(32) }), picture(2, { crop: crop(0) }), picture(3, { crop: crop(0) })],
      { f1: file(1), f2: file(1), f3: file(1) });
    const media = await readWhiteboardImages(page, context());
    expect(media?.images).toHaveLength(2);
    expect(media?.text).toContain('"pic3" (same as "pic2")');
    for (const [index, channel] of [[0, 2], [1, 0]]) {
      const output = sharp(Buffer.from(media!.images[index].base64, "base64"));
      expect(await output.metadata()).toMatchObject({ width: 32, height: 16, format: "jpeg" });
      expect((await output.metadata()).exif).toBeUndefined();
      expect((await output.stats()).channels[channel].min).toBeGreaterThan(240);
    }
  });

  it("accepts rounding noise at the crop origin but rejects genuinely negative coordinates", async () => {
    const crop = { x: -1.42e-14, y: -1e-13, width: 16, height: 8 };
    const page = board([picture(1, { crop }), picture(2, { crop: { ...crop, x: -0.01 } })], { f1: file(1), f2: file(2) });
    const result = await readWhiteboardImages(page, context());
    expect(result?.images).toHaveLength(1);
    expect(await sharp(Buffer.from(result!.images[0].base64, "base64")).metadata()).toMatchObject({ width: 16, height: 8 });
    expect(result?.text).toContain('Could not load images for ["pic2"]');
    expect(read).toHaveBeenCalledExactlyOnceWith(path(1), MAX_NOTE_FILE_BYTES, undefined);
  });

  it("charges equivalent crop pixels once and leaves room for another distinct image", async () => {
    const cropped = (id: number, width: number) => picture(id, { crop: { x: 0, y: 0, width, height: 16 } });
    const page = board([cropped(1, 16), cropped(2, 16.00000001), picture(3)], { f1: file(1), f2: file(1), f3: file(3) });
    const ctx = { userId: "mine", budget: createPageImageBudget(Infinity, 2) };
    const media = await readWhiteboardImages(page, ctx);
    expect(media?.images).toHaveLength(2);
    expect(media?.text).toContain('"pic2" (same as "pic1")');
    expect(read.mock.calls.map(call => call[0])).toEqual([path(1), path(3)]);
    expect(ctx.budget.sent.size).toBe(2);
  });

  it.each([true, false])("does not confuse invalid and valid raw crops with identical rounded pixels (bad first: %s)", async badFirst => {
    const pair = [picture(1, { crop: { x: 0, y: 0, width: 32.2, height: 16 } }),
      picture(2, { crop: { x: 0, y: 0, width: 32, height: 16 } })];
    const page = board(badFirst ? pair : pair.reverse(), { f1: file(1), f2: file(1) });
    const ctx = context();
    const result = await readWhiteboardImages(page, ctx);
    expect(result?.images).toHaveLength(1);
    expect(result?.text).toContain('Could not load images for ["pic1"]');
    expect(ctx.budget.sent.size).toBe(1);
    const again = await readWhiteboardImages(page, ctx);
    expect(again?.images).toHaveLength(0);
    expect(again?.text).toContain('Could not load images for ["pic1"]');
  });

  it("rejects an oversized crop without stretching pixels across a frame or charging the image budget", async () => {
    const page = board([
      { id: "frame", type: "frame", x: 40, y: 0, width: 24, height: 16 },
      picture(1, { frameId: "frame", x: 0, y: 0, width: 64, height: 16, crop: { x: 0, y: 0, width: 64, height: 16 } }),
    ], { f1: file(1) });
    const ctx = context();
    const result = await readWhiteboardImages(page, ctx);
    expect(result?.text).toContain('Could not load images for ["pic1"]');
    expect(result?.images).toHaveLength(0);
    expect(ctx.budget.sent.size).toBe(0);
  });

  it("clips frame children, including flipped and rotated copies, to what is visible", async () => {
    read.mockResolvedValue(await sharp({ create: { width: 64, height: 32, channels: 3, background: "red" } })
      .composite([{ input: { create: { width: 32, height: 32, channels: 3, background: "blue" } }, left: 32, top: 0 }])
      .png().toBuffer());
    const placement = { frameId: "frame", width: 64, height: 32 };
    const page = board([
      { id: "frame", type: "frame", x: 0, y: 0, width: 32, height: 32 },
      picture(1, placement), picture(2, { ...placement, scale: [-1, 1] }),
      picture(3, { ...placement, x: -16, y: 16, angle: Math.PI / 2 }), picture(4, { ...placement, x: 100 }),
    ], { f1: file(1), f2: file(1), f3: file(1), f4: file(2) }, ["pic1", "pic2", "pic3", "pic4"]);
    const media = await readWhiteboardImages(page, context());
    expect(media?.images).toHaveLength(3);
    for (const [index, channel] of [[0, 0], [1, 2], [2, 0]]) {
      const output = sharp(Buffer.from(media!.images[index].base64, "base64"));
      expect(await output.metadata()).toMatchObject({ width: 32, height: 32 });
      expect((await output.stats()).channels[channel].min).toBeGreaterThan(240);
    }
    expect(read).not.toHaveBeenCalledWith(path(2), MAX_NOTE_FILE_BYTES, undefined);
  });

  it("masks corners outside a diagonal frame boundary and preserves white ink on a dark board", async () => {
    read.mockResolvedValue(await sharp({ create: { width: 160, height: 160, channels: 4, background: "#0000" } })
      .composite([{ input: { create: { width: 20, height: 20, channels: 3, background: "white" } }, left: 70, top: 70 }])
      .png().toBuffer());
    const page = board([
      { id: "frame", type: "frame", x: 0, y: 0, width: 160, height: 160 },
      picture(1, { frameId: "frame", width: 160, height: 160, angle: Math.PI / 4 }),
    ], { f1: file(1) });
    page.data = { ...page.data, appState: { viewBackgroundColor: "#111111" } };
    const media = await readWhiteboardImages(page, context());
    const data = await sharp(Buffer.from(media!.images[0].base64, "base64")).greyscale().raw().toBuffer();
    expect(data[0]).toBeGreaterThan(240);
    expect(data[80 * 160 + 40]).toBeLessThan(30);
    expect(data[80 * 160 + 80]).toBeGreaterThan(240);
  });

  it("keeps good images after missing or corrupt files, without echoing storage errors", async () => {
    read.mockRejectedValueOnce(new Error("secret-path")).mockResolvedValueOnce(Buffer.from("not an image"))
      .mockResolvedValueOnce(Buffer.from([0xff, 0xd8, 0xff, 0]));
    const media = await readWhiteboardImages(board([picture(1), picture(2), picture(3), picture(4)],
      { f1: file(1), f2: file(2), f3: file(3), f4: file(4) }), context());
    expect(media?.images).toHaveLength(1);
    expect(media?.text).toContain('Could not load images for ["pic1", "pic2", "pic3"]');
    expect(media?.text).toContain('["pic4"]');
    expect(media?.text).not.toContain("secret-path");
  });

  it("can advance beyond a full batch of missing pictures", async () => {
    const ns = Array.from({ length: 9 }, (_, n) => n);
    const page = board(ns.map(n => picture(n)), Object.fromEntries(ns.map(n => [`f${n}`, file(n)])));
    const ctx = context();
    const good = await sample();
    read.mockImplementation(async key => key === path(8) ? good : Buffer.alloc(0));
    const first = await readWhiteboardImages(page, ctx);
    expect(first?.text).toContain("Could not load images");
    expect(first?.images).toHaveLength(0);
    const second = await readWhiteboardImages(page, ctx);
    expect(second?.images).toHaveLength(1);
    expect(second?.text).toContain('["pic8"]');
    expect(read).toHaveBeenCalledTimes(9);
  });

  it("pages through a large board, skipping repeats across reads of the same answer", async () => {
    const ns = Array.from({ length: 51 }, (_, n) => n);
    const page = board(ns.map(n => picture(n, { y: n * 20 })).reverse(), Object.fromEntries(ns.map(n => [`f${n}`, file(n)])));
    const ctx = context();
    const first = await readWhiteboardImages(page, ctx);
    expect(first?.images).toHaveLength(8);
    expect(first?.text).toContain('Next element IDs: ["pic8"');
    expect(read).toHaveBeenCalledTimes(8);
    const targeted = await readWhiteboardImages({ ...page, focusIds: ["pic1", "pic50"] }, ctx);
    expect(targeted?.images).toHaveLength(1);
    expect(targeted?.text).toContain('["pic50"]');
    for (let i = 0; i < 5; i++) await readWhiteboardImages(page, ctx);
    const last = await readWhiteboardImages(page, ctx);
    expect(last?.images).toHaveLength(1);
    expect(last?.text).toContain("Image limit reached");
    expect(read).toHaveBeenCalledTimes(50);
  });

  it("prioritizes new duplicate and failure IDs over earlier batches and notes omissions", async () => {
    const ns = Array.from({ length: 10 }, (_, n) => n);
    const page = board(ns.map(n => picture(n)), Object.fromEntries(ns.map(n => [`f${n}`, file(Math.min(n, 8))])));
    const ctx = context();
    await readWhiteboardImages(page, ctx);
    const second = await readWhiteboardImages(page, ctx);
    expect(second?.text).toContain('"pic9" (same as "pic8")');
    expect(second?.text).toContain("1 more");

    const missing = context();
    read.mockResolvedValue(Buffer.alloc(0));
    await readWhiteboardImages(page, missing);
    const failures = await readWhiteboardImages(page, missing);
    expect(failures?.text).toContain('Could not load images for ["pic8", "pic9"');
    expect(failures?.text).toContain("2 more");
  });

  it("honors the remaining image count even across parallel reads", async () => {
    const ctx = { userId: "mine", budget: createPageImageBudget(Infinity, 1) };
    const page = board([picture(1), picture(2)], { f1: file(1), f2: file(2) });
    const results = await Promise.all([page, { ...page, id: "other" }].map(p => readWhiteboardImages(p, ctx)));
    expect(results.flatMap(result => result?.images ?? [])).toHaveLength(1);
    expect(results.every(result => result?.text.includes("Image limit reached"))).toBe(true);
  });

  it("shares the remaining byte budget between parallel reads and stops before fetching when empty", async () => {
    const ctx = context(1024);
    const page = board([picture(1)], { f1: file(1) });
    read.mockResolvedValue(await sharp({ create: { width: 256, height: 128, channels: 3, background: "blue" } }).png().toBuffer());
    const results = await Promise.all([page, { ...page, id: "board2" }].map(p => readWhiteboardImages(p, ctx)));
    const images = results.flatMap(result => result?.images ?? []);
    expect(images).toHaveLength(1);
    expect(ctx.budget.remainingBytes).toBe(1024 - Buffer.byteLength(images[0].base64, "base64"));
    read.mockClear();
    expect((await readWhiteboardImages(page, context(0)))?.images).toEqual([]);
    expect(read).not.toHaveBeenCalled();
  });

  it("stops at the byte limit without shrinking a page to a thumbnail or marking it as corrupt", async () => {
    const pixels = Buffer.from(Array.from({ length: 512 * 512 }, (_, i) => (i ^ (i >> 9)) % 2 ? 0 : 255));
    read.mockResolvedValue(await sharp(pixels, { raw: { width: 512, height: 512, channels: 1 } }).png().toBuffer());
    const ctx = context(2048);
    const result = await readWhiteboardImages(board([picture(1), picture(2)], { f1: file(1), f2: file(2) }), ctx);
    expect(result?.images).toHaveLength(0);
    expect(result?.text).toContain("Image limit reached");
    expect(result?.text).not.toContain("Could not load");
    expect(ctx.budget.failed.size).toBe(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not lose the batch to an aborted read", async () => {
    const controller = new AbortController();
    const ctx = context();
    const page = board([picture(1), picture(2), picture(3)], { f1: file(1), f2: file(2), f3: file(3) });
    read.mockResolvedValueOnce(await sample()).mockImplementationOnce(() => { controller.abort(); return sample(); });
    expect(await readWhiteboardImages(page, { ...ctx, signal: controller.signal })).toBeNull();
    expect(read.mock.calls[1][2]).toBe(controller.signal);
    expect(read).toHaveBeenCalledTimes(2);
    expect((await readWhiteboardImages(page, ctx))?.images).toHaveLength(3);
  });
});
