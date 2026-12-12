import { describe, expect, it } from "vitest";
import { isChunkLoadError } from "./chunk-load-error";

describe("isChunkLoadError", () => {
  it("recognizes only the runtime's chunk download failure", () => {
    // Turbopack の実行時と同じ形（name を書き換えた Error）。
    const chunk = Object.assign(new Error("Failed to load chunk /_next/static/chunks/a.js from module 1"), { name: "ChunkLoadError" });
    expect(isChunkLoadError(chunk)).toBe(true);
    expect(isChunkLoadError(new Error("ChunkLoadError: failed"))).toBe(false);
    expect(isChunkLoadError(new TypeError("x is not a function"))).toBe(false);
    expect(isChunkLoadError("ChunkLoadError")).toBe(false);
    expect(isChunkLoadError(null)).toBe(false);
    expect(isChunkLoadError(undefined)).toBe(false);
  });
});
