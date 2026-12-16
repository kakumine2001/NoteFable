import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest, createAnthropicStream } from "./anthropic-messages";
import { buildGeminiRequest, createGeminiStream } from "./gemini-interactions";
import { createResponsesToolStream } from "./responses-tool-loop";
import type { ToolRunner } from "./chat-tools";
import { UPSTREAM_ERROR_SENTENCES, UPSTREAM_RETRY, type UpstreamProvider } from "./upstream-fetch";

const fetchMock = vi.fn<typeof fetch>();
const backoff = UPSTREAM_RETRY.roundBackoffMs;
beforeEach(() => {
  UPSTREAM_RETRY.roundBackoffMs = 0;
  vi.stubGlobal("fetch", fetchMock.mockReset());
  vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
  vi.stubEnv("GEMINI_API_KEY", "test-only");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  UPSTREAM_RETRY.roundBackoffMs = backoff;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const encode = (events: object[]) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join("");
const answer = (provider: UpstreamProvider, text: string) => {
  if (provider === "anthropic") return [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" } },
    { type: "message_stop" },
  ];
  if (provider === "gemini") return [
    { event_type: "step.start", index: 0, step: { type: "model_output" } },
    { event_type: "step.delta", index: 0, delta: { type: "text", text } },
    { event_type: "step.stop", index: 0 },
    { event_type: "interaction.completed", interaction: { status: "completed" } },
  ];
  return [{ type: "response.output_text.delta", delta: text }, { type: "response.completed" }];
};

async function run(provider: UpstreamProvider, runTool?: ToolRunner, deadlineAt?: number) {
  const options = { model: "test", instructions: "", input: [{ role: "user", content: "hello" }], effort: "medium" as const };
  const stream = provider === "anthropic"
    ? await createAnthropicStream(buildAnthropicRequest(options), undefined, runTool, undefined, { deadlineAt })
    : provider === "gemini"
      ? await createGeminiStream(buildGeminiRequest(options), runTool, undefined, { deadlineAt })
      : await createResponsesToolStream({
          provider, body: { input: [] }, request: async () => (await fetchMock("https://test.invalid")).body!, runTool, deadlineAt,
        });
  return (await new Response(stream).text()).split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
}

describe.each(["openai", "deepseek", "anthropic", "gemini"] as const)("%s provider stream", provider => {
  it("finishes on the terminal event without waiting for EOF or reading trailing data", async () => {
    const cancel = vi.fn();
    const pull = vi.fn(controller => controller.error(new TypeError("terminated")));
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(encode([...answer(provider, "答え"), ...answer(provider, "extra")]))); },
      pull, cancel,
    }, { highWaterMark: 0 })));
    expect(await run(provider)).toEqual([
      { type: "response.output_text.delta", delta: "答え" }, { type: "response.completed" },
    ]);
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("decodes long multilingual JSON across UTF-8, CRLF and multiline data boundaries", async () => {
    const text = "你好🦩\n続き".repeat(4096);
    const bytes = Buffer.from(": keepalive\r\n" + answer(provider, text).map((event, index) =>
      JSON.stringify(event, null, 2).split("\n").map(line => "data: " + line).join("\r\n") + (index % 2 ? "\r\r" : "\r\n\r\n"),
    ).join(""));
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        for (let pos = 0; pos < bytes.length; pos += 37) controller.enqueue(bytes.subarray(pos, pos + 37));
        controller.close();
      },
    })));
    const events = await run(provider);
    expect(events.map(event => event.type)).toEqual(["response.output_text.delta", "response.completed"]);
    expect(events[0].delta).toBe(text);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("retries a disconnect after an empty delta without duplicating content", async () => {
    fetchMock.mockResolvedValueOnce(new Response(encode(answer(provider, "").slice(0, -1))))
      .mockResolvedValueOnce(new Response(encode(answer(provider, "retry"))));
    const events = await run(provider);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.at(-1)).toEqual({ type: "response.completed" });
    expect(events.map(event => event.delta).join("")).toBe("retry");
  });

  it("reserves the full second backoff before sending another request", async () => {
    vi.useFakeTimers();
    UPSTREAM_RETRY.roundBackoffMs = 800;
    fetchMock.mockImplementation(async () => new Response(""));
    const result = run(provider, undefined, Date.now() + 32_000);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await result).at(-1)?.type).toBe("error");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

const tool = { type: "function_call", name: "generate_image", call_id: "c", arguments: '{"prompt":"x","answer":"text","source":"none"}' };
const claudeTool = { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c", name: tool.name, input: {} } };
const geminiTool = { event_type: "step.start", index: 0, step: { type: "function_call", id: "c", name: tool.name, arguments: {} } };
const completed = (status: string) => ({ event_type: "interaction.completed", interaction: { status } });

it.each([
  ["openai", "incomplete call", [{ type: "response.completed", response: { output: [{ ...tool, status: "incomplete" }] } }]],
  ["deepseek", "contradictory status", [{ type: "response.completed", response: { status: "incomplete", output: [tool] } }]],
  ["deepseek", "completed after incomplete", [{ type: "response.incomplete" }, { type: "response.completed", response: { output: [tool] } }]],
  ["anthropic", "missing block stop", [claudeTool, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"prompt":' } },
    { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }]],
  ["gemini", "missing step stop", [geminiTool, { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: '{"prompt":' } },
    completed("requires_action")]],
  ["gemini", "missing requires_action", [geminiTool, { event_type: "step.stop", index: 0 }, completed("completed")]],
] as const)("does not run a tool from a truncated or conflicting %s round (%s)", async (provider, _, events) => {
  fetchMock.mockResolvedValueOnce(new Response(encode([...events])));
  const runTool = vi.fn().mockResolvedValue({ finishAnswer: true, content: "", label: "" });
  const output = await run(provider, runTool, Date.now() + 10_000);
  expect(runTool).not.toHaveBeenCalled();
  expect(["error", "response.incomplete"]).toContain(output.at(-1)?.type);
});

it("does not treat text from a Gemini thought as a visible answer", async () => {
  fetchMock.mockResolvedValueOnce(new Response(encode([
    { event_type: "step.start", index: 0, step: { type: "thought" } },
    { event_type: "step.delta", index: 0, delta: { type: "text", text: "private" } },
    { event_type: "step.stop", index: 0 },
    ...answer("gemini", "answer"),
  ])));
  const output = await run("gemini");
  expect(output.map(event => event.delta).join("")).toBe("answer");
});

it("treats invalid event envelopes as network failures without sending parser details", async () => {
  fetchMock.mockResolvedValueOnce(new Response("data: null\n\n"));
  expect((await run("openai", undefined, Date.now() + 10_000)).at(-1)).toEqual({
    type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.network },
  });
});

it("accepts single-line proxies and flushes the last unterminated event", async () => {
  const body = encode(answer("openai", "ok")).trim().replaceAll("\n\n", "\n");
  fetchMock.mockResolvedValueOnce(new Response(body));
  expect(await run("openai")).toEqual(answer("openai", "ok"));
});

it("never forwards diagnostics from a failed body reader after text", async () => {
  fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(encode([{ type: "response.output_text.delta", delta: "partial" }]))); },
    pull(controller) { controller.error(new Error("private credentials")); },
  }, { highWaterMark: 0 })));
  expect(await run("openai")).toEqual([
    { type: "response.output_text.delta", delta: "partial" },
    { type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.network } },
  ]);
  expect(fetchMock).toHaveBeenCalledOnce();
});

it("retries Gemini interaction faults once and never runs their partial tools", async () => {
  fetchMock.mockResolvedValueOnce(new Response(encode([
    geminiTool, { event_type: "step.stop", index: 0 },
    { event_type: "interaction.completed", interaction: { status: "requires_action", errors: [{ code: "gateway_timeout" }] } },
  ]))).mockResolvedValueOnce(new Response(encode(answer("gemini", "retried"))));
  const runTool = vi.fn().mockResolvedValue({ finishAnswer: true, content: "", label: "" });
  const output = await run("gemini", runTool);
  expect(runTool).not.toHaveBeenCalled();
  expect(output.map(event => event.delta).join("")).toBe("retried");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each([
  ["openai", [{ type: "response.completed", response: { output: [{ ...tool, arguments: ["bad"] }] } }]],
  ["anthropic", [{ ...claudeTool, content_block: { ...claudeTool.content_block, input: ["bad"] } }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" }]],
  ["gemini", [{ ...geminiTool, step: { ...geminiTool.step, arguments: ["bad"] } }, { event_type: "step.stop", index: 0 }, completed("requires_action")]],
] as const)("asks %s to repair non-object tool inputs without invoking the tool", async (provider, events) => {
  fetchMock.mockResolvedValueOnce(new Response(encode([...events]))).mockResolvedValueOnce(new Response(encode(answer(provider, "recovered"))));
  const runTool = vi.fn().mockResolvedValue({ finishAnswer: true, content: "", label: "" });
  const output = await run(provider, runTool);
  expect(runTool).not.toHaveBeenCalled();
  expect(output.map(event => event.delta).join("")).toBe("recovered");
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("does not silently drop the second of two different image requests", async () => {
  const second = { ...tool, call_id: "other", arguments: '{"prompt":"y","answer":"more","source":"none"}' };
  fetchMock.mockResolvedValueOnce(new Response(encode([{ type: "response.completed", response: { output: [tool, second] } }])))
    .mockResolvedValueOnce(new Response(encode([{ type: "response.completed", response: { output: [second] } }])));
  const runTool = vi.fn().mockResolvedValue({ finishAnswer: true, content: "", label: "" });
  const output = await run("openai", runTool);
  expect(runTool).toHaveBeenCalledExactlyOnceWith("generate_image", JSON.parse(second.arguments), undefined);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(output.at(-1)).toEqual({ type: "response.completed" });
});

function action(provider: UpstreamProvider, id: string, name: string, input: object) {
  if (provider === "anthropic") return [
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id, name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(input) } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" } }, { type: "message_stop" },
  ];
  if (provider === "gemini") return [
    { event_type: "step.start", index: 0, step: { type: "function_call", id, name } },
    { event_type: "step.delta", index: 0, delta: { type: "arguments_delta", arguments: JSON.stringify(input) } },
    { event_type: "step.stop", index: 0 }, completed("requires_action"),
  ];
  return [{ type: "response.completed", response: { output: [{ type: "function_call", call_id: id, name, arguments: JSON.stringify(input) }] } }];
}

describe.each(["openai", "deepseek", "anthropic", "gemini"] as const)("%s delivery windows", provider => {
  it("reclaims silent reasoning time, submits the checked draft once and wraps up", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const source = action(provider, "draft", "propose_note_edit", { noteId: "p", version: 4, draft: true });
    const submit = action(provider, "submit", "finish_page_draft", { noteId: "draft:x", version: 2, action: "submit", checks: [] });
    fetchMock.mockResolvedValueOnce(new Response(encode(source)))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
      .mockResolvedValueOnce(new Response(encode(submit)))
      .mockResolvedValueOnce(new Response(encode(answer(provider, "Delivered."))));
    const runner = vi.fn<ToolRunner>()
      .mockResolvedValueOnce({ content: "draft:x", hasDrafts: true, label: "Draft" })
      .mockResolvedValueOnce({ content: "applied", label: "Applied", events: [{ type: "notefable.proposal", status: "applied" }] });
    const output = run(provider, runner, Date.now() + 70_000);
    await vi.advanceTimersByTimeAsync(24_999);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const events = await output;
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(runner.mock.calls.map(([name]) => name)).toEqual(["propose_note_edit", "finish_page_draft"]);
    expect(events.filter(e => e.type === "notefable.proposal")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("response.completed");
    expect(events.map(e => e.delta).join("")).toBe("Delivered.");
  });

  it("does not replay a continuation once text has been shown", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    const source = action(provider, "read", "read_note", { noteId: "p" });
    const messages = answer(provider, "First part.");
    let pending!: ReadableStreamDefaultController<Uint8Array>;
    fetchMock.mockResolvedValueOnce(new Response(encode(source)))
      .mockResolvedValueOnce(new Response(new ReadableStream({
        start(controller) {
          pending = controller;
          controller.enqueue(Buffer.from(encode(messages.slice(0, -1))));
        },
        cancel,
      })));
    const output = run(provider, async () => ({ content: "v1", label: "Read" }), Date.now() + 70_000);
    await vi.advanceTimersByTimeAsync(52_000);
    expect(cancel).not.toHaveBeenCalled();
    pending.enqueue(Buffer.from(encode(messages.slice(-1))));
    const events = await output;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.map(e => e.delta).join("")).toBe("First part.");
    expect(events.at(-1)?.type).toBe("response.completed");
  });
});
