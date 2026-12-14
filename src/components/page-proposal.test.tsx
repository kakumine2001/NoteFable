import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "@/lib/i18n/translate";
import type { StoredProposal } from "@/types/chat";

// 提案カードの入り口（page-proposal.tsx）：本体（page-proposal-card.tsx）が届くまでの仮のカード、読み込み済みなら最初の描画から本体、
// 読み込みに失敗したら「ページを再読み込み」。仮のカードの見出しは本体と同じ。

const t = createTranslator({});
const reload = vi.hoisted(() => ({ reloadPage: vi.fn(), keepDraftsForReload: vi.fn() }));

vi.mock("@/components/i18n-provider", () => ({ useT: () => t }));
vi.mock("@/components/answer-actions", () => ({ ReportDialog: () => null }));
vi.mock("@/lib/chunk-load-error", () => ({ reloadPage: reload.reloadPage }));
vi.mock("@/lib/pending-draft", () => ({ keepDraftsForReload: reload.keepDraftsForReload }));

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const appliedEdit: StoredProposal = {
  kind: "proposal", id: "edit-1", pageId: "pg", pageTitle: "Doc", baseVersion: 1, changes: [{ op: "replace", block: 2, before: "a", after: "b" }],
  proposed: { title: "Doc", blocks: [] }, status: "applied", undoable: true,
};
const pendingBoard: StoredProposal = {
  kind: "create_proposal", id: "create-1", pageKind: "whiteboard", title: "Map", icon: null, content: "", proposed: { title: "Map", icon: null, blocks: [] }, status: "pending",
};
const autoNote: StoredProposal = {
  kind: "create_proposal", id: "create-2", title: "Plan", icon: "📝", content: "Body", proposed: { title: "Plan", icon: "📝", blocks: [] }, status: "applied", autoApplied: true, appliedPageId: "pg2",
};
const discardedSlides: StoredProposal = {
  kind: "proposal", id: "edit-2", pageKind: "slides", pageId: "deck", pageTitle: "Deck", baseVersion: 3, changes: [], proposed: { title: "Deck", blocks: [] }, status: "discarded",
};

describe("PageProposal (lazy proposal card)", () => {
  let root: Root | null = null;
  let container: HTMLElement;

  const settle = async () => {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  beforeEach(() => {
    vi.resetModules();
    reload.reloadPage.mockClear();
    reload.keepDraftsForReload.mockClear();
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
  });

  afterEach(async () => {
    if (root) await act(async () => { root?.unmount(); });
    root = null;
    vi.doUnmock("@/components/page-proposal-card");
    vi.unstubAllGlobals();
  });

  async function render(proposal: StoredProposal) {
    const { PageProposal } = await import("./page-proposal");
    root = createRoot(container);
    act(() => { root!.render(<PageProposal proposal={proposal} />); });
  }

  it("shows a placeholder with the card's heading at once, then swaps in the card when its chunk arrives", async () => {
    const chunk = deferred<{ PageProposalCard: (props: { proposal: StoredProposal }) => React.ReactNode }>();
    vi.doMock("@/components/page-proposal-card", () => chunk.promise);
    await render(appliedEdit);

    // 処理済みは本体と同じく 1 行に畳み、標題と状態の札も同じ。押せるものは無い。
    const section = container.querySelector("section.page-edit")!;
    expect(section.getAttribute("aria-busy")).toBe("true");
    expect(section.getAttribute("aria-label")).toBe("Proposed note edit");
    expect(section.className).toContain("is-minimized");
    expect(section.className).toContain("is-settled");
    expect(section.textContent).toContain("Proposed edit to “Doc”");
    expect(section.textContent).toContain("Applied");
    expect(container.querySelector("button")).toBeNull();

    await act(async () => { chunk.resolve({ PageProposalCard: ({ proposal }) => <div data-card={proposal.id} /> }); });
    await settle();
    expect(container.querySelector("[data-card='edit-1']")).not.toBeNull();
    expect(container.querySelector("section.page-edit")).toBeNull();
  });

  it("keeps a pending proposal open in the placeholder, like the card", async () => {
    vi.doMock("@/components/page-proposal-card", () => new Promise(() => {}));
    await render(pendingBoard);
    const section = container.querySelector("section.page-edit")!;
    expect(section.className).not.toContain("is-minimized");
    expect(section.className).not.toContain("is-settled");
    expect(container.querySelector(".page-edit-chevron")?.getAttribute("class")).toContain("is-open");
    expect(section.textContent).toContain("New whiteboard “Map”");
    vi.stubGlobal("navigator", { onLine: false });
    act(() => { window.dispatchEvent(new Event("offline")); });
    expect(container.querySelector("[role='status']")?.textContent).toBe("Check your connection and try again.");
    vi.stubGlobal("navigator", { onLine: true });
    act(() => { window.dispatchEvent(new Event("online")); });
    expect(container.textContent).not.toContain("Check your connection and try again.");
  });

  it("renders the card on the first commit once the chunk is preloaded", async () => {
    vi.doMock("@/components/page-proposal-card", () => ({ PageProposalCard: ({ proposal }: { proposal: StoredProposal }) => <div data-card={proposal.id} /> }));
    const { preloadProposalCard } = await import("@/lib/proposal-card-preload");
    await act(async () => { await preloadProposalCard(); });
    await render(appliedEdit);
    // act() の同期描画の直後（effect の後の描き直しを待たない）に、もう本体が出ている。
    expect(container.querySelector("[data-card='edit-1']")).not.toBeNull();
    expect(container.querySelector("section.page-edit")).toBeNull();
  });

  it("offers Reload page inside the placeholder when the chunk cannot be downloaded", async () => {
    const chunk = deferred<never>();
    vi.doMock("@/components/page-proposal-card", () => chunk.promise);
    await render(appliedEdit);
    await act(async () => { chunk.reject(Object.assign(new Error("Failed to load chunk"), { name: "ChunkLoadError" })); });
    await settle();

    const section = container.querySelector("section.page-edit")!;
    expect(section.getAttribute("aria-busy")).toBeNull();
    // 知らせが見えるよう開く（処理済みでも）。
    expect(section.className).not.toContain("is-minimized");
    expect(container.querySelector("[role='alert']")?.textContent).toBe("Check your connection, then reload the page.");
    expect(reload.keepDraftsForReload).toHaveBeenCalled();
    const button = [...container.querySelectorAll("button")].find((item) => item.textContent === "Reload page")!;
    expect(button).toBeTruthy();
    await act(async () => { button.dispatchEvent(new window.Event("click", { bubbles: true })); });
    expect(reload.reloadPage).toHaveBeenCalledTimes(1);
  });

  it("matches the real card's heading, size class and label for every kind and status", async () => {
    vi.doMock("@/components/page-proposal-card", () => new Promise(() => {}));
    const { PageProposal } = await import("./page-proposal");
    vi.doUnmock("@/components/page-proposal-card");
    const { PageProposalCard } = await import("./page-proposal-card");

    for (const proposal of [appliedEdit, pendingBoard, autoNote, discardedSlides]) {
      const placeholderHost = document.createElement("div");
      const cardHost = document.createElement("div");
      const placeholderRoot = createRoot(placeholderHost);
      const cardRoot = createRoot(cardHost);
      act(() => {
        placeholderRoot.render(<PageProposal proposal={proposal} />);
        cardRoot.render(<PageProposalCard proposal={proposal} />);
      });
      const placeholder = placeholderHost.querySelector("section.page-edit")!;
      const card = cardHost.querySelector("section.page-edit")!;
      expect(placeholder.getAttribute("aria-busy"), proposal.id).toBe("true");
      expect(placeholder.className, proposal.id).toBe(card.className);
      expect(placeholder.getAttribute("aria-label"), proposal.id).toBe(card.getAttribute("aria-label"));
      expect(placeholder.querySelector(".page-edit-toggle")?.innerHTML, proposal.id).toBe(card.querySelector(".page-edit-toggle")?.innerHTML);
      act(() => {
        placeholderRoot.unmount();
        cardRoot.unmount();
      });
    }
  });
});
