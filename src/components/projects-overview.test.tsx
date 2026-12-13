import { parseHTML } from "linkedom";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatProjectSummary, Session } from "@/types/chat";

vi.mock("@/components/i18n-provider", () => ({
  useT: () => (key: string, values?: Record<string, unknown>) =>
    values ? key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? "")) : key,
  useI18n: () => ({
    locale: "en",
    tag: "en",
    dir: "ltr",
    t: (key: string, values?: Record<string, unknown>) =>
      values ? key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name] ?? "")) : key,
  }),
}));

vi.mock("@/components/project-editor-dialog", () => ({
  ProjectEditorDialog: ({
    onClose,
    onSave,
  }: {
    onClose: () => void;
    onSave: (payload: { name: string; description: string | null; icon: string | null; color: string | null }) => Promise<boolean>;
  }) => (
    <div role="dialog" aria-label="New project">
      <button type="button" onClick={onClose}>Cancel</button>
      <button
        type="button"
        onClick={async () => {
          const ok = await onSave({ name: "Alpha", description: null, icon: null, color: null });
          if (ok) onClose();
        }}
      >
        Create project
      </button>
    </div>
  ),
}));

const sampleProject: ChatProjectSummary = {
  id: "proj-1",
  name: "Research Hub",
  description: "Papers and notes",
  icon: null,
  color: null,
  pinned: false,
  position: 0,
  updatedAt: "2026-12-13T00:00:00.000Z",
  noteCount: 1,
  hasInstructions: true,
  knowledgeCount: 2,
};

const sampleSession: Session = {
  id: "sess-1",
  title: "First chat",
  icon: null,
  projectId: "proj-1",
  pinned: false,
  position: 0,
  createdAt: "2026-12-13T00:00:00.000Z",
  updatedAt: "2026-12-13T00:00:00.000Z",
};

describe("ProjectsOverview", () => {
  let act: typeof import("react").act;
  let createRoot: typeof import("react-dom/client").createRoot;
  let ProjectsOverview: typeof import("./projects-overview").ProjectsOverview;
  let doc: Document;
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null = null;
  let savedGlobals: Record<string, unknown>;

  beforeAll(async () => {
    const parsed = parseHTML("<!doctype html><html><body></body></html>");
    doc = parsed.document as unknown as Document;
    savedGlobals = {
      window: globalThis.window,
      document: globalThis.document,
      Node: globalThis.Node,
      HTMLElement: globalThis.HTMLElement,
      HTMLInputElement: globalThis.HTMLInputElement,
      Event: globalThis.Event,
      IS_REACT_ACT_ENVIRONMENT: (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT,
    };
    Object.assign(globalThis, {
      window: parsed.window,
      document: parsed.document,
      Node: parsed.Node,
      HTMLElement: parsed.HTMLElement,
      HTMLInputElement: parsed.HTMLInputElement,
      Event: parsed.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });
    const react = await import("react");
    act = react.act;
    ({ createRoot } = await import("react-dom/client"));
    ({ ProjectsOverview } = await import("./projects-overview"));
  });

  afterAll(() => {
    Object.assign(globalThis, savedGlobals);
  });

  beforeEach(() => {
    container = doc.createElement("div");
    doc.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root!.unmount(); });
      root = null;
    }
    container.remove();
  });

  it("renders a single New project button and no redundant empty prompt or search bar when empty", async () => {
    await act(async () => {
      root!.render(
        <ProjectsOverview
          projects={[]}
          sessions={[]}
          onOpenProject={vi.fn()}
          onQuickChatInProject={vi.fn()}
          onCreateProject={vi.fn(async () => null)}
        />,
      );
    });

    const newButtons = [...container.querySelectorAll("button")].filter((btn) =>
      btn.textContent?.includes("New project"),
    );
    expect(newButtons).toHaveLength(1);
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(container.textContent).not.toContain("Create a project to organize chats, instructions, and files.");
    expect(container.textContent).toContain("Group chats, standing instructions, files, and Workspace pages into dedicated hubs.");
  });

  it("opens, cancels, and submits project creation from the single header button", async () => {
    const created: ChatProjectSummary = { ...sampleProject, id: "proj-new", name: "Alpha" };
    const onOpenProject = vi.fn();
    const onCreateProject = vi.fn(async () => created);

    await act(async () => {
      root!.render(
        <ProjectsOverview
          projects={[]}
          sessions={[]}
          onOpenProject={onOpenProject}
          onQuickChatInProject={vi.fn()}
          onCreateProject={onCreateProject}
        />,
      );
    });

    const newBtn = container.querySelector(".projects-new-btn") as HTMLButtonElement;
    expect(newBtn).toBeTruthy();

    await act(async () => { newBtn.click(); });
    expect(container.querySelector('[role="dialog"]')).toBeTruthy();

    const cancelBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!;
    await act(async () => { cancelBtn.click(); });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(onCreateProject).not.toHaveBeenCalled();

    await act(async () => { newBtn.click(); });
    const submitBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "Create project")!;
    await act(async () => { submitBtn.click(); });
    expect(onCreateProject).toHaveBeenCalledTimes(1);
    expect(onOpenProject).toHaveBeenCalledWith("proj-new");
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it("shows search, cards, and No matching projects when non-empty", async () => {
    await act(async () => {
      root!.render(
        <ProjectsOverview
          projects={[sampleProject]}
          sessions={[sampleSession]}
          onOpenProject={vi.fn()}
          onQuickChatInProject={vi.fn()}
          onCreateProject={vi.fn(async () => null)}
        />,
      );
    });

    const newButtons = [...container.querySelectorAll("button")].filter((btn) =>
      btn.textContent?.includes("New project"),
    );
    expect(newButtons).toHaveLength(1);
    expect(container.textContent).toContain("Research Hub");

    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();

    await act(async () => {
      const propsKey = Object.keys(searchInput).find((key) => key.startsWith("__reactProps$"));
      const reactProps = propsKey
        ? (searchInput as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey]
        : undefined;
      searchInput.value = "zzz-no-match";
      if (reactProps?.onChange) reactProps.onChange({ target: searchInput, currentTarget: searchInput });
      else searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
    });

    expect(container.textContent).toContain("No matching projects.");
    expect(container.textContent).not.toContain("Research Hub");
  });

  it("keeps a typed search visible when the last project disappears, so the query is never hidden", async () => {
    const render = (projects: ChatProjectSummary[]) =>
      root!.render(
        <ProjectsOverview
          projects={projects}
          sessions={[]}
          onOpenProject={vi.fn()}
          onQuickChatInProject={vi.fn()}
          onCreateProject={vi.fn(async () => null)}
        />,
      );
    await act(async () => { render([sampleProject]); });
    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      const propsKey = Object.keys(searchInput).find((key) => key.startsWith("__reactProps$"));
      const reactProps = propsKey
        ? (searchInput as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey]
        : undefined;
      searchInput.value = "zzz";
      reactProps?.onChange?.({ target: searchInput, currentTarget: searchInput });
    });
    await act(async () => { render([]); });

    expect((container.querySelector('input[type="search"]') as HTMLInputElement | null)?.value).toBe("zzz");
    expect(container.textContent).toContain("No matching projects.");
    expect(container.querySelectorAll(".projects-new-btn")).toHaveLength(1);
  });

  it("labels each card's chat and knowledge counts without English plural mistakes", async () => {
    await act(async () => {
      root!.render(
        <ProjectsOverview projects={[sampleProject]} sessions={[sampleSession]} onOpenProject={vi.fn()} onQuickChatInProject={vi.fn()} onCreateProject={vi.fn(async () => null)} />,
      );
    });
    expect(container.textContent).toContain("Chats 1 · Knowledge 2");
    expect(container.textContent).not.toContain("1 chats");
  });

  it("shows loading instead of an empty overview before the list has been read", async () => {
    await act(async () => {
      root!.render(
        <ProjectsOverview projects={[]} sessions={[]} loaded={false} onOpenProject={vi.fn()} onQuickChatInProject={vi.fn()} onCreateProject={vi.fn(async () => null)} />,
      );
    });
    expect(container.querySelector(".projects-overview-loading")?.textContent).toBe("Loading…");
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("No matching projects.");
    expect(container.querySelectorAll(".projects-new-btn")).toHaveLength(1);
  });

  it("shows the load error with one Retry (no search, no loading) when the first load failed", async () => {
    const onRetry = vi.fn();
    await act(async () => {
      root!.render(
        <ProjectsOverview projects={[]} sessions={[]} loaded={false} loadError="Could not load projects. Refresh to retry." onRetry={onRetry} onOpenProject={vi.fn()} onQuickChatInProject={vi.fn()} onCreateProject={vi.fn(async () => null)} />,
      );
    });
    const alert = container.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Could not load projects. Refresh to retry.");
    const retry = [...container.querySelectorAll("button")].filter((b) => b.textContent === "Retry");
    expect(retry).toHaveLength(1);
    expect(container.querySelector(".projects-overview-loading")).toBeNull();
    expect(container.querySelector('input[type="search"]')).toBeNull();
    expect(container.querySelectorAll(".projects-new-btn")).toHaveLength(1);
    // linkedom にはフォーカスが無いので、New project へ渡すことだけを確かめる（押すと Retry は消える）。
    const newBtn = container.querySelector(".projects-new-btn") as HTMLButtonElement;
    const focus = vi.fn();
    newBtn.focus = focus;
    await act(async () => { retry[0].click(); });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(1);
  });

  it("keeps a cached list, its search, and No matching projects when a refresh failed", async () => {
    await act(async () => {
      root!.render(
        <ProjectsOverview projects={[sampleProject]} sessions={[]} loaded loadError="Could not load projects. Refresh to retry." onRetry={vi.fn()} onOpenProject={vi.fn()} onQuickChatInProject={vi.fn()} onCreateProject={vi.fn(async () => null)} />,
      );
    });
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    expect(container.textContent).toContain("Research Hub");
    const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
    expect(searchInput).toBeTruthy();
    await act(async () => {
      const propsKey = Object.keys(searchInput).find((key) => key.startsWith("__reactProps$"));
      const reactProps = propsKey
        ? (searchInput as unknown as Record<string, { onChange?: (event: unknown) => void }>)[propsKey]
        : undefined;
      searchInput.value = "zzz";
      reactProps?.onChange?.({ target: searchInput, currentTarget: searchInput });
    });
    expect(container.textContent).toContain("No matching projects.");
  });
});
