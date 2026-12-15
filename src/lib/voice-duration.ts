import { ADTS, BufferSource, FLAC, Input, MP3, MP4, OGG, WAVE, WEBM } from "mediabunny";
import { MAX_VOICE_DURATION_SEC } from "./voice-text";

// A demuxer can stop at the first recording and report its duration even when
// another logical stream follows it. Walk framing only, bounded by the 4 MiB upload.
function singleRecording(audio: Uint8Array, format: typeof OGG | typeof WEBM | typeof MP4) {
  const bytes = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength);
  if (format === OGG) {
    for (let pos = 0; pos < bytes.length;) {
      if (pos + 27 > bytes.length || bytes.readUInt32BE(pos) !== 0x4f676753) return false; // OggS
      if (pos && ((bytes[pos + 5] & 2) || bytes.readUInt32LE(pos + 14) !== bytes.readUInt32LE(14))) return false;
      const segments = bytes[pos + 26];
      pos += 27;
      if (pos + segments > bytes.length) return false;
      let size = 0;
      for (let i = 0; i < segments; i++) size += bytes[pos++];
      pos += size;
      if (pos > bytes.length) return false;
    }
  } else if (format === WEBM) {
    // Streaming WebM segments can have unknown lengths. The EBML header
    // itself has a variable-width size, including any padding before DocType.
    const header = Buffer.from([0x1a, 0x45, 0xdf, 0xa3]);
    for (let pos = bytes.indexOf(header, 4); pos !== -1; pos = bytes.indexOf(header, pos + 4)) {
      const first = bytes[pos + 4];
      if (!first) continue;
      const width = Math.clz32(first) - 23; // Leading zero bits in the first byte, plus the marker bit.
      if (pos + 4 + width > bytes.length) continue;
      let size = first & (0xff >> width);
      for (let i = 1; i < width; i++) size = size * 256 + bytes[pos + 4 + i];
      const next = pos + 4 + width + size;
      if (next + 4 <= bytes.length && bytes.readUInt32BE(next) === 0x18538067) return false; // Segment
    }
  } else {
    // Fragmented MP4 has multiple moof/mdat pairs, but a single file header and moov box.
    let seenMoov = false;
    for (let pos = 0; pos + 8 <= bytes.length;) {
      const box = bytes.readUInt32BE(pos + 4);
      if (pos && box === 0x66747970) return false; // ftyp
      if (box === 0x6d6f6f76) { // moov
        if (seenMoov) return false;
        seenMoov = true;
      }
      const size = bytes.readUInt32BE(pos);
      if (size === 0) break; // Last box extends to EOF.
      if (size === 1 && pos + 16 > bytes.length) return false;
      const length = size === 1 ? Number(bytes.readBigUInt64BE(pos + 8)) : size;
      if (length < (size === 1 ? 16 : 8) || length > bytes.length - pos) return false;
      pos += length;
    }
  }
  return true;
}

// Browser MediaRecorder can omit duration metadata. Read the audio packet timeline
// in memory, without decoding samples or trusting the filename or MIME header.
export async function checkVoiceDuration(audio: Uint8Array): Promise<"ok" | "invalid" | "too-long"> {
  const input = new Input({ source: new BufferSource(audio), formats: [WEBM, OGG, MP4, WAVE, FLAC, MP3, ADTS] });
  try {
    const format = await input.getFormat();
    if ((format === OGG || format === WEBM || format === MP4) && !singleRecording(audio, format)) return "invalid";
    const tracks = await input.getTracks();
    if (tracks.length !== 1 || !tracks[0].isAudioTrack()) return "invalid";
    const track = tracks[0];
    const duration = (await track.computeDuration()) - (await track.getFirstTimestamp());
    if (!Number.isFinite(duration) || duration <= 0) return "invalid";
    // AAC/Opus priming and the last encoded frame extend a 300 s take slightly.
    const padding = format === WAVE ? 0 : 0.25;
    return duration > MAX_VOICE_DURATION_SEC + padding ? "too-long" : "ok";
  } catch {
    return "invalid";
  } finally {
    input.dispose();
  }
}
