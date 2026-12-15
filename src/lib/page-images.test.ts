import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultDimensionsFor, fitWhiteboardImageSize, generatePageImage, inferImageMimeType } from "./page-images";
import { StorageLimitError, UsageLimitError } from "./usage-plans";

describe("page-images", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("fits generated image dimensions cleanly for whiteboard placement", () => {
    expect(fitWhiteboardImageSize(1536, 1024)).toEqual({ width: 560, height: 373 });
    expect(fitWhiteboardImageSize(1024, 1024)).toEqual({ width: 560, height: 560 });
    expect(fitWhiteboardImageSize(1024, 1536)).toEqual({ width: 373, height: 560 });
    expect(fitWhiteboardImageSize(2048, 512)).toEqual({ width: 560, height: 140 });
    expect(fitWhiteboardImageSize(512, 2048)).toEqual({ width: 140, height: 560 });
    expect(fitWhiteboardImageSize(16, 16)).toEqual({ width: 64, height: 64 });
    expect(fitWhiteboardImageSize(300, 200)).toEqual({ width: 300, height: 200 });
    expect(fitWhiteboardImageSize(0, 0)).toEqual({ width: 560, height: 373 });
  });

  it("infers image MIME types from response or filename", () => {
    expect(inferImageMimeType("ai-image.png", "image/webp")).toBe("image/webp");
    expect(inferImageMimeType("ai-image.webp")).toBe("image/webp");
    expect(inferImageMimeType("photo.JPG")).toBe("image/jpeg");
    expect(inferImageMimeType("anim.gif")).toBe("image/gif");
    expect(inferImageMimeType("ai-image.png")).toBe("image/png");
  });

  it("returns default dimensions matching the requested aspect size", () => {
    expect(defaultDimensionsFor("auto")).toEqual({ width: 1024, height: 1024 });
    expect(defaultDimensionsFor("1536x1024")).toEqual({ width: 1536, height: 1024 });
    expect(defaultDimensionsFor("1024x1024")).toEqual({ width: 1024, height: 1024 });
    expect(defaultDimensionsFor("1024x1536")).toEqual({ width: 1024, height: 1536 });
  });

  it("requests auto by default and uses the returned dimensions without a second download", async () => {
    const image = vi.fn();
    vi.stubGlobal("Image", image);
    globalThis.fetch = vi.fn(async () => Response.json({ url: "/file", width: 1600, height: 900 }, { status: 201 }));
    expect(await generatePageImage("coast")).toMatchObject({ width: 1600, height: 900 });
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/pages/images", expect.objectContaining({
      body: JSON.stringify({ prompt: "coast", size: "auto" }),
    }));
    expect(image).not.toHaveBeenCalled();
  });

  it.each([{}, { width: -1, height: 100 }, { width: 100, height: 0 }, { width: "40", height: 100 }, { width: 12 }])(
    "remeasures both dimensions when the response pair is missing or invalid: %o", async (dimensions) => {
      vi.stubGlobal("Image", class {
        naturalWidth = 720;
        naturalHeight = 1280;
        onload!: () => void;
        set src(url: string) {
          expect(url).toBe("/file");
          this.onload();
        }
      });
      globalThis.fetch = vi.fn(async () => Response.json({ url: "/file", ...dimensions }, { status: 201 }));
      expect(await generatePageImage("lake")).toMatchObject({ width: 720, height: 1280 });
    },
  );

  it("falls back to square for auto when the image cannot be measured", async () => {
    globalThis.fetch = vi.fn(async () => Response.json({ url: "/file" }, { status: 201 }));
    expect(await generatePageImage("lake")).toMatchObject({ width: 1024, height: 1024 });
  });

  it("calls /api/pages/images and returns normalized PageImage metadata", async () => {
    globalThis.fetch = vi.fn(async () => new Response(
      JSON.stringify({
        url: "/api/pages/files?key=note-files%2Fu1%2Fabc.webp&name=ai-image.webp",
        name: "ai-image.webp",
        mimeType: "image/webp",
        size: 12345,
        prompt: "a lighthouse",
      }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

    const result = await generatePageImage("a lighthouse", "1024x1536");
    expect(result).toEqual({
      url: "/api/pages/files?key=note-files%2Fu1%2Fabc.webp&name=ai-image.webp",
      name: "ai-image.webp",
      width: 1024,
      height: 1536,
      mimeType: "image/webp",
      prompt: "a lighthouse",
    });
  });

  it("throws UsageLimitError on 429 usage_limit", async () => {
    globalThis.fetch = vi.fn(async () => new Response(
      JSON.stringify({ error: "Limit reached", code: "usage_limit", tier: "guest", kind: "image" }),
      { status: 429, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

    await expect(generatePageImage("lighthouse", "1536x1024")).rejects.toSatisfy(
      (err: unknown) => err instanceof UsageLimitError && err.tier === "guest" && err.kind === "image",
    );
  });

  it("throws StorageLimitError on 413 storage_limit", async () => {
    globalThis.fetch = vi.fn(async () => new Response(
      JSON.stringify({ error: "Storage full", code: "storage_limit", tier: "member", used: 500, limit: 500 }),
      { status: 413, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

    await expect(generatePageImage("lighthouse", "1024x1024")).rejects.toBeInstanceOf(StorageLimitError);
  });

  it.each(["auto", "1024x1024"] as const)("sends a sketch as multipart FormData with size %s", async (size) => {
    const fetchSpy = vi.fn(async () => new Response(
      JSON.stringify({
        url: "/api/pages/files?key=note-files%2Fu1%2Fsketch-out.png&name=ai-image.png",
        name: "ai-image.png",
        mimeType: "image/png",
        size: 4096,
        prompt: "Clean diagram",
        reportToken: "tok-1",
      }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    ));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const blob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" });
    const result = await generatePageImage("", size, { referenceImage: blob });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/pages/images");
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get("size")).toBe(size);
    expect(form.get("prompt")).toBeNull();
    const ref = form.get("referenceImage") as File;
    expect(ref.name).toBe("sketch.png");
    expect(ref.type).toBe("image/png");
    expect(result).toMatchObject({
      url: "/api/pages/files?key=note-files%2Fu1%2Fsketch-out.png&name=ai-image.png",
      prompt: "Clean diagram",
      reportToken: "tok-1",
    });
  });
});
