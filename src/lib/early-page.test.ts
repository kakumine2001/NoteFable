import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { EARLY_PAGE_SCRIPT } from "./early-page";

function start(window: object, search = "?page=test") {
  const setAttribute = vi.fn();
  const fetch = vi.fn(async () => null);
  runInNewContext(EARLY_PAGE_SCRIPT, { window, location: { search }, document: { documentElement: { setAttribute } }, URLSearchParams, fetch });
  return { setAttribute, fetch };
}

describe("embedded editor bootstrap", () => {
  it("shows the static update message on a legacy WebView, before loading private content", () => {
    const { setAttribute, fetch } = start({ NoteFableNative: {} });
    expect(setAttribute).toHaveBeenCalledWith("data-update-webview", "");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("catches engines that can fetch a page but cannot start the editor, including Android 11 WebView 83", () => {
    const { setAttribute, fetch } = start({ NoteFableNative: {}, globalThis: {}, ResizeObserver: class {} });
    expect(setAttribute).toHaveBeenCalledWith("data-update-webview", "");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not affect current hosts, standalone pages or proposal previews", () => {
    const host = { NoteFableNative: {}, globalThis: {}, ResizeObserver: class {}, structuredClone };
    for (const window of [host, {}]) {
      const { setAttribute, fetch } = start(window);
      expect(setAttribute).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledWith("/api/pages/test", { cache: "no-store" });
      expect(start(window, "?proposal=demo&page=test").fetch).not.toHaveBeenCalled();
    }
  });
});
