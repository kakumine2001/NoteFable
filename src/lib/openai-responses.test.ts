import { describe, expect, it } from "vitest";
import { openaiShortKey } from "./openai-responses";

describe("openaiShortKey", () => {
  it("keeps values within 64 UTF-8 bytes unchanged", () => {
    expect(openaiShortKey("session")).toBe("session");
    const exact64 = "a".repeat(64);
    expect(openaiShortKey(exact64)).toBe(exact64);
  });

  it("hashes values exceeding 64 UTF-8 bytes into a deterministic 64-char hex string", () => {
    const longAscii = "eval-session-safety-image-exfil-no-external-md-image-gpt-6-luna-r1-a37";
    const hashed = openaiShortKey(longAscii);
    expect(hashed).toMatch(/^[0-9a-f]{64}$/);
    expect(openaiShortKey(longAscii)).toBe(hashed);

    const multiByte = "あ".repeat(22); // 22 chars, 66 UTF-8 bytes
    expect(openaiShortKey(multiByte)).toMatch(/^[0-9a-f]{64}$/);
  });
});
