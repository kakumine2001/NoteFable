import { afterEach, describe, expect, it, vi } from "vitest";
import { exportScene } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { exportWhiteboard, exportWhiteboardSelectionPng } from "./export";
import { fitRasterBlob } from "./export-raster";
import { renderWhiteboardSnapshot } from "./render-frame";

vi.mock("@excalidraw/excalidraw", () => ({
  exportScene: vi.fn(),
  isInvisiblySmallElement: () => false,
  restoreElements: (elements: unknown[]) => elements,
}));

const file = { id: "asset", mimeType: "image/png", dataURL: "/api/pages/files?key=note-files%2Fu1%2F00000000-0000-4000-8000-000000000001.png" };
const image = { id: "formula", type: "image", fileId: file.id, x: 100, y: 10, width: 200, height: 60 };
const scene = { elements: [image], files: { asset: file }, viewBackgroundColor: "#ffffff" };
const api = (files: object) => ({
  getSceneElements: () => scene.elements,
  getFiles: () => files,
  getAppState: () => ({ viewBackgroundColor: "#ffffff" }),
}) as unknown as ExcalidrawImperativeAPI;
const fakeCanvas = (width: number, height: number, bytes = 1) => ({
  width, height, getContext: () => ({ drawImage: vi.fn() }),
  toBlob: (done: (blob: Blob) => void) => done(new Blob([new Uint8Array(bytes)])),
}) as unknown as HTMLCanvasElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe("whiteboard file exports", () => {
  it.each(["png", "pdf", "svg"] as const)("refuses to export a %s with a missing file", async (format) => {
    vi.stubGlobal("document", { createElement: () => ({ getContext: () => null }) });
    await expect(exportWhiteboard(api({}), format, "Board")).rejects.toThrow("Could not export the whiteboard.");
    expect(exportScene).not.toHaveBeenCalled();
  });

  it("rejects a failed image fetch and an undecodable inline image instead of producing an incomplete SVG", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 404 })));
    await expect(exportWhiteboard(api(scene.files), "svg", "Board")).rejects.toThrow("Could not export");
    vi.stubGlobal("Image", class { decode = async () => { throw new Error("invalid"); }; });
    const broken = { asset: { ...file, dataURL: "data:image/png;base64,AAAA" } };
    await expect(exportWhiteboard(api(broken), "svg", "Board")).rejects.toThrow("Could not export");
    expect(exportScene).not.toHaveBeenCalled();
  });

  it("detects image errors even when the renderer resolves, releases buffers and allows a retry", async () => {
    vi.stubGlobal("Image", EventTarget);
    vi.stubGlobal("document", { createElement: () => ({ getContext: () => null }) });
    const canvas = fakeCanvas(100, 100);
    vi.mocked(exportScene).mockImplementation(async ({ config, type }) => {
      config!.environment!.createImage!().dispatchEvent(new Event("error"));
      return type === "png" ? new Blob(["bad"]) : canvas;
    });
    for (const format of ["png", "pdf"] as const) {
      await expect(exportWhiteboard(api(scene.files), format, "Board")).rejects.toThrow("Could not export");
    }
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    await expect(exportWhiteboardSelectionPng(scene as never)).resolves.toBeNull();
    await expect(renderWhiteboardSnapshot(scene)).resolves.toEqual({ ok: false, reason: "error" });
    vi.mocked(exportScene).mockResolvedValueOnce(new Blob(["ok"]));
    await expect(exportWhiteboard(api(scene.files), "png", "Board")).resolves.toMatchObject({ fileName: "Board.png" });
  });

  it("respects the byte limit after resizing and reports the dimensions of the actual snapshot", async () => {
    const resized = fakeCanvas(1, 1, 20);
    vi.stubGlobal("document", { createElement: () => resized });
    const large = fakeCanvas(2400, 1200, 60);
    expect(await fitRasterBlob(large, "selection", 10)).toBeNull();
    expect(await fitRasterBlob(fakeCanvas(600, 600, 30), "snapshot", 10)).toBeNull();
    vi.mocked(exportScene).mockResolvedValueOnce(large);
    expect(await renderWhiteboardSnapshot(scene, { maxBytes: 25 })).toMatchObject({ ok: true, width: 1600, height: 800, blob: { size: 20 } });
    expect([large.width, resized.width]).toEqual([0, 0]);
  });
});
