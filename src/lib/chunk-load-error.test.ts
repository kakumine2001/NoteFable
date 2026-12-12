import { afterEach, describe, expect, it, vi } from "vitest";
import { CHUNK_LOAD_FAILED_MESSAGE, chunkLoadErrorMessage, isChunkLoadError, isChunkLoadFailedMessage, reloadPage } from "./chunk-load-error";
import { isKeepingDraftsForReload, resetKeepDraftsForReloadForTests } from "./pending-draft";

const chunkError = () => Object.assign(new Error("Failed to load chunk /_next/static/chunks/a.js from module 1"), { name: "ChunkLoadError" });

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

describe("chunk failure messages and the reload action", () => {
  afterEach(() => {
    resetKeepDraftsForReloadForTests();
    vi.unstubAllGlobals();
  });

  it("gives the reload message for a chunk failure and the place's own message otherwise, never the error's text", () => {
    expect(chunkLoadErrorMessage(new Error("Failed to fetch"), "Could not export the slides.")).toBe("Could not export the slides.");
    expect(isKeepingDraftsForReload()).toBe(false);
    expect(chunkLoadErrorMessage(chunkError(), "Could not export the slides.")).toBe("Check your connection, then reload the page.");
    // 再読み込みを勧めたので、入力欄の本文は再読み込みの間だけ預ける。
    expect(isKeepingDraftsForReload()).toBe(true);
  });

  it("recognizes the reload message carried as state", () => {
    expect(isChunkLoadFailedMessage(CHUNK_LOAD_FAILED_MESSAGE)).toBe(true);
    expect(isChunkLoadFailedMessage("Could not create the image. Try again.")).toBe(false);
    expect(isChunkLoadFailedMessage("")).toBe(false);
    expect(isChunkLoadFailedMessage(null)).toBe(false);
    expect(isChunkLoadFailedMessage(undefined)).toBe(false);
  });

  it("reloads the page and keeps typed text for that reload", () => {
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    reloadPage();
    expect(reload).toHaveBeenCalledTimes(1);
    expect(isKeepingDraftsForReload()).toBe(true);
  });
});
