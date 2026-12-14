import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "@/lib/i18n/translate";

// /note-embed の提案プレビューの読み込み口：届くまでの枠（150ms 後）、届いたら本体、失敗したら ?proposal= の画面は「ページを再読み込み」、
// 常駐 WebView の中では読み直さずに知らせるだけ（次の proposalPreview は断る）。

const t = createTranslator({});
vi.mock("@/components/i18n-provider", () => ({ useT: () => t }));
vi.mock("@/lib/use-back-to-close", () => ({ useBackToClose: () => {} }));
vi.mock("@/lib/pending-draft", () => ({ keepDraftsForReload: () => {} }));

type PreviewModule = { ProposalEmbedPreview: (props: { proposalId: string }) => React.ReactNode };
type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("proposal embed preview loader", () => {
  let root: Root | null = null;
  let container: HTMLElement;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    const dom = parseHTML("<!doctype html><html><body></body></html>");
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.document);
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("Event", dom.window.Event);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) await act(async () => { root?.unmount(); });
    root = null;
    vi.doUnmock("@/components/proposal-embed-preview");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shows nothing for 150 ms, then the preview frame with Loading preview…, then the preview", async () => {
    const chunk = deferred<PreviewModule>();
    vi.doMock("@/components/proposal-embed-preview", () => chunk.promise);
    const { LazyProposalEmbedPreview } = await import("./proposal-embed-preview-loader");
    await act(async () => { root!.render(<LazyProposalEmbedPreview proposalId="p1" />); });
    expect(container.innerHTML).toBe("");
    await act(async () => { vi.advanceTimersByTime(160); });
    expect(container.querySelector("main.proposal-embed-shell h1")?.textContent).toBe("Visual preview");
    expect(container.querySelector("[role='status']")?.textContent).toBe("Loading preview…");
    vi.stubGlobal("navigator", { onLine: false });
    act(() => { window.dispatchEvent(new Event("offline")); });
    expect(container.querySelector("[role='status']")?.textContent).toBe("Check your connection and try again.");
    vi.stubGlobal("navigator", { onLine: true });
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(container.textContent).not.toContain("Check your connection and try again.");
    await act(async () => { chunk.resolve({ ProposalEmbedPreview: ({ proposalId }) => <div data-preview={proposalId} /> }); });
    expect(container.querySelector("[data-preview='p1']")).not.toBeNull();
    expect(container.querySelector("main.proposal-embed-shell")).toBeNull();
  });

  it("after a failed download: ?proposal= offers Reload page, the in-place preview only says so, and in-place is refused from then on", async () => {
    const chunk = deferred<PreviewModule>();
    vi.doMock("@/components/proposal-embed-preview", () => chunk.promise);
    const loader = await import("./proposal-embed-preview-loader");
    expect(loader.proposalEmbedPreviewUnavailable()).toBe(false);
    await act(async () => {
      root!.render(<>
        <div data-separate><loader.LazyProposalEmbedPreview proposalId="p1" /></div>
        <div data-inplace><loader.LazyInPlaceProposalPreview proposalId="p1" /></div>
      </>);
    });
    await act(async () => { chunk.reject(Object.assign(new Error("Failed to load chunk"), { name: "ChunkLoadError" })); });
    await act(async () => { await Promise.resolve(); });

    expect(loader.proposalEmbedPreviewUnavailable()).toBe(true);
    const separate = container.querySelector("[data-separate]")!;
    expect([...separate.querySelectorAll("button")].map((button) => button.textContent)).toEqual(["Reload page"]);
    expect(separate.querySelector("[role='alert']")?.textContent).toBe("Check your connection, then reload the page.");
    const inPlace = container.querySelector("[data-inplace]")!;
    expect(inPlace.querySelector("button")).toBeNull();
    expect(inPlace.querySelector("[role='alert']")?.textContent).toBe("Could not load preview.");
  });

  it("idle preload loads the chunk once so a later preview renders on its first commit", async () => {
    let imports = 0;
    vi.doMock("@/components/proposal-embed-preview", () => {
      imports += 1;
      return { ProposalEmbedPreview: ({ proposalId }: { proposalId: string }) => <div data-preview={proposalId} /> };
    });
    const loader = await import("./proposal-embed-preview-loader");
    await act(async () => { await loader.preloadProposalEmbedPreview(); });
    act(() => { root!.render(<loader.LazyInPlaceProposalPreview proposalId="p2" />); });
    expect(container.querySelector("[data-preview='p2']")).not.toBeNull();
    expect(imports).toBe(1);
  });
});
