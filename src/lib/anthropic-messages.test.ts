import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreCompaction, serializeCompaction } from "./chat-compaction";
import { AnthropicStreamTurn, anthropicMessagesUrl, anthropicUserId, buildAnthropicRequest, createAnthropicStream, extractAnthropicText, toAnthropicMessages } from "./anthropic-messages";
import { MAX_TOOL_ROUNDS, MAX_WEB_SEARCHES_PER_ANSWER, STEP_LIMIT_MESSAGE } from "./chat-tools";
import { UPSTREAM_ERROR_SENTENCES, UPSTREAM_RETRY } from "./upstream-fetch";
import { newAnswerStats } from "./answer-stats";

const request = (webSearchMode: "off" | "auto" | "force" = "off") => buildAnthropicRequest({
  model: "claude-haiku-5-5", instructions: "shared prompt", input: [{ role: "user", content: "hello" }], effort: "medium", webSearchMode,
});
const sse = (events: object[]) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));
const ending = (stop_reason = "end_turn") => [{ type: "message_delta", delta: { stop_reason } }, { type: "message_stop" }];

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("anthropicMessagesUrl", () => {
  it.each([
    ["", "https://api.anthropic.com/v1/messages"],
    ["   ", "https://api.anthropic.com/v1/messages"],
    ["https://api.anthropic.com", "https://api.anthropic.com/v1/messages"],
    ["https://api.anthropic.com/", "https://api.anthropic.com/v1/messages"],
    ["https://api.anthropic.com/v1", "https://api.anthropic.com/v1/messages"],
    ["https://api.anthropic.com/v1/", "https://api.anthropic.com/v1/messages"],
    ["https://proxy.example.com/anthropic", "https://proxy.example.com/anthropic/v1/messages"],
  ])("maps %j to %s", (base, url) => {
    expect(anthropicMessagesUrl(base)).toBe(url);
  });

  it("reads ANTHROPIC_BASE_URL when no base is given", () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://proxy.example.com/anthropic");
    expect(anthropicMessagesUrl()).toBe("https://proxy.example.com/anthropic/v1/messages");
  });
});

describe("Claude Messages boundary", () => {
  it("preserves history roles, attachment text and base64 images", () => {
    expect(toAnthropicMessages([
      { role: "assistant", content: "previous reply" },
      { role: "user", content: [{ type: "input_text", text: "PDF text" }, { type: "input_image", image_url: "data:image/png;base64,YWJj" }] },
    ])).toEqual([
      { role: "assistant", content: [{ type: "text", text: "previous reply" }] },
      { role: "user", content: [{ type: "text", text: "PDF text" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" } }] },
    ]);
    expect(() => toAnthropicMessages([{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/private.png" }] }])).toThrow();
  });

  it("uses adaptive thinking and native search only when requested", () => {
    expect(request()).toMatchObject({ system: "shared prompt", thinking: { type: "adaptive", display: "summarized" }, output_config: { effort: "medium" }, max_tokens: 128000 });
    expect(request()).not.toHaveProperty("tools");
    expect(request()).not.toHaveProperty("temperature");
    expect(request("auto").tool_choice).toEqual({ type: "auto" });
    // 1 回の要求で検索できる回数を抑える。
    expect(request("auto").tools?.[0]).toEqual({ type: "web_search_20250305", name: "web_search", max_uses: 5 });
    expect(request("force").tool_choice).toEqual({ type: "tool", name: "web_search" });
  });

  it("sends an opaque user id in metadata only when one is given", () => {
    expect(request()).not.toHaveProperty("metadata");
    const body = buildAnthropicRequest({ model: "claude-haiku-5-5", instructions: "p", input: [{ role: "user", content: "hi" }], effort: "medium", userId: "user-1" });
    expect(body.metadata?.user_id).toMatch(/^[0-9a-f]{64}$/);
    expect(body.metadata?.user_id).not.toContain("user-1");
    expect(body.metadata?.user_id).toBe(anthropicUserId("user-1"));
  });

  it("says when a step hit the search limit instead of calling search unavailable", () => {
    const [limit] = new AnthropicStreamTurn().push({ type: "content_block_start", index: 2, content_block: { type: "web_search_tool_result", tool_use_id: "s1", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } } });
    expect(limit).toMatchObject({ type: "response.reasoning_summary_text.delta", delta: "Reached the web search limit for this step; the answer uses the results found so far." });
  });

  it("starts compaction at the model's trigger when one is set", () => {
    const base = { model: "claude-haiku-5-5", instructions: "p", input: [{ role: "user", content: "hi" }], effort: "medium" as const, compaction: true };
    expect(buildAnthropicRequest({ ...base, compactAt: 75000 }).context_management).toEqual({ edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 75000 } }] });
    expect(buildAnthropicRequest(base).context_management).toEqual({ edits: [{ type: "compact_20260112" }] });
  });

  it("enables automatic prompt caching only when asked", () => {
    expect(request()).not.toHaveProperty("cache_control");
    expect(buildAnthropicRequest({ model: "claude-haiku-5-5", instructions: "p", input: [{ role: "user", content: "hi" }], effort: "medium", cache: true }).cache_control).toEqual({ type: "ephemeral" });
  });

  it("extracts only visible text from non-stream responses", () => {
    expect(extractAnthropicText({ content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "answer" }] })).toBe("answer");
  });

  it("keeps thinking and signature separate from answer text and relays citations", () => {
    const turn = new AnthropicStreamTurn();
    turn.push({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
    expect(turn.push({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "summary" } })).toEqual([{ type: "response.reasoning_summary_text.delta", item_id: "claude-thinking-0-0", delta: "summary" }]);
    expect(turn.push({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signature" } })).toEqual([]);
    turn.push({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
    expect(turn.push({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "答え" } })).toEqual([{ type: "response.output_text.delta", delta: "答え" }]);
    expect(turn.push({ type: "content_block_delta", index: 1, delta: { type: "citations_delta", citation: { type: "web_search_result_location", url: "https://example.com", title: "source" } } })).toEqual([{ type: "response.output_text.annotation.added", annotation: { type: "url_citation", url: "https://example.com", title: "source" } }]);
  });

  it("rejects truncation, refusals and premature EOF", () => {
    for (const reason of ["max_tokens", "refusal", "model_context_window_exceeded"]) {
      const turn = new AnthropicStreamTurn();
      turn.push({ type: "message_delta", delta: { stop_reason: reason } });
      expect(() => turn.push({ type: "message_stop" })).toThrow();
    }
    expect(() => new AnthropicStreamTurn().finish()).toThrow("before completion");
    expect(new AnthropicStreamTurn().push({ type: "content_block_start", content_block: { type: "web_search_tool_result", content: { error_code: "unavailable" } } })[0]).toMatchObject({ type: "response.reasoning_summary_text.delta" });
  });

  it("continues pause_turn with native blocks intact and no duplicated text", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sse([
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_stop", index: 1 },
        { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "tool1", name: "web_search", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"today"}' } },
        { type: "content_block_stop", index: 0 }, ...ending("pause_turn"),
      ]))
      .mockResolvedValueOnce(sse([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "回答" } }, ...ending()]));
    vi.stubGlobal("fetch", fetchMock);
    const output = await new Response(await createAnthropicStream(request("force"))).text();
    expect(output).toContain('"delta":"回答"');
    expect(output.match(/response.completed/g)).toHaveLength(1);
    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(secondBody.tool_choice).toEqual({ type: "auto" });
    expect(secondBody.messages.at(-1)).toEqual({ role: "assistant", content: [{ type: "server_tool_use", id: "tool1", name: "web_search", input: { query: "today" } }] });
    expect(fetchMock.mock.calls[0][1].headers["x-api-key"]).toBe("test-only");
  });

  it("adds NoteFable tools beside native search in the provider's schema", () => {
    const body = buildAnthropicRequest({
      model: "claude-haiku-5-5", instructions: "p", input: [{ role: "user", content: "hi" }], effort: "medium",
      customTools: [{ name: "read_note", description: "Read", parameters: { type: "object" } }],
    });
    expect(body.tools).toEqual([{ name: "read_note", description: "Read", input_schema: { type: "object" } }]);
    expect(body.tool_choice).toEqual({ type: "auto" });
  });

  const toolTurn = (extra: object[] = []) => sse([
    ...extra,
    { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "sig" } },
    { type: "content_block_start", index: 2, content_block: { type: "text", text: "Let me check." } },
    { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "call1", name: "read_note", input: {} } },
    { type: "content_block_delta", index: 3, delta: { type: "input_json_delta", partial_json: '{"noteId":"p1"}' } },
    { type: "content_block_stop", index: 3 }, ...ending("tool_use"),
  ]);

  it("runs client tools and continues with thinking, tool_use and tool_result paired", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(toolTurn())
      .mockResolvedValueOnce(sse([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "It says hi." } }, ...ending()]));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = vi.fn().mockResolvedValue({ content: "# Notes\n\nhi", label: "Read “Notes”" });
    const output = await new Response(await createAnthropicStream(request(), undefined, runTool)).text();
    expect(runTool).toHaveBeenCalledWith("read_note", { noteId: "p1" }, expect.any(AbortSignal));
    expect(output).toContain('"type":"notefable.tool","id":"call1","name":"read_note","status":"running"');
    expect(output).toContain('"status":"done","label":"Read “Notes”"');
    expect(output).toContain('"delta":"\\n\\n"');
    const second = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(second.messages.slice(-2)).toEqual([
      { role: "assistant", content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "call1", name: "read_note", input: { noteId: "p1" } },
      ] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call1", content: "# Notes\n\nhi" }] },
    ]);
  });

  it("reports tool failures to the model instead of aborting", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(toolTurn())
      .mockResolvedValueOnce(sse([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Sorry." } }, ...ending()]));
    vi.stubGlobal("fetch", fetchMock);
    await new Response(await createAnthropicStream(request(), undefined, vi.fn().mockRejectedValue(new Error("db down")))).text();
    const result = JSON.parse(fetchMock.mock.calls[1][1].body).messages.at(-1).content[0];
    expect(result).toMatchObject({ type: "tool_result", tool_use_id: "call1", is_error: true });
    expect(result.content).not.toContain("db down");
  });

  it("fails when Claude asks for a tool that was not offered", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(toolTurn()));
    const output = await new Response(await createAnthropicStream(request())).text();
    expect(output).toContain("unavailable tool");
  });

  it("keeps tool_result after tool_use in a compaction checkpoint", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(toolTurn([{ type: "content_block_start", index: 0, content_block: { type: "compaction", content: "summary" } }]))
      .mockResolvedValueOnce(sse([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Done." } }, ...ending()])));
    const onContext = vi.fn();
    await new Response(await createAnthropicStream(request(), onContext, async () => ({ content: "page", label: "Read" }))).text();
    expect(onContext.mock.calls[0][0].map((message: { role: string; content: { type: string }[] }) => [message.role, message.content.map((block) => block.type)])).toEqual([
      ["assistant", ["compaction", "text", "tool_use"]],
      ["user", ["tool_result"]],
      ["assistant", ["text"]],
    ]);
  });

  it("sends preview images to Claude in the tool_result but keeps only text in the compaction checkpoint", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(toolTurn([{ type: "content_block_start", index: 0, content_block: { type: "compaction", content: "summary" } }]))
      .mockResolvedValueOnce(sse([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Done." } }, ...ending()]));
    vi.stubGlobal("fetch", fetchMock);
    const onContext = vi.fn();
    const runTool = async () => ({ content: "Preview", label: "Previewed", images: [{ mimeType: "image/png" as const, base64: "AAAA" }] });
    await new Response(await createAnthropicStream(request(), onContext, runTool)).text();
    const sent = JSON.parse(fetchMock.mock.calls[1][1].body).messages.at(-1).content[0];
    expect(sent.content).toEqual([{ type: "text", text: "Preview" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }]);
    const stored = onContext.mock.calls[0][0][1].content[0];
    expect(stored).toEqual({ type: "tool_result", tool_use_id: "call1", content: "Preview\n\n[The preview image is not kept in the conversation history.]" });
  });

  it("replays a saved tool checkpoint as a valid follow-up request", () => {
    const items = [
      { role: "assistant", content: [{ type: "compaction", content: "summary" }, { type: "tool_use", id: "call1", name: "read_note", input: { noteId: "p1" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call1", content: "page" }] },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ];
    const saved = { id: "a1", providerContext: serializeCompaction("anthropic", "claude-haiku-5-5", items, ["u1"]) };
    const restored = restoreCompaction([saved, { id: "u1", providerContext: null }], "anthropic", "claude-haiku-5-5");
    expect(restored.history).toEqual([]);
    const messages = buildAnthropicRequest({ model: "claude-haiku-5-5", instructions: "p", input: [{ role: "user", content: "next" }], effort: "medium", nativeContext: restored.items }).messages;
    expect(messages.map((message) => message.role)).toEqual(["assistant", "user", "assistant", "user"]);
    expect(messages[1].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "call1" });
  });

  it("answers extra parallel calls with errors and stops on client disconnect", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    const calls = Array.from({ length: 6 }, (_, index) => [
      { type: "content_block_start", index, content_block: { type: "tool_use", id: `c${index}`, name: "read_note", input: {} } },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: `{"noteId":"p${index}"}` } },
      { type: "content_block_stop", index },
    ]).flat();
    const fetchMock = vi.fn().mockResolvedValueOnce(sse([...calls, ...ending("tool_use")]));
    vi.stubGlobal("fetch", fetchMock);
    const abort = new AbortController();
    const runTool = vi.fn(async () => { queueMicrotask(() => abort.abort()); return { content: "x", label: "Read" }; });
    await new Response(await createAnthropicStream(request(), undefined, runTool, abort.signal)).text();
    // 読むだけのツールは並列に始まり、6 つ目は実行しない。停止したら続きを要求しない。
    expect(runTool).toHaveBeenCalledWith("read_note", { noteId: "p0" }, expect.any(AbortSignal));
    expect(runTool).toHaveBeenCalledTimes(5);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not run calls whose arguments are not valid JSON and asks Claude to resend them", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sse([
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c0", name: "read_note", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{broken" } },
        { type: "content_block_stop", index: 0 },
        ...ending("tool_use"),
      ]))
      .mockResolvedValueOnce(sse([{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Fixed." } }, ...ending()]));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = vi.fn();
    await new Response(await createAnthropicStream(request(), undefined, runTool)).text();
    expect(runTool).not.toHaveBeenCalled();
    const next = JSON.parse(fetchMock.mock.calls[1][1].body);
    // 送り返す tool_use の input はオブジェクトのまま（壊れた文字列は送らない）。
    expect(next.messages.at(-2).content[0]).toMatchObject({ type: "tool_use", id: "c0", input: {} });
    expect(next.messages.at(-1).content[0]).toMatchObject({ type: "tool_result", tool_use_id: "c0", is_error: true });
    expect(next.messages.at(-1).content[0].content).toContain("not valid JSON");
  });

  it("drops blank text blocks while preserving image-only messages", () => {
    expect(toAnthropicMessages([{ role: "user", content: [{ type: "input_text", text: " " }, { type: "input_image", image_url: "data:image/png;base64,YWJj" }] }])[0].content).toHaveLength(1);
    expect(() => toAnthropicMessages([{ role: "user", content: "" }])).toThrow("no text or image");
  });

  it("puts the per-turn note after a cache breakpoint on the current message", () => {
    const body = buildAnthropicRequest({
      model: "claude-haiku-5-5", instructions: "x", effort: "low", cache: true, turnNote: "[note] Local time 14:05.",
      input: [{ role: "user", content: "old" }, { role: "assistant", content: "answer" }, { role: "user", content: [{ type: "input_text", text: "now" }, { type: "input_image", image_url: "data:image/png;base64,YWJj" }] }],
    });
    // 自動キャッシュ（最後のブロック）に加えて、次の送信でも同じになる注記の手前に区切りを置く。
    expect(body.cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages.at(-1)).toEqual({ role: "user", content: [
      { type: "text", text: "now" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "YWJj" }, cache_control: { type: "ephemeral" } },
      { type: "text", text: "[note] Local time 14:05." },
    ] });
    expect(body.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "old" }] });
    // キャッシュを使わない要求では区切りを置かない。
    const plain = buildAnthropicRequest({ model: "m", instructions: "x", effort: "low", turnNote: "N", input: [{ role: "user", content: "q" }] });
    expect(plain.messages[0].content).toEqual([{ type: "text", text: "q" }, { type: "text", text: "N" }]);
  });

  it("skips an empty assistant turn instead of failing the whole request", () => {
    // 停止した提案だけの回答・画像モードの回答は本文が空。Claude への要求は作れる。
    const body = buildAnthropicRequest({
      model: "claude-haiku-5-5", instructions: "x", effort: "low",
      input: [{ role: "user", content: "edit my note" }, { role: "assistant", content: "" }, { role: "assistant", content: [{ type: "output_text", text: " " }] }, { role: "user", content: "thanks" }],
    });
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "edit my note" }] },
      { role: "user", content: [{ type: "text", text: "thanks" }] },
    ]);
  });
});

describe("Claude stream reliability and budget", () => {
  const retryDefaults = { backoffMs: [...UPSTREAM_RETRY.backoffMs], roundBackoffMs: UPSTREAM_RETRY.roundBackoffMs };
  let logs: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    Object.assign(UPSTREAM_RETRY, { backoffMs: [0, 0], roundBackoffMs: 0 });
    vi.stubEnv("ANTHROPIC_API_KEY", "test-only");
    logs = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    Object.assign(UPSTREAM_RETRY, retryDefaults);
    vi.restoreAllMocks();
  });

  const textTurn = (text: string) => sse([
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    ...ending(),
  ]);
  // ラウンドごとに別の引数で呼ぶ（同じ呼び出しは 1 回にまとめられるため）。
  const callTurn = (round: number) => sse([
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `c${round}`, name: "read_note", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: `{"noteId":"p${round}"}` } },
    { type: "content_block_stop", index: 0 },
    ...ending("tool_use"),
  ]);
  const pauseTurn = (round: number, pending: boolean) => sse([
    { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: `s${round}`, name: "web_search", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: `{"query":"q${round}"}` } },
    { type: "content_block_stop", index: 0 },
    ...(pending ? [] : [{ type: "content_block_start", index: 1, content_block: { type: "web_search_tool_result", tool_use_id: `s${round}`, content: [] } }]),
    ...ending("pause_turn"),
  ]);
  const toolRequest = () => buildAnthropicRequest({
    model: "claude-haiku-5-5", instructions: "p", input: [{ role: "user", content: "hi" }], effort: "medium",
    customTools: [{ name: "read_note", description: "Read", parameters: { type: "object" } }],
  });
  const readTool = () => vi.fn(async () => ({ content: "page", label: "Read" }));
  const bodies = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));
  const lastResult = (sent: { messages: { content: { type: string; content?: unknown }[] }[] }) => String(sent.messages.at(-1)?.content.at(-1)?.content);
  const streamEvents = async (stream: ReadableStream<Uint8Array>) =>
    (await new Response(stream).text()).split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));

  it("stops continuing searches once an answer has used its search budget", async () => {
    // 1 回の続き（pause_turn）で 5 回ずつ検索する。合計が 10 回に達したら、次の続きはツールなしのまとめにする。
    const searches = (round: number) => sse([
      ...Array.from({ length: 5 }, (_, index) => [
        { type: "content_block_start", index: index * 2, content_block: { type: "server_tool_use", id: `s${round}-${index}`, name: "web_search", input: { query: `q${round}-${index}` } } },
        { type: "content_block_start", index: index * 2 + 1, content_block: { type: "web_search_tool_result", tool_use_id: `s${round}-${index}`, content: [] } },
      ]).flat(),
      ...ending("pause_turn"),
    ]);
    const fetchMock = vi.fn().mockResolvedValueOnce(searches(0)).mockResolvedValueOnce(searches(1)).mockResolvedValueOnce(textTurn("Done"));
    vi.stubGlobal("fetch", fetchMock);
    await streamEvents(await createAnthropicStream(request("auto")));
    const sent = bodies(fetchMock);
    expect(sent.map((body) => body.tool_choice)).toEqual([{ type: "auto" }, { type: "auto" }, { type: "none" }]);
    // ツールの一覧は変えない（履歴の検索の呼び出しを有効なままにする）。
    expect(sent[2].tools).toEqual(sent[0].tools);
  });

  it("sends a round again when Claude is overloaded before any text, as a new turn", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(sse([
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hmm" } },
        { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
      ]))
      .mockResolvedValueOnce(new Response('data: {"type":\n\n'))
      .mockResolvedValueOnce(sse([
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Again" } },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } },
        ...ending(),
      ]));
    vi.stubGlobal("fetch", fetchMock);
    const output = await streamEvents(await createAnthropicStream(request()));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[2][1].body).toBe(fetchMock.mock.calls[0][1].body);
    expect(output.filter((event) => event.type === "error")).toEqual([]);
    // 送り直した回の推論の要約は、別の ID で出す（前の分に続けない）。
    expect([...new Set(output.filter((event) => event.item_id).map((event) => event.item_id))]).toEqual(["claude-thinking-0-0", "claude-thinking-0-2-0"]);
    // 失敗した試行の推論は、保存する途中経過から外すよう呼び出し側に知らせる。
    expect(output.filter((event) => event.type === "notefable.discard_activity")).toEqual([{ type: "notefable.discard_activity", ids: ["claude-thinking-0-0:0"] }]);
    expect(output.at(-1)).toEqual({ type: "response.completed" });
  });

  it("does not send a round again after text was shown", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(sse([
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const output = await streamEvents(await createAnthropicStream(request()));
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(output.at(-1)).toEqual({ type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.busy } });
  });

  it("names a refusal and a full context window with their own sentences", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(sse([{ type: "message_delta", delta: { stop_reason: "refusal", stop_details: { category: "cyber" } } }, { type: "message_stop" }])));
    let output = await streamEvents(await createAnthropicStream(request()));
    expect(output.at(-1)).toEqual({ type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.refusal } });
    expect(logs.mock.calls.map(([line]) => String(line)).join("\n")).toContain('"code":"cyber"');
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(sse(ending("model_context_window_exceeded"))));
    output = await streamEvents(await createAnthropicStream(request()));
    expect(output.at(-1)).toEqual({ type: "error", error: { message: UPSTREAM_ERROR_SENTENCES.context_too_long } });
  });

  it("says the conversation is too long when Claude rejects the request for its size", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } }), { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(createAnthropicStream(request())).rejects.toThrow(UPSTREAM_ERROR_SENTENCES.context_too_long);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("gives up on a silent stream and sends the round again", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start() {} })))
      .mockResolvedValueOnce(textTurn("Hi"));
    vi.stubGlobal("fetch", fetchMock);
    const output = await streamEvents(await createAnthropicStream(request(), undefined, undefined, undefined, { idleTimeoutMs: 20 }));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(output.at(-1)).toEqual({ type: "response.completed" });
    expect(logs.mock.calls.map(([line]) => String(line)).join("\n")).toContain('"category":"timeout"');
  });

  it("counts down the tool steps and asks for an answer without tools on the last request", async () => {
    const fetchMock = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS - 1; round++) fetchMock.mockResolvedValueOnce(callTurn(round));
    fetchMock.mockResolvedValueOnce(textTurn("Summary."));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = readTool();
    const output = await streamEvents(await createAnthropicStream(toolRequest(), undefined, runTool));
    expect(runTool).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS - 1);
    const sent = bodies(fetchMock);
    expect(sent).toHaveLength(MAX_TOOL_ROUNDS);
    expect(lastResult(sent.at(-3)!)).toContain("At most 2 more working steps");
    expect(sent.at(-2)!.tool_choice).toEqual({ type: "auto" });
    expect(sent.at(-1)!.tool_choice).toEqual({ type: "none" });
    expect(sent.at(-1)!.tools).toEqual(toolRequest().tools);
    expect(lastResult(sent.at(-1)!)).toContain("This was your last tool step for this answer.");
    expect(output.filter((event) => event.type === "error")).toEqual([]);
    expect(output.at(-1)).toEqual({ type: "response.completed" });
  });

  it("fails with the step-limit sentence, without running tools, when Claude still calls them on the last request", async () => {
    const fetchMock = vi.fn();
    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) fetchMock.mockResolvedValueOnce(callTurn(round));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = readTool();
    const onContext = vi.fn();
    const output = await streamEvents(await createAnthropicStream(toolRequest(), onContext, runTool));
    expect(fetchMock).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS);
    expect(runTool).toHaveBeenCalledTimes(MAX_TOOL_ROUNDS - 1);
    expect(onContext).not.toHaveBeenCalled();
    expect(output.at(-1)).toEqual({ type: "error", error: { message: STEP_LIMIT_MESSAGE } });
  });

  it("caps long web-search turns: wraps up without tools when no search is waiting", async () => {
    const fetchMock = vi.fn();
    for (let round = 0; round < MAX_WEB_SEARCHES_PER_ANSWER; round++) fetchMock.mockResolvedValueOnce(pauseTurn(round, false));
    fetchMock.mockResolvedValueOnce(textTurn("Found it."));
    vi.stubGlobal("fetch", fetchMock);
    const output = await streamEvents(await createAnthropicStream(request("auto")));
    const sent = bodies(fetchMock);
    expect(sent.at(-2)!.tool_choice).toEqual({ type: "auto" });
    expect(sent.at(-1)!.tool_choice).toEqual({ type: "none" });
    expect(output.at(-1)).toEqual({ type: "response.completed" });
  });

  it("caps long web-search turns: lets a waiting search finish, then fails with the step-limit sentence", async () => {
    const fetchMock = vi.fn();
    for (let round = 0; round < MAX_WEB_SEARCHES_PER_ANSWER + 1; round++) fetchMock.mockResolvedValueOnce(pauseTurn(round, true));
    vi.stubGlobal("fetch", fetchMock);
    const output = await streamEvents(await createAnthropicStream(request("auto")));
    const sent = bodies(fetchMock);
    expect(sent).toHaveLength(MAX_WEB_SEARCHES_PER_ANSWER + 1);
    expect(sent.at(-1)!.tool_choice).toEqual({ type: "auto" });
    expect(output.at(-1)).toEqual({ type: "error", error: { message: STEP_LIMIT_MESSAGE } });
  });

  it("wraps up early when the answer deadline is near", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(callTurn(0)).mockResolvedValueOnce(textTurn("Done."));
    vi.stubGlobal("fetch", fetchMock);
    await streamEvents(await createAnthropicStream(toolRequest(), undefined, readTool(), undefined, { deadlineAt: Date.now() + 30_000 }));
    expect(bodies(fetchMock)[1].tool_choice).toEqual({ type: "none" });
  });

  it("checks the deadline again after the tools ran, and wraps up when long tools used up the time", async () => {
    const start = Date.now();
    const fetchMock = vi.fn().mockResolvedValueOnce(callTurn(0)).mockResolvedValueOnce(textTurn("Done."));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = vi.fn(async () => {
      vi.spyOn(Date, "now").mockReturnValue(start + 40_000);
      return { content: "page", label: "Read" };
    });
    await streamEvents(await createAnthropicStream(toolRequest(), undefined, runTool, undefined, { deadlineAt: start + 90_000 }));
    expect(bodies(fetchMock)[1].tool_choice).toEqual({ type: "none" });
    expect(lastResult(bodies(fetchMock)[1])).toContain("This was your last tool step");
  });

  it("completes an answer that only made a proposal, leaving the empty-answer rule to the chat route", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(callTurn(0)).mockResolvedValueOnce(sse(ending()));
    vi.stubGlobal("fetch", fetchMock);
    const runTool = vi.fn(async () => ({ content: "proposed", label: "Proposed", events: [{ type: "notefable.proposal", id: "pr1" }] }));
    const output = await streamEvents(await createAnthropicStream(toolRequest(), undefined, runTool));
    expect(output.filter((event) => event.type === "error")).toEqual([]);
    expect(output.filter((event) => event.type === "notefable.proposal")).toEqual([{ type: "notefable.proposal", id: "pr1" }]);
    expect(output.at(-1)).toEqual({ type: "response.completed" });
  });

  it("adds up usage (cache reads and writes included), requests, retries, request ids and tool outcomes for the answer log", async () => {
    const started = (usage: object) => ({ type: "message_start", message: { usage } });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("", { status: 529, headers: { "request-id": "req_busy" } }))
      .mockResolvedValueOnce(new Response(sse([
        started({ input_tokens: 10, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 1 }),
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "c0", name: "read_note", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"noteId":"p0"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 40 } },
        { type: "message_stop" },
      ]).body, { headers: { "request-id": "req_1" } }))
      .mockResolvedValueOnce(new Response(sse([
        started({ input_tokens: 30, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 1 }),
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 12, server_tool_use: { web_search_requests: 0 } } },
        { type: "message_stop" },
      ]).body, { headers: { "request-id": "req_2" } }));
    vi.stubGlobal("fetch", fetchMock);
    const stats = newAnswerStats();
    const runTool = vi.fn(async () => { throw Object.assign(new Error("Timed out fetching a new connection"), { code: "P2024", clientVersion: "7.0.0" }); });
    await streamEvents(await createAnthropicStream(toolRequest(), undefined, runTool, undefined, { stats }));
    expect(stats).toMatchObject({
      requests: 2, retries: 1, requestIds: ["req_1", "req_2"],
      usage: { input: 4140, cachedInput: 2000, cacheWrite: 2100, output: 52, reasoning: 0 },
      tools: [{ name: "read_note", ok: false, code: "transient", ms: expect.any(Number) }],
    });
    expect(stats.failure).toBeUndefined();
  });

  it("records the failure category when the loop gives up", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(sse([
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Half" } },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ]));
    vi.stubGlobal("fetch", fetchMock);
    const stats = newAnswerStats();
    await streamEvents(await createAnthropicStream(request(), undefined, undefined, undefined, { stats }));
    expect(stats.failure).toBe("busy");
  });
});
