import { optionalEnv, requireEnv } from "@/lib/env";
import { extractGeminiText, type GeminiStep } from "@/lib/gemini-interactions";
import { logHarness } from "@/lib/harness-log";
import { fetchUpstreamResult, UpstreamError, geminiInteractionError } from "@/lib/upstream-fetch";

export function isVoiceInputConfigured() {
  return Boolean(optionalEnv("GEMINI_API_KEY"));
}

// Use the container signature, independent of the browser's filename and MIME hints.
export function sniffAudio(buffer: Uint8Array) {
  const header = String.fromCharCode(...buffer.subarray(0, 12));
  if (header.startsWith("\x1a\x45\xdf\xa3")) return "audio/webm";
  if (header.startsWith("OggS")) return "audio/ogg";
  if (header.startsWith("ftyp", 4)) {
    // ISO BMFF is also used by still images. Reject their major brands.
    if (buffer.length < 12 || /^(avif|avis|heic|heix|hevc|hevx|mif1|msf1)$/.test(header.slice(8))) return null;
    return "audio/mp4";
  }
  if (header.startsWith("RIFF") && header.startsWith("WAVE", 8)) return "audio/wav";
  if (header.startsWith("fLaC")) return "audio/flac";
  if (header.startsWith("ID3")) return "audio/mpeg";

  if (buffer.length < 4 || buffer[0] !== 0xff || (buffer[1] & 0xe0) !== 0xe0) return null;
  // Layer 00 is reserved in MPEG audio. ADTS uses it with a 12-bit sync word.
  if ((buffer[1] & 0x06) === 0) {
    return (buffer[1] & 0xf0) === 0xf0 && ((buffer[2] >> 2) & 0x0f) <= 12 ? "audio/aac" : null;
  }
  // Reject reserved MPEG version, bitrate and sampling frequency indices.
  if ((buffer[1] & 0x18) === 0x08 || (buffer[2] & 0xf0) === 0xf0 || (buffer[2] & 0x0c) === 0x0c) return null;
  return "audio/mpeg";
}

const TRANSCRIBE_TIMEOUT_MS = 45_000;

function validStep(step: GeminiStep) {
  if (typeof step?.type !== "string" || !step.type.trim()) return false;
  if (step.type !== "model_output") return true;
  return Array.isArray(step.content) && step.content.every(part =>
    typeof part?.type === "string" && part.type.trim() && (part.type !== "text" || typeof part.text === "string"));
}

async function readTranscription(response: Response) {
  let data: { status?: string; steps?: GeminiStep[]; error?: unknown; errors?: unknown } | null;
  try {
    data = await response.json();
  } catch (error) {
    // A JSON parser exception can quote the transcript. Discard it even on the last attempt.
    throw new UpstreamError({
      provider: "gemini", category: "network", retryable: true,
      code: error instanceof SyntaxError ? "invalid_json" : "body_read",
    });
  }
  const failure = geminiInteractionError(data);
  if (failure) {
    throw new UpstreamError({
      provider: "gemini", category: failure.category, retryable: failure.retryable,
      code: failure.code ?? failure.type ?? "failed_status",
    });
  }
  if (data?.status !== "completed" || (data.steps != null && (!Array.isArray(data.steps) || !data.steps.every(validStep)))) {
    throw new UpstreamError({ provider: "gemini", category: "unknown", retryable: false, code: "incomplete" });
  }
  return extractGeminiText(data).trim();
}

// Error bodies and parser messages may echo private input. Only known codes and opaque request IDs are useful here.
const safeCode = /^(?:[45]\d\d|too_many_requests|rate_limit_exceeded|quota_exceeded|payment_required|gateway_timeout|bad_gateway|resource_exhausted|unavailable|service_unavailable|deadline_exceeded|internal|internal_error|server_error|invalid_argument|api_key_invalid|permission_denied|unauthenticated|not_found|invalid_json|body_read|failed_status|incomplete)$/i;
const safeRequestId = /^[a-zA-Z0-9_.:-]{1,128}$/;

export async function transcribeVoice(audio: Buffer, mimeType: NonNullable<ReturnType<typeof sniffAudio>>, signal: AbortSignal) {
  const base = (optionalEnv("GEMINI_BASE_URL") || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const versioned = /\/v\d+[a-z0-9]*$/i.test(base) ? base : base + "/v1beta";
  const model = optionalEnv("GEMINI_TRANSCRIBE_MODEL")?.trim() || "gemini-transcribe-1";
  const start = Date.now();
  const timeout = AbortSignal.timeout(TRANSCRIBE_TIMEOUT_MS);
  const combined = AbortSignal.any([signal, timeout]);
  let outcome = "failed";
  let textChars = 0;
  let attempts = 0;
  let requestId: string | undefined;
  let upstreamStatus: number | undefined;
  let upstreamCode: string | undefined;
  let failure: UpstreamError | undefined;
  try {
    combined.throwIfAborted();
    const text = await fetchUpstreamResult("gemini", versioned + "/interactions", {
      method: "POST",
      headers: { "x-goog-api-key": requireEnv("GEMINI_API_KEY"), "Content-Type": "application/json" },
      redirect: "error",
      // The default transcription mode returns no steps on silence. Smart mode may invent speech.
      body: JSON.stringify({
        model,
        // The Interactions API lists the audio-only MP4 container as audio/m4a.
        input: [{ type: "audio", mime_type: mimeType === "audio/mp4" ? "audio/m4a" : mimeType, data: audio.toString("base64") }],
        store: false,
      }),
    }, response => {
      upstreamStatus = response.status;
      return readTranscription(response);
    }, {
      signal: combined, deadlineAt: start + TRANSCRIBE_TIMEOUT_MS, minRemainingMs: 1_000, maxAttempts: 3, logErrors: false,
      onAttempt(attempt) {
        attempts = attempt;
        requestId = undefined;
        upstreamStatus = undefined;
        upstreamCode = undefined;
      },
      onRequestId(id) { requestId = id; },
      // Cancellation during backoff still belongs to the last completed attempt.
      onRetry(error) {
        upstreamStatus = error.status ?? upstreamStatus;
        requestId = error.requestId ?? requestId;
        upstreamCode = error.code ?? error.type;
      },
    });
    combined.throwIfAborted();
    textChars = text.length;
    outcome = text ? "completed" : "silence";
    return text;
  } catch (error) {
    signal.throwIfAborted();
    failure = timeout.aborted ? new UpstreamError({ provider: "gemini", category: "timeout", retryable: false })
      : error instanceof UpstreamError ? error : undefined;
    throw failure ?? error;
  } finally {
    if (combined.aborted) outcome = signal.aborted ? "aborted" : "timeout";
    const id = failure?.requestId ?? requestId;
    const code = failure?.code ?? failure?.type ?? upstreamCode;
    logHarness("voice.transcribe", {
      model, mimeType, bytes: audio.length, durationMs: Date.now() - start, outcome, textChars,
      ...(outcome === "failed" || combined.aborted ? {
        attempts, errorCategory: failure?.category ?? (signal.aborted ? "aborted" : "unknown"),
        upstreamStatus: failure?.status ?? upstreamStatus,
        upstreamCode: code && safeCode.test(code) ? code : undefined,
        requestId: id && safeRequestId.test(id) ? id : undefined,
      } : {}),
    });
  }
}
