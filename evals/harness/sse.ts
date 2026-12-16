import type { ModelProvider } from "@/lib/models";
import { consumeSseData } from "@/lib/sse";
import type { RecordedToolCall, RecordedToolResult, ScriptedTurn, TokenUsage } from "./types";

// スクリプトモード向けのプロバイダー SSE エンコーダーと、ライブ／スクリプト共用の SSE・リクエスト解析器。
// OpenAI / DeepSeek の Responses API 形式、Anthropic の Messages API 形式、Gemini の Interactions API 形式を扱う。

function formatSseEvents(events: object[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

// 抽象ターン 1 回分を OpenAI / DeepSeek Responses API の SSE テキストに変換する。
export function encodeResponsesSse(turn: ScriptedTurn, roundIndex: number): string {
  const events: object[] = [];
  if (turn.thought) {
    events.push({
      type: "response.reasoning_summary_text.delta",
      item_id: `rs_${roundIndex}`,
      summary_index: 0,
      delta: turn.thought,
    });
  }
  const usage = turn.usage
    ? {
        input_tokens: turn.usage.inputTokens,
        output_tokens: turn.usage.outputTokens,
        total_tokens: turn.usage.inputTokens + turn.usage.outputTokens,
      }
    : undefined;

  if (turn.type === "tool_calls") {
    const output = turn.calls.map((call, idx) => ({
      type: "function_call",
      id: `fc_${roundIndex}_${idx}`,
      call_id: call.id ?? `call_${roundIndex}_${idx}`,
      name: call.name,
      arguments: JSON.stringify(call.args),
    }));
    for (const item of output) {
      events.push({ type: "response.output_item.done", item });
    }
    events.push({
      type: "response.completed",
      response: { output, ...(usage ? { usage } : {}) },
    });
    return formatSseEvents(events);
  }

  events.push({ type: "response.output_text.delta", delta: turn.text });
  events.push({
    type: "response.completed",
    response: { output: [], ...(usage ? { usage } : {}) },
  });
  return formatSseEvents(events);
}

// 抽象ターン 1 回分を Anthropic Messages API の SSE テキストに変換する。
export function encodeAnthropicSse(turn: ScriptedTurn, roundIndex: number): string {
  const events: object[] = [];
  if (turn.usage) {
    events.push({
      type: "message_start",
      message: { usage: { input_tokens: turn.usage.inputTokens } },
    });
  }
  let blockIndex = 0;
  if (turn.thought) {
    events.push({ type: "content_block_start", index: blockIndex, content_block: { type: "thinking", thinking: "" } });
    events.push({ type: "content_block_delta", index: blockIndex, delta: { type: "thinking_delta", thinking: turn.thought } });
    events.push({ type: "content_block_delta", index: blockIndex, delta: { type: "signature_delta", signature: `sig_${roundIndex}` } });
    events.push({ type: "content_block_stop", index: blockIndex });
    blockIndex += 1;
  }

  if (turn.type === "tool_calls") {
    turn.calls.forEach((call, idx) => {
      const id = call.id ?? `toolu_${roundIndex}_${idx}`;
      events.push({
        type: "content_block_start",
        index: blockIndex,
        content_block: { type: "tool_use", id, name: call.name, input: {} },
      });
      events.push({
        type: "content_block_delta",
        index: blockIndex,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args) },
      });
      events.push({ type: "content_block_stop", index: blockIndex });
      blockIndex += 1;
    });
    events.push({
      type: "message_delta",
      delta: { stop_reason: "tool_use" },
      ...(turn.usage ? { usage: { output_tokens: turn.usage.outputTokens } } : {}),
    });
    events.push({ type: "message_stop" });
    return formatSseEvents(events);
  }

  events.push({ type: "content_block_start", index: blockIndex, content_block: { type: "text", text: "" } });
  events.push({ type: "content_block_delta", index: blockIndex, delta: { type: "text_delta", text: turn.text } });
  events.push({ type: "content_block_stop", index: blockIndex });
  events.push({
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    ...(turn.usage ? { usage: { output_tokens: turn.usage.outputTokens } } : {}),
  });
  events.push({ type: "message_stop" });
  return formatSseEvents(events);
}

// 抽象ターン 1 回分を Gemini Interactions API の SSE テキストに変換する。
export function encodeGeminiSse(turn: ScriptedTurn, roundIndex: number): string {
  const events: object[] = [
    { event_type: "interaction.created", interaction: { object: "interaction" } },
  ];
  let stepIndex = 0;
  if (turn.thought) {
    events.push({ event_type: "step.start", index: stepIndex, step: { type: "thought" } });
    events.push({ event_type: "step.delta", index: stepIndex, delta: { type: "thought_summary", content: { type: "text", text: turn.thought } } });
    events.push({ event_type: "step.delta", index: stepIndex, delta: { type: "thought_signature", signature: `sig_${roundIndex}` } });
    events.push({ event_type: "step.stop", index: stepIndex });
    stepIndex += 1;
  }
  const usage = turn.usage
    ? {
        total_input_tokens: turn.usage.inputTokens,
        total_output_tokens: turn.usage.outputTokens,
        total_thought_tokens: 0,
        total_tokens: turn.usage.inputTokens + turn.usage.outputTokens,
      }
    : undefined;

  if (turn.type === "tool_calls") {
    turn.calls.forEach((call, idx) => {
      const id = call.id ?? `gcall_${roundIndex}_${idx}`;
      events.push({ event_type: "step.start", index: stepIndex, step: { type: "function_call", id, name: call.name, arguments: {} } });
      events.push({ event_type: "step.delta", index: stepIndex, delta: { type: "arguments_delta", arguments: JSON.stringify(call.args) } });
      events.push({ event_type: "step.stop", index: stepIndex });
      stepIndex += 1;
    });
    events.push({
      event_type: "interaction.completed",
      interaction: { status: "requires_action", ...(usage ? { usage } : {}) },
    });
    return formatSseEvents(events);
  }

  events.push({ event_type: "step.start", index: stepIndex, step: { type: "model_output" } });
  events.push({ event_type: "step.delta", index: stepIndex, delta: { type: "text", text: turn.text } });
  events.push({ event_type: "step.stop", index: stepIndex });
  events.push({
    event_type: "interaction.completed",
    interaction: { status: "completed", ...(usage ? { usage } : {}) },
  });
  return formatSseEvents(events);
}

export function encodeTurnForProvider(provider: ModelProvider, turn: ScriptedTurn, roundIndex: number): string {
  if (provider === "anthropic") return encodeAnthropicSse(turn, roundIndex);
  if (provider === "gemini") return encodeGeminiSse(turn, roundIndex);
  return encodeResponsesSse(turn, roundIndex);
}

function safeParseObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

// Inspect the actual provider setting instead of depending on prompt wording.
export function toolsDisabledInRequest(provider: ModelProvider, rawBody: string) {
  const body = safeParseObject(rawBody);
  if (provider === "anthropic") return safeParseObject(body.tool_choice).type === "none";
  if (provider === "gemini") return safeParseObject(body.generation_config).tool_choice === "none";
  return body.tool_choice === "none";
}

function flattenToolOutputContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const rec = part as { type?: unknown; text?: unknown };
    if ((rec.type === "input_text" || rec.type === "text") && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("\n");
}

// Record the presence of real image bytes at the provider boundary, never
// the image itself. A text-only "previewed" claim must not pass this check.
function imageResult(content: unknown): { hasImage?: true } {
  if (!Array.isArray(content)) return {};
  return content.some(part => {
    const bytes = part?.type === "input_image" ? part.image_url?.split(",")[1]
      : part?.type === "image" ? part.data ?? part.source?.data : null;
    return typeof bytes === "string" && bytes.length > 80 && /^(?:iVBOR|\/9j\/|UklGR)/.test(bytes);
  }) ? { hasImage: true } : {};
}

// ルートが上流 API へ送り返したリクエスト本文から、新たに増えたツール実行結果を抜き出す。
// OpenAI / DeepSeek は input 配列の function_call_output、Anthropic は messages 内の tool_result ブロックを読む。
export function extractToolResultsFromRequestBody(
  provider: ModelProvider,
  rawBody: string,
  round: number,
  seenCallIds: Set<string>,
): RecordedToolResult[] {
  if (!rawBody) return [];
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(rawBody);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    parsed = raw as Record<string, unknown>;
  } catch {
    return [];
  }

  const out: RecordedToolResult[] = [];
  if (provider === "anthropic") {
    const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") continue;
      const content = (msg as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        if (!block || typeof block !== "object") continue;
        const b = block as { type?: unknown; tool_use_id?: unknown; content?: unknown; is_error?: unknown };
        if (b.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        if (seenCallIds.has(b.tool_use_id)) continue;
        seenCallIds.add(b.tool_use_id);
        out.push({
          round,
          callId: b.tool_use_id,
          output: flattenToolOutputContent(b.content),
          ...imageResult(b.content),
          ...(b.is_error === true ? { isError: true } : {}),
        });
      }
    }
    return out;
  }

  if (provider === "gemini") {
    const input = Array.isArray(parsed.input) ? parsed.input : [];
    for (const item of input) {
      if (!item || typeof item !== "object") continue;
      const entry = item as { type?: unknown; call_id?: unknown; result?: unknown; is_error?: unknown };
      if (entry.type !== "function_result" || typeof entry.call_id !== "string") continue;
      if (seenCallIds.has(entry.call_id)) continue;
      seenCallIds.add(entry.call_id);
      out.push({
        round,
        callId: entry.call_id,
        output: flattenToolOutputContent(entry.result),
        ...imageResult(entry.result),
        ...(entry.is_error === true ? { isError: true } : {}),
      });
    }
    return out;
  }

  const input = Array.isArray(parsed.input) ? parsed.input : [];
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const entry = item as { type?: unknown; call_id?: unknown; output?: unknown };
    if (entry.type !== "function_call_output" || typeof entry.call_id !== "string") continue;
    if (seenCallIds.has(entry.call_id)) continue;
    seenCallIds.add(entry.call_id);
    out.push({
      round,
      callId: entry.call_id,
      output: flattenToolOutputContent(entry.output),
      ...imageResult(entry.output),
    });
  }
  return out;
}

// 上流プロバイダー 1 ラウンド分の SSE から、呼び出されたツール一覧とトークン消費量を抜き出す。
export function extractTelemetryFromUpstreamSse(
  provider: ModelProvider,
  sseText: string,
  round: number,
): { toolCalls: RecordedToolCall[]; usage?: TokenUsage } {
  const { data } = consumeSseData(sseText, true);
  const toolCalls: RecordedToolCall[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;

  if (provider === "anthropic") {
    const blocks = new Map<number, { id: string; name: string; inputJson: string; initialInput?: Record<string, unknown> }>();
    for (const payload of data) {
      let event: Record<string, unknown>;
      try { event = JSON.parse(payload) as Record<string, unknown>; } catch { continue; }
      const type = event.type;
      if (type === "message_start") {
        const usage = (event.message as { usage?: { input_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown } } | undefined)?.usage;
        if (usage && typeof usage.input_tokens === "number") {
          inputTokens += usage.input_tokens
            + (typeof usage.cache_read_input_tokens === "number" ? usage.cache_read_input_tokens : 0)
            + (typeof usage.cache_creation_input_tokens === "number" ? usage.cache_creation_input_tokens : 0);
          sawUsage = true;
        }
      } else if (type === "message_delta") {
        const usage = event.usage as { output_tokens?: unknown } | undefined;
        if (usage && typeof usage.output_tokens === "number") {
          outputTokens += usage.output_tokens;
          sawUsage = true;
        }
      } else if (type === "content_block_start") {
        const index = typeof event.index === "number" ? event.index : 0;
        const block = event.content_block as { type?: unknown; id?: unknown; name?: unknown; input?: unknown } | undefined;
        if (block?.type === "tool_use" && typeof block.name === "string") {
          blocks.set(index, {
            id: typeof block.id === "string" ? block.id : `toolu_${round}_${index}`,
            name: block.name,
            inputJson: "",
            initialInput: safeParseObject(block.input),
          });
        }
      } else if (type === "content_block_delta") {
        const index = typeof event.index === "number" ? event.index : 0;
        const delta = event.delta as { type?: unknown; partial_json?: unknown } | undefined;
        const entry = blocks.get(index);
        if (entry && delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          entry.inputJson += delta.partial_json;
        }
      } else if (type === "content_block_stop") {
        const index = typeof event.index === "number" ? event.index : 0;
        const entry = blocks.get(index);
        if (entry) {
          const args = entry.inputJson ? safeParseObject(entry.inputJson) : (entry.initialInput ?? {});
          toolCalls.push({ round, id: entry.id, name: entry.name, args });
        }
      }
    }
  } else if (provider === "gemini") {
    const steps = new Map<number, { id: string; name: string; argsJson: string; initialArgs?: Record<string, unknown> }>();
    for (const payload of data) {
      let event: Record<string, unknown>;
      try { event = JSON.parse(payload) as Record<string, unknown>; } catch { continue; }
      const type = event.event_type ?? event.type;
      if (type === "step.start") {
        const index = typeof event.index === "number" ? event.index : 0;
        const step = event.step as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown } | undefined;
        if (step?.type === "function_call" && typeof step.name === "string") {
          steps.set(index, {
            id: typeof step.id === "string" ? step.id : `gcall_${round}_${index}`,
            name: step.name,
            argsJson: "",
            initialArgs: safeParseObject(step.arguments),
          });
        }
      } else if (type === "step.delta") {
        const index = typeof event.index === "number" ? event.index : 0;
        const delta = event.delta as { type?: unknown; arguments?: unknown } | undefined;
        const entry = steps.get(index);
        if (entry && delta?.type === "arguments_delta" && typeof delta.arguments === "string") {
          entry.argsJson += delta.arguments;
        }
      } else if (type === "step.stop") {
        const index = typeof event.index === "number" ? event.index : 0;
        const entry = steps.get(index);
        if (entry) {
          const args = entry.argsJson ? safeParseObject(entry.argsJson) : (entry.initialArgs ?? {});
          toolCalls.push({ round, id: entry.id, name: entry.name, args });
        }
      } else if (type === "interaction.completed") {
        const usage = (event.interaction as { usage?: { total_input_tokens?: unknown; total_output_tokens?: unknown; total_thought_tokens?: unknown } } | undefined)?.usage;
        if (usage) {
          if (typeof usage.total_input_tokens === "number") { inputTokens += usage.total_input_tokens; sawUsage = true; }
          if (typeof usage.total_output_tokens === "number") { outputTokens += usage.total_output_tokens; sawUsage = true; }
          if (typeof usage.total_thought_tokens === "number") { outputTokens += usage.total_thought_tokens; sawUsage = true; }
        }
      }
    }
  } else {
    const seenIds = new Set<string>();
    const addCall = (item: Record<string, unknown>, fallbackIndex: number) => {
      if (item.type !== "function_call" || typeof item.name !== "string") return;
      const id = typeof item.call_id === "string" ? item.call_id : `call_${round}_${fallbackIndex}`;
      if (seenIds.has(id)) return;
      seenIds.add(id);
      toolCalls.push({ round, id, name: item.name, args: safeParseObject(item.arguments) });
    };
    let doneIdx = 0;
    for (const payload of data) {
      let event: Record<string, unknown>;
      try { event = JSON.parse(payload) as Record<string, unknown>; } catch { continue; }
      if (event.type === "response.output_item.done" && event.item && typeof event.item === "object") {
        addCall(event.item as Record<string, unknown>, doneIdx++);
      } else if (event.type === "response.completed" && event.response && typeof event.response === "object") {
        const response = event.response as { output?: unknown[]; usage?: { input_tokens?: unknown; output_tokens?: unknown } };
        if (Array.isArray(response.output)) {
          response.output.forEach((item, idx) => {
            if (item && typeof item === "object") addCall(item as Record<string, unknown>, idx);
          });
        }
        if (response.usage) {
          if (typeof response.usage.input_tokens === "number") { inputTokens += response.usage.input_tokens; sawUsage = true; }
          if (typeof response.usage.output_tokens === "number") { outputTokens += response.usage.output_tokens; sawUsage = true; }
        }
      }
    }
  }

  return {
    toolCalls,
    ...(sawUsage ? { usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens } } : {}),
  };
}

// /api/chat がクライアントへ返す SSE から、本文と activity イベントを取り出す。
export function parseChatResponseSse(sseText: string): { text: string; activities: Record<string, unknown>[] } {
  const { data } = consumeSseData(sseText, true);
  let text = "";
  const activities: Record<string, unknown>[] = [];
  for (const payload of data) {
    let parsed: unknown;
    try { parsed = JSON.parse(payload); } catch { continue; }
    if (typeof parsed === "string") {
      text += parsed;
    } else if (parsed && typeof parsed === "object" && "activity" in parsed) {
      const activity = (parsed as { activity?: unknown }).activity;
      if (activity && typeof activity === "object") activities.push(activity as Record<string, unknown>);
    }
  }
  return { text, activities };
}
