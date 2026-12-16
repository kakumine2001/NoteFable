import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { EARLY_PAGE_SCRIPT } from "./early-page";

function start(window: object, search = "?page=test") {
  const fetch = vi.fn(async () => null);
  runInNewContext(EARLY_PAGE_SCRIPT, { window, location: { search }, URLSearchParams, fetch });
  return { fetch };
}

describe("embedded editor bootstrap", () => {
  it("does not preload private content on a legacy WebView", () => {
    const { fetch } = start({ NoteFableNative: {} });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("catches engines that can fetch a page but cannot start the editor, including Android 11 WebView 83", () => {
    const { fetch } = start({ NoteFableNative: {}, globalThis: {}, ResizeObserver: class {} });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not affect current hosts, standalone pages or proposal previews", () => {
    const host = { NoteFableNative: {}, globalThis: {}, ResizeObserver: class {}, structuredClone };
    for (const window of [host, {}]) {
      const { fetch } = start(window);
      expect(fetch).toHaveBeenCalledWith("/api/pages/test", { cache: "no-store" });
      expect(start(window, "?proposal=demo&page=test").fetch).not.toHaveBeenCalled();
    }
  });
});
