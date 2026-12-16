import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import { chooseImageModel } from "./image-routing";
import { createImageApiEdit, createImageApiGeneration, findGeneratedImage, isRetryableImageError } from "./image-generation";
import { MAX_GEMINI_IMAGE_TOTAL_BYTES } from "./upload-limits";

const fetchMock = vi.fn();
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC";
const reference = { buffer: Buffer.from(png, "base64"), mimeType: "image/png", filename: "private.png" };
const choice = (value: string) => Response.json({ answers: { generator: { type: "choice", choice: value, confidence: 0.81 } } });
const picture = () => Response.json({
  status: "completed",
  steps: [
    { type: "user_input", content: [{ type: "image", data: "echo" }] },
    { type: "model_output", content: [{ type: "text", text: "hello" }, { type: "image", data: png }] },
    { type: "thought", content: [{ type: "image", data: "private" }] },
  ],
});

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("GEMINI_API_KEY", "google");
  vi.stubEnv("OPENAI_API_KEY", "openai");
  vi.stubEnv("GEMINI_BASE_URL", "");
  vi.stubEnv("OPENAI_BASE_URL", "https://openai.invalid/v1");
  vi.stubEnv("OPENAI_IMAGE_MODEL", "legacy");
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("image routing", () => {
  it.each(["flare", "sunburst", "nano_banana"] as const)("asks one choice question and honors %s", async model => {
    fetchMock.mockResolvedValueOnce(choice(model));
    expect(await chooseImageModel("图解电路", 2)).toBe(model);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(init.headers["x-goog-api-key"]).toBe("google");
    const body = JSON.parse(init.body);
    expect(JSON.parse(body.input)).toEqual({ prompt: "图解电路", referenceCount: 2 });
    expect(body.model).toBe("gemini-decision-2");
    expect(Object.keys(body.questions)).toEqual(["generator"]);
    expect(body.questions.generator.type).toBe("choice");
    expect(Object.keys(body.questions.generator.criteria).sort()).toEqual(["flare", "nano_banana", "sunburst"]);
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('"confidence":0.81'));
    expect(console.info).not.toHaveBeenCalledWith(expect.stringContaining("图解电路"));
  });

  it.each(["", "美化一下", "Make it look better!", "綺麗にして"])("sends a single metadata-free preview for vague requests (%s)", async request => {
    const buffer = await sharp({ create: { width: 900, height: 600, channels: 3, background: "teal" } }).png().withMetadata().toBuffer();
    fetchMock.mockResolvedValueOnce(choice("sunburst"));
    expect(await chooseImageModel(request || "Polish this sketch", 1, undefined, { buffer, request })).toBe("sunburst");
    expect(fetchMock).toHaveBeenCalledOnce();
    const { input, questions } = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(questions.generator.instructions).toContain("preserve existing readable text and geometry");
    expect(input).toHaveLength(2);
    expect(input[1]).toMatchObject({ type: "image", resolution: "low", mime_type: "image/jpeg" });
    const meta = await sharp(Buffer.from(input[1].data, "base64")).metadata();
    expect(meta).toMatchObject({ width: 384, height: 256 });
    expect(meta.exif).toBeUndefined();
    expect(meta.icc).toBeUndefined();
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(input[1].data);
  });

  it("never forwards external or internal link targets to Decisions", async () => {
    fetchMock.mockResolvedValueOnce(choice("flare"));
    await chooseImageModel("Draw https://example.com/photo?token=redacted and [ref](page:hidden123) whiteboard:sheet456#f /api/pages/files?key=private www.example.org/signed", 0);
    const body = fetchMock.mock.calls[0][1].body;
    expect(body).not.toMatch(/example\.com|redacted|hidden123|sheet456|private|example\.org/);
    expect(body).toContain("[ref]");
  });

  it("excludes specific requests, unavailable previews and non-reference inputs from pixel routing", async () => {
    for (const [request, buffer, count] of [
      ["Make the shoes red", reference.buffer, 1], ["只改海报日期", reference.buffer, 1], ["美化一下", Buffer.alloc(0), 1], ["improve it", reference.buffer, 0],
    ] as const) {
      fetchMock.mockResolvedValueOnce(choice("flare"));
      await chooseImageModel(request, count, undefined, { buffer, request });
      expect(JSON.parse(JSON.parse(fetchMock.mock.lastCall![1].body).input)).toEqual({ prompt: request, referenceCount: count });
    }
  });

  it.each(["unknown", "constructor", "__proto__", "gpt-image-2.6-sunburst"])("rejects out-of-set choice %s", async key => {
    fetchMock.mockResolvedValueOnce(choice(key));
    expect(await chooseImageModel("anything", 0)).toBe("flare");
  });

  it("uses Flare for malformed, unavailable, or timed-out decisions", async () => {
    fetchMock.mockResolvedValueOnce(new Response("not JSON"))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("offline"));
    for (let index = 0; index < 3; index++) expect(await chooseImageModel("x", 0)).toBe("flare");
    const controller = new AbortController();
    const timer = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
    fetchMock.mockImplementationOnce((_, init) => {
      controller.abort();
      init.signal.throwIfAborted();
    });
    expect(await chooseImageModel("x", 1)).toBe("flare");
    expect(timer).toHaveBeenCalledWith(2000);
  });

  it("does not use a decision that finishes decoding after the deadline", async () => {
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout.signal);
    const response = choice("nano_banana");
    const read = response.json.bind(response);
    vi.spyOn(response, "json").mockImplementation(async () => {
      const result = await read();
      timeout.abort();
      return result;
    });
    fetchMock.mockResolvedValueOnce(response);
    expect(await chooseImageModel("x", 0)).toBe("flare");
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('"fallback":"timeout"'));
  });

  it("propagates cancellation instead of switching generators", async () => {
    const controller = new AbortController();
    fetchMock.mockImplementationOnce(() => {
      controller.abort();
      throw controller.signal.reason;
    });
    await expect(chooseImageModel("x", 0, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps existing OpenAI-only deployments working", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const model = await chooseImageModel("x", 0);
    fetchMock.mockResolvedValueOnce(Response.json({}));
    await createImageApiGeneration("x", "auto", "auto", { model });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).model).toBe("legacy");
  });

  it.each(["flare", "sunburst"] as const)("overrides the old default with %s for both OpenAI operations", async model => {
    fetchMock.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}));
    await createImageApiGeneration("x", "auto", "low", { model });
    await createImageApiEdit("x", "auto", "auto", [reference], { model });
    const [generate, edit] = fetchMock.mock.calls;
    expect(generate[0]).toBe("https://openai.invalid/v1/images/generations");
    expect(JSON.parse(generate[1].body)).toMatchObject({ model: "gpt-image-2.6-" + model, quality: "low" });
    expect(edit[0]).toBe("https://openai.invalid/v1/images/edits");
    expect(edit[1].body.get("model")).toBe("gpt-image-2.6-" + model);
  });
});

describe("Nano Banana 3", () => {
  it.each([
    ["auto", undefined], ["1024x1024", "1:1"], ["1024x1536", "2:3"], ["1536x1024", "3:2"],
  ] as const)("requests one PNG and takes only the finished model output for %s", async (size, ratio) => {
    fetchMock.mockResolvedValueOnce(picture());
    const result = await createImageApiGeneration("map", size, "auto", { model: "nano_banana" });
    expect(findGeneratedImage(result)).toBe(png);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(init.headers).toMatchObject({ "x-goog-api-key": "google", "Api-Revision": "2026-05-20" });
    expect(init.headers.Authorization).toBeUndefined();
    const body = JSON.parse(init.body);
    expect(body).toMatchObject({
      model: "gemini-nano-banana-3", store: false, input: [{ type: "text", text: "map" }],
      response_format: { type: "image", mime_type: "image/png", background: "opaque", image_size: "1K" },
    });
    expect(body.response_format.aspect_ratio).toBe(ratio);
  });

  it("keeps the ordered edit references in budget without changing the originals", async () => {
    vi.stubEnv("GEMINI_BASE_URL", "https://gateway.invalid/proxy/v1beta/");
    const large = { ...reference, buffer: Buffer.concat([reference.buffer, Buffer.alloc(MAX_GEMINI_IMAGE_TOTAL_BYTES)]) };
    fetchMock.mockResolvedValueOnce(picture());
    await createImageApiEdit("edit", "auto", "auto", [large, reference], { model: "nano_banana" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://gateway.invalid/proxy/v1beta/interactions");
    const { input, response_format } = JSON.parse(init.body);
    expect(response_format.background).toBe("opaque");
    expect(input[1]).toMatchObject({ type: "image", mime_type: "image/webp" });
    expect(input[2]).toEqual({ type: "image", mime_type: "image/png", data: png });
    expect(large.buffer.byteLength).toBeGreaterThan(MAX_GEMINI_IMAGE_TOTAL_BYTES);
    expect(init.body.length).toBeLessThan(20_000_000);
  });

  it("stops locally on a malformed oversized edit reference without leaking decoder errors", async () => {
    const broken = { ...reference, buffer: Buffer.alloc(MAX_GEMINI_IMAGE_TOTAL_BYTES + 1) };
    const error = await createImageApiEdit("edit", "auto", "auto", [broken], { model: "nano_banana" }).catch(e => e);
    expect(error).toMatchObject({ status: 422, message: "Failed to generate image." });
    expect(isRetryableImageError(error)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["Quota exceeded for prepaid credits", false],
    ["Request requires a billing account", false],
    ["Quota exceeded for metric: image_generation, limit: 0", false],
    ["You exceeded your current quota, please check your plan and billing details. Retry in 2s", true],
  ] as const)("classifies Gemini 429 without exposing %s", async (message, retryable) => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message } }, { status: 429 }));
    const error = await createImageApiGeneration("x", "auto", "auto", { model: "nano_banana" }).catch(e => e);
    expect(error).toMatchObject({ status: 429, message: "Failed to generate image." });
    expect(isRetryableImageError(error)).toBe(retryable);
  });

  it.each([
    ["service_unavailable", true],
    ["gateway_timeout", true],
    ["too_many_requests", true],
    ["quota_exceeded", false],
    ["payment_required", false],
    ["safety", false],
  ] as const)("respects %s inside a failed interaction without exposing a partial image or diagnostics", async (code, retryable) => {
    fetchMock.mockResolvedValueOnce(Response.json({
      status: "failed", errors: [{ code, message: "private" }],
      steps: [{ type: "model_output", content: [{ type: "image", data: png }] }],
    }));
    const error = await createImageApiGeneration("x", "auto", "auto", { model: "nano_banana" }).catch(e => e);
    expect(error).toMatchObject({ message: "Failed to generate image." });
    expect(isRetryableImageError(error)).toBe(retryable);
  });

  it("does not retry a safety error even alongside transient faults", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      status: "failed", error: { code: "service_unavailable" }, errors: [{ code: "image_safety" }],
    }));
    const error = await createImageApiGeneration("x", "auto", "auto", { model: "nano_banana" }).catch(e => e);
    expect(isRetryableImageError(error)).toBe(false);
  });

  it("rejects contradictory success and error fields in an image result", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({
      status: "completed", error: { code: "invalid_request", message: "private" },
      steps: [{ type: "model_output", content: [{ type: "image", data: png }] }],
    }));
    await expect(createImageApiGeneration("x", "auto", "auto", { model: "nano_banana" })).rejects.toMatchObject({
      status: 422, message: "Failed to generate image.",
    });
  });

  it.each(["failed", "in_progress", "completed"])("never saves a user image echoed in %s output", async status => {
    fetchMock.mockResolvedValueOnce(Response.json({ status, steps: [{ type: "user_input", content: [{ type: "image", data: png }] }] }));
    await expect(createImageApiGeneration("x", "auto", "auto", { model: "nano_banana" })).rejects.toMatchObject({ status: 422 });
  });

  it.each([400, 403, 429, 503])("respects retry policy and discards the error body on HTTP %i", async status => {
    fetchMock.mockResolvedValueOnce(new Response("private details", { status }));
    const error = await createImageApiGeneration("x", "auto", "auto", { model: "nano_banana" }).catch(e => e);
    expect(error.status).toBe(status);
    expect(error.message).not.toContain("private details");
    expect(isRetryableImageError(error)).toBe(status === 429 || status === 503);
  });
});
