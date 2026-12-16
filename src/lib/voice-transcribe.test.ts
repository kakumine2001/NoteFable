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
    vi.useRealTimers();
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

  it("sends the documented M4A MIME type for native and Safari audio-only MP4 recordings", async () => {
    const m4a = Buffer.from("\0\0\0 ftypM4A ");
    fetchMock.mockResolvedValueOnce(Response.json({ status: "completed" }));
    await transcribeVoice(m4a, "audio/mp4", new AbortController().signal);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).input).toEqual([
      { type: "audio", mime_type: "audio/m4a", data: m4a.toString("base64") },
    ]);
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

  it("limits retries to three attempts and never logs upstream content", async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: { message: "sensitive provider detail" } }, {
      status: 503, headers: { "retry-after-ms": "0" },
    }));
    await expect(run()).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(console.error).not.toHaveBeenCalled();
    expect(console.info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"outcome":"failed"'));
    expect(console.info).not.toHaveBeenCalledWith(expect.stringContaining("sensitive"));
    expect(JSON.parse(vi.mocked(console.info).mock.calls[0][0])).toMatchObject({
      attempts: 3, errorCategory: "busy", upstreamStatus: 503,
    });
  });

  it("fails fast on the AI Studio spending cap and logs only the safe diagnostic fields", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: {
      code: "too_many_requests", message: "Your project has exceeded its monthly spending cap. Private details",
    } }, { status: 429, headers: { "retry-after": "30", "x-goog-request-id": "req-123" } }));
    await expect(run()).rejects.toMatchObject({ category: "config", retryable: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(console.error).not.toHaveBeenCalled();
    expect(JSON.parse(vi.mocked(console.info).mock.calls[0][0])).toEqual({
      evt: "voice.transcribe", model: "gemini-transcribe-1", mimeType: "audio/ogg", bytes: audio.length,
      durationMs: expect.any(Number), outcome: "failed", textChars: 0,
      attempts: 1, errorCategory: "config", upstreamStatus: 429, upstreamCode: "too_many_requests", requestId: "req-123",
    });
  });

  it("shares one retry budget across HTTP, body read and truncated JSON failures", async () => {
    const headers = { "retry-after-ms": "0" };
    const broken = new Response(new ReadableStream({ start(controller) { controller.error(new Error("private")); } }), { headers });
    fetchMock.mockResolvedValueOnce(Response.json({}, { status: 503, headers }))
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(new Response('{"status":"completed","steps":["private', { headers: { "request-id": "req-last" } }));
    await expect(run()).rejects.toMatchObject({ category: "network", code: "invalid_json" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const log = vi.mocked(console.info).mock.calls[0][0];
    expect(JSON.parse(log)).toMatchObject({
      attempts: 3, errorCategory: "network", upstreamStatus: 200, upstreamCode: "invalid_json", requestId: "req-last",
    });
    expect(log).not.toContain("private");
    expect(console.error).not.toHaveBeenCalled();
  });

  it("retries a temporary failed interaction with Retry-After and returns only the completed result", async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValueOnce(Response.json({
      status: "failed", error: { code: "too_many_requests" },
      steps: [{ type: "model_output", content: [{ type: "text", text: "discard" }] }],
    }, { headers: { "retry-after": "2" } }))
      .mockResolvedValueOnce(Response.json({ status: "completed", steps: [
        { type: "model_output", content: [{ type: "text", text: "done" }] },
      ] }));
    const result = run();
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("done");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(fetchMock.mock.calls[1][1]?.signal);
  });

  it.each([
    [{ status: "failed", error: { code: "too_many_requests", message: "Monthly spending cap" } }, "config"],
    [{ status: "failed", error: { code: "private", message: "private" } }, "unknown"],
    [{ status: "failed", error: { status: "INVALID_ARGUMENT" } }, "invalid"],
    [{ status: "in_progress" }, "unknown"],
    [{ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: 13 }] }] }, "unknown"],
    [{ status: "completed", steps: [{ type: 13, content: [] }] }, "unknown"],
    [{ status: "completed", steps: [{ type: "model_output", content: [{ type: "text", text: "first" }, { type: 42, text: "second" }] }] }, "unknown"],
  ] as const)("rejects permanent or incomplete responses without replay: %j", async (data, category) => {
    fetchMock.mockResolvedValueOnce(Response.json(data, { headers: { "request-id": "private details", "x-should-retry": "true" } }));
    await expect(run()).rejects.toMatchObject({ category, retryable: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(console.info).not.toHaveBeenCalledWith(expect.stringContaining("private"));
    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not retry when the requested wait would exhaust the shared deadline", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 42_000);
      return new Response("{", { headers: { "retry-after": "4" } });
    });
    await expect(run()).rejects.toMatchObject({ code: "invalid_json" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("distinguishes the server deadline from client cancellation even when aborting a body read", async () => {
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const response = new Response();
    vi.spyOn(response, "json").mockImplementation(async () => { timeout.abort(); throw new TypeError("terminated"); });
    fetchMock.mockResolvedValueOnce(response);
    await expect(run()).rejects.toMatchObject({ category: "timeout" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(JSON.parse(vi.mocked(console.info).mock.calls[0][0])).toMatchObject({ outcome: "timeout", attempts: 1 });
  });

  it("lets cancellation interrupt body retry backoff without another upload", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    fetchMock.mockResolvedValueOnce(new Response("{"));
    const result = run(abort.signal);
    await vi.advanceTimersByTimeAsync(1);
    abort.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retains safe metadata from the last HTTP failure when cancelled during backoff", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    fetchMock.mockResolvedValueOnce(Response.json({ error: { status: "UNAVAILABLE", message: "private" } }, {
      status: 503, headers: { "x-goog-request-id": "last-id", "retry-after": "2" },
    }));
    const result = run(abort.signal);
    await vi.advanceTimersByTimeAsync(500);
    abort.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    const log = vi.mocked(console.info).mock.calls[0][0];
    expect(JSON.parse(log)).toMatchObject({
      outcome: "aborted", attempts: 1, errorCategory: "aborted", upstreamStatus: 503, upstreamCode: "UNAVAILABLE", requestId: "last-id",
    });
    expect(log).not.toContain("private");
  });

  it("logs allowlisted HTTP error status types when error.code is omitted", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ error: { status: "INVALID_ARGUMENT", message: "private input" } }, { status: 400 }));
    await expect(run()).rejects.toMatchObject({ category: "invalid", retryable: false });
    const log = vi.mocked(console.info).mock.calls[0][0];
    expect(JSON.parse(log)).toMatchObject({
      outcome: "failed", attempts: 1, errorCategory: "invalid", upstreamStatus: 400, upstreamCode: "INVALID_ARGUMENT",
    });
    expect(log).not.toContain("private");
  });

  it("rejects failed interactions even if a partial transcript exists", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ status: "failed", steps: [{ type: "model_output", content: [{ type: "text", text: "partial" }] }] }));
    await expect(run()).rejects.toThrow();
  });

  it.each(["failed", "completed"])("discards partial %s transcripts with platform errors and retries temporary failures", async status => {
    fetchMock.mockResolvedValueOnce(Response.json({
      status, errors: [{ code: "gateway_timeout", message: "private voice data" }],
      steps: [{ type: "model_output", content: [{ type: "text", text: "partial" }] }],
    }, { headers: { "retry-after-ms": "0" } }))
      .mockResolvedValueOnce(Response.json({ status: "completed", steps: [
        { type: "model_output", content: [{ type: "text", text: "complete" }] },
      ] }));
    await expect(run()).resolves.toBe("complete");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(console.info).not.toHaveBeenCalledWith(expect.stringContaining("private"));
    expect(console.error).not.toHaveBeenCalled();
  });

  it("does not upload audio again for an exhausted daily quota", async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: { code: "quota_exceeded", message: "private" } },
      { status: 429, headers: { "retry-after-ms": "0" } }));
    await expect(run()).rejects.toMatchObject({ category: "config", retryable: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(console.info).not.toHaveBeenCalledWith(expect.stringContaining("private"));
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
