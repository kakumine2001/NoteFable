import { describe, expect, it } from "vitest";
import type { Message } from "@/types/chat";
import {
  CHUNK_TARGET_MS,
  FIRST_PAINT_WEIGHT,
  alignToTurnStart,
  firstMountedIndex,
  messageRenderKey,
  messageWeight,
  nextChunkWeight,
  nextMountedIndex,
} from "./progressive-history";

// 1 往復 = 質問 + 回答。回答の本文の長さを変えて、重さの効き方を見る。
function chat(turns: number, answerLength = 600, questionLength = 80): Message[] {
  return Array.from({ length: turns }, (_, turn) => [
    { id: `u${turn}`, role: "USER" as const, content: "q".repeat(questionLength) },
    { id: `a${turn}`, role: "ASSISTANT" as const, content: "a".repeat(answerLength) },
  ]).flat();
}

describe("progressive chat history", () => {
  it("mounts short chats all at once", () => {
    expect(firstMountedIndex([])).toBe(0);
    expect(firstMountedIndex(chat(1))).toBe(0);
    expect(firstMountedIndex(chat(4))).toBe(0);
  });

  it("mounts only the newest turns of a long chat first, starting at a question", () => {
    const messages = chat(31);
    const start = firstMountedIndex(messages);
    expect(start).toBeGreaterThan(0);
    expect(messages[start].role).toBe("USER");
    const mounted = messages.slice(start).reduce((sum, message) => sum + messageWeight(message), 0);
    // 画面を埋めるだけの量はある（最低でも決めた重さ）が、全体よりずっと少ない。
    expect(mounted).toBeGreaterThanOrEqual(FIRST_PAINT_WEIGHT);
    expect(start).toBeGreaterThan(messages.length / 2);
  });

  it("mounts more short messages than long ones at first", () => {
    const short = chat(60, 20, 10);
    const long = chat(60, 4000, 80);
    expect(short.length - firstMountedIndex(short)).toBeGreaterThan(long.length - firstMountedIndex(long));
    // 1 件がとても重くても、最新の 1 往復は必ず出す。
    expect(long.length - firstMountedIndex(long)).toBeGreaterThanOrEqual(2);
  });

  it("counts images, attachments and proposals as heavy", () => {
    const plain: Message = { id: "a", role: "ASSISTANT", content: "" };
    const withImage: Message = { ...plain, generatedImages: [{ id: "i", dataUrl: "data:", mimeType: "image/png" }] };
    expect(messageWeight(withImage)).toBeGreaterThan(messageWeight(plain) + 1000);
  });

  it("keeps a question together with its answer", () => {
    const messages = chat(3);
    expect(alignToTurnStart(messages, 3)).toBe(2);
    expect(alignToTurnStart(messages, 2)).toBe(2);
    expect(alignToTurnStart(messages, 0)).toBe(0);
    // 回答が続く（質問の無い）ところはそのまま。
    const answers: Message[] = [{ id: "a", role: "ASSISTANT", content: "x" }, { id: "b", role: "ASSISTANT", content: "y" }];
    expect(alignToTurnStart(answers, 1)).toBe(1);
  });

  it("adds at least one message per step and reaches the first message", () => {
    const messages = chat(40);
    let start = firstMountedIndex(messages);
    const steps: number[] = [];
    while (start > 0) {
      const next = nextMountedIndex(messages, start, 1);
      expect(next.index).toBeLessThan(start);
      expect(next.weight).toBeGreaterThan(0);
      steps.push(start - next.index);
      start = next.index;
    }
    expect(start).toBe(0);
    expect(steps.length).toBeGreaterThan(1);
  });

  it("sizes each step by budget and does not leave a tiny last step", () => {
    const messages = chat(40);
    const from = messages.length - 10;
    const small = nextMountedIndex(messages, from, 1500);
    const large = nextMountedIndex(messages, from, 9000);
    expect(large.index).toBeLessThan(small.index);
    expect(messages[small.index].role).toBe("USER");
    // 残りが 1 件分より軽いときは、最後まで一緒に足す。
    expect(nextMountedIndex(messages, 2, 100)).toEqual({ index: 0, weight: messageWeight(messages[0]) + messageWeight(messages[1]) });
  });

  it("derives the step size from the measured speed", () => {
    expect(nextChunkWeight(null)).toBeGreaterThan(0);
    expect(nextChunkWeight(Number.NaN)).toBe(nextChunkWeight(null));
    // 速い端末ほど 1 回に多く足し、遅い端末では少なく（上下限の中で）。
    const fast = nextChunkWeight(0.001);
    const slow = nextChunkWeight(0.01);
    expect(fast).toBeGreaterThan(slow);
    expect(slow).toBe(Math.round(CHUNK_TARGET_MS / 0.01));
    expect(nextChunkWeight(10)).toBeGreaterThan(0);
    expect(nextChunkWeight(1e-9)).toBeLessThan(Infinity);
  });

  it("keys a message by its render key when it has one", () => {
    expect(messageRenderKey({ id: "server", renderKey: "local", role: "USER", content: "" })).toBe("local");
    expect(messageRenderKey({ id: "server", role: "USER", content: "" })).toBe("server");
  });
});
