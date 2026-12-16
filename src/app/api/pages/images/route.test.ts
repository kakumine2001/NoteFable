import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  chooseImageModel: vi.fn(),
  getOrCreateUser: vi.fn(),
  createImageApiGeneration: vi.fn(),
  createImageApiEdit: vi.fn(),
  findGeneratedImage: vi.fn(),
  assertStorageRoom: vi.fn(),
  storeFile: vi.fn(),
  scheduleStorageMaintenance: vi.fn(),
  consumeUsage: vi.fn(),
  refundUsage: vi.fn(),
  usageLimitResponse: vi.fn(),
  issuePageImageReportToken: vi.fn(),
}));

vi.mock("@/lib/image-routing", () => ({ chooseImageModel: mocks.chooseImageModel }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: mocks.getOrCreateUser }));
vi.mock("@/lib/image-generation", async (load) => ({
  ...await load<object>(),
  createImageApiGeneration: mocks.createImageApiGeneration,
  createImageApiEdit: mocks.createImageApiEdit,
  findGeneratedImage: mocks.findGeneratedImage,
}));
vi.mock("@/lib/page-image-report-token", async (load) => {
  const actual = await load<typeof import("@/lib/page-image-report-token")>();
  return {
    ...actual,
    issuePageImageReportToken: mocks.issuePageImageReportToken.mockImplementation(actual.issuePageImageReportToken),
  };
});
vi.mock("@/lib/stored-files", () => ({
  assertStorageRoom: mocks.assertStorageRoom,
  storeFile: mocks.storeFile,
  scheduleStorageMaintenance: mocks.scheduleStorageMaintenance,
}));
vi.mock("@/lib/usage-limits", () => ({
  clientNetworkKey: () => "127.0.0.1",
  consumeUsage: mocks.consumeUsage,
  refundUsage: mocks.refundUsage,
  usageLimitResponse: mocks.usageLimitResponse,
}));

import { ImageApiError } from "@/lib/image-generation";
import { POST } from "./route";

const SAMPLE_PNG_BYTES = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");
const SAMPLE_PNG_BASE64 = SAMPLE_PNG_BYTES.toString("base64");
const TRUNCATED_JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const SAMPLE_GIF_BYTES = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");

function makeRequest(body: unknown) {
  return new Request("http://localhost/api/pages/images", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function makeMultipartRequest(fields: { prompt?: string; size?: string; referenceImage?: File | string }, headers?: Record<string, string>) {
  const form = new FormData();
  if (fields.prompt !== undefined) form.set("prompt", fields.prompt);
  if (fields.size !== undefined) form.set("size", fields.size);
  if (fields.referenceImage !== undefined) form.set("referenceImage", fields.referenceImage);
  return new Request("http://localhost/api/pages/images", {
    method: "POST",
    headers,
    body: form,
  });
}

describe("POST /api/pages/images", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.chooseImageModel.mockResolvedValue("flare");
    mocks.getOrCreateUser.mockResolvedValue({ id: "user-1" });
    mocks.assertStorageRoom.mockResolvedValue(undefined);
    mocks.consumeUsage.mockResolvedValue({ ok: true, ticket: { id: "ticket-1" } });
    mocks.createImageApiGeneration.mockResolvedValue({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] });
    mocks.createImageApiEdit.mockResolvedValue({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] });
    mocks.findGeneratedImage.mockReturnValue(SAMPLE_PNG_BASE64);
    mocks.storeFile.mockResolvedValue(undefined);
    mocks.refundUsage.mockResolvedValue(undefined);
  });

  it.each([undefined, "auto", "unknown", 42])("lets the model choose the ratio for size %s", async (size) => {
    const response = await POST(makeRequest({ prompt: "coast", size }));
    expect(response.status).toBe(201);
    expect(mocks.createImageApiGeneration).toHaveBeenCalledWith("coast", "auto", "auto", expect.anything());
    expect(await response.json()).toMatchObject({ width: 1, height: 1, size: SAMPLE_PNG_BYTES.length });
  });

  it("returns displayed dimensions for a rotated JPEG", async () => {
    const jpeg = await sharp({ create: { width: 120, height: 45, channels: 3, background: "white" } })
      .withMetadata({ orientation: 6 }).jpeg().toBuffer();
    mocks.findGeneratedImage.mockReturnValue(jpeg.toString("base64"));
    const response = await POST(makeRequest({ prompt: "a tower" }));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ width: 45, height: 120, mimeType: "image/jpeg" });
  });

  it("measures the stored output after fitting an oversized, rotated PNG", async () => {
    const png = await sharp({ create: { width: 1800, height: 900, channels: 3, background: "white" } })
      .withMetadata({ orientation: 8 }).png({ compressionLevel: 0 }).toBuffer();
    expect(png.byteLength).toBeGreaterThan(4 * 1024 * 1024);
    mocks.findGeneratedImage.mockReturnValue(png.toString("base64"));
    const response = await POST(makeRequest({ prompt: "skyscraper" }));
    expect(response.status).toBe(201);
    const stored = mocks.storeFile.mock.calls[0][1].buffer;
    expect(await sharp(stored).metadata()).toMatchObject({ width: 900, height: 1800, format: "webp" });
    expect(await response.json()).toMatchObject({ width: 900, height: 1800, mimeType: "image/webp", size: stored.byteLength });
  });

  it("refunds a truncated image instead of saving a broken preview", async () => {
    mocks.findGeneratedImage.mockReturnValue(SAMPLE_PNG_BASE64.slice(0, 64));
    const response = await POST(makeRequest({ prompt: "coast" }));
    expect(response.status).toBe(502);
    expect(mocks.storeFile).not.toHaveBeenCalled();
    expect(mocks.refundUsage).toHaveBeenCalledTimes(1);
  });

  it("generates and stores a page image with mimeType for note, whiteboard, and slides", async () => {
    const response = await POST(makeRequest({ prompt: "A calm lighthouse", size: "1024x1024" }));
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json).toMatchObject({
      name: "ai-image.png",
      mimeType: "image/png",
      prompt: "A calm lighthouse",
      modelLabel: "GPT Image 2.6 Flare",
    });
    expect(typeof json.reportToken).toBe("string");
    expect(json.reportToken.length).toBeGreaterThan(20);
    expect(json.url).toContain("/api/pages/files?key=note-files%2Fuser-1%2F");
    expect(mocks.chooseImageModel).toHaveBeenCalledWith("A calm lighthouse", 0, expect.any(AbortSignal));
    expect(mocks.createImageApiGeneration).toHaveBeenCalledWith(
      "A calm lighthouse",
      "1024x1024",
      "auto",
      expect.objectContaining({ model: "flare", signal: expect.any(AbortSignal) }),
    );
    expect(mocks.storeFile).toHaveBeenCalledWith(
      { id: "user-1" },
      expect.objectContaining({ kind: "NOTE_FILE", mimeType: "image/png" }),
      { enforce: false },
    );
    expect(mocks.refundUsage).not.toHaveBeenCalled();
  });

  it("refunds usage when upstream image generation fails", async () => {
    mocks.createImageApiGeneration.mockRejectedValue(new Error("upstream failure"));
    const response = await POST(makeRequest({ prompt: "A calm lighthouse", size: "1536x1024" }));
    expect(response.status).toBe(502);
    expect(mocks.refundUsage).toHaveBeenCalledWith({ id: "ticket-1" });
  });

  it("rejects empty prompts before consuming usage", async () => {
    const response = await POST(makeRequest({ prompt: "   " }));
    expect(response.status).toBe(400);
    expect(mocks.consumeUsage).not.toHaveBeenCalled();
  });

  it("generates an image from a multipart sketch reference without persisting the reference image", async () => {
    const sketch = new File([SAMPLE_PNG_BYTES], "sketch.png", { type: "image/png" });
    const response = await POST(makeMultipartRequest({ prompt: "watercolor illustration", size: "1536x1024", referenceImage: sketch }));
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json).toMatchObject({
      name: "ai-image.png",
      mimeType: "image/png",
      prompt: "watercolor illustration",
    });
    expect(typeof json.reportToken).toBe("string");
    expect(mocks.createImageApiGeneration).not.toHaveBeenCalled();
    expect(mocks.createImageApiEdit).toHaveBeenCalledTimes(1);
    const [editPrompt, editSize, editQuality, editInputs] = mocks.createImageApiEdit.mock.calls[0];
    expect(editPrompt).toContain("watercolor illustration");
    expect(editSize).toBe("1536x1024");
    expect(editQuality).toBe("auto");
    expect(editInputs).toHaveLength(1);
    expect(editInputs[0]).toMatchObject({ filename: "sketch.png", mimeType: "image/png" });
    // Only the generated image is persisted; the reference sketch is never written to storage.
    expect(mocks.storeFile).toHaveBeenCalledTimes(1);
    expect(mocks.storeFile).toHaveBeenCalledWith(
      { id: "user-1" },
      expect.objectContaining({ kind: "NOTE_FILE", mimeType: "image/png" }),
      { enforce: false },
    );
  });

  it.each([undefined, "auto", "invalid"])("accepts a sketch without a prompt and uses auto for size %s", async (size) => {
    const validJpeg = await sharp({ create: { width: 4, height: 4, channels: 3, background: "white" } }).jpeg().toBuffer();
    const sketch = new File([new Uint8Array(validJpeg)], "board.jpg", { type: "image/jpeg" });
    const response = await POST(makeMultipartRequest({ size, referenceImage: sketch }));
    expect(response.status).toBe(201);
    const json = await response.json();
    expect(json.prompt.length).toBeGreaterThan(10);
    expect(mocks.createImageApiEdit).toHaveBeenCalledWith(
      expect.stringContaining("sketch"),
      "auto",
      "auto",
      [expect.objectContaining({ filename: "sketch.jpg", mimeType: "image/jpeg" })],
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
  });

  it("rejects unsupported, corrupted, and oversized reference sketches before consuming usage", async () => {
    const gif = new File([SAMPLE_GIF_BYTES], "anim.gif", { type: "image/png" });
    expect((await POST(makeMultipartRequest({ referenceImage: gif }))).status).toBe(400);

    const corruptedJpeg = new File([TRUNCATED_JPEG_BYTES], "corrupted.jpg", { type: "image/jpeg" });
    expect((await POST(makeMultipartRequest({ referenceImage: corruptedJpeg }))).status).toBe(400);

    const text = new File([Buffer.from("not an image")], "fake.png", { type: "image/png" });
    expect((await POST(makeMultipartRequest({ referenceImage: text }))).status).toBe(400);

    const huge = new File([Buffer.concat([SAMPLE_PNG_BYTES, Buffer.alloc(4 * 1024 * 1024)])], "huge.png", { type: "image/png" });
    expect((await POST(makeMultipartRequest({ referenceImage: huge }))).status).toBe(413);

    const tooLongPrompt = new File([SAMPLE_PNG_BYTES], "sketch.png", { type: "image/png" });
    expect((await POST(makeMultipartRequest({ prompt: "a".repeat(4001), referenceImage: tooLongPrompt }))).status).toBe(400);

    expect(mocks.consumeUsage).not.toHaveBeenCalled();
    expect(mocks.createImageApiEdit).not.toHaveBeenCalled();
  });

  it("refunds usage and avoids storing an orphan file when report token signing fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.issuePageImageReportToken.mockRejectedValueOnce(new Error("Missing signing secret"));
    const response = await POST(makeRequest({ prompt: "A calm lighthouse" }));
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(mocks.storeFile).not.toHaveBeenCalled();
    expect(mocks.refundUsage).toHaveBeenCalledWith({ id: "ticket-1" });
  });

  it("retries createImageApiEdit once on transient failure and refunds quota when both attempts fail", async () => {
    const sketch = new File([SAMPLE_PNG_BYTES], "sketch.png", { type: "image/png" });
    mocks.chooseImageModel.mockResolvedValueOnce("nano_banana");
    mocks.createImageApiEdit
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce({ data: [{ b64_json: SAMPLE_PNG_BASE64 }] });
    const ok = await POST(makeMultipartRequest({ prompt: "clean diagram", referenceImage: sketch }));
    expect(ok.status).toBe(201);
    expect((await ok.json()).modelLabel).toBe("Nano Banana 3");
    const task = mocks.createImageApiEdit.mock.calls[0][0];
    expect(task).toContain("preserving its layout");
    expect(task).toContain("clean diagram");
    expect(mocks.chooseImageModel).toHaveBeenCalledExactlyOnceWith(task, 1, expect.any(AbortSignal), { buffer: SAMPLE_PNG_BYTES, request: "clean diagram" });
    expect(mocks.createImageApiEdit.mock.calls.map(call => call[4].model)).toEqual(["nano_banana", "nano_banana"]);
    expect(mocks.createImageApiEdit).toHaveBeenCalledTimes(2);
    expect(mocks.refundUsage).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mocks.getOrCreateUser.mockResolvedValue({ id: "user-1" });
    mocks.assertStorageRoom.mockResolvedValue(undefined);
    mocks.consumeUsage.mockResolvedValue({ ok: true, ticket: { id: "ticket-2" } });
    mocks.createImageApiEdit.mockRejectedValue(new Error("down"));
    const failed = await POST(makeMultipartRequest({ prompt: "clean diagram", referenceImage: sketch }));
    expect(failed.status).toBe(502);
    expect(mocks.createImageApiEdit).toHaveBeenCalledTimes(2);
    expect(mocks.refundUsage).toHaveBeenCalledTimes(1);
    expect(mocks.refundUsage).toHaveBeenCalledWith({ id: "ticket-2" });
  });

  it("does not resend a request the image API rejected, and refunds the quota", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const sketch = new File([SAMPLE_PNG_BYTES], "sketch.png", { type: "image/png" });
    mocks.createImageApiEdit.mockRejectedValue(new ImageApiError("Your request was rejected by the safety system.", 400, "moderation_blocked"));
    const rejected = await POST(makeMultipartRequest({ prompt: "clean diagram", referenceImage: sketch }));
    expect(rejected.status).toBe(502);
    expect(mocks.createImageApiEdit).toHaveBeenCalledTimes(1);
    expect(mocks.refundUsage).toHaveBeenCalledTimes(1);

    mocks.createImageApiEdit.mockClear();
    mocks.createImageApiEdit.mockRejectedValue(new ImageApiError("You exceeded your current quota.", 429, "insufficient_quota"));
    await POST(makeMultipartRequest({ prompt: "clean diagram", referenceImage: sketch }));
    expect(mocks.createImageApiEdit).toHaveBeenCalledTimes(1);

    mocks.createImageApiEdit.mockClear();
    mocks.createImageApiEdit.mockRejectedValue(new ImageApiError("Rate limit reached.", 429, "rate_limit_exceeded"));
    await POST(makeMultipartRequest({ prompt: "clean diagram", referenceImage: sketch }));
    expect(mocks.createImageApiEdit).toHaveBeenCalledTimes(2);
  });
});
