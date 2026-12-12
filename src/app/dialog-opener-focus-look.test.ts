import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import { describe, expect, it } from "vitest";

// ダイアログを閉じると、フォーカスは開いたボタンへ戻る（useBackToClose）。マウス・タップで操作した人には、
// そのせいで枠が光ったり、行末の操作が出たままになったりしてはいけない（:focus-within ではなく :focus-visible で見る）。

function selectors(relativePath: string) {
  const file = fileURLToPath(new URL(relativePath, import.meta.url));
  const found: string[] = [];
  postcss.parse(readFileSync(file, "utf8")).walkRules((rule) => { found.push(...rule.selectors); });
  return found;
}

describe("containers that hold dialog openers do not light up for pointer focus returning from a dialog", () => {
  it("the page AI panel's composer (its + opens Attach pages and Generate an image)", () => {
    const all = selectors("../components/note-assistant.css").filter((selector) => selector.startsWith(".note-ai-composer:"));
    expect(all).toContain(".note-ai-composer:has(:focus-visible)");
    expect(all.filter((selector) => selector.includes(":focus-within"))).toEqual([]);
  });

  it("the workspace home's AI studio (Options and Send open the AI generate dialog)", () => {
    const all = selectors("./globals.css").filter((selector) => selector.startsWith(".ws-ai-studio:"));
    expect(all).toContain(".ws-ai-studio:has(:focus-visible)");
    expect(all.filter((selector) => selector.includes(":focus-within"))).toEqual([]);
  });

  it("sidebar rows do not keep their row actions shown for pointer focus on a row action (the … that opened a menu or dialog)", () => {
    const rowFocus = selectors("./globals.css").filter((selector) => selector.startsWith(".notion-session-row:focus-within"));
    expect(rowFocus.length).toBeGreaterThanOrEqual(3);
    for (const selector of rowFocus) {
      expect(selector).toContain(":not(:has(.notion-row-action:focus:not(:focus-visible)))");
    }
  });
});
