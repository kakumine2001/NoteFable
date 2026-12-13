import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import {
  livePageTitlesSnapshot,
  readLivePageTitle,
  setLivePageTitle,
  useLivePage,
  useLivePageList,
  useLivePageTitle,
  withLivePageTitles,
} from "./live-page-titles";

type PageRow = { id: string; title: string };

let act: typeof import("react").act;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  ({ act } = await import("react"));
  ({ createRoot } = await import("react-dom/client"));
});

const cleanups: Array<() => void> = [];
const touchedIds = new Set<string>();

function setTitle(id: string, title: string | null) {
  if (title !== null) touchedIds.add(id);
  return setLivePageTitle(id, title);
}

beforeEach(() => {
  const { window } = parseHTML("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Node: window.Node,
  });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const id of touchedIds) setLivePageTitle(id, null);
  touchedIds.clear();
});

function mount(element: ReactNode) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  cleanups.push(() => {
    act(() => { root.unmount(); });
    container.remove();
  });
  return {
    container,
    render: (next: ReactNode = element) => act(async () => { root.render(next); }),
  };
}

describe("live-page-titles isolation", () => {
  it("re-renders only subscribers of the edited pageId and keeps parent and sibling rows at 0 re-renders", async () => {
    const pages: PageRow[] = [
      { id: "p1", title: "First" },
      { id: "p2", title: "Second" },
    ];
    let parentRenders = 0;
    let p1Renders = 0;
    let p2Renders = 0;
    let mentionRenders = 0;

    function Row({ page }: { page: PageRow }) {
      const live = useLivePage(page);
      if (page.id === "p1") p1Renders += 1;
      if (page.id === "p2") p2Renders += 1;
      return <div data-row={page.id}>{live.title}</div>;
    }

    function Mention({ pageId, fallback }: { pageId: string; fallback: string }) {
      mentionRenders += 1;
      const live = useLivePageTitle(pageId);
      return <span data-mention={pageId}>{live ?? fallback}</span>;
    }

    function Host({ version }: { version: number }) {
      parentRenders += 1;
      const overlaid = useLivePageList(pages);
      return (
        <div data-version={version} data-list-p1={overlaid[0].title}>
          {pages.map((page) => <Row key={page.id} page={page} />)}
          <Mention pageId="p1" fallback="First" />
        </div>
      );
    }

    const view = mount(<Host version={1} />);
    await view.render();
    expect(parentRenders).toBe(1);
    expect(p1Renders).toBe(1);
    expect(p2Renders).toBe(1);
    expect(mentionRenders).toBe(1);

    // 5 keystrokes on p1: only p1 Row and p1 Mention re-render; Host and p2 Row stay untouched.
    for (const nextTitle of ["F", "Fi", "Fir", "Firs", "Final"]) {
      await act(async () => {
        expect(setTitle("p1", nextTitle)).toBe(true);
      });
    }
    expect(parentRenders).toBe(1);
    expect(p2Renders).toBe(1);
    expect(p1Renders).toBe(6);
    expect(mentionRenders).toBe(6);
    expect(view.container.querySelector('[data-row="p1"]')?.textContent).toBe("Final");
    expect(view.container.querySelector('[data-mention="p1"]')?.textContent).toBe("Final");
    expect(view.container.querySelector('[data-row="p2"]')?.textContent).toBe("Second");
    expect(readLivePageTitle("p1")).toBe("Final");

    // Duplicate value is a no-op.
    await act(async () => {
      expect(setTitle("p1", "Final")).toBe(false);
    });
    expect(p1Renders).toBe(6);

    // Next unrelated parent render overlays live title via useLivePageList.
    await view.render(<Host version={2} />);
    expect(parentRenders).toBe(2);
    expect(view.container.querySelector("[data-list-p1]")?.getAttribute("data-list-p1")).toBe("Final");

    // Clearing live title reverts subscribers cleanly.
    await act(async () => {
      expect(setTitle("p1", null)).toBe(true);
      expect(setTitle("p1", null)).toBe(false);
    });
    expect(view.container.querySelector('[data-row="p1"]')?.textContent).toBe("First");
    expect(view.container.querySelector('[data-mention="p1"]')?.textContent).toBe("First");
    expect(readLivePageTitle("p1")).toBeUndefined();
  });

  it("withLivePageTitles preserves array and untouched row references", () => {
    const p1 = { id: "p1", title: "One" };
    const p2 = { id: "p2", title: "Two" };
    const list = [p1, p2];

    expect(withLivePageTitles(list, livePageTitlesSnapshot())).toBe(list);

    setTitle("p1", "One Edited");
    const updated = withLivePageTitles(list, livePageTitlesSnapshot());
    expect(updated).not.toBe(list);
    expect(updated[0]).toEqual({ id: "p1", title: "One Edited" });
    expect(updated[1]).toBe(p2);

    // Same title as committed keeps original reference.
    setTitle("p1", "One");
    expect(withLivePageTitles(list, livePageTitlesSnapshot())).toBe(list);
  });
});
