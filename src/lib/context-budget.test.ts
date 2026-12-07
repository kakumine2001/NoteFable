import { describe, expect, it } from "vitest";
import {
  DROPPED_HISTORY_NOTE, HISTORY_DROP_CHUNK, IMAGE_TOKEN_ESTIMATE, OUTPUT_RESERVE_TOKENS, TOOL_ROUND_RESERVE_TOKENS,
  estimateItemTokens, estimateTokens, fitHistory,
} from "./context-budget";
import { UPSTREAM_ERROR_SENTENCES, UpstreamError } from "./upstream-fetch";

const turn = (role: string, tokens: number) => ({ role, content: "字".repeat(tokens) });
const conversation = (pairs: number, tokens: number) => Array.from({ length: pairs }, () => [turn("user", tokens), turn("assistant", tokens)]).flat();
// 見積もりの余白（1 件ごとの区切り分）を差し引いた、履歴と今回の発言に使える量。
const window = (budget: number) => budget + OUTPUT_RESERVE_TOKENS + TOOL_ROUND_RESERVE_TOKENS;

describe("token estimates", () => {
  it("counts ASCII lightly and CJK, emoji and other scripts as one token per character", () => {
    expect(estimateTokens("a".repeat(100))).toBe(30);
    expect(estimateTokens("日本語")).toBe(3);
    expect(estimateTokens("🙂")).toBe(1);
    expect(estimateItemTokens({ role: "user", content: [{ type: "input_text", text: "abc" }, { type: "input_image", image_url: "data:" }] })).toBe(8 + 1 + IMAGE_TOKEN_ESTIMATE);
  });
});

describe("fitHistory", () => {
  const base = { fixedTokens: 0, maxOutputTokens: 384_000, provider: "deepseek" as const };

  it("keeps the whole history when it fits", () => {
    const history = conversation(3, 100);
    expect(fitHistory({ ...base, history, current: turn("user", 100), contextWindow: window(10_000) })).toEqual({ history, dropped: 0 });
  });

  it("drops the oldest messages in chunks behind a note and keeps the current turn", () => {
    const history = conversation(20, 1_000);
    const fitted = fitHistory({ ...base, history, current: turn("user", 1_000), contextWindow: window(25_000) });
    expect(fitted.dropped % HISTORY_DROP_CHUNK).toBe(0);
    expect(fitted.history[0]).toEqual({ role: "user", content: DROPPED_HISTORY_NOTE });
    expect(fitted.history.slice(1)).toEqual(history.slice(fitted.dropped));
    expect(fitted.history[1].role).toBe("user");
    // 次の発言で履歴が 2 件増えても、外す位置は同じ（キャッシュが効く）。
    const next = fitHistory({ ...base, history: [...history, turn("user", 1_000), turn("assistant", 1_000)], current: turn("user", 1_000), contextWindow: window(25_000) });
    expect(next.dropped).toBe(fitted.dropped);
  });

  it("starts the kept history at a user message", () => {
    const history = [turn("user", 10), ...Array.from({ length: 12 }, () => turn("assistant", 1_000)), turn("user", 10), turn("assistant", 10)];
    const fitted = fitHistory({ ...base, history, current: turn("user", 10), contextWindow: window(3_000) });
    expect(fitted.dropped).toBe(13);
    expect(fitted.history.slice(1).map((item) => item.role)).toEqual(["user", "assistant"]);
  });

  it("fails with a registered sentence when the current turn alone cannot fit", () => {
    let error: unknown;
    try {
      fitHistory({ ...base, history: [], current: turn("user", 5_000), contextWindow: window(4_000) });
    } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).toMatchObject({ category: "context_too_long", retryable: false, message: UPSTREAM_ERROR_SENTENCES.invalid });
  });

  it("counts the instructions and tools against the budget", () => {
    const history = conversation(5, 1_000);
    expect(fitHistory({ ...base, history, current: turn("user", 10), contextWindow: window(20_000) }).dropped).toBe(0);
    expect(fitHistory({ ...base, fixedTokens: 15_000, history, current: turn("user", 10), contextWindow: window(20_000) }).dropped).toBeGreaterThan(0);
  });
});
