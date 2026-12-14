import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GeminiStreamTurn,
  buildGeminiRequest,
  createGeminiStream,
  extractGeminiText,
  geminiInteractionsUrl,
  toGeminiSteps,
} from "./gemini-interactions";
import { MAX_TOOL_ROUNDS, MAX_WEB_SEARCHES_PER_ANSWER, STEP_LIMIT_MESSAGE } from "./chat-tools";
import { UPSTREAM_ERROR_SENTENCES, UPSTREAM_RETRY } from "./upstream-fetch";
import { newAnswerStats } from "./answer-stats";
import { generateOneShotText, OneShotGenerationError } from "./one-shot-model";

const request = (webSearchMode: "off" | "auto" | "force" = "off") => buildGeminiRequest({
  model: "gemini-4-hydrogen",
  instructions: "shared prompt",
  input: [{ role: "user", content: "hello" }],
  effort: "medium",
  webSearchMode,
});

const sse = (events: object[]) =>
  new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}event: done\ndata: [DONE]\n\n`,
    { headers: { "x-goog-request-id": "goog_req_default" } },
  );

const completed = (status = "completed", usage?: object, id = "v1_interaction_1") => ({
  event_type: "interaction.completed",
  interaction: { id, status, ...(usage ? { usage } : {}) },
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("geminiInteractionsUrl", () => {
  it.each([
    ["", "https://generativelanguage.googleapis.com/v1/interactions"],
    ["   ", "https://generativelanguage.googleapis.com/v1/interactions"],
    ["https://generativelanguage.googleapis.com", "https://generativelanguage.googleapis.com/v1/interactions"],
    ["https://generativelanguage.googleapis.com/", "https://generativelanguage.googleapis.com/v1/interactions"],
    ["https://generativelanguage.googleapis.com/v1", "https://generativelanguage.googleapis.com/v1/interactions"],
    ["https://generativelanguage.googleapis.com/v1/", "https://generativelanguage.googleapis.com/v1/interactions"],
    ["https://generativelanguage.googleapis.com/v1beta", "https://generativelanguage.googleapis.com/v1beta/interactions"],
    ["https://generativelanguage.googleapis.com/v1alpha", "https://generativelanguage.googleapis.com/v1alpha/interactions"],
    ["https://generativelanguage.googleapis.com/v2", "https://generativelanguage.googleapis.com/v2/interactions"],
    ["https://proxy.example.com/gemini", "https://proxy.example.com/gemini/v1/interactions"],
  ])("maps %j to %s", (base, url) => {
    expect(geminiInteractionsUrl(base)).toBe(url);
  });

  it("reads GEMINI_BASE_URL when no base is given", () => {
    vi.stubEnv("GEMINI_BASE_URL", "https://proxy.example.com/gemini");
    expect(geminiInteractionsUrl()).toBe("https://proxy.example.com/gemini/v1/interactions");
  });
});

describe("Gemini Interactions boundary", () => {
  it("preserves history roles, attachment text, base64 images, and skips empty assistant turns", () => {
    expect(toGeminiSteps([
      { role: "user", content: [{ type: "input_text", text: "PDF text" }, { type: "input_image", image_url: "data:image/png;base64,YWJj" }] },
      { role: "assistant", content: "" },
      { role: "assistant", content: [{ type: "output_text", text: "   " }] },
      { role: "assistant", content: "previous reply" },
      { role: "user", content: [{ type: "input_text", text: " " }, { type: "input_image", image_url: "data:image/webp;base64,ZGVm" }] },
    ])).toEqual([
      { type: "user_input", content: [{ type: "text", text: "PDF text" }, { type: "image", mime_type: "image/png", data: "YWJj" }] },
      { type: "model_output", content: [{ type: "text", text: "previous reply" }] },
      { type: "user_input", content: [{ type: "image", mime_type: "image/webp", data: "ZGVm" }] },
    ]);

    expect(() => toGeminiSteps([{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/private.png" }] }])).toThrow();
    expect(() => toGeminiSteps([{ role: "assistant", content: [{ type: "input_image", image_url: "data:image/png;base64,YWJj" }] }])).toThrow();
    expect(() => toGeminiSteps([{ role: "user", content: "" }])).toThrow("no text or image");
  });

  it("builds stateless requests with thinking level, stream-only summaries, search, and function tools", () => {
    expect(request()).toMatchObject({
      model: "gemini-4-hydrogen",
      system_instruction: "shared prompt",
      generation_config: { thinking_level: "medium", thinking_summaries: "auto" },
      store: false,
      stream: true,
    });
    expect(request()).not.toHaveProperty("tools");

    expect(request("auto")).toMatchObject({
      tools: [{ type: "google_search" }],
      generation_config: { thinking_level: "medium", thinking_summaries: "auto", tool_choice: "auto" },
    });
    expect(request("force").generation_config.tool_choice).toBe("auto");

    const nonStream = buildGeminiRequest({
      model: "gemini-4-neon",
      instructions: "p",
      input: [{ role: "user", content: "hi" }],
      effort: "low",
      stream: false,
      maxOutputTokens: 2048,
      customTools: [{ name: "read_note", description: "Read", parameters: { type: "object" } }],
    });
    expect(nonStream.generation_config).toEqual({ thinking_level: "low", max_output_tokens: 2048, tool_choice: "auto" });
    expect(nonStream.tools).toEqual([{ type: "function", name: "read_note", description: "Read", parameters: { type: "object" } }]);

    expect(() => buildGeminiRequest({
      model: "gemini-4-hydrogen",
      instructions: "p",
      input: [{ role: "user", content: "hi" }],
      effort: "none",
    })).toThrow("Unsupported Gemini effort");
  });

  it("extracts only visible model_output text from non-stream responses", () => {
    expect(extractGeminiText({
      steps: [
        { type: "thought", summary: [{ type: "text", text: "private thought" }], signature: "sig" },
        { type: "model_output", content: [{ type: "text", text: "visible " }, { type: "text", text: "answer" }] },
      ],
    })).toBe("visible answer");
  });

  it("streams thought summaries, search activity, text, and url citations while keeping signatures internal", () => {
    const turn = new GeminiStreamTurn("0");
    expect(turn.push({ event_type: "interaction.created", interaction: { id: "v1_abc" } })).toEqual([]);
    expect(turn.push({ event_type: "step.start", index: 0, step: { type: "thought" } })).toEqual([]);
    expect(turn.push({ event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "Checking" } } }))
      .toEqual([{ type: "response.reasoning_summary_text.delta", item_id: "gemini-thought-0-0", delta: "Checking" }]);
    expect(turn.push({ event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: "sig_secret" } })).toEqual([]);
    expect(turn.push({ event_type: "step.stop", index: 0 })).toEqual([]);

    expect(turn.push({ event_type: "step.start", index: 1, step: { type: "google_search_call", id: "gs_1" } }))
      .toEqual([{ type: "response.output_item.added", item: { type: "web_search_call", id: "gemini-search-0-1" } }]);
    expect(turn.push({ event_type: "step.delta", index: 1, delta: { type: "google_search_call", arguments: { queries: ["gemini 4"] }, signature: "gs_sig" } })).toEqual([]);
    expect(turn.push({ event_type: "step.stop", index: 1 })).toEqual([]);

    expect(turn.push({ event_type: "step.start", index: 2, step: { type: "google_search_result", call_id: "gs_1" } })).toEqual([]);
    expect(turn.push({ event_type: "step.delta", index: 2, delta: { type: "google_search_result", result: [{ search_suggestions: "<div/>" }], is_error: false, signature: "gsr_sig" } })).toEqual([]);
    expect(turn.push({ event_type: "step.stop", index: 2 })).toEqual([{
      type: "response.output_item.done",
      item: { type: "web_search_call", id: "gemini-search-0-1", action: { type: "search", queries: ["gemini 4"], sources: [] } },
    }]);

    expect(turn.push({ event_type: "step.start", index: 3, step: { type: "model_output" } })).toEqual([]);
    expect(turn.push({ event_type: "step.delta", index: 3, delta: { type: "text", text: "答え" } }))
      .toEqual([{ type: "response.output_text.delta", delta: "答え" }]);
    expect(turn.push({
      event_type: "step.delta",
      index: 3,
      delta: { type: "text_annotation_delta", annotations: [{ type: "url_citation", url: "https://example.com", title: "Source" }] },
    })).toEqual([{
      type: "response.output_text.annotation.added",
      annotation: { type: "url_citation", url: "https://example.com", title: "Source" },
    }]);
    turn.push(completed("completed", { total_input_tokens: 100, total_output_tokens: 20, total_thought_tokens: 30, grounding_tool_count: [{ type: "google_search", count: 2 }] }, "v1_abc"));
    expect(() => turn.finish()).not.toThrow();
    expect(turn.interactionId).toBe("v1_abc");
    expect(turn.webSearchCount()).toBe(2);
    expect(turn.replaySteps()[0]).toMatchObject({ type: "thought", signature: "sig_secret" });
  });

  it("rejects incomplete, failed, cancelled, and prematurely ended streams", () => {
    for (const status of ["incomplete", "failed", "cancelled", "unknown_state"]) {
      const turn = new GeminiStreamTurn();
      expect(() => turn.push(completed(status))).toThrow();
    }
    expect(() => new GeminiStreamTurn().finish()).toThrow("before completion");
    expect(() => new GeminiStreamTurn().push({ event_type: "error", error: { status: "UNAVAILABLE", message: "overloaded" } })).toThrow();
  });

  it("supports Gemini one-shot generation and cutOff on incomplete", async () => {
    vi.stubEnv("GEMINI_API_KEY", "test-only");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({
        status: "completed",
        steps: [{ type: "model_output", content: [{ type: "text", text: "Generated note" }] }],
      }))
      .mockResolvedValueOnce(Response.json({
        status: "incomplete",
        steps: [{ type: "model_output", content: [{ type: "text", text: "Partial" }] }],
      }))
      .mockResolvedValueOnce(Response.json({
        status: "incomplete",
        errors: [{ code: "safety", message: "Stopped" }],
        steps: [{ type: "model_output", content: [{ type: "text", text: "Blocked" }] }],
      }))
      .mockResolvedValueOnce(Response.json({ status: "failed", steps: [] }));
    vi.stubGlobal("fetch", fetchMock);

    const signal = new AbortController().signal;
    expect(await generateOneShotText({
      provider: "gemini", model: "gemini-4-hydrogen", effort: "medium", instructions: "sys", input: "make a page", userId: "u1", signal, maxOutputTokens: 4096,
    })).toEqual({ text: "Generated note", cutOff: false });
    expect(fetchMock.mock.calls[0][1].headers["x-goog-api-key"]).toBe("test-only");

    expect(await generateOneShotText({
      provider: "gemini", model: "gemini-4-neon", effort: "high", instructions: "sys", input: [{ role: "user", content: "q" }], userId: "u1", signal, maxOutputTokens: 4096,
    })).toEqual({ text: "Partial", cutOff: true });

    await expect(generateOneShotText({
      provider: "gemini", model: "gemini-4-neon", effort: "low", instructions: "sys", input: "q", userId: "u1", signal, maxOutputTokens: 4096,
    })).rejects.toBeInstanceOf(OneShotGenerationError);

    await expect(generateOneShotText({
      provider: "gemini", model: "gemini-4-hydrogen", effort: "low", instructions: "sys", input: "q", userId: "u1", signal, maxOutputTokens: 4096,
    })).rejects.toBeInstanceOf(OneShotGenerationError);
  });
});

describe("Gemini stream tool loop, retries, and budget", () => {
  const retryDefaults = { backoffMs: [...UPSTREAM_RETRY.backoffMs], roundBackoffMs: UPSTREAM_RETRY.roundBackoffMs };
  let logs: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    Object.assign(UPSTREAM_RETRY, { backoffMs: [0, 0], roundBackoffMs: 0 });
    vi.stubEnv("GEMINI_API_KEY", "test-only");
    logs = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    Object.assign(UPSTREAM_RETRY, retryDefaults);
    vi.restoreAllMocks();
  });

  const textTurn = (text: string, usage?: object) => sse([
    { event_type: "interaction.created", interaction: { id: "v1_text" } },
    { event_type: "step.start", index: 0, step: { type: "model_output" } },
    { event_type: "step.delta", index: 0, delta: { type: "text", text } },
    { event_type: "step.stop", index: 0 },
    completed("completed", usage, "v1_text"),
  ]);

  const callTurn = (round: number, withIntroText = false) => sse([
    { event_type: "interaction.created", interaction: { id: `v1_call_${round}` } },
    { event_type: "step.start", index: 0, step: { type: "thought" } },
    { event_type: "step.delta", index: 0, delta: { type: "thought_signature", signature: `sig_${round}` } },
    { event_type: "step.stop", index: 0 },
    ...(withIntroText
      ? [
          { event_type: "step.start", index: 1, step: { type: "model_output" } },
          { event_type: "step.delta", index: 1, delta: { type: "text", text: "Let me check." } },
          { event_type: "step.stop", index: 1 },
        ]
      : []),
    { event_type: "step.start", index: 2, step: { type: "function_call", id: `c${round}`, name: "read_note" } },
    { event_type: "step.delta", index: 2, delta: { type: "arguments_delta", arguments: `{"noteId":"p${round}"}` } },
    { event_type: "step.stop", index: 2 },
    completed("requires_action", { total_input_tokens: 50, total_output_tokens: 10, total_thought_tokens: 15 }, `v1_call_${round}`),
  ]);

  const toolRequest = () => buildGeminiRequest({
    model: "gemini-4-hydrogen",
    instructions: "p",
    input: [{ role: "user", content: "hi" }],
    effort: "medium",
    customTools: [{ name: "read_note", description: "Read", parameters: { type: "object" } }],
  });

  const bodies = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
  const streamEvents = async (stream: ReadableStream<Uint8Array>) =>
    (await new Response(stream).text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));

  it("runs client tools statelessly with thought signatures and preview images preserved", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(callTurn(0, true))
      .mockResolvedValueOnce(textTurn("It says hi.", { total_input_tokens: 120, total_cached_tokens: 40, total_output_tokens: 8, total_thought_tokens: 5 }));
    vi.stubGlobal("fetch", fetchMock);
    const stats = newAnswerStats();
    const runTool = vi.fn().mockResolvedValue({
      content: "# Notes\n\nhi",
      label: "Read “Notes”",
      images: [{ mimeType: "image/png" as const, base64: "AAAA" }],
    });

    const events = await streamEvents(await createGeminiStream(toolRequest(), runTool, undefined, { stats }));
    expect(runTool).toHaveBeenCalledWith("read_note", { noteId: "p0" }, expect.any(AbortSignal));
    expect(events.some((event) => event.type === "notefable.tool" && event.status === "done")).toBe(true);
    expect(events.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta)).toEqual([
      "Let me check.", "\n\n", "It says hi.",
    ]);
    expect(events.at(-1)).toEqual({ type: "response.completed" });

    const second = bodies(fetchMock)[1];
    expect(second.input).toEqual([
      { type: "user_input", content: [{ type: "text", text: "hi" }] },
      { type: "thought", signature: "sig_0" },
      { type: "model_output", content: [{ type: "text", text: "Let me check." }] },
      { type: "function_call", id: "c0", name: "read_note", arguments: { noteId: "p0" } },
      {
        type: "function_result",
        call_id: "c0",
        name: "read_note",
        result: [{ type: "text", text: "# Notes\n\nhi" }, { type: "image", mime_type: "image/png", data: "AAAA" }],
      },
    ]);
    expect(stats).toMatchObject({
      requests: 2,
      retries: 0,
      requestIds: ["goog_req_default", "v1_call_0", "v1_text"],
      usage: { input: 170, cachedInput: 40, cacheWrite: 0, output: 38, reasoning: 20 },
    });
  });

  it("asks Gemini to resend malformed JSON tool arguments instead of calling runTool", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sse([
        { event_type: "step.start", index: 0, step: { type: "function_call", id: "c0", name: "read_note" } },
        { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: "{broken" } },
        { event_type: "step.stop", index: 0 },
        completed("requires_action"),
      ]))
      .mockResolvedValueOnce(textTurn("Fixed."));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = vi.fn();

    await streamEvents(await createGeminiStream(toolRequest(), runTool));
    expect(runTool).not.toHaveBeenCalled();
    const second = bodies(fetchMock)[1];
    expect(second.input.at(-2)).toMatchObject({ type: "function_call", id: "c0", arguments: {} });
    expect(second.input.at(-1)).toMatchObject({ type: "function_result", call_id: "c0", is_error: true });
    expect(second.input.at(-1).result[0].text).toContain("not valid JSON");
  });

  it("retries a round when Gemini fails before visible text and discards prior activity", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sse([
        { event_type: "step.start", index: 0, step: { type: "thought" } },
        { event_type: "step.delta", index: 0, delta: { type: "thought_summary", content: { type: "text", text: "First try" } } },
        { event_type: "error", error: { status: "UNAVAILABLE", message: "Service temporarily unavailable" } },
      ]))
      .mockResolvedValueOnce(textTurn("Hi"));
    vi.stubGlobal("fetch", fetchMock);
    const stats = newAnswerStats();

    const events = await streamEvents(await createGeminiStream(request(), undefined, undefined, { stats }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.filter((event) => event.type === "notefable.discard_activity")).toEqual([
      { type: "notefable.discard_activity", ids: ["gemini-thought-0-0:0"] },
    ]);
    expect(events.at(-1)).toEqual({ type: "response.completed" });
    expect(stats.retries).toBe(1);
    expect(logs).toHaveBeenCalled();
  });

  it("does not retry after visible text was already emitted", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(sse([
      { event_type: "step.start", index: 0, step: { type: "model_output" } },
      { event_type: "step.delta", index: 0, delta: { type: "text", text: "Half" } },
      { event_type: "error", error: { status: "UNAVAILABLE", message: "Overloaded" } },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const stats = newAnswerStats();

    const events = await streamEvents(await createGeminiStream(request(), undefined, undefined, { stats }));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(events.at(-1)).toEqual({ type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.busy } });
    expect(stats.failure).toBe("busy");
  });

  it("switches to tool_choice none on the wrap-up round and enforces step limit", async () => {
    const fetchMock = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS - 1; round++) fetchMock.mockResolvedValueOnce(callTurn(round));
    fetchMock.mockResolvedValueOnce(textTurn("Summary."));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = vi.fn(async () => ({ content: "page", label: "Read" }));

    const events = await streamEvents(await createGeminiStream(toolRequest(), runTool));
    const sent = bodies(fetchMock);
    expect(sent).toHaveLength(MAX_TOOL_ROUNDS);
    expect(sent[MAX_TOOL_ROUNDS - 2].generation_config.tool_choice).toBe("auto");
    expect(sent[MAX_TOOL_ROUNDS - 1].generation_config.tool_choice).toBe("none");
    expect(events.at(-1)).toEqual({ type: "response.completed" });

    // If Gemini still calls a tool on the wrap-up round, fail with STEP_LIMIT_MESSAGE without running it.
    const exceeding = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) exceeding.mockResolvedValueOnce(callTurn(round));
    vi.stubGlobal("fetch", exceeding);
    const runTool2 = vi.fn(async () => ({ content: "page", label: "Read" }));
    const failed = await streamEvents(await createGeminiStream(toolRequest(), runTool2));
    expect(runTool2).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS - 1);
    expect(failed.at(-1)).toEqual({ type: "error", error: { message: STEP_LIMIT_MESSAGE } });
  });

  it("fails cleanly when Gemini calls a tool without a runner", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(callTurn(0)));
    const events = await streamEvents(await createGeminiStream(request()));
    expect(events.at(-1)).toMatchObject({ type: "error", error: { message: expect.stringContaining("unavailable tool") } });
  });

  it("synthesizes a matching fallback id when Gemini emits a function_call without an id", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sse([
        { event_type: "step.start", index: 0, step: { type: "function_call", name: "read_note" } },
        { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"noteId":"n1"}' } },
        { event_type: "step.stop", index: 0 },
        completed("requires_action"),
      ]))
      .mockResolvedValueOnce(textTurn("Done."));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = vi.fn(async () => ({ content: "note text", label: "Read" }));

    const events = await streamEvents(await createGeminiStream(toolRequest(), runTool));
    expect(runTool).toHaveBeenCalledWith("read_note", { noteId: "n1" }, expect.any(AbortSignal));
    expect(events.at(-1)).toEqual({ type: "response.completed" });
    const second = bodies(fetchMock)[1];
    expect(second.input.at(-2)).toMatchObject({ type: "function_call", id: "gcall-0-0", name: "read_note" });
    expect(second.input.at(-1)).toMatchObject({ type: "function_result", call_id: "gcall-0-0", name: "read_note" });
  });

  it("wraps up with tool_choice none once cumulative Google searches reach MAX_WEB_SEARCHES_PER_ANSWER", async () => {
    const searchAndCallTurn = sse([
      { event_type: "step.start", index: 0, step: { type: "google_search_call", id: "gs_1" } },
      { event_type: "step.stop", index: 0 },
      { event_type: "step.start", index: 1, step: { type: "function_call", id: "c0", name: "read_note" } },
      { event_type: "step.delta", index: 1, delta: { type: "arguments_delta", arguments: '{"noteId":"p0"}' } },
      { event_type: "step.stop", index: 1 },
      completed("requires_action", {
        grounding_tool_count: [{ type: "google_search", count: MAX_WEB_SEARCHES_PER_ANSWER }],
      }),
    ]);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(searchAndCallTurn)
      .mockResolvedValueOnce(textTurn("Wrapped up."));
    vi.stubGlobal("fetch", fetchMock);
    const stats = newAnswerStats();
    const runTool = vi.fn(async () => ({ content: "page", label: "Read" }));

    const events = await streamEvents(await createGeminiStream(toolRequest(), runTool, undefined, { stats }));
    expect(events.at(-1)).toEqual({ type: "response.completed" });
    expect(stats.webSearches).toBe(MAX_WEB_SEARCHES_PER_ANSWER);
    expect(bodies(fetchMock)[1].generation_config.tool_choice).toBe("none");
  });
});
