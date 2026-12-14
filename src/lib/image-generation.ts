import sharp from "sharp";
import { sniffImage } from "@/lib/note-file-keys";
import { optionalEnv, requireEnv } from "@/lib/env";
import { DEFAULT_IMAGE_MODEL } from "@/lib/models";
import { stringifyJsonForProxy } from "@/lib/proxy-json";
import { buildUpstreamErrorMessage } from "@/lib/upstream-errors";

// OpenAI Images API（/images/generations と /images/edits）。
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
  if (error.code === "insufficient_quota" || error.code === "billing_hard_limit_reached") return false;
  return error.status === 408 || error.status === 409 || error.status === 429 || error.status >= 500;
}

function imageApiError(response: Response, data: ImageApiResponse, text: string) {
  const code = data.error?.code ?? data.error?.type ?? undefined;
  return new ImageApiError(data.error?.message ?? buildUpstreamErrorMessage("OpenAI", response.status, text), response.status, code ?? undefined);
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
  const image = data?.data?.find(
    (item): item is { b64_json: string } => typeof item.b64_json === "string" && item.b64_json.length > 0,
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
  const apiKey = requireEnv("OPENAI_API_KEY");
  const baseURL = optionalEnv("OPENAI_BASE_URL") || "https://api.openai.com/v1";

  const response = await fetch(`${baseURL.replace(/\/$/, "")}/images/generations`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json; charset=utf-8" },
    body: stringifyJsonForProxy({
      model: optionalEnv("OPENAI_IMAGE_MODEL") || DEFAULT_IMAGE_MODEL,
      prompt,
      n: 1,
      size,
      quality,
      background: "opaque",
      output_format: "png",
    }),
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  const text = await response.text();
  let data: ImageApiResponse = {};
  try { data = text ? (JSON.parse(text) as ImageApiResponse) : {}; } catch { data = {}; }
  if (!response.ok) throw imageApiError(response, data, text);
  return data;
}

export async function createImageApiEdit(
  prompt: string,
  size: GenerationSize,
  quality: GenerationQuality,
  imageInputs: readonly ImageEditInput[],
  options?: ImageApiRequestOptions,
) {
  // 参照画像つき生成は Images API の /images/edits を使う。
  // Responses 経由だと互換プロキシで HTML timeout が返ることがある。
  const apiKey = requireEnv("OPENAI_API_KEY");
  const baseURL = optionalEnv("OPENAI_BASE_URL") || "https://api.openai.com/v1";
  const formData = new FormData();

  formData.append("model", optionalEnv("OPENAI_IMAGE_MODEL") || DEFAULT_IMAGE_MODEL);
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

  const text = await response.text();
  let data: ImageApiResponse = {};

  try {
    data = text ? (JSON.parse(text) as ImageApiResponse) : {};
  } catch {
    data = {};
  }

  if (!response.ok) throw imageApiError(response, data, text);

  return data;
}
