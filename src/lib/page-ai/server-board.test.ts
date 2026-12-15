import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { noteFileUrl } from "@/lib/note-file-keys";
import { normalizeDeck } from "@/lib/slides/model";
import { buildWhiteboardScene } from "@/lib/whiteboard/ai-scene";
import { AdapterError, type AdapterPage } from "./adapter";
import { renderBoard } from "./server-board";
import { slidesAdapter } from "./slides-adapter";
import { whiteboardAdapter } from "./whiteboard-adapter";

const mocks = vi.hoisted(() => ({ load: vi.fn(), read: vi.fn(), save: vi.fn(), discard: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ databaseSchema: "notefable", prisma: {} }));
vi.mock("@/lib/canvas-store", async load => ({ ...await load<object>(), readOwnedPage: mocks.load }));
vi.mock("@/lib/storage", () => ({ readStoredImage: mocks.read }));
vi.mock("@/lib/stored-files", () => ({ storeFile: mocks.save, discardStoredFiles: mocks.discard }));

const ctx = { userId: "u1", sessionId: "s1", excludeMessageIds: [] };
const board: AdapterPage = { id: "board", kind: "whiteboard", version: 3, blocks: [], title: "Board", icon: null, updatedAt: new Date() };
const frame = { id: "f", type: "frame", name: "One", x: 0, y: 0, width: 200, height: 100, opacity: 100, angle: 0 };
const ownedPath = "note-files/u1/11223344-1122-1122-1122-112233445566.png";
const preview = { scope: "preview" as const, elementIds: [] };
const png = (color: string) => sharp({ create: { width: 100, height: 100, channels: 3, background: color } }).png().toBuffer();
const imageBoard = (path: string) => ({
  ...board, data: { elements: [
    frame,
    { id: "i", type: "image", x: -50, y: -50, width: 300, height: 200, angle: 0, opacity: 100, frameId: "f", fileId: "image", scale: [1, 1],
      crop: { x: 100, y: 0, width: 100, height: 100, naturalWidth: 200, naturalHeight: 100 } },
  ], files: { image: { id: "image", mimeType: "image/png", dataURL: noteFileUrl(path, "image.png") } } },
});
const create = (elements: object[]) => slidesAdapter.create!.propose(ctx, { title: "Embedded", slides: [{ layout: "blank", elements }] });
const embed = { elementType: "whiteboard", boardId: "board", frameId: "f", x: 40, y: 30, w: 400, h: 200 };

beforeEach(async () => {
  vi.resetAllMocks();
  const image = await sharp({ create: { width: 200, height: 100, channels: 3, background: "red" } })
    .composite([{ input: await png("blue"), top: 0, left: 100 }]).png().toBuffer();
  mocks.read.mockResolvedValue(image);
  mocks.load.mockResolvedValue(imageBoard(ownedPath));
});

describe("whiteboard pixels and transfer into a slide", () => {
  it("matches manual export for unassigned shapes inside the frame without including distant content", async () => {
    const { data } = await buildWhiteboardScene({ elements: [
      { type: "square", x: 40, y: 30, width: 40, backgroundColor: "#ff0000" },
      { type: "square", x: 400, y: 30, width: 40, backgroundColor: "#0000ff" },
    ] });
    const result = await renderBoard({ data: { elements: [frame, ...data.elements] } }, { scope: "snapshot", frameId: "f" }, "u1");
    const pixel = await sharp(result!.buffer).extract({ left: 120, top: 100, width: 1, height: 1 }).removeAlpha().raw().toBuffer();
    expect([...pixel]).toEqual([255, 0, 0]);
  });

  it("renders a mislabeled diagram request as an actual sharp square with no label", async () => {
    const draft = await whiteboardAdapter.edit!.propose({ ...ctx, userRequest: "正方形" }, { ...board, data: { elements: [] } }, {
      operations: [{ op: "add_element", elementType: "rectangle", text: "正方形", width: 150, height: 64, color: "blue" }],
    });
    const result = await renderBoard({ data: draft.proposed.data }, preview, "u1");
    expect(result).not.toBeNull();
    const { width, height, buffer } = result!;
    expect(width).toBe(height);
    const { data, info } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const ink: Array<[number, number]> = [];
    for (let p = 0; p < data.length; p += info.channels) {
      if (data[p] < 240) ink.push([(p / info.channels) % width, Math.floor(p / info.channels / width)]);
    }
    const xs = new Set(ink.map(point => point[0])), ys = new Set(ink.map(point => point[1]));
    expect(xs.size).toBeGreaterThanOrEqual(300);
    expect(Math.abs(xs.size - ys.size)).toBeLessThanOrEqual(2);
    expect(draft.proposed.data?.elements).toMatchObject([{ type: "rectangle", width: 150, height: 150, roundness: null }]);
  });

  it("decodes only the owned crop, clips to the frame and does not expose bytes from outside it", async () => {
    const result = await renderBoard(imageBoard(ownedPath), { scope: "snapshot", frameId: "f" }, "u1");
    expect(result).toMatchObject({ width: 400, height: 200 });
    const { channels } = await sharp(result!.buffer).stats();
    expect(channels[0].max).toBeLessThan(10);
    expect(channels[2].min).toBeGreaterThan(245);
    expect(mocks.read).toHaveBeenCalledWith(ownedPath, expect.any(Number), undefined);
    mocks.read.mockClear();
    expect(await renderBoard(imageBoard(ownedPath.replace("u1", "other")), preview, "u1")).toBeNull();
    expect(await renderBoard(imageBoard(ownedPath), { ...preview, elementIds: ["missing"] }, "u1")).toBeNull();
    expect(await renderBoard(imageBoard(ownedPath), preview, "u1", AbortSignal.abort())).toBeNull();
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it("bounds a crop by the oriented source and never widens a subpixel crop to the original", async () => {
    const cropped = imageBoard(ownedPath);
    const photo = cropped.data.elements[1];
    Object.assign(photo, { crop: { x: 100, y: -1e-12, width: 100.00000001, height: 100.00000001 } });
    const target = { scope: "snapshot" as const, frameId: "f" };
    const blue = await renderBoard(cropped, target, "u1");
    expect(blue?.missingImages).toBe(0);
    expect((await sharp(blue!.buffer).stats()).channels[2].min).toBeGreaterThan(245);
    for (const crop of [
      { x: 0.2, y: 0, width: 0.2, height: 10 }, { x: 300, y: 0, width: 20, height: 90 },
      { x: 100, y: 0, width: 200, height: 100 }, { x: 100, y: 0, width: 100.1, height: 100 },
    ]) {
      Object.assign(photo, { crop });
      const result = await renderBoard(cropped, target, "u1");
      expect(result?.missingImages).toBe(1);
      const { channels } = await sharp(result!.buffer).stats();
      expect(channels[0].min).toBeGreaterThan(75);
      expect(channels[2].min).toBeGreaterThan(80);
    }
  });

  it("does not stretch pixels from an oversized source crop into an otherwise empty frame", async () => {
    const source = imageBoard(ownedPath);
    Object.assign(source.data.elements[0], { x: 110, width: 90 });
    Object.assign(source.data.elements[1], { x: 0, y: 0, width: 200, height: 100, crop: { x: 0, y: 0, width: 200, height: 100 } });
    mocks.read.mockResolvedValueOnce(await png("red"));
    const rendered = await renderBoard(source, { scope: "snapshot", frameId: "f" }, ctx.userId);
    expect(rendered?.missingImages).toBe(1);
    expect((await sharp(rendered!.buffer).stats()).channels[1].min).toBeGreaterThan(60);
  });

  it("keeps other content for unavailable owned images and reports partial snapshots without exposing file paths", async () => {
    const { data } = await buildWhiteboardScene({ elements: [
      { type: "square", x: 30, y: 30, width: 40, backgroundColor: "#00ff00" },
    ] });
    const page = imageBoard(ownedPath);
    const source = { ...page, data: { ...page.data, elements: [...page.data.elements, ...data.elements] } };
    mocks.read.mockRejectedValue(new Error("Missing private file"));
    const scene = await renderBoard(source, preview, "u1");
    expect(scene?.missingImages).toBe(1);
    const { data: raw, info } = await sharp(scene!.buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    expect(raw.some((v, i) => i % info.channels === 0 && v < 10 && raw[i + 1] > 245 && raw[i + 2] < 10)).toBe(true);
    mocks.load.mockResolvedValue(source);
    const draft = await create([embed]);
    expect(draft.summary?.warnings).toEqual([expect.stringContaining("incomplete")]);
    expect(JSON.stringify(draft.summary)).not.toContain("note-files");
    const stop = new AbortController();
    mocks.read.mockImplementationOnce(async () => { stop.abort(); throw new Error("stopped"); });
    expect(await renderBoard(source, preview, "u1", stop.signal)).toBeNull();
  });

  it("places and refreshes a snapshot from the actual source version, preserving element identity and geometry", async () => {
    const draft = await create([{ ...embed, group: "pair" }, { ...embed, x: 550, group: "pair" }]);
    expect(mocks.load).toHaveBeenCalledExactlyOnceWith("u1", "board");
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(draft.copiedFiles).toEqual([mocks.save.mock.calls[0][1].path]);
    const deck = normalizeDeck(draft.proposed.data);
    const [element, second] = deck.slides[0].elements;
    expect(element).toMatchObject({ type: "whiteboard", pageId: "board", sourceVersion: 3, frameName: "One", frameId: "f", x: 40, y: 30 });
    mocks.load.mockResolvedValue({ ...imageBoard(ownedPath), version: 4 });
    const edited = await slidesAdapter.edit!.propose(ctx, { ...board, id: "deck", kind: "slides", data: draft.proposed.data }, {
      operations: [{ op: "update_element", slideId: deck.slides[0].id, elementId: element.id, boardId: "board", frameId: "f" }],
    });
    const updated = normalizeDeck(edited.proposed.data).slides[0].elements;
    expect(updated[0]).toMatchObject({ type: "whiteboard", id: element.id, x: 40, y: 30, w: 400, h: 200, sourceVersion: 4 });
    expect(updated[0].group).toBeTruthy();
    expect(updated[0].group).toEqual(second.group);
    expect(updated[1]).toEqual(second);
    expect(edited.copiedFiles).toHaveLength(1);
    expect(edited.copiedFiles).not.toEqual(draft.copiedFiles);
  });

  it("fails closed for unverified sources, oversized selections, and invalid destinations and discards intermediate copies", async () => {
    for (const bad of [{ boardId: "draft:temp" }, { boardId: "" }, { frameId: "missing" }, { elementType: "image" }]) {
      await expect(create([{ ...embed, ...bad }])).rejects.toThrow(AdapterError);
    }
    for (const page of [null, { ...board, kind: "note" }, imageBoard(ownedPath.replace("u1", "other"))]) {
      mocks.load.mockResolvedValueOnce(page);
      await expect(create([embed])).rejects.toThrow(AdapterError);
    }
    await expect(create(Array.from({ length: 6 }, (_, i) => ({ ...embed, boardId: "b" + i })))).rejects.toThrow(AdapterError);
    expect(mocks.save).not.toHaveBeenCalled();
    await expect(create([{ ...embed, w: -5 }])).rejects.toThrow(AdapterError);
    expect(mocks.discard).toHaveBeenCalledWith([mocks.save.mock.calls[0][1].path]);
  });

  it("ignores blank placeholder IDs and rejects a wrong-kind refresh before rendering or allocating a file", async () => {
    const draft = await create([{ elementType: "shape", boardId: "", frameId: "", x: 50, y: 50 }]);
    const slide = normalizeDeck(draft.proposed.data).slides[0];
    await expect(slidesAdapter.edit!.propose(ctx, { ...board, kind: "slides", data: draft.proposed.data }, {
      operations: [{ op: "update_element", slideId: slide.id, elementId: slide.elements[0].id, boardId: "board" }],
    })).rejects.toMatchObject({ label: "Edit proposal rejected", meta: { code: "slide_frame", opIndex: 0 } });
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("handles drawings, bound text, frames and pen strokes with no global DOM and rejects pathological input", async () => {
    const { data } = await buildWhiteboardScene({ elements: [
      { type: "ellipse", ref: "start", x: 20, y: 30, width: 200, height: 110, text: "中文 + 日本語" },
      { type: "arrow", fromRef: "start", toPoint: [350, 150] },
      { type: "freedraw", points: [[350, 155], [362, 130], [369, 170]] },
    ] });
    const result = await renderBoard({ data }, preview, "u1");
    expect(result?.width).toBeGreaterThan(400);
    expect(typeof document).toBe("undefined");
    expect(await renderBoard({ data: { elements: [{ ...frame, width: 1e30 }] } }, preview, "u1")).toBeNull();
  });
});
