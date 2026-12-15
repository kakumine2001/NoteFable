import { describe, expect, it, vi } from "vitest";
import { displayPageTitle, editablePageTitle, isUntitledPageTitle, pageTitleClassName, UNTITLED_PAGE_TITLE, untitledPageLabelKey } from "./page-title";

describe("page titles", () => {
  it("retains the stored sentinel", () => {
    expect(UNTITLED_PAGE_TITLE).toBe("Untitled");
  });

  it.each([null, undefined, "", " \n\t　", "Untitled", "　Untitled \n"])("recognizes %j as untitled", (title) => {
    expect(isUntitledPageTitle(title)).toBe(true);
    expect(editablePageTitle(title)).toBe("");
    expect(pageTitleClassName("truncate", title)).toBe("truncate is-untitled");
    expect(displayPageTitle(title, (key) => `localized: ${key}`)).toBe("localized: New page");
  });

  it.each([
    [undefined, "New page"],
    ["note", "New page"],
    ["whiteboard", "New whiteboard"],
    ["slides", "New slide deck"],
  ] as const)("localizes a %s placeholder using %s", (kind, key) => {
    expect(untitledPageLabelKey(kind)).toBe(key);
    const t = vi.fn(() => "翻訳");
    expect(displayPageTitle(" Untitled ", t, kind)).toBe("翻訳");
    expect(t).toHaveBeenCalledWith(key);
  });

  it.each(["untitled", "UNTITLED", "Untitled 2", "New page", "新規ページ", "  keep  spaces  "])("preserves %j while editing and trims only for display", (title) => {
    const t = vi.fn();
    expect(isUntitledPageTitle(title)).toBe(false);
    expect(editablePageTitle(title)).toBe(title);
    expect(pageTitleClassName("truncate", title)).toBe("truncate");
    expect(displayPageTitle(title, t, "slides")).toBe(title.trim());
    expect(t).not.toHaveBeenCalled();
  });
});
