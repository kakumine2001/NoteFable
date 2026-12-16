import { describe, expect, it } from "vitest";
import { answerOrigin, readFromAnswer, savedAtFrom } from "./answer-export-server";

describe("answer source origin", () => {
  it.each(["127.0.0.1", "[::1]", "10.0.2.2"])("preserves the local app origin %s", (host) => {
    const req = new Request("http://localhost:3741/api/pages/from-answer", { headers: { host: host + ":3741" } });
    expect(answerOrigin(req)).toBe("http://" + host + ":3741");
  });
  it.each([
    ["https://app.notefable.com", "127.0.0.1"],
    ["http://localhost:3741", "notefable.example:3741"],
    ["http://localhost:3741", "127.0.0.1:8999"],
  ])("leaves the origin unchanged for other hosts and ports", (origin, host) => {
    expect(answerOrigin(new Request(origin, { headers: { host } }))).toBe(origin);
  });
});

describe("savedAtFrom", () => {
  const now = new Date(2026, 0, 1, 9);
  it("keeps the device's calendar date", () => {
    const date = savedAtFrom("2026-10-16", now);
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 9, 16]);
  });
  it.each([[undefined], [20261016], ["2026-1-16"], ["2026-02-30"], ["2026-13-01"], ["x2026-10-16"]])("falls back to now for %j", (value) => {
    expect(savedAtFrom(value, now)).toBe(now);
  });
});

describe("readFromAnswer", () => {
  it("accepts a missing message id", () => {
    expect(readFromAnswer({ markdown: "Hi", sessionId: "s1" })).toEqual({ markdown: "Hi", sessionId: "s1", messageId: null, savedOn: undefined });
  });
});
