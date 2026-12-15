import { optionalEnv, requireEnv } from "@/lib/env";
import { extractGeminiText } from "@/lib/gemini-interactions";
import { logHarness } from "@/lib/harness-log";
import { fetchUpstream } from "@/lib/upstream-fetch";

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

export async function transcribeVoice(audio: Buffer, mimeType: NonNullable<ReturnType<typeof sniffAudio>>, signal: AbortSignal) {
  const base = (optionalEnv("GEMINI_BASE_URL") || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const versioned = /\/v\d+[a-z0-9]*$/i.test(base) ? base : base + "/v1beta";
  const model = optionalEnv("GEMINI_TRANSCRIBE_MODEL")?.trim() || "gemini-transcribe-1";
  const start = Date.now();
  const timeout = AbortSignal.timeout(45_000);
  const combined = AbortSignal.any([signal, timeout]);
  let outcome = "failed";
  let textChars = 0;
  try {
    combined.throwIfAborted();
    const response = await fetchUpstream("gemini", versioned + "/interactions", {
      method: "POST",
      headers: { "x-goog-api-key": requireEnv("GEMINI_API_KEY"), "Content-Type": "application/json" },
      redirect: "error",
      // The default transcription mode returns no steps on silence. Smart mode may invent speech.
      body: JSON.stringify({
        model,
        input: [{ type: "audio", mime_type: mimeType, data: audio.toString("base64") }],
        store: false,
      }),
    }, { signal: combined, maxAttempts: 2, logErrors: false });
    const data = await response.json();
    combined.throwIfAborted();
    if (data?.status !== "completed") throw new Error("Incomplete transcription");
    const text = extractGeminiText(data).trim();
    textChars = text.length;
    outcome = text ? "completed" : "silence";
    return text;
  } finally {
    if (combined.aborted) outcome = signal.aborted ? "aborted" : "timeout";
    logHarness("voice.transcribe", { model, mimeType, bytes: audio.length, durationMs: Date.now() - start, outcome, textChars });
  }
}
