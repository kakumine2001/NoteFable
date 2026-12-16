// Shared by the composer and API; this module must stay browser-safe.
export const MAX_UPLOAD_FILES = 10;
// File binaries go directly to private Blob; the composer enforces these caps.
export const MAX_UPLOAD_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
export const MAX_MULTIPART_REQUEST_BYTES = 4_500_000;
// Internal unencoded image budgets. Large originals are optimized, never rejected at these sizes.
export const MAX_CLAUDE_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CLAUDE_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024;
// Gemini Interactions inline requests cap the whole JSON body at 20 MB (~15 MB raw before base64).
export const MAX_GEMINI_IMAGE_TOTAL_BYTES = 12 * 1024 * 1024;
// DeepSeek の 48 MiB のリクエスト上限に対し、Base64 化する前の画像を合計 30 MiB までに抑える。
export const MAX_DEEPSEEK_IMAGE_TOTAL_BYTES = 30 * 1024 * 1024;
