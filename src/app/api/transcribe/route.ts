import { msg } from "@/lib/i18n/translate";
import { checkVoiceRequest, fail, withVoiceQuota } from "./voice-request";
import { checkVoiceDuration } from "@/lib/voice-duration";
import { MAX_VOICE_AUDIO_BYTES } from "@/lib/voice-text";
import { sniffAudio, transcribeVoice } from "@/lib/voice-transcribe";

export const maxDuration = 60;

const tooLong = msg("Recording is too long. Please keep it under 5 minutes.");

export async function POST(request: Request) {
  const denied = checkVoiceRequest(request);
  if (denied) return denied;

  // Reject large bodies before parsing when a length is available, allowing multipart overhead.
  if (Number(request.headers.get("content-length")) > MAX_VOICE_AUDIO_BYTES + 256 * 1024) return fail(413, tooLong);
  const form = await request.formData().catch(() => null);
  const audio = form?.get("audio");
  if (!(audio instanceof Blob) || !audio.size) return fail(400, msg("No audio was recorded."));
  if (audio.size > MAX_VOICE_AUDIO_BYTES) return fail(413, tooLong);
  const buffer = Buffer.from(await audio.arrayBuffer());
  const mimeType = sniffAudio(buffer);
  const duration = mimeType && await checkVoiceDuration(buffer);
  if (!mimeType || duration === "invalid") return fail(400, msg("Unsupported audio format."));
  if (duration === "too-long") return fail(413, tooLong);

  return withVoiceQuota(request, async () => ({
    text: await transcribeVoice(buffer, mimeType, request.signal),
  }));
}
