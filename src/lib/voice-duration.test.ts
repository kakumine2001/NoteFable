import {
  BufferTarget, EncodedAudioPacketSource, EncodedPacket, Mp4OutputFormat, OggOutputFormat, Output,
  type OutputFormat, WebMOutputFormat,
} from "mediabunny";
import { describe, expect, it } from "vitest";
import { checkVoiceDuration } from "./voice-duration";

// Mux 200 ms of real Opus silence without depending on a system encoder or any audio files.
async function recording(format: OutputFormat, tracks = 1) {
  const output = new Output({ format, target: new BufferTarget() });
  const sources = Array.from({ length: tracks }, () => new EncodedAudioPacketSource("opus"));
  for (const source of sources) output.addAudioTrack(source);
  await output.start();
  for (let i = 0; i < 10; i++) {
    for (const source of sources) {
      await source.add(new EncodedPacket(Uint8Array.of(0xf8, 0xff, 0xfe), "key", i * 0.02, 0.02), {
        decoderConfig: {
          codec: "opus", sampleRate: 48_000, numberOfChannels: 1,
          description: Uint8Array.of(...Buffer.from("OpusHead"), 1, 1, 0, 0, 0x80, 0xbb, 0, 0, 0, 0, 0),
        },
      });
    }
  }
  await output.finalize();
  return Buffer.from(output.target.buffer!);
}

describe("checkVoiceDuration", () => {
  it.each([
    ["WebM", new WebMOutputFormat()],
    ["streaming WebM", new WebMOutputFormat({ appendOnly: true })],
    ["Ogg", new OggOutputFormat()],
    ["MP4", new Mp4OutputFormat()],
    ["fragmented MP4", new Mp4OutputFormat({ fastStart: "fragmented" })],
  ] as const)("accepts a short %s take but rejects a hidden second recording", async (_, format) => {
    const take = await recording(format);
    await expect(checkVoiceDuration(take)).resolves.toBe("ok");
    await expect(checkVoiceDuration(Buffer.concat([take, take]))).resolves.toBe("invalid");
  });

  it("rejects multiple audio tracks", async () => {
    await expect(checkVoiceDuration(await recording(new Mp4OutputFormat(), 2))).resolves.toBe("invalid");
  });

  it("rejects a second MP4 moov box even without a second ftyp and rejects truncated 64-bit box headers", async () => {
    const take = await recording(new Mp4OutputFormat());
    const ftypSize = take.readUInt32BE(0);
    await expect(checkVoiceDuration(Buffer.concat([take, take.subarray(ftypSize)]))).resolves.toBe("invalid");
    const truncated = Buffer.alloc(12);
    truncated.writeUInt32BE(1, 0);
    truncated.write("free", 4, "ascii");
    await expect(checkVoiceDuration(Buffer.concat([take, truncated]))).resolves.toBe("invalid");
  });

  it("rejects a second streaming WebM even when EBML padding pushes DocType past byte 128", async () => {
    const take = await recording(new WebMOutputFormat({ appendOnly: true }));
    expect(take[4]).toBe(0x9f); // One-byte size encoding, 31-byte header payload.
    const padding = Buffer.concat(Array.from({ length: 16 }, () => Buffer.from([0xec, 0x86, 0, 0, 0, 0, 0, 0]))); // Void elements
    const size = Buffer.alloc(2);
    size.writeUInt16BE(0x4000 | (31 + padding.length));
    const padded = Buffer.concat([take.subarray(0, 4), size, padding, take.subarray(5)]);
    await expect(checkVoiceDuration(padded)).resolves.toBe("ok");
    await expect(checkVoiceDuration(Buffer.concat([take, padded]))).resolves.toBe("invalid");
  });
});
