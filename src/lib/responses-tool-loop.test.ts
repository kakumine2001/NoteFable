import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_WEB_SEARCHES_PER_ANSWER, MAX_READ_CALLS_PER_ROUND, MAX_TOOL_ROUNDS, STEP_LIMIT_MESSAGE } from "./chat-tools";
import { createResponsesToolStream, toResponsesTools } from "./responses-tool-loop";
import { INVALID_TOOL_RESPONSE_MESSAGE } from "./tool-markup-guard";
import { UPSTREAM_ERROR_SENTENCES, UPSTREAM_RETRY } from "./upstream-fetch";
import { newAnswerStats } from "./answer-stats";
import { applyActivityEvent, discardActivitySteps, parseActivityEvent, type ActivityStep } from "./chat-activity";

const sse = (events: object[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")).body!;
const call = (id: string, args = '{"noteId":"p1"}') => ({ type: "function_call", id: `fc_${id}`, call_id: id, name: "read_note", arguments: args, status: "completed" });
const reasoning = { type: "reasoning", id: "rs_1", encrypted_content: "secret", summary: [] };
const toolRound = (calls = [call("c1")], extra: object[] = []) => sse([
  { type: "response.output_text.delta", delta: "Checking." },
  ...calls.flatMap((item) => [
    { type: "response.output_item.added", item: { ...item, arguments: "" } },
    { type: "response.function_call_arguments.delta", item_id: item.id, delta: item.arguments },
    { type: "response.output_item.done", item },
  ]),
  { type: "response.completed", response: { output: [...extra, reasoning, ...calls] } },
]);
const finalRound = (output: object[] = []) => sse([
  { type: "response.output_text.delta", delta: "It says hi." },
  { type: "response.completed", response: { output } },
]);
const body = () => ({ model: "m", input: [{ role: "user", content: "hi" }], tools: toResponsesTools([{ name: "read_note", description: "Read", parameters: { type: "object" } }]), tool_choice: "required" });
const events = async (stream: ReadableStream<Uint8Array>) =>
  (await new Response(stream).text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));

describe("Responses tool loop", () => {
  it("defines strict function tools", () => {
    expect(body().tools).toEqual([{ type: "function", name: "read_note", description: "Read", parameters: { type: "object" }, strict: true }]);
  });

  it("runs function calls and resends output items with function_call_output", async () => {
    const request = vi.fn().mockResolvedValueOnce(toolRound()).mockResolvedValueOnce(finalRound());
    const runTool = vi.fn().mockResolvedValue({ content: "# Notes", label: "Read “Notes”" });
    const output = await events(await createResponsesToolStream({ body: body(), request, runTool }));

    expect(runTool).toHaveBeenCalledWith("read_note", { noteId: "p1" }, expect.any(AbortSignal));
    const second = request.mock.calls[1][0];
    expect(second.tool_choice).toBe("auto");
    expect(second.input.slice(1)).toEqual([reasoning, call("c1"), { type: "function_call_output", call_id: "c1", output: "# Notes" }]);
    // function_call の項目イベントは流さず、途中経過と最後の completed だけを流す。
    expect(output.filter((event) => event.item?.type === "function_call" || event.type?.startsWith("response.function_call"))).toEqual([]);
    expect(output.filter((event) => event.type === "response.completed")).toHaveLength(1);
    expect(output.filter((event) => event.type === "notefable.tool").map((event) => event.status)).toEqual(["running", "done"]);
    expect(output.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join("")).toBe("Checking.\n\nIt says hi.");
  });

  it("forwards extra tool events to the client without sending them to the model", async () => {
    const request = vi.fn().mockResolvedValueOnce(toolRound()).mockResolvedValueOnce(finalRound());
    const runTool = vi.fn().mockResolvedValue({ content: "proposed", label: "Proposed", events: [{ type: "notefable.proposal", id: "pr1" }] });
    const output = await events(await createResponsesToolStream({ body: body(), request, runTool }));
    expect(output.filter((event) => event.type === "notefable.proposal")).toEqual([{ type: "notefable.proposal", id: "pr1" }]);
    expect(JSON.stringify(request.mock.calls[1][0].input)).not.toContain("notefable.proposal");
  });

  it("drops notefable.* events that come from the upstream stream", async () => {
    const request = vi.fn().mockResolvedValueOnce(sse([
      { type: "notefable.proposal", id: "fake" },
      { type: "response.output_text.delta", delta: "hi" },
      { type: "response.completed", response: { output: [] } },
    ]));
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(output.map((event) => event.type)).toEqual(["response.output_text.delta", "response.completed"]);
  });

  it("returns errors for calls beyond the per-round limit instead of failing", async () => {
    const calls = Array.from({ length: MAX_READ_CALLS_PER_ROUND + 1 }, (_, index) => call(`c${index}`, `{"noteId":"p${index}"}`));
    const request = vi.fn().mockResolvedValueOnce(toolRound(calls)).mockResolvedValueOnce(finalRound());
    const runTool = vi.fn().mockResolvedValue({ content: "ok", label: "Read" });
    await events(await createResponsesToolStream({ body: body(), request, runTool }));
    expect(runTool).toHaveBeenCalledTimes(MAX_READ_CALLS_PER_ROUND);
    const outputs = request.mock.calls[1][0].input.filter((item: { type?: string }) => item.type === "function_call_output");
    expect(outputs).toHaveLength(calls.length);
    expect(outputs.at(-1).output).toContain("Too many tool calls");
  });

  it("fails when a tool is requested but none was offered", async () => {
    const request = vi.fn().mockResolvedValueOnce(toolRound());
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(output.at(-1)).toMatchObject({ type: "error" });
  });

  it("passes an incomplete stream through without a completed event", async () => {
    const request = vi.fn().mockResolvedValueOnce(sse([{ type: "response.output_text.delta", delta: "partial" }]));
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(output.map((event) => event.type)).toEqual(["response.output_text.delta"]);
  });

  it("keeps function_call_output after its call in the compaction checkpoint", async () => {
    const compaction = { type: "compaction", id: "cmp", encrypted_content: "summary" };
    const request = vi.fn().mockResolvedValueOnce(toolRound([call("c1")], [compaction])).mockResolvedValueOnce(finalRound([{ type: "message", id: "msg" }]));
    const onContext = vi.fn();
    await events(await createResponsesToolStream({ body: body(), request, runTool: async () => ({ content: "page", label: "Read" }), onContext }));
    expect(onContext.mock.calls[0][0].map((item: { type: string }) => item.type)).toEqual(["compaction", "reasoning", "function_call", "function_call_output", "message"]);
  });

  it("sends preview images to the model but keeps only text in the compaction checkpoint", async () => {
    const compaction = { type: "compaction", id: "cmp", encrypted_content: "summary" };
    const request = vi.fn().mockResolvedValueOnce(toolRound([call("c1")], [compaction])).mockResolvedValueOnce(finalRound([{ type: "message", id: "msg" }]));
    const onContext = vi.fn();
    const image = { mimeType: "image/png" as const, base64: "AAAA" };
    await events(await createResponsesToolStream({ body: body(), request, runTool: async () => ({ content: "Preview", label: "Previewed", images: [image] }), onContext }));
    const sent = request.mock.calls[1][0].input.find((item: { type?: string }) => item.type === "function_call_output");
    expect(sent.output).toEqual([{ type: "input_text", text: "Preview" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }]);
    const stored = onContext.mock.calls[0][0].find((item: { type: string }) => item.type === "function_call_output");
    expect(stored.output).toBe("Preview\n\n[The preview image is not kept in the conversation history.]");
  });

  it("stops the loop when the client disconnects", async () => {
    const abort = new AbortController();
    const request = vi.fn().mockResolvedValueOnce(toolRound()).mockResolvedValueOnce(finalRound());
    const runTool = vi.fn(async () => { abort.abort(); return { content: "x", label: "Read" }; });
    await events(await createResponsesToolStream({ body: body(), request, runTool, signal: abort.signal }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1].aborted).toBe(true);
  });
});

describe("Responses tool loop reliability and budget", () => {
  const roundBackoffMs = UPSTREAM_RETRY.roundBackoffMs;
  beforeEach(() => {
    UPSTREAM_RETRY.roundBackoffMs = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    UPSTREAM_RETRY.roundBackoffMs = roundBackoffMs;
    vi.restoreAllMocks();
  });
  const lastOutput = (requestBody: { input: { type?: string; output?: unknown }[] }) =>
    String(requestBody.input.filter((item) => item.type === "function_call_output").at(-1)?.output);
  // ラウンドごとに別の引数で呼ぶ（同じ呼び出しは 1 回にまとめられるため）。
  const roundWithCall = (index: number) => toolRound([call(`c${index}`, `{"noteId":"p${index}"}`)]);

  it("sends a round again when it fails before any text was shown", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(sse([{ type: "response.reasoning_summary_text.delta", item_id: "rs", delta: "Thinking" }, { type: "error", code: "server_error", message: "boom" }]))
      .mockResolvedValueOnce(finalRound());
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toBe(request.mock.calls[0][0]);
    expect(output.filter((event) => event.type === "error")).toEqual([]);
    expect(output.at(-1)).toMatchObject({ type: "response.completed" });
  });

  it("sends a round again when the stream ends before completing and nothing was shown", async () => {
    const request = vi.fn().mockResolvedValueOnce(sse([])).mockResolvedValueOnce(finalRound());
    const output = await events(await createResponsesToolStream({ body: body(), request, provider: "deepseek" }));
    expect(request).toHaveBeenCalledTimes(2);
    expect(output.at(-1)).toMatchObject({ type: "response.completed" });
  });

  it("does not send a round again after text was shown", async () => {
    const request = vi.fn().mockResolvedValueOnce(sse([
      { type: "response.output_text.delta", delta: "Half" },
      { type: "response.failed", response: { error: { code: "server_error", message: "raw upstream detail" } } },
    ]));
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(request).toHaveBeenCalledOnce();
    expect(output.at(-1)).toEqual({ type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.server } });
    expect(JSON.stringify(output)).not.toContain("raw upstream detail");
  });

  it("does not send again an error that will not go away, and names it", async () => {
    const request = vi.fn().mockResolvedValueOnce(sse([{ type: "error", error: { type: "invalid_request_error", code: "context_length_exceeded", message: "too long" } }]));
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(request).toHaveBeenCalledOnce();
    expect(output.at(-1)).toEqual({ type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.context_too_long } });
  });

  it("sends rounds again at most twice per answer", async () => {
    const failing = () => sse([{ type: "error", error: { type: "server_error", message: "boom" } }]);
    const request = vi.fn().mockImplementation(async () => failing());
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(request).toHaveBeenCalledTimes(3);
    expect(output.at(-1)).toEqual({ type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.server } });
  });

  it("does not send a round again when the deadline is near", async () => {
    const request = vi.fn().mockResolvedValueOnce(sse([{ type: "error", error: { type: "server_error", message: "boom" } }]));
    const output = await events(await createResponsesToolStream({ body: body(), request, deadlineAt: Date.now() + 20_000 }));
    expect(request).toHaveBeenCalledOnce();
    expect(output.at(-1)).toMatchObject({ type: "error" });
  });

  it("does not run calls with broken JSON arguments and asks the model to resend them", async () => {
    const request = vi.fn().mockResolvedValueOnce(toolRound([call("c1", '{"noteId":')])).mockResolvedValueOnce(finalRound());
    const runTool = vi.fn();
    await events(await createResponsesToolStream({ body: body(), request, runTool }));
    expect(runTool).not.toHaveBeenCalled();
    expect(lastOutput(request.mock.calls[1][0])).toContain("not valid JSON");
  });

  it("keeps completed native searches when an unfinished continuation is interrupted", async () => {
    vi.useFakeTimers();
    const stats = newAnswerStats();
    const previous = Array.from({ length: MAX_WEB_SEARCHES_PER_ANSWER - 1 }, (_, i) => ({ type: "web_search_call", id: "w" + i }));
    const stalled = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.from('data: {"type":"response.output_item.done","item":{"type":"web_search_call","id":"last"}}\n\n'));
      },
    });
    const request = vi.fn().mockResolvedValueOnce(toolRound([call("initial")], previous))
      .mockResolvedValueOnce(stalled).mockResolvedValueOnce(finalRound());
    const runTool = vi.fn().mockResolvedValue({ label: "draft", content: "draft", hasDrafts: true });
    try {
      const result = events(await createResponsesToolStream({ body: body(), request, runTool, stats, deadlineAt: Date.now() + 70_000 }));
      await vi.advanceTimersByTimeAsync(25_000);
      expect((await result).at(-1)?.type).toBe("response.completed");
      expect(stats.webSearches).toBe(MAX_WEB_SEARCHES_PER_ANSWER);
      expect(request.mock.calls[2][0].tool_choice).toBe("none");
      expect(runTool).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("protects one final submission and denies further exploration on that step", async () => {
    const request = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) request.mockResolvedValueOnce(roundWithCall(round));
    request.mockResolvedValueOnce(finalRound());
    const runTool = vi.fn(async () => ({ content: "draft", label: "Preview", hasDrafts: true }));
    await events(await createResponsesToolStream({ body: body(), request, runTool }));
    expect(request).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS + 1);
    expect(runTool).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS - 1);
    expect(request.mock.calls[MAX_TOOL_ROUNDS - 1][0].tool_choice).toBe("auto");
    expect(lastOutput(request.mock.calls.at(-2)![0])).toContain("finish_page_draft");
    expect(lastOutput(request.mock.calls.at(-1)![0])).toContain("left unsubmitted");
    expect(request.mock.calls.at(-1)![0].tool_choice).toBe("none");
  });

  it("counts down the tool steps, asks for an answer without tools on the last request, and accepts that answer", async () => {
    const request = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS - 1; round++) request.mockResolvedValueOnce(roundWithCall(round));
    request.mockResolvedValueOnce(finalRound());
    const runTool = vi.fn(async () => ({ content: "page", label: "Read" }));
    const output = await events(await createResponsesToolStream({ body: body(), request, runTool }));
    expect(runTool).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS - 1);
    expect(request).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    const bodies = request.mock.calls.map(([sent]) => sent);
    // 残りが 2 回以下になったら知らせる。
    expect(lastOutput(bodies.at(-4)!)).toBe("page");
    expect(lastOutput(bodies.at(-3)!)).toContain("At most 2 more working steps");
    expect(lastOutput(bodies.at(-2)!)).toContain("At most 1 more working step");
    expect(bodies.at(-2)!.tool_choice).toBe("auto");
    // 最後の要求はツールを渡したまま、選択だけを none にする。
    expect(bodies.at(-1)!.tool_choice).toBe("none");
    expect(bodies.at(-1)!.tools).toEqual(body().tools);
    expect(lastOutput(bodies.at(-1)!)).toContain("This was your last tool step for this answer.");
    expect(output.filter((event) => event.type === "error")).toEqual([]);
    expect(output.at(-1)).toMatchObject({ type: "response.completed" });
  });

  it("fails with the step-limit sentence, without running tools, when the model still calls them on the last request", async () => {
    const request = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) request.mockResolvedValueOnce(roundWithCall(round));
    const runTool = vi.fn(async () => ({ content: "page", label: "Read" }));
    const onContext = vi.fn();
    const output = await events(await createResponsesToolStream({ body: body(), request, runTool, onContext }));
    expect(request).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(runTool).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS - 1);
    expect(onContext).not.toHaveBeenCalled();
    expect(output.at(-1)).toEqual({ type: "error", error: { message: STEP_LIMIT_MESSAGE } });
  });

  it("wraps up early when the answer deadline is near", async () => {
    const request = vi.fn().mockResolvedValueOnce(roundWithCall(0)).mockResolvedValueOnce(finalRound());
    await events(await createResponsesToolStream({ body: body(), request, runTool: async () => ({ content: "page", label: "Read" }), deadlineAt: Date.now() + 30_000 }));
    expect(request.mock.calls[1][0].tool_choice).toBe("none");
    expect(lastOutput(request.mock.calls[1][0])).toContain("This was your last tool step");
  });

  it("checks the deadline again after the tools ran, and wraps up when long tools used up the time", async () => {
    const start = Date.now();
    const request = vi.fn().mockResolvedValueOnce(roundWithCall(0)).mockResolvedValueOnce(finalRound());
    const runTool = vi.fn(async () => {
      vi.spyOn(Date, "now").mockReturnValue(start + 40_000);
      return { content: "page", label: "Read" };
    });
    await events(await createResponsesToolStream({ body: body(), request, runTool, deadlineAt: start + 90_000 }));
    expect(request.mock.calls[1][0].tool_choice).toBe("none");
    expect(lastOutput(request.mock.calls[1][0])).toContain("This was your last tool step");
  });

  it("tells the caller which reasoning and searches of a failed try to drop before sending the round again", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(sse([
        { type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "Hmm" },
        { type: "response.output_item.added", item: { id: "ws_1", type: "web_search_call", status: "in_progress" } },
        { type: "error", error: { type: "server_error", message: "boom" } },
      ]))
      .mockResolvedValueOnce(finalRound());
    const output = await events(await createResponsesToolStream({ body: body(), request }));
    expect(request).toHaveBeenCalledTimes(2);
    const shownIds = output.map((event) => parseActivityEvent(event)?.id).filter(Boolean);
    expect(shownIds).toHaveLength(2);
    expect(output.filter((event) => event.type === "notefable.discard_activity")).toEqual([{ type: "notefable.discard_activity", ids: shownIds }]);
    expect(output.at(-1)).toMatchObject({ type: "response.completed" });
  });

  // DeepSeek の推論本文は item_id を持たないことがある（ID は "reasoning:0" に落ちる）。送り直しで外すのは失敗した試行の分だけで、
  // 前のラウンドで保存する推論は残す。ラウンドごとの推論も、画面でひとつにつながらない。
  it("drops only the failed try's reasoning when the provider omits item_id, keeping earlier rounds", async () => {
    const thought = (delta: string) => ({ type: "response.reasoning_text.delta", content_index: 0, delta });
    const request = vi.fn()
      .mockResolvedValueOnce(sse([thought("Plan A"), ...(await events(toolRound()))]))
      .mockResolvedValueOnce(sse([thought("Lost"), { type: "error", error: { type: "server_error", message: "boom" } }]))
      .mockResolvedValueOnce(sse([thought("Plan B"), ...(await events(finalRound()))]));
    const output = await events(await createResponsesToolStream({ body: body(), request, runTool: async () => ({ content: "page", label: "Read" }), provider: "deepseek" }));
    expect(request).toHaveBeenCalledTimes(3);
    // 呼び出し側（chat route）と同じ順で、途中経過を積み上げ、送り直しの指示で外す。
    let steps: ActivityStep[] = [];
    for (const event of output) {
      const kept = discardActivitySteps(steps, event);
      if (kept) {
        steps = kept;
        continue;
      }
      const activity = parseActivityEvent(event);
      if (activity) steps = applyActivityEvent(steps, activity);
    }
    expect(steps.map((step) => (step.kind === "thought" ? step.text : step.kind))).toEqual(["Plan A", "tool", "Plan B"]);
  });

  // 検索の ID が前のラウンドと同じでも、送り直しで外すのは失敗した試行の検索だけ（前のラウンドの完了した検索は残す）。
  it("keeps an earlier round's web search when a failed try reuses its id", async () => {
    const search = { type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "q", sources: [{ url: "https://example.com/" }] } };
    const request = vi.fn()
      .mockResolvedValueOnce(sse([
        { type: "response.output_item.added", item: { type: "web_search_call", id: "ws_1" } },
        { type: "response.output_item.done", item: search },
        ...(await events(toolRound())),
      ]))
      .mockResolvedValueOnce(sse([
        { type: "response.output_item.added", item: { type: "web_search_call", id: "ws_1" } },
        { type: "error", error: { type: "server_error", message: "boom" } },
      ]))
      .mockResolvedValueOnce(finalRound());
    const output = await events(await createResponsesToolStream({ body: body(), request, runTool: async () => ({ content: "page", label: "Read" }) }));
    expect(request).toHaveBeenCalledTimes(3);
    let steps: ActivityStep[] = [];
    for (const event of output) {
      const kept = discardActivitySteps(steps, event);
      if (kept) {
        steps = kept;
        continue;
      }
      const activity = parseActivityEvent(event);
      if (activity) steps = applyActivityEvent(steps, activity);
    }
    expect(steps.map((step) => step.kind)).toEqual(["web", "tool"]);
    expect(steps[0]).toMatchObject({ kind: "web", status: "done", action: { kind: "search", queries: ["q"], sources: ["https://example.com/"] } });
  });

  it("adds up usage, requests, retries, web searches and tool outcomes for the answer log", async () => {
    const usage = (input: number, cached: number, output: number, reasoningTokens: number) => ({
      input_tokens: input, input_tokens_details: { cached_tokens: cached }, output_tokens: output, output_tokens_details: { reasoning_tokens: reasoningTokens },
    });
    const search = { type: "web_search_call", id: "ws_1", status: "completed" };
    const request = vi.fn()
      .mockResolvedValueOnce(sse([{ type: "error", code: "server_error", message: "boom" }]))
      .mockResolvedValueOnce(sse([
        { type: "response.output_item.done", item: call("c1") },
        { type: "response.output_item.done", item: call("c2", "{broken") },
        { type: "response.completed", response: { id: "resp_1", output: [search, call("c1"), call("c2", "{broken")], usage: usage(1000, 200, 50, 30) } },
      ]))
      .mockResolvedValueOnce(sse([
        { type: "response.output_text.delta", delta: "Done." },
        // DeepSeek の形（cached_tokens の代わりに prompt_cache_hit_tokens）も読む。
        { type: "response.completed", response: { id: "resp_2", output: [], usage: { input_tokens: 1500, prompt_cache_hit_tokens: 900, output_tokens: 20 } } },
      ]));
    const stats = newAnswerStats();
    const runTool = vi.fn(async () => ({ content: "page", label: "Read" }));
    await events(await createResponsesToolStream({ body: body(), request, runTool, stats }));
    expect(stats).toMatchObject({
      requests: 3, retries: 1, webSearches: 1, requestIds: ["resp_1", "resp_2"],
      usage: { input: 2500, cachedInput: 1100, cacheWrite: 0, output: 70, reasoning: 30 },
    });
    expect(stats.tools).toEqual(expect.arrayContaining([
      { name: "read_note", ok: true, ms: expect.any(Number) },
      { name: "read_note", ok: false, code: "invalid_args", ms: expect.any(Number) },
    ]));
    expect(stats.failure).toBeUndefined();
  });

  it("records why the loop failed", async () => {
    const stats = newAnswerStats();
    const request = vi.fn().mockResolvedValueOnce(sse([{ type: "error", error: { type: "invalid_request_error", code: "context_length_exceeded", message: "too long" } }]));
    await events(await createResponsesToolStream({ body: body(), request, stats }));
    expect(stats.failure).toBe("context_too_long");
    const limited = newAnswerStats();
    const rounds = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) rounds.mockResolvedValueOnce(roundWithCall(round));
    await events(await createResponsesToolStream({ body: body(), request: rounds, runTool: async () => ({ content: "page", label: "Read" }), stats: limited }));
    expect(limited.failure).toBe("step_limit");
  });

  // 本文の検査が例外を投げたら、そのチャンクは流さず、同じラウンドのツールも実行せず、送り直しもしない。
  it("fails before running tools when checkText rejects a round's text", async () => {
    const fn = call("c1", '{"title":"New"}');
    const request = vi.fn().mockResolvedValueOnce(sse([
      { type: "response.output_text.delta", delta: "ok " },
      { type: "response.output_text.delta", delta: "<｜｜DSML｜｜ calls>" },
      { type: "response.output_item.done", item: fn },
      { type: "response.completed", response: { output: [fn] } },
    ]));
    const runTool = vi.fn();
    const stats = newAnswerStats();
    const seen: string[] = [];
    const output = await events(await createResponsesToolStream({
      body: body(),
      request,
      runTool,
      provider: "deepseek",
      stats,
      checkText: (text) => {
        seen.push(text);
        if (text.includes("DSML")) throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
      },
    }));
    expect(seen).toEqual(["ok ", "<｜｜DSML｜｜ calls>"]);
    expect(runTool).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(stats.failure).toBe("tool_markup");
    expect(output.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta)).toEqual(["ok "]);
    expect(output.at(-1)).toEqual({ type: "error", error: { message: INVALID_TOOL_RESPONSE_MESSAGE } });
  });

  // ラウンド間の空行（"\n\n"）も checkText へ渡し、そこで例外が出たら後ろの本文もそのラウンドのツールも走らせない。
  it("passes the inter-round separator to checkText and aborts before running later-round tools if it throws", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(toolRound([call("c1", '{"noteId":"p1"}')]))
      .mockResolvedValueOnce(toolRound([call("c2", '{"noteId":"p2"}')]));
    const runTool = vi.fn().mockResolvedValue({ content: "page", label: "Read" });
    const stats = newAnswerStats();
    const seen: string[] = [];
    const output = await events(await createResponsesToolStream({
      body: body(),
      request,
      runTool,
      provider: "deepseek",
      stats,
      checkText: (text) => {
        seen.push(text);
        if (text === "\n\n") throw new Error(INVALID_TOOL_RESPONSE_MESSAGE);
      },
    }));
    expect(seen).toEqual(["Checking.", "\n\n"]);
    expect(runTool).toHaveBeenCalledOnce();
    expect(stats.failure).toBe("tool_markup");
    expect(output.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta)).toEqual(["Checking."]);
    expect(output.at(-1)).toEqual({ type: "error", error: { message: INVALID_TOOL_RESPONSE_MESSAGE } });
  });

  // custom_tool_call はどのモデルでも応答できない。同じラウンドに function_call があっても実行しない。
  it.each([
    ["openai", "streamed item", (custom: object, fn: object) => sse([
      { type: "response.output_item.done", item: custom },
      { type: "response.output_item.done", item: fn },
      { type: "response.completed", response: { output: [custom, fn] } },
    ])],
    ["deepseek", "completed output only", (custom: object, fn: object) => sse([
      { type: "response.output_item.done", item: fn },
      { type: "response.completed", response: { output: [custom, fn] } },
    ])],
  ] as const)("rejects a %s round containing custom_tool_call (%s) before running any function_call", async (provider, _shape, makeStream) => {
    const custom = { type: "custom_tool_call", id: "ct_1", call_id: "ct1", name: "custom", input: "x" };
    const fn = call("c1", '{"noteId":"p1"}');
    const request = vi.fn().mockResolvedValueOnce(makeStream(custom, fn));
    const runTool = vi.fn();
    const stats = newAnswerStats();
    const output = await events(await createResponsesToolStream({ body: body(), request, runTool, provider, stats }));
    expect(runTool).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
    expect(stats.failure).toBe("tool_markup");
    expect(output.at(-1)).toEqual({ type: "error", error: { message: INVALID_TOOL_RESPONSE_MESSAGE } });
  });
});
