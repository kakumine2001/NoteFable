import { describe, expect, it } from "vitest";
import {
  DROPPED_HISTORY_NOTE, HISTORY_DROP_CHUNK, IMAGE_TOKEN_ESTIMATE, OUTPUT_RESERVE_TOKENS, RESERVE_REFERENCE_WINDOW, TOOL_ROUND_RESERVE_TOKENS,
  estimateItemTokens, estimateTokens, fitHistory, reservedTokens,
} from "./context-budget";
import { UPSTREAM_ERROR_SENTENCES, UpstreamError } from "./upstream-fetch";

const turn = (role: string, tokens: number) => ({ role, content: "字".repeat(tokens) });
const conversation = (pairs: number, tokens: number) => Array.from({ length: pairs }, () => [turn("user", tokens), turn("assistant", tokens)]).flat();
// 1M のコンテキストで、履歴と今回の発言に使える量が budget になるよう、固定分（指示とツール）で残りを埋める。
// 見積もりの余白（1 件ごとの区切り分）は budget に含まれる。
const window = RESERVE_REFERENCE_WINDOW;
const padding = (budget: number) => window - OUTPUT_RESERVE_TOKENS - TOOL_ROUND_RESERVE_TOKENS - budget;

describe("token estimates", () => {
  it("counts ASCII lightly and CJK, emoji and other scripts as one token per character", () => {
    expect(estimateTokens("a".repeat(100))).toBe(30);
    expect(estimateTokens("日本語")).toBe(3);
    expect(estimateTokens("🙂")).toBe(1);
    expect(estimateItemTokens({ role: "user", content: [{ type: "input_text", text: "abc" }, { type: "input_image", image_url: "data:" }] })).toBe(8 + 1 + IMAGE_TOKEN_ESTIMATE);
  });
});

describe("fitHistory", () => {
  const base = { maxOutputTokens: 384_000, provider: "deepseek" as const, contextWindow: window };

  it("keeps the whole history when it fits", () => {
    const history = conversation(3, 100);
    expect(fitHistory({ ...base, fixedTokens: padding(10_000), history, current: turn("user", 100) })).toEqual({ history, current: turn("user", 100), dropped: 0 });
  });

  it("drops the oldest messages in chunks behind a note and keeps the current turn", () => {
    const history = conversation(20, 1_000);
    const fitted = fitHistory({ ...base, fixedTokens: padding(25_000), history, current: turn("user", 1_000) });
    expect(fitted.dropped % HISTORY_DROP_CHUNK).toBe(0);
    expect(fitted.history[0]).toEqual({ role: "user", content: DROPPED_HISTORY_NOTE });
    expect(fitted.history.slice(1)).toEqual(history.slice(fitted.dropped));
    expect(fitted.history[1].role).toBe("user");
    // 次の発言で履歴が 2 件増えても、外す位置は同じ（キャッシュが効く）。
    const next = fitHistory({ ...base, fixedTokens: padding(25_000), history: [...history, turn("user", 1_000), turn("assistant", 1_000)], current: turn("user", 1_000) });
    expect(next.dropped).toBe(fitted.dropped);
  });

  it("drops an image-only result with its note, without charging for the base64 string", () => {
    const image = { type: "input_image", image_url: "data:image/png;base64," + "A".repeat(100_000) };
    const current = turn("user", 50);
    const history = [{ role: "user", content: [{ type: "input_text", text: "generated image" }, image] }];
    const budget = estimateItemTokens(history[0]) + estimateItemTokens(current);
    expect(budget).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
    expect(fitHistory({ ...base, history, current, fixedTokens: padding(budget) }).history).toEqual(history);
    expect(fitHistory({ ...base, history, current, fixedTokens: padding(budget - 1) }).history)
      .toEqual([{ role: "user", content: DROPPED_HISTORY_NOTE }]);
  });

  it("keeps the current upload and adjusts the visibility note if only the carried image would overflow", () => {
    const image = { type: "input_image", image_url: "data:image/png;base64,AA==" };
    const user = [{ type: "input_text", text: "compare" }, { ...image, image_url: "data:image/png;base64,AQ==" }];
    const current = { role: "user", content: [{ type: "input_text", text: "visible" }, image, ...user] };
    const currentWithoutHistoryImages = { role: "user", content: [{ type: "input_text", text: "not visible" }, ...user] };
    const args = { ...base, current, currentWithoutHistoryImages, history: conversation(2, 1000) };
    expect(fitHistory({ ...args, fixedTokens: padding(6500) }).current).toEqual(current);
    const budget = estimateItemTokens(currentWithoutHistoryImages);
    expect(fitHistory({ ...args, fixedTokens: padding(budget) })).toEqual({ current: currentWithoutHistoryImages, dropped: 4, history: [] });
    expect(() => fitHistory({ ...args, fixedTokens: padding(budget - 1) })).toThrow(UpstreamError);
  });

  it("starts the kept history at a user message", () => {
    const history = [turn("user", 10), ...Array.from({ length: 12 }, () => turn("assistant", 1_000)), turn("user", 10), turn("assistant", 10)];
    const fitted = fitHistory({ ...base, fixedTokens: padding(3_000), history, current: turn("user", 10) });
    expect(fitted.dropped).toBe(13);
    expect(fitted.history.slice(1).map((item) => item.role)).toEqual(["user", "assistant"]);
  });

  it("fails with a registered sentence when the current turn alone cannot fit", () => {
    let error: unknown;
    try {
      fitHistory({ ...base, fixedTokens: padding(4_000), history: [], current: turn("user", 5_000) });
    } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(UpstreamError);
    expect(error).toMatchObject({ category: "context_too_long", retryable: false, message: UPSTREAM_ERROR_SENTENCES.invalid });
  });

  it("counts the instructions and tools against the budget", () => {
    const history = conversation(5, 1_000);
    expect(fitHistory({ ...base, fixedTokens: padding(20_000), history, current: turn("user", 10) }).dropped).toBe(0);
    expect(fitHistory({ ...base, fixedTokens: padding(20_000) + 15_000, history, current: turn("user", 10) }).dropped).toBeGreaterThan(0);
  });

  // NOTEFABLE_MODELS で足した小さいコンテキストのモデルでも、固定の予約で予算が尽きない。
  it("scales the output and tool reserves down for windows smaller than 1M", () => {
    expect(reservedTokens(1_000_000, 384_000)).toBe(OUTPUT_RESERVE_TOKENS + TOOL_ROUND_RESERVE_TOKENS);
    expect(reservedTokens(2_000_000, 384_000)).toBe(OUTPUT_RESERVE_TOKENS + TOOL_ROUND_RESERVE_TOKENS);
    expect(reservedTokens(200_000, 64_000)).toBe(25_600 + 40_000);
    expect(reservedTokens(128_000, 8_192)).toBe(8_192 + 25_600);
    for (const contextWindow of [128_000, 200_000]) {
      const history = conversation(3, 1_000);
      expect(fitHistory({ history, current: turn("user", 100), fixedTokens: 5_000, contextWindow, maxOutputTokens: 64_000, provider: "openai" })).toEqual({ history, current: turn("user", 100), dropped: 0 });
    }
  });
});
