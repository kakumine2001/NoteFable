import { ADTS, BufferSource, FLAC, Input, MP3, MP4, OGG, WAVE, WEBM } from "mediabunny";
import { MAX_VOICE_DURATION_SEC } from "./voice-text";

// Browser MediaRecorder can omit duration metadata. Read the audio packet timeline
// in memory, without decoding samples or trusting the filename or MIME header.
export async function checkVoiceDuration(audio: Uint8Array): Promise<"ok" | "invalid" | "too-long"> {
  const input = new Input({ source: new BufferSource(audio), formats: [WEBM, OGG, MP4, WAVE, FLAC, MP3, ADTS] });
  try {
    const tracks = await input.getTracks();
    if (tracks.length !== 1 || !tracks[0].isAudioTrack()) return "invalid";
    const track = tracks[0];
    const duration = (await track.computeDuration()) - (await track.getFirstTimestamp());
    if (!Number.isFinite(duration) || duration <= 0) return "invalid";
    // AAC/Opus priming and the last encoded frame extend a 300 s take slightly.
    const padding = (await input.getFormat()) === WAVE ? 0 : 0.25;
    return duration > MAX_VOICE_DURATION_SEC + padding ? "too-long" : "ok";
  } catch {
    return "invalid";
  } finally {
    input.dispose();
  }
}
