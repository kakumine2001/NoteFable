import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { whiteboardToolbarLayout } from "@/lib/whiteboard/toolbar-fit";
import { WhiteboardChrome, type WhiteboardChromeProps } from "./whiteboard-ui";

vi.mock("@excalidraw/excalidraw", () => ({}));
vi.mock("@/components/answer-actions", () => ({
  AnswerMenu: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
}));

afterEach(() => vi.unstubAllGlobals());

it.each([320, 640, 1440])("offers Equation exactly once, inside More tools at %ipx", async (width) => {
  const { window, document } = parseHTML("<html><body></body></html>");
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.body);
  const toolbar = whiteboardToolbarLayout(width, true);
  const onInsertFormula = vi.fn();
  const props = {
    ui: { tool: "selection", selectedCount: 0, zoom: 1 },
    editable: true, compact: toolbar.compact, toolbar, onInsertFormula,
  } as unknown as WhiteboardChromeProps;
  try {
    await act(() => root.render(<WhiteboardChrome {...props} />));
    const bar = document.querySelector('[role="toolbar"]')!;
    expect(bar.querySelector('[aria-label="Equation"], [data-tool="formula"]')).toBeNull();
    await act(() => bar.querySelector<HTMLButtonElement>('[aria-label="More tools"]')!.click());
    const equations = [...bar.querySelectorAll<HTMLButtonElement>('[role="menu"] button')]
      .filter((button) => button.textContent === "Equation");
    expect(equations).toHaveLength(1);
    expect(equations[0].nextElementSibling?.textContent).toBe("Link to a page");
    await act(() => equations[0].click());
    expect(onInsertFormula).toHaveBeenCalledOnce();
    expect(bar.querySelector('[role="menu"]')).toBeNull();
  } finally {
    await act(() => root.unmount());
  }
});
