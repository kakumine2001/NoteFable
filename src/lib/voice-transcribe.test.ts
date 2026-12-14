import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isVoiceInputConfigured, sniffAudio, transcribeVoice } from "./voice-transcribe";

describe("sniffAudio", () => {
  it.each([
    [Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), "audio/webm"],
    [Buffer.from("OggS"), "audio/ogg"],
    [Buffer.from("\0\0\0 ftypM4A "), "audio/mp4"],
    [Buffer.from("RIFF....WAVE"), "audio/wav"],
    [Buffer.from("fLaC"), "audio/flac"],
    [Buffer.from("ID3"), "audio/mpeg"],
    [Buffer.from([0xff, 0xfb, 0x90, 0x64]), "audio/mpeg"],
    [Buffer.from([0xff, 0xf3, 0x80, 0x00]), "audio/mpeg"],
    [Buffer.from([0xff, 0xf1, 0x50, 0x80, 0x01, 0x7f, 0xfc]), "audio/aac"],
    [Buffer.from([0xff, 0xf8, 0x50, 0x80, 0x01, 0x7f, 0xfc]), "audio/aac"],
  ] as const)("identifies %j as %s", (buffer, type) => {
    expect(sniffAudio(buffer)).toBe(type);
    expect(sniffAudio(new Uint8Array(buffer))).toBe(type);
  });

  it.each([
    Buffer.from("....ftyp"), Buffer.from("....ftypheic"), Buffer.from("....ftypavif"),
    Buffer.alloc(0), Buffer.from("audio/webm"), Buffer.from("ftypM4A "), Buffer.from("RIFF....WEBP"),
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from([0xff, 0xfb]), Buffer.alloc(8, 0xff),
    Buffer.from([0xff, 0xeb, 0x90, 0x64]), Buffer.from([0xff, 0xfb, 0x9c, 0x64]),
    Buffer.from([0xff, 0xe1, 0x50, 0x80]), Buffer.from([0xff, 0xf1, 0x3c, 0x80]),
  ])("rejects %j", (buffer) => {
    expect(sniffAudio(buffer)).toBeNull();
  });
});

describe("transcribeVoice", () => {
  const fetchMock = vi.fn<typeof fetch>();
  const audio = Buffer.from("OggSprivate");
  const run = (signal = new AbortController().signal) => transcribeVoice(audio, "audio/ogg", signal);

  beforeEach(() => {
    vi.stubEnv("GEMINI_BASE_URL", undefined);
    vi.stubEnv("GEMINI_API_KEY", "fake-key");
    vi.stubEnv("GEMINI_TRANSCRIBE_MODEL", undefined);
    vi.stubGlobal("fetch", fetchMock.mockReset());
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("sends only inline audio without generation_config and joins only output text", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    fetchMock.mockResolvedValueOnce(Response.json({ status: "completed", steps: [
      { type: "user_input", content: [{ type: "text", text: "ignored" }] },
      { type: "model_output", content: [{ type: "text", text: "  Hola, " }, { type: "audio" }] },
      { type: "model_output", content: [{ type: "text", text: "世界。" }, { type: "text", text: "  " }] },
    ] }));
    expect(isVoiceInputConfigured()).toBe(true);
    await expect(run()).resolves.toBe("Hola, 世界。");
    expect(timeout).toHaveBeenCalledWith(45_000);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/interactions");
    expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { "x-goog-api-key": "fake-key", "Content-Type": "application/json" } });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "gemini-transcribe-1",
      input: [{ type: "audio", mime_type: "audio/ogg", data: audio.toString("base64") }],
      store: false,
    });
    expect(JSON.parse(vi.mocked(console.info).mock.calls[0][0])).toEqual({
      evt: "voice.transcribe", model: "gemini-transcribe-1", mimeType: "audio/ogg", bytes: audio.length,
      durationMs: expect.any(Number), outcome: "completed", textChars: 9,
    });
  });

  it.each(["proxy/v1", "proxy/v1beta", "proxy"])("respects the configured version and treats missing steps as silence at %s", async (path) => {
    vi.stubEnv("GEMINI_BASE_URL", "https://example.org/" + path + "//");
    vi.stubEnv("GEMINI_TRANSCRIBE_MODEL", "  custom  ");
    fetchMock.mockResolvedValueOnce(Response.json({ status: "completed" }));
    await expect(run()).resolves.toBe("");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://example.org/" + (path === "proxy" ? "proxy/v1beta" : path) + "/interactions");
    expect(JSON.parse(String(init?.body)).model).toBe("custom");
    expect(console.info).toHaveBeenCalledWith(expect.stringContaining('"outcome":"silence"'));
  });

  it("limits retries to two attempts and never logs upstream content", async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: { message: "sensitive provider detail" } }, {
      status: 503, headers: { "retry-after-ms": "0" },
    }));
    await expect(run()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(console.error).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"outcome":"failed"'));
    expect(console.info).not.toHaveBeenCalledWith(expect.stringContaining("sensitive"));
  });

  it("rejects failed interactions even if a partial transcript exists", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ status: "failed", steps: [{ type: "model_output", content: [{ type: "text", text: "partial" }] }] }));
    await expect(run()).rejects.toThrow();
  });

  it("forwards cancellation and rejects a late result", async () => {
    const abort = new AbortController();
    fetchMock.mockImplementationOnce(async (_, init) => {
      abort.abort();
      expect(init?.signal?.aborted).toBe(true);
      return Response.json({ status: "completed" });
    });
    await expect(run(abort.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(console.info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"outcome":"aborted"'));
  });
});
