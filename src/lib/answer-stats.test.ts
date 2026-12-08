import { describe, expect, it } from "vitest";
import { addAnthropicUsage, addGeminiUsage, addResponsesUsage, failureKind, mergeAnthropicUsage, newAnswerStats, noteRequestId } from "./answer-stats";
import { STEP_LIMIT_MESSAGE } from "./chat-tools";
import { INVALID_TOOL_RESPONSE_MESSAGE } from "./tool-markup-guard";
import { UpstreamError } from "./upstream-fetch";

describe("answer stats", () => {
  it("keeps the latest cumulative Claude usage from message_start and message_delta", () => {
    const start = mergeAnthropicUsage({}, { input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7, output_tokens: 1 });
    const merged = mergeAnthropicUsage(start, { output_tokens: 42 });
    expect(merged).toMatchObject({ input_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 7, output_tokens: 42 });
    const stats = newAnswerStats();
    addAnthropicUsage(stats, merged);
    expect(stats.usage).toEqual({ input: 112, cachedInput: 100, cacheWrite: 7, output: 42, reasoning: 0 });
  });

  it("tolerates missing or odd Responses usage fields", () => {
    const stats = newAnswerStats();
    addResponsesUsage(stats, undefined);
    addResponsesUsage(stats, { input_tokens: "9", output_tokens: -3 });
    addResponsesUsage(stats, { input_tokens: 10, output_tokens: 4 });
    expect(stats.usage).toEqual({ input: 10, cachedInput: 0, cacheWrite: 0, output: 4, reasoning: 0 });
  });

  it("adds Gemini Interactions usage with thought tokens included in output", () => {
    const stats = newAnswerStats();
    addGeminiUsage(stats, undefined);
    addGeminiUsage(stats, { total_input_tokens: 120, total_cached_tokens: 30, total_output_tokens: 25, total_thought_tokens: 40 });
    expect(stats.usage).toEqual({ input: 120, cachedInput: 30, cacheWrite: 0, output: 65, reasoning: 40 });
  });

  it("keeps only plain request ids, once each, and at most ten", () => {
    const stats = newAnswerStats();
    noteRequestId(stats, "req_1");
    noteRequestId(stats, "req_1");
    noteRequestId(stats, "has spaces and \"quotes\"");
    for (let index = 2; index < 20; index++) noteRequestId(stats, `req_${index}`);
    expect(stats.requestIds).toHaveLength(10);
    expect(stats.requestIds[0]).toBe("req_1");
    expect(stats.requestIds.join(" ")).not.toContain("quotes");
  });

  it("names why a loop failed", () => {
    expect(failureKind(new UpstreamError({ provider: "openai", category: "rate_limited", retryable: true }))).toBe("rate_limited");
    expect(failureKind(new Error(STEP_LIMIT_MESSAGE))).toBe("step_limit");
    expect(failureKind(new Error(INVALID_TOOL_RESPONSE_MESSAGE))).toBe("tool_markup");
    expect(failureKind(new Error("anything else"))).toBe("other");
  });
});
