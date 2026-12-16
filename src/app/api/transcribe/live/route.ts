import { optionalEnv, requireEnv } from "@/lib/env";
import { msg } from "@/lib/i18n/translate";
import { checkVoiceRequest, fail, withVoiceQuota } from "../voice-request";

const google = "https://generativelanguage.googleapis.com";
const socket = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
const setup = {
  model: "models/gemini-transcribe-live-1",
  generationConfig: { responseModalities: ["TEXT"] },
  inputAudioTranscription: { mode: "VERBATIM" },
};

export async function POST(request: Request) {
  const denied = checkVoiceRequest(request);
  if (denied) return denied;
  // Never bypass a configured proxy by streaming user audio directly to Google.
  const base = optionalEnv("GEMINI_BASE_URL")?.replace(/\/+$/, "");
  if (base && base !== google && base !== google + "/v1beta") {
    return fail(503, msg("Voice input is not configured."));
  }

  return withVoiceQuota(request, async () => {
    const now = Date.now();
    const response = await fetch(google + "/v1beta/auth_tokens", {
      method: "POST",
      headers: { "x-goog-api-key": requireEnv("GEMINI_API_KEY"), "Content-Type": "application/json" },
      body: JSON.stringify({
        uses: 1,
        newSessionExpireTime: new Date(now + 30_000),
        expireTime: new Date(now + 310_000),
        bidiGenerateContentSetup: setup,
      }),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Live transcription unavailable");
    }
    const name = (await response.json())?.name;
    if (typeof name !== "string" || !/^auth_tokens\/\S+$/.test(name)) throw new Error("Invalid live token");
    // A delivered credential can incur usage even when the draft is discarded.
    return { url: socket + "?access_token=" + encodeURIComponent(name), setup };
  });
}
