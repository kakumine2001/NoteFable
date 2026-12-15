import sharp from "sharp";
import { sniffImage } from "@/lib/note-file-keys";
import { optionalEnv, requireEnv } from "@/lib/env";
import { resolveImageModel } from "@/lib/image-model";
import { IMAGE_MODELS, type ImageModel } from "@/lib/models";
import { fitImageReference } from "@/lib/image-reference";
import { postGeminiImageRequest } from "@/lib/image-routing";
import { MAX_GEMINI_IMAGE_TOTAL_BYTES } from "@/lib/upload-limits";
import { stringifyJsonForProxy } from "@/lib/proxy-json";
import { geminiInteractionError, upstreamHttpError, upstreamStreamError, type UpstreamError } from "@/lib/upstream-fetch";

// OpenAI Images API と Gemini Interactions API の共通の戻り値。
// チャットの画像生成（/api/images）とワークスペースの画像生成・スケッチ変換（/api/pages/images）が共用する。

export type ImageApiResponse = {
  data?: { b64_json?: unknown }[];
  error?: { message?: string; code?: string | null; type?: string | null } | null;
};

// Images API が失敗の応答を返したとき。HTTP の状態とエラーのコードを持たせ、送り直すかを呼び出し側で決められるようにする。
export class ImageApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ImageApiError";
    this.status = status;
    this.code = code;
  }
}

// 送り直して意味がある失敗か。混雑・一時的な失敗・応答なし（通信の失敗や時間切れ）は送り直す。
// 安全性の拒否・入力の誤り・認証などの 4xx と、残高切れの 429 は、同じ要求を送っても同じ結果なので送り直さない。
export function isRetryableImageError(error: unknown) {
  if (!(error instanceof ImageApiError)) return true;
  if (error.code === "insufficient_quota" || error.code === "billing_hard_limit_reached" ||
    error.code === "moderation_blocked" || error.code === "content_policy_violation") return false;
  return error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500;
}

const failure = "Failed to generate image.";

// This error can reach the manual image response and workspace logs. Keep only
// the retry decision and known codes, never the prompt or provider diagnostics.
function imageApiError(error: UpstreamError) {
  const status = error.status ?? (error.retryable ? 502 : 422);
  const code = error.category === "config" && status === 429 ? "insufficient_quota"
    : [error.code, error.type].find(value => value && /^(?:moderation_blocked|content_policy_violation|rate_limit_exceeded)$/.test(value));
  return new ImageApiError(failure, status, code);
}

async function readOpenAIImage(response: Response): Promise<ImageApiResponse> {
  if (!response.ok) throw imageApiError(await upstreamHttpError("openai", response));
  const data = await readImageJson<ImageApiResponse>(response);
  if (data?.error) throw imageApiError(upstreamStreamError("openai", data));
  return data ?? {};
}

async function readImageJson<T>(response: Response): Promise<T | null> {
  // A truncated download can recover on retry. Discard parser diagnostics as
  // they may quote generated data or other private fields.
  try {
    return await response.json();
  } catch {
    throw new ImageApiError(failure, 502);
  }
}

export type GenerationSize = "1024x1024" | "1024x1536" | "1536x1024" | "auto";
export type GenerationQuality = "low" | "medium" | "high" | "auto";
export type ImageEditInput = {
  filename: string;
  mimeType: string;
  buffer: Buffer;
};

export function findGeneratedImage(data?: ImageApiResponse): string | undefined {
  // Images API は data[0].b64_json に完成画像を返す。
  if (data?.error || !Array.isArray(data?.data)) return undefined;
  const image = data.data.find(
    (item): item is { b64_json: string } => typeof item?.b64_json === "string" && item.b64_json.trim().length > 0,
  );
  return image?.b64_json;
}

// A valid header alone doesn't mean that the pixels survived the trip from the provider.
// Decode before storing or charging for an unusable result. Keep the original bytes.
export async function generatedImageType(buffer: Buffer) {
  const mime = sniffImage(buffer);
  if (!mime) return null;
  try {
    await sharp(buffer, { failOn: "error" }).resize(1, 1, { fit: "fill" }).raw().toBuffer();
    return mime;
  } catch {
    return null;
  }
}

export type ImageApiRequestOptions = {
  model?: ImageModel;
  signal?: AbortSignal;
};

export async function createImageApiGeneration(
  prompt: string,
  size: GenerationSize,
  quality: GenerationQuality,
  options?: ImageApiRequestOptions,
) {
  // テキストだけの画像生成は Images API を使う。互換プロキシ経由の Responses 画像ツールは
  // 同期完了前に 524 HTML で切られることがある。
  if (options?.model === "nano_banana") return createNanoBananaImage(prompt, size, [], options.signal);
  const apiKey = requireEnv("OPENAI_API_KEY");
  const baseURL = optionalEnv("OPENAI_BASE_URL") || "https://api.openai.com/v1";

  const response = await fetch(`${baseURL.replace(/\/$/, "")}/images/generations`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json; charset=utf-8" },
    body: stringifyJsonForProxy({
      model: resolveImageModel(options?.model),
      prompt,
      n: 1,
      size,
      quality,
      background: "opaque",
      output_format: "png",
    }),
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  return readOpenAIImage(response);
}

export async function createImageApiEdit(
  prompt: string,
  size: GenerationSize,
  quality: GenerationQuality,
  imageInputs: readonly ImageEditInput[],
  options?: ImageApiRequestOptions,
) {
  if (options?.model === "nano_banana") return createNanoBananaImage(prompt, size, imageInputs, options.signal);
  // 参照画像つき生成は Images API の /images/edits を使う。
  // Responses 経由だと互換プロキシで HTML timeout が返ることがある。
  const apiKey = requireEnv("OPENAI_API_KEY");
  const baseURL = optionalEnv("OPENAI_BASE_URL") || "https://api.openai.com/v1";
  const formData = new FormData();

  formData.append("model", resolveImageModel(options?.model));
  formData.append("prompt", prompt);
  formData.append("n", "1");
  formData.append("size", size);
  formData.append("quality", quality);
  formData.append("background", "opaque");
  formData.append("output_format", "png");

  for (const image of imageInputs) {
    const blob = new Blob([new Uint8Array(image.buffer)], { type: image.mimeType });
    formData.append("image", blob, image.filename);
  }

  const response = await fetch(`${baseURL.replace(/\/$/, "")}/images/edits`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: formData,
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  return readOpenAIImage(response);
}

const aspectRatio: Record<GenerationSize, string | undefined> = {
  auto: undefined,
  "1024x1024": "1:1",
  "1024x1536": "2:3",
  "1536x1024": "3:2",
};

type GeminiImageResult = {
  status?: string;
  error?: unknown;
  errors?: unknown;
  steps?: Array<{ type: string; content?: Array<{ type: string; data?: string }> }>;
};

async function createNanoBananaImage(
  prompt: string, size: GenerationSize, images: readonly ImageEditInput[], signal?: AbortSignal,
): Promise<ImageApiResponse> {
  // Numbering in the chat prompt must still match the order of the original references.
  const input: Array<{ type: "text"; text: string } | { type: "image"; mime_type: string; data: string }> = [
    { type: "text", text: prompt },
  ];
  let remaining = MAX_GEMINI_IMAGE_TOTAL_BYTES;
  for (const [index, image] of images.entries()) {
    signal?.throwIfAborted();
    const budget = Math.floor(remaining / (images.length - index));
    const copy = await fitImageReference(image.buffer, image.mimeType, budget).catch(() => {
      // The same bytes cannot recover on retry. Keep decoder diagnostics private.
      throw new ImageApiError(failure, 422);
    });
    input.push({ type: "image", mime_type: copy.mimeType, data: copy.buffer.toString("base64") });
    remaining -= copy.buffer.byteLength;
  }

  const response = await postGeminiImageRequest("interactions", {
    model: IMAGE_MODELS.nano_banana,
    input,
    store: false,
    response_format: { type: "image", mime_type: "image/png", background: "opaque", image_size: "1K", aspect_ratio: aspectRatio[size] },
  }, signal);
  // Never return a provider error body, input echo, thought image or partial result to the client.
  if (!response.ok) throw imageApiError(await upstreamHttpError("gemini", response));
  const result = await readImageJson<GeminiImageResult>(response);
  const error = geminiInteractionError(result);
  if (error) throw imageApiError(error);
  if (result?.status !== "completed" || !Array.isArray(result.steps)) throw new ImageApiError(failure, 422);
  const image = result.steps.filter(step => step?.type === "model_output")
    .flatMap(step => Array.isArray(step.content) ? step.content : [])
    .findLast(part => part?.type === "image" && typeof part.data === "string" && part.data.trim().length > 0);
  if (!image?.data) throw new ImageApiError(failure, 422);
  return { data: [{ b64_json: image.data }] };
}
