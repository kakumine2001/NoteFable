import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  normalizeInlineRenameValue,
  resolveInlineRenameAction,
  SidebarInlineRename,
} from "./sidebar-inline-rename";
import { ReorderRowButton } from "./reorder-row-button";

describe("sidebar inline rename helpers", () => {
  it("normalizes page/chat titles by stripping line breaks and trimming", () => {
    expect(normalizeInlineRenameValue("  バグ\r\n修正  ", "title")).toBe("バグ 修正");
    expect(normalizeInlineRenameValue("  Hello   World  ", "title")).toBe("Hello   World");
  });

  it("normalizes group/project names by collapsing internal whitespace", () => {
    expect(normalizeInlineRenameValue("  Work   Items\n2026  ", "group")).toBe("Work Items 2026");
  });

  it("closes without committing when empty, whitespace-only, or unchanged", () => {
    expect(resolveInlineRenameAction("", "バグ", "title")).toEqual({ kind: "close" });
    expect(resolveInlineRenameAction("   ", "バグ", "title")).toEqual({ kind: "close" });
    expect(resolveInlineRenameAction("  バグ  ", "バグ", "title")).toEqual({ kind: "close" });
    expect(resolveInlineRenameAction("Work   A", "Work A", "group")).toEqual({ kind: "close" });
  });

  it("closes without committing when untouched even if the item title changed externally", () => {
    expect(resolveInlineRenameAction("Old title", "Auto-generated title", "title", false)).toEqual({
      kind: "close",
    });
  });

  it("commits normalized value when changed", () => {
    expect(resolveInlineRenameAction("  新タイトル  ", "バグ", "title")).toEqual({
      kind: "commit",
      value: "新タイトル",
    });
    expect(resolveInlineRenameAction("  Project   Beta ", "Project Alpha", "group")).toEqual({
      kind: "commit",
      value: "Project Beta",
    });
  });
});

describe("SidebarInlineRename markup", () => {
  it("keeps placeholder text separate from an empty initial value", () => {
    const html = renderToStaticMarkup(
      <SidebarInlineRename initialValue="" placeholder="新規ページ" label="Page title" maxLength={200} onCommit={vi.fn()} onClose={vi.fn()} />,
    );
    expect(html).toContain('placeholder="新規ページ"');
    expect(html).toContain('value=""');
  });

  it("renders an accessible inline text input with initial value and maxLength", () => {
    const html = renderToStaticMarkup(
      <SidebarInlineRename
        initialValue="バグ"
        label="Page title"
        maxLength={200}
        onCommit={async () => true}
        onClose={vi.fn()}
      />,
    );
    expect(html).toContain('class="sidebar-inline-rename"');
    expect(html).toContain('class="sidebar-inline-rename-input"');
    expect(html).toContain('value="バグ"');
    expect(html).toContain('maxLength="200"');
    expect(html).toContain('aria-label="Page title"');
    expect(html).not.toContain('role="alert"');
  });

  it("renders ReorderRowButton cleanly when onDoubleClick is provided", () => {
    const html = renderToStaticMarkup(
      <ReorderRowButton
        id="p1"
        title="バグ"
        scope="note"
        ids={["p1"]}
        onMove={async () => true}
        onOpen={vi.fn()}
        onDoubleClick={vi.fn()}
        className="flex"
      >
        <span>バグ</span>
      </ReorderRowButton>,
    );
    expect(html).toContain('class="row-drag flex"');
    expect(html).toContain("バグ");
  });
});
