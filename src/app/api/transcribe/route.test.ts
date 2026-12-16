import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_VOICE_AUDIO_BYTES } from "@/lib/voice-text";
import { UPSTREAM_ERROR_SENTENCES, UpstreamError } from "@/lib/upstream-fetch";

const mocks = vi.hoisted(() => ({ after: vi.fn(), user: vi.fn(), consume: vi.fn(), refund: vi.fn(), transcribe: vi.fn() }));
vi.mock("next/server", async (load) => ({ ...(await load<typeof import("next/server")>()), after: mocks.after }));
vi.mock("@/lib/auth", () => ({ getOrCreateUser: mocks.user }));
vi.mock("@/lib/prisma", () => ({ prisma: {}, databaseSchema: "notefable" }));
vi.mock("@/lib/usage-limits", async (load) => ({
  ...(await load<typeof import("@/lib/usage-limits")>()),
  clientNetworkKey: () => "ip:test",
  consumeVoiceQuota: mocks.consume,
  refundUsage: mocks.refund,
}));
vi.mock("@/lib/voice-transcribe", async (load) => ({
  ...(await load<typeof import("@/lib/voice-transcribe")>()),
  transcribeVoice: mocks.transcribe,
}));
import { POST } from "./route";
import { POST as live } from "./live/route";

const origin = "https://app.notefable.com";
// Mono 8-bit PCM. Use a real container so both signature and duration checks run.
function wav(samples: number, rate = 8000) {
  const header = Buffer.alloc(44);
  header.write("RIFF");
  header.writeUInt32LE(samples + 36, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write("data", 36);
  header.writeUInt32LE(samples, 40);
  return new Blob([header, new Uint8Array(samples)], { type: "audio/mpeg" });
}
const recording = wav(8000);
const guest = { id: "user", googleSub: null };
const ticket = { buckets: [{ key: "user:user", kind: "voice", day: "2026-12-14" }] };

function request(audio: Blob | string | null = recording, headers = {}, signal?: AbortSignal) {
  const body = new FormData();
  if (audio !== null) body.append("audio", audio);
  return new Request(origin + "/api/transcribe", { method: "POST", body, headers: { host: "app.notefable.com", ...headers }, signal });
}

describe("POST /api/transcribe", () => {
  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "fake-key");
    mocks.user.mockResolvedValue(guest);
    mocks.consume.mockResolvedValue(ticket);
    mocks.transcribe.mockResolvedValue("Hello!");
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses the detected container and returns only the transcript to a same-origin browser", async () => {
    const req = request(recording, { origin });
    const response = await POST(req);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ text: "Hello!" });
    expect(mocks.consume).toHaveBeenCalledWith(guest, "ip:test");
    expect(mocks.transcribe).toHaveBeenCalledWith(Buffer.from(await recording.arrayBuffer()), "audio/wav", req.signal);
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("accepts native requests without an Origin, and returns empty text for silence", async () => {
    mocks.transcribe.mockResolvedValueOnce("");
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "" });
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("rejects a cross-origin browser request before reading audio", async () => {
    const req = request(recording, { origin: "https://example.org" });
    const response = await POST(req);
    expect(response.status).toBe(403);
    expect(req.bodyUsed).toBe(false);
    expect(mocks.user).not.toHaveBeenCalled();
  });

  it.each([{ "x-notefable-ai-consent": "denied" }, { cookie: "notefable_ai_consent=denied" }])("honors AI sharing opt-out %j", async (headers) => {
    const response = await POST(request(recording, headers));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "ai_consent_required" });
    expect(mocks.transcribe).not.toHaveBeenCalled();
  });

  it("returns 503 before reading audio if no Gemini key is configured", async () => {
    vi.stubEnv("GEMINI_API_KEY", " ");
    const req = request();
    const response = await POST(req);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "Voice input is not configured." });
    expect(req.bodyUsed).toBe(false);
    expect(mocks.user).not.toHaveBeenCalled();
  });

  it.each([
    [null, 400, "No audio was recorded."],
    ["text", 400, "No audio was recorded."],
    [new Blob(), 400, "No audio was recorded."],
    [new Blob(["....ftypavif"], { type: "audio/mp4" }), 400, "Unsupported audio format."],
    [new Blob(["OggS..."]), 400, "Unsupported audio format."],
    [new Blob(["fake"], { type: "audio/webm" }), 400, "Unsupported audio format."],
    [new Blob([new Uint8Array(MAX_VOICE_AUDIO_BYTES + 1)]), 413, "Recording is too long. Please keep it under 5 minutes."],
  ] as const)("rejects invalid audio %j with %i before counting it", async (audio, status, error) => {
    const response = await POST(request(audio));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error });
    expect(mocks.user).not.toHaveBeenCalled();
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
  });

  it("accepts a recording exactly at the byte limit", async () => {
    const audio = wav(MAX_VOICE_AUDIO_BYTES - 44, 16000);
    expect((await POST(request(audio))).status).toBe(200);
  });

  it("checks duration before counting a small but overlong recording", async () => {
    const response = await POST(request(wav(301 * 8000)));
    expect(response.status).toBe(413);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect((await POST(request(wav(300 * 8000)))).status).toBe(200);
  });

  it("handles malformed multipart bodies", async () => {
    const response = await POST(request(recording, { "content-type": "multipart/form-data" }));
    expect(response.status).toBe(400);
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it.each([
    [guest, "guest", "You've used today's free voice inputs. Sign in for more, or try again tomorrow."],
    [{ ...guest, appleSub: "apple" }, "member", "You've used today's voice inputs. Try again tomorrow."],
    [{ ...guest, plan: "PRO" }, "pro", "You've used today's voice inputs. Try again tomorrow."],
  ] as const)("rejects exhausted quota for %j", async (user, tier, error) => {
    mocks.user.mockResolvedValueOnce(user);
    mocks.consume.mockResolvedValueOnce(null);
    const response = await POST(request());
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error, code: "voice_limit", tier });
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it("refunds a provider failure without leaking the upstream error", async () => {
    mocks.transcribe.mockRejectedValueOnce(new Error("private details, fake-key"));
    const response = await POST(request());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Could not transcribe audio. Please try again." });
    expect(mocks.refund).toHaveBeenCalledExactlyOnceWith(ticket);
  });

  it.each([
    ["config", 503], ["busy", 503], ["rate_limited", 503], ["timeout", 504], ["network", 502], ["server", 502],
  ] as const)("refunds %s once and returns only its translated sentence", async (category, status) => {
    mocks.transcribe.mockRejectedValueOnce(new UpstreamError({
      provider: "gemini", category, retryable: false, raw: "private", message: "secret",
    }));
    const response = await POST(request());
    expect(response.status).toBe(status);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: UPSTREAM_ERROR_SENTENCES[category] });
    expect(mocks.refund).toHaveBeenCalledExactlyOnceWith(ticket);
  });

  it("keeps the invocation alive through a refund when canceled during reservation", async () => {
    const abort = new AbortController();
    const refund = Promise.withResolvers<void>();
    const refundStarted = Promise.withResolvers<void>();
    mocks.consume.mockImplementationOnce(async () => { abort.abort(); return ticket; });
    mocks.refund.mockImplementationOnce(() => {
      refundStarted.resolve();
      return refund.promise;
    });
    const response = POST(request(recording, {}, abort.signal));
    await refundStarted.promise;
    expect(mocks.transcribe).not.toHaveBeenCalled();
    expect(mocks.after).toHaveBeenCalledOnce();
    const cleanup = mocks.after.mock.calls[0][0] as Promise<void>;
    const settled = vi.fn();
    void cleanup.then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
    refund.resolve();
    expect((await response).status).toBe(499);
    expect(settled).toHaveBeenCalledOnce();
  });

  it("refunds a canceled request even if transcription finished", async () => {
    const abort = new AbortController();
    mocks.transcribe.mockImplementationOnce(async () => {
      abort.abort();
      return "too late";
    });
    const response = await POST(request(recording, {}, abort.signal));
    expect(response.status).toBe(499);
    expect(await response.text()).not.toContain("too late");
    expect(mocks.refund).toHaveBeenCalledExactlyOnceWith(ticket);
  });
});

describe("POST /api/transcribe/live", () => {
  const upstream = vi.fn();
  const liveRequest = (headers = {}, signal?: AbortSignal) => new Request(origin + "/api/transcribe/live", {
    method: "POST", headers: { host: "app.notefable.com", ...headers }, signal,
  });

  beforeEach(() => {
    vi.stubEnv("GEMINI_API_KEY", "private-google-key");
    vi.stubEnv("GEMINI_BASE_URL", "");
    vi.stubGlobal("fetch", upstream);
    mocks.user.mockResolvedValue(guest);
    mocks.consume.mockResolvedValue(ticket);
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("issues a one-use transcription-only session without revealing the server key", async () => {
    upstream.mockResolvedValue(Response.json({ name: "auth_tokens/a+b=", extra: "private-google-key" }));
    const start = Date.now();
    const response = await live(liveRequest({ origin }));
    expect(response.headers.get("cache-control")).toBe("no-store");
    const session = await response.json();
    expect(JSON.stringify(session)).not.toContain("private-google-key");
    const url = new URL(session.url);
    expect(url.origin).toBe("wss://generativelanguage.googleapis.com");
    expect(url.pathname).toMatch(/v1beta.GenerativeService.BidiGenerateContentConstrained$/);
    expect(url.searchParams.get("access_token")).toBe("auth_tokens/a+b=");
    const [endpoint, options] = upstream.mock.calls[0];
    expect(endpoint).toBe("https://generativelanguage.googleapis.com/v1beta/auth_tokens");
    expect(options.headers["x-goog-api-key"]).toBe("private-google-key");
    const body = JSON.parse(options.body);
    expect(body.uses).toBe(1);
    expect(Date.parse(body.newSessionExpireTime) - start).toBeLessThan(31_000);
    expect(Date.parse(body.expireTime) - start).toBeLessThan(311_000);
    expect(body.bidiGenerateContentSetup).toEqual(session.setup);
    expect(session.setup).toEqual({
      model: "models/gemini-transcribe-live-1",
      inputAudioTranscription: { mode: "VERBATIM" },
      generationConfig: { responseModalities: ["TEXT"] },
    });
    expect(mocks.consume).toHaveBeenCalledWith(guest, "ip:test");
    expect(mocks.refund).not.toHaveBeenCalled();
  });

  it.each([{ origin: "https://other.example" }, { cookie: "notefable_ai_consent=denied" },
    { "x-notefable-ai-consent": "denied" }])("blocks unauthorized requests %j", async headers => {
    expect((await live(liveRequest(headers))).status).toBe(403);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not route around a configured proxy", async () => {
    vi.stubEnv("GEMINI_BASE_URL", "https://proxy.example");
    expect((await live(liveRequest())).status).toBe(503);
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects exhausted quota before minting credentials", async () => {
    mocks.consume.mockResolvedValue(null);
    const response = await live(liveRequest());
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({ code: "voice_limit", tier: "guest" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each([200, 429, 503])("refunds malformed or unavailable credentials (%i)", async status => {
    mocks.refund.mockResolvedValue(true);
    upstream.mockResolvedValue(Response.json({ name: "sensitive" }, { status }));
    const response = await live(liveRequest());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "voice_batch", error: expect.any(String) });
    expect(mocks.refund).toHaveBeenCalledWith(ticket);
  });

  it("does not authorize another charge after an incomplete refund", async () => {
    upstream.mockRejectedValue(new Error("unavailable"));
    mocks.refund.mockResolvedValue(false);
    const response = await live(liveRequest());
    expect(response.status).toBe(502);
    expect(await response.json()).not.toHaveProperty("code");
  });

  it("refunds cancellation before credential delivery", async () => {
    const controller = new AbortController();
    upstream.mockImplementation(() => {
      controller.abort();
      return Response.json({ name: "auth_tokens/a" });
    });
    expect((await live(liveRequest({}, controller.signal))).status).toBe(499);
    expect(mocks.refund).toHaveBeenCalledWith(ticket);
  });
});
