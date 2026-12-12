import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import postcss, { type Rule } from "postcss";
import { describe, expect, it } from "vitest";

const GLOBALS = fileURLToPath(new URL("./globals.css", import.meta.url));

function composerRules() {
  const rules: Rule[] = [];
  postcss.parse(readFileSync(GLOBALS, "utf8")).walkRules((rule) => {
    if (rule.selectors.some((selector) => selector.startsWith(".notion-composer:"))) rules.push(rule);
  });
  return rules;
}

describe("chat composer focus look", () => {
  // Focus goes back to "+" inside the composer when a dialog it opened closes. A mouse or touch user must not see the
  // composer light up for that: only typing (a text box always matches :focus-visible) or keyboard focus may.
  it("lights the composer only for :focus-visible inside it", () => {
    const rules = composerRules();
    const lit = rules.filter((rule) => rule.selectors.includes(".notion-composer:has(:focus-visible)"));
    expect(lit).toHaveLength(1);
    const decls = Object.fromEntries(lit[0].nodes.flatMap((node) => (node.type === "decl" ? [[node.prop, node.value]] : [])));
    expect(decls["border-color"]).toBe("var(--nf-accent-line)");
    expect(decls["box-shadow"]).toContain("var(--nf-accent-soft)");
  });

  it("does not light the composer for any focus inside it", () => {
    const selectors = composerRules().flatMap((rule) => rule.selectors);
    expect(selectors.filter((selector) => selector.includes(":focus-within"))).toEqual([]);
  });
});
