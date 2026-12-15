import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  UPSTREAM_ERROR_SENTENCES, UpstreamError, fetchUpstream, hasTimeForRetry, parseStreamEvent, sleepUnlessAborted,
  upstreamNetworkError, upstreamStreamError,
} from "./upstream-fetch";
import { isTransientError } from "./transient-errors";

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const ok = () => new Response("data: {}\n\n", { status: 200 });

let fetchMock: ReturnType<typeof vi.fn>;
let sleep: ReturnType<typeof vi.fn<(ms: number, signal?: AbortSignal) => Promise<void>>>;
let logs: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  sleep = vi.fn(async () => {});
  logs = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const post = (options: Parameters<typeof fetchUpstream>[3] = {}) =>
  fetchUpstream("anthropic", "https://api.example.test/v1/messages", { method: "POST", body: "{}" }, { sleep, ...options });

describe("fetchUpstream", () => {
  it("waits and sends again after an overloaded 529, then returns the stream", async () => {
    fetchMock
      .mockResolvedValueOnce(json(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { "request-id": "req_1" }))
      .mockResolvedValueOnce(ok());
    const response = await post();
    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 1 回目の待ち時間は 500 ms にジッターを足したもの。
    expect(sleep.mock.calls[0][0]).toBeGreaterThanOrEqual(500);
    expect(sleep.mock.calls[0][0]).toBeLessThanOrEqual(625);
    const logged = JSON.parse(String(logs.mock.calls[0][0]));
    expect(logged).toMatchObject({ evt: "upstream.error", provider: "anthropic", category: "busy", status: 529, requestId: "req_1", phase: "request", attempt: 1 });
  });

  it("does not resend a 400 and says the conversation is too long when the prompt is", async () => {
    fetchMock.mockResolvedValueOnce(json(400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" } }));
    const error = await post().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).toMatchObject({ category: "context_too_long", retryable: false, status: 400 });
    // 利用者に見せるのは登録済みの文だけ。上流の生の文はログ用の raw にだけ残す。
    expect((error as Error).message).toBe(UPSTREAM_ERROR_SENTENCES.context_too_long);
    expect((error as UpstreamError).raw).toContain("prompt is too long");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("treats an exhausted quota 429 as a configuration problem and does not resend it", async () => {
    fetchMock.mockResolvedValueOnce(json(429, { error: { type: "insufficient_quota", code: "insufficient_quota", message: "You exceeded your current quota, org-secret" } }));
    const error = await fetchUpstream("openai", "https://api.example.test/v1/responses", { method: "POST" }, { sleep }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ provider: "openai", category: "config", retryable: false });
    expect((error as Error).message).not.toContain("org-secret");
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("treats Anthropic's low credit balance 400 as a configuration problem, not an invalid request", async () => {
    fetchMock.mockResolvedValueOnce(json(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits." } }));
    const error = await post().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ category: "config", retryable: false, status: 400, message: UPSTREAM_ERROR_SENTENCES.config });
    expect(fetchMock).toHaveBeenCalledOnce();
    // ほかの 400 は入力の誤りのまま。
    fetchMock.mockResolvedValueOnce(json(400, { type: "error", error: { type: "invalid_request_error", message: "messages: text content blocks must be non-empty" } }));
    await expect(post()).rejects.toMatchObject({ category: "invalid" });
  });

  it("classifies string_above_max_length as context_too_long only for prompt fields, not short request parameters", async () => {
    fetchMock.mockResolvedValueOnce(json(400, {
      error: {
        type: "invalid_request_error",
        code: "string_above_max_length",
        param: "prompt_cache_key",
        message: "Invalid 'prompt_cache_key': string too long. Expected a string with maximum length 64, but got a string with length 70 instead.",
      },
    }));
    await expect(fetchUpstream("openai", "https://api.example.test/v1/responses", { method: "POST" }, { sleep }))
      .rejects.toMatchObject({ category: "invalid", retryable: false, code: "string_above_max_length" });

    fetchMock.mockResolvedValueOnce(json(400, {
      error: {
        type: "invalid_request_error",
        code: "string_above_max_length",
        param: "input[0].content[0].text",
        message: "Invalid 'input[0].content[0].text': string too long.",
      },
    }));
    await expect(fetchUpstream("openai", "https://api.example.test/v1/responses", { method: "POST" }, { sleep }))
      .rejects.toMatchObject({ category: "context_too_long", retryable: false, code: "string_above_max_length" });

    fetchMock.mockResolvedValueOnce(json(400, {
      error: {
        type: "invalid_request_error",
        code: "string_above_max_length",
        message: "string too long.",
      },
    }));
    await expect(fetchUpstream("openai", "https://api.example.test/v1/responses", { method: "POST" }, { sleep }))
      .rejects.toMatchObject({ category: "context_too_long", retryable: false, code: "string_above_max_length" });
  });

  it("counts resends and reports the request id of the response that worked", async () => {
    fetchMock
      .mockResolvedValueOnce(json(500, { error: { type: "api_error", message: "boom" } }, { "request-id": "req_fail" }))
      .mockResolvedValueOnce(new Response("data: {}\n\n", { status: 200, headers: { "x-request-id": "req_ok" } }));
    const onRetry = vi.fn();
    const onRequestId = vi.fn();
    await post({ onRetry, onRequestId });
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onRequestId.mock.calls).toEqual([["req_ok"]]);
  });

  it("waits as long as retry-after asks when it is short", async () => {
    fetchMock.mockResolvedValueOnce(json(429, { error: { type: "rate_limit_error", message: "slow down" } }, { "retry-after": "2" })).mockResolvedValueOnce(ok());
    await post();
    expect(sleep).toHaveBeenCalledWith(2000, undefined);
  });

  it("gives up at once when retry-after is longer than the cap", async () => {
    fetchMock.mockResolvedValueOnce(json(429, { error: { type: "rate_limit_error", message: "slow down" } }, { "retry-after": "60" }));
    await expect(post()).rejects.toMatchObject({ category: "rate_limited", retryAfterMs: 60_000 });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("follows x-should-retry in both directions", async () => {
    fetchMock.mockResolvedValueOnce(json(500, { error: { type: "api_error", message: "x" } }, { "x-should-retry": "false" }));
    await expect(post()).rejects.toMatchObject({ category: "server" });
    expect(fetchMock).toHaveBeenCalledOnce();
    fetchMock.mockReset();
    fetchMock.mockResolvedValueOnce(json(409, { error: { type: "conflict", message: "x" } }, { "x-should-retry": "true" })).mockResolvedValueOnce(ok());
    await expect(post()).resolves.toBeInstanceOf(Response);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("resends after a dropped connection", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed", { cause: { code: "ECONNRESET" } })).mockResolvedValueOnce(ok());
    await post();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("sends at most maxAttempts times", async () => {
    fetchMock.mockImplementation(async () => json(503, { error: { message: "unavailable" } }));
    await expect(post()).rejects.toMatchObject({ category: "busy" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    fetchMock.mockClear();
    await expect(post({ maxAttempts: 1 })).rejects.toMatchObject({ category: "busy" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not resend when the answer deadline is near", async () => {
    fetchMock.mockImplementation(async () => json(503, { error: { message: "unavailable" } }));
    await expect(post({ deadlineAt: Date.now() + 10_000 })).rejects.toMatchObject({ category: "busy" });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(hasTimeForRetry(Date.now() + 120_000, 1000)).toBe(true);
    expect(hasTimeForRetry(undefined)).toBe(true);
  });

  it("does not start a new attempt after backoff resumes late", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1000);
    sleep.mockImplementationOnce(async () => { now.mockReturnValue(3200); });
    fetchMock.mockResolvedValueOnce(json(503, {}, { "retry-after": "2" }));
    await expect(post({ deadlineAt: 4100, minRemainingMs: 1000 })).rejects.toMatchObject({ category: "busy" });
    expect(sleep).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("stops waiting as soon as the answer is stopped", async () => {
    const abort = new AbortController();
    fetchMock.mockResolvedValueOnce(json(503, { error: { message: "unavailable" } }));
    const waiting = fetchUpstream("anthropic", "https://api.example.test", { method: "POST" }, {
      signal: abort.signal,
      sleep: (ms, signal) => { abort.abort(); return sleepUnlessAborted(ms, signal); },
    });
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("passes an abort from fetch through unchanged", async () => {
    const abort = new AbortController();
    abort.abort();
    fetchMock.mockRejectedValueOnce(new DOMException("Aborted", "AbortError"));
    await expect(post({ signal: abort.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("extracts x-goog-request-id and classifies Gemini RPC errors", async () => {
    fetchMock
      .mockResolvedValueOnce(json(503, { error: { code: 503, status: "UNAVAILABLE", message: "High demand" } }, { "x-goog-request-id": "goog_1" }))
      .mockResolvedValueOnce(new Response("data: {}\n\n", { status: 200, headers: { "x-goog-request-id": "goog_ok" } }));
    const onRequestId = vi.fn();
    await fetchUpstream("gemini", "https://generativelanguage.googleapis.com/v1/interactions", { method: "POST" }, { sleep, onRequestId });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(onRequestId).toHaveBeenCalledWith("goog_ok");

    fetchMock.mockResolvedValueOnce(json(400, { error: { status: "INVALID_ARGUMENT", message: "The input token count exceeds the maximum number of tokens allowed" } }));
    await expect(fetchUpstream("gemini", "https://generativelanguage.googleapis.com/v1/interactions", { method: "POST" }, { sleep }))
      .rejects.toMatchObject({ provider: "gemini", category: "context_too_long", retryable: false });

    fetchMock.mockResolvedValueOnce(json(429, { error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for prepaid credits" } }));
    await expect(fetchUpstream("gemini", "https://generativelanguage.googleapis.com/v1/interactions", { method: "POST" }, { sleep }))
      .rejects.toMatchObject({ provider: "gemini", category: "config", retryable: false });

    fetchMock.mockResolvedValueOnce(json(429, {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0",
      },
    }));
    await expect(fetchUpstream("gemini", "https://generativelanguage.googleapis.com/v1/interactions", { method: "POST" }, { sleep }))
      .rejects.toMatchObject({ provider: "gemini", category: "config", retryable: false });

    fetchMock.mockResolvedValueOnce(json(429, {
      error: {
        code: 429,
        status: "RESOURCE_EXHAUSTED",
        message: "You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://ai.google.dev/gemini-api/docs/rate-limits.",
      },
    }));
    await expect(fetchUpstream("gemini", "https://generativelanguage.googleapis.com/v1/interactions", { method: "POST" }, { sleep, maxAttempts: 1 }))
      .rejects.toMatchObject({ provider: "gemini", category: "rate_limited", retryable: true });

    fetchMock.mockResolvedValueOnce(json(429, { error: { status: "RESOURCE_EXHAUSTED", message: "Rate limit exceeded" } }));
    await expect(fetchUpstream("gemini", "https://generativelanguage.googleapis.com/v1/interactions", { method: "POST" }, { sleep, maxAttempts: 1 }))
      .rejects.toMatchObject({ provider: "gemini", category: "rate_limited", retryable: true });

    fetchMock.mockResolvedValueOnce(json(400, { error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key.", details: [{ reason: "API_KEY_INVALID" }] } }));
    await expect(fetchUpstream("gemini", "https://generativelanguage.googleapis.com/v1/interactions", { method: "POST" }, { sleep }))
      .rejects.toMatchObject({ provider: "gemini", category: "config", retryable: false, code: "API_KEY_INVALID" });
  });

  it.each([
    ["too_many_requests", "Your project has exceeded its monthly spending cap. Please go to AI Studio at https://aistudio.google.com/spend to manage your project spend cap."],
    ["RESOURCE_EXHAUSTED", "Monthly spend limit reached"],
    ["PROJECT_SPEND_CAP_EXCEEDED", "Quota exceeded"],
  ])("does not retry Gemini hard quota %s even with a retry hint", async (code, message) => {
    const event = { error: { code, message } };
    fetchMock.mockResolvedValueOnce(json(429, event, { "x-should-retry": "true" }));
    await expect(fetchUpstream("gemini", "https://api.example.test", {}, { sleep }))
      .rejects.toMatchObject({ category: "config", retryable: false, code });
    expect(upstreamStreamError("gemini", event)).toMatchObject({ category: "config", retryable: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("does not show an HTML error page to the user", async () => {
    fetchMock.mockImplementation(async () => new Response("<html><body>Bad gateway</body></html>", { status: 502 }));
    const error = await post({ maxAttempts: 1 }).catch((caught: unknown) => caught) as UpstreamError;
    expect(error).toMatchObject({ category: "server", raw: "HTML error page" });
    expect(error.message).toBe(UPSTREAM_ERROR_SENTENCES.server);
  });
});

describe("upstream error classification", () => {
  it.each([
    ["Anthropic overloaded", "anthropic", { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "busy", true],
    ["Anthropic api_error", "anthropic", { type: "error", error: { type: "api_error", message: "Internal" } }, "server", true],
    ["Responses top-level server_error", "openai", { type: "error", code: "server_error", message: "boom" }, "server", true],
    ["Responses nested context error", "openai", { type: "error", error: { type: "invalid_request_error", code: "context_length_exceeded", message: "too long" } }, "context_too_long", false],
    ["Responses response.failed rate limit", "openai", { type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "slow" } } }, "rate_limited", true],
    ["Anthropic prompt too long in the stream", "anthropic", { type: "error", error: { type: "invalid_request_error", message: "prompt is too long" } }, "context_too_long", false],
    ["Gemini UNAVAILABLE in stream", "gemini", { event_type: "error", error: { status: "UNAVAILABLE", message: "overloaded" } }, "busy", true],
    ["Gemini DEADLINE_EXCEEDED in stream", "gemini", { event_type: "error", error: { status: "DEADLINE_EXCEEDED", message: "deadline" } }, "timeout", true],
    ["Gemini RPM RESOURCE_EXHAUSTED in stream", "gemini", { event_type: "error", error: { status: "RESOURCE_EXHAUSTED", message: "You exceeded your current quota, please check your plan and billing details." } }, "rate_limited", true],
    ["Gemini prepaid RESOURCE_EXHAUSTED in stream", "gemini", { event_type: "error", error: { status: "RESOURCE_EXHAUSTED", message: "Quota exceeded for prepaid credits" } }, "config", false],
    ["Gemini plural spending limits in stream", "gemini", { error: { code: "too_many_requests", message: "Project exceeded monthly spending limits" } }, "config", false],
    ["Gemini temporary interaction limit", "gemini", { error: { code: "too_many_requests", message: "Please slow down" } }, "rate_limited", true],
    ["Gemini numeric interaction failure", "gemini", { error: { code: 503 } }, "busy", true],
    ["OpenAI stream error mentioning billing without quota code", "openai", { type: "error", error: { message: "Temporary billing telemetry hiccup" } }, "unknown", false],
    ["unknown error", "openai", { type: "error", error: { message: "weird" } }, "unknown", false],
  ] as const)("classifies %s", (_, provider, event, category, retryable) => {
    expect(upstreamStreamError(provider, event)).toMatchObject({ category, retryable });
  });

  it("turns dropped connections into network errors and leaves other errors alone", () => {
    expect(upstreamNetworkError("openai", new TypeError("terminated"))).toMatchObject({ category: "network", retryable: true });
    expect(upstreamNetworkError("openai", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).toMatchObject({ category: "network" });
    expect(upstreamNetworkError("openai", new Error("Cannot read properties of undefined"))).toBeNull();
    const known = new UpstreamError({ provider: "anthropic", category: "busy", retryable: true });
    expect(upstreamNetworkError("anthropic", known)).toBe(known);
  });

  // Prisma の例外の文は利用者の値を引用するので、文の言い回しでは一時的な失敗とみなさない（コードと cause だけ）。
  it("does not treat a Prisma error as temporary because its message quotes user text", () => {
    const quoting = Object.assign(new Error("Unique constraint failed on the fields: (`title`) value: 'socket hang up / fetch failed'"), {
      name: "PrismaClientKnownRequestError", code: "P2002", clientVersion: "7.0.0",
    });
    expect(isTransientError(quoting)).toBe(false);
    expect(upstreamNetworkError("openai", quoting)).toBeNull();
    expect(isTransientError(Object.assign(new Error("x"), { name: "PrismaClientKnownRequestError", code: "P1017", clientVersion: "7.0.0" }))).toBe(true);
    expect(isTransientError(Object.assign(new Error("x"), { name: "PrismaClientUnknownRequestError", clientVersion: "7.0.0", cause: { code: "ECONNRESET" } }))).toBe(true);
    expect(isTransientError(new Error("Connection terminated unexpectedly"))).toBe(true);
  });

  it("does not show the payload of a broken stream event", () => {
    const error = (() => { try { parseStreamEvent("deepseek", '{"delta":"private answer'); } catch (caught) { return caught; } })() as UpstreamError;
    expect(error).toMatchObject({ category: "network", retryable: true });
    expect(error.message).toBe(UPSTREAM_ERROR_SENTENCES.network);
    expect(JSON.stringify(error)).not.toContain("private answer");
    expect(parseStreamEvent("deepseek", '{"type":"x"}')).toEqual({ type: "x" });
  });
});
