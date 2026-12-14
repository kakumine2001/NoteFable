import { after } from "next/server";
import { aiConsentRequiredResponse, isThirdPartyAiOptedOutRequest } from "@/lib/ai-consent";
import { getOrCreateUser } from "@/lib/auth";
import { msg } from "@/lib/i18n/translate";
import { isSameOrigin } from "@/lib/native-google-login";
import { clientNetworkKey, consumeVoiceQuota, refundUsage, usageTier, type UsageTicket } from "@/lib/usage-limits";
import { checkVoiceDuration } from "@/lib/voice-duration";
import { MAX_VOICE_AUDIO_BYTES } from "@/lib/voice-text";
import { isVoiceInputConfigured, sniffAudio, transcribeVoice } from "@/lib/voice-transcribe";

export const maxDuration = 60;

const noStore = { "Cache-Control": "no-store" };
const tooLong = msg("Recording is too long. Please keep it under 5 minutes.");

function fail(status: number, error: string) {
  return Response.json({ error }, { status, headers: noStore });
}

export async function POST(request: Request) {
  if (!isSameOrigin(request.headers.get("origin"), request.headers.get("host"))) return fail(403, msg("Forbidden."));
  if (isThirdPartyAiOptedOutRequest(request)) return aiConsentRequiredResponse();
  if (!isVoiceInputConfigured()) return fail(503, msg("Voice input is not configured."));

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

  // getOrCreateUser issues the signed device cookie on a first visit or a stale account link.
  const user = await getOrCreateUser();
  if (request.signal.aborted) return fail(499, msg("Could not transcribe audio. Please try again."));

  // Vercel may terminate an invocation on disconnect. Protect the reservation and
  // any refund, including when the client disconnects during the database call.
  const cleanup = Promise.withResolvers<void>();
  after(cleanup.promise);
  let ticket: UsageTicket | null = null;
  try {
    ticket = await consumeVoiceQuota(user, clientNetworkKey(request));
    if (!ticket) {
      const tier = usageTier(user);
      const error = tier === "guest"
        ? msg("You've used today's free voice inputs. Sign in for more, or try again tomorrow.")
        : msg("You've used today's voice inputs. Try again tomorrow.");
      return Response.json({ error, code: "voice_limit", tier }, { status: 429, headers: noStore });
    }
    request.signal.throwIfAborted();
    const text = await transcribeVoice(buffer, mimeType, request.signal);
    request.signal.throwIfAborted();
    return Response.json({ text }, { headers: noStore });
  } catch {
    if (ticket) await refundUsage(ticket);
    return fail(request.signal.aborted ? 499 : 502, msg("Could not transcribe audio. Please try again."));
  } finally {
    cleanup.resolve();
  }
}
