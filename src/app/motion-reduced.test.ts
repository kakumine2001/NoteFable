import { readFileSync } from "node:fs";
import postcss, { type AtRule, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

const MOTION_CSS = readFileSync(new URL("./motion.css", import.meta.url), "utf8");
const REDUCED_PARAMS = "(prefers-reduced-motion: reduce)";

// Splits a selector list on top-level commas (commas inside :not(...) / :is(...) stay with their selector).
function splitSelectors(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of list) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      out.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  out.push(current);
  return out.map((s) => s.replace(/\s+/g, " ").trim()).filter(Boolean);
}

// The selector with its :not(...) guards removed: ".a:active:not(:disabled)" -> ".a:active".
// The reduced-motion block names the bare state, which also covers every guarded variant.
function withoutNotGuards(selector: string): string {
  let out = selector;
  let prev;
  do {
    prev = out;
    out = out.replace(/:not\([^()]*(?:\([^()]*\)[^()]*)*\)/g, "");
  } while (out !== prev);
  return out.trim();
}

function declValue(rule: Rule, prop: string): { value: string; important: boolean } | null {
  let found: { value: string; important: boolean } | null = null;
  rule.walkDecls(prop, (decl) => {
    found = { value: decl.value.trim(), important: decl.important };
  });
  return found;
}

function isInsideReducedBlock(rule: Rule): boolean {
  for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
    if (parent.type === "atrule" && (parent as AtRule).name === "media" && (parent as AtRule).params.trim() === REDUCED_PARAMS) {
      return true;
    }
  }
  return false;
}

function transitionAnimatesTransform(rule: Rule): boolean {
  const transition = declValue(rule, "transition");
  if (transition && /(^|[\s,])(transform|all)(?=[\s,]|$)/.test(transition.value)) return true;
  const property = declValue(rule, "transition-property");
  return !!property && /(^|[\s,])(transform|all)(?=[\s,]|$)/.test(property.value);
}

type MotionRules = {
  pressOrHoverTransforms: { selector: string; line: number }[];
  transformTransitions: { selector: string; line: number }[];
  reducedTransformNone: Set<string>;
  reducedTransitionNone: Set<string>;
};

function collect(cssText: string): MotionRules {
  const root = postcss.parse(cssText);
  const result: MotionRules = {
    pressOrHoverTransforms: [],
    transformTransitions: [],
    reducedTransformNone: new Set(),
    reducedTransitionNone: new Set(),
  };

  root.walkRules((rule) => {
    // Keyframe steps are animations, not controls.
    if (rule.parent?.type === "atrule" && (rule.parent as AtRule).name === "keyframes") return;
    const selectors = splitSelectors(rule.selector);
    const line = rule.source?.start?.line ?? 0;

    if (isInsideReducedBlock(rule)) {
      const transform = declValue(rule, "transform");
      if (transform?.value === "none" && transform.important) {
        for (const s of selectors) result.reducedTransformNone.add(s);
      }
      const transition = declValue(rule, "transition");
      if (transition?.value === "none" && transition.important) {
        for (const s of selectors) result.reducedTransitionNone.add(s);
      }
      return;
    }

    const transform = declValue(rule, "transform");
    if (transform && transform.value !== "none") {
      for (const s of selectors) {
        if (/:(active|hover)\b/.test(s)) result.pressOrHoverTransforms.push({ selector: s, line });
      }
    }
    if (transitionAnimatesTransform(rule)) {
      for (const s of selectors) result.transformTransitions.push({ selector: s, line });
    }
  });

  return result;
}

describe("motion.css under prefers-reduced-motion: reduce", () => {
  const rules = collect(MOTION_CSS);

  it("finds the press transforms and transform transitions it guards", () => {
    // Sanity check: if the parser stopped seeing rules, the checks below would pass vacuously.
    expect(rules.pressOrHoverTransforms.map((r) => r.selector)).toEqual(
      expect.arrayContaining([
        ".ws-util-pill:active:not(:disabled)",
        ".ws-filter-pill:active:not(:disabled)",
        ".ws-create-card:active:not(:disabled)",
        ".note-ai-fab:active",
      ]),
    );
    expect(rules.transformTransitions.map((r) => r.selector)).toEqual(
      expect.arrayContaining([".ws-util-pill", ".ws-filter-pill", ".notion-button"]),
    );
    expect(rules.reducedTransformNone.size).toBeGreaterThan(0);
    expect(rules.reducedTransitionNone.size).toBeGreaterThan(0);
  });

  it("cancels every :active / :hover transform with transform: none !important", () => {
    const missing = rules.pressOrHoverTransforms
      .filter(({ selector }) => !rules.reducedTransformNone.has(withoutNotGuards(selector)))
      .map(({ selector, line }) => `src/app/motion.css:${line} ${selector} (expected "${withoutNotGuards(selector)}" in the reduced-motion block)`);
    expect(missing, "Add these selectors to the `transform: none !important` rule in the reduced-motion block of motion.css (and its copy in base.css)").toEqual([]);
  });

  it("cancels every transform transition with transition: none !important", () => {
    const missing = rules.transformTransitions
      .filter(({ selector }) => !rules.reducedTransitionNone.has(withoutNotGuards(selector)))
      .map(({ selector, line }) => `src/app/motion.css:${line} ${selector}`);
    expect(missing, "Add these selectors to the `transition: none !important` rule in the reduced-motion block of motion.css (and its copy in base.css)").toEqual([]);
  });

  it("covers the workspace utility pills, filter pills and create cards", () => {
    // .ws-create-card has no transition rule in motion.css (its transition lives in globals.css), so the generic check
    // above would not notice it dropping out of the transition list; pin it here.
    for (const control of [".ws-util-pill", ".ws-filter-pill", ".ws-create-card"]) {
      expect(rules.reducedTransformNone.has(`${control}:active`), control).toBe(true);
      expect(rules.reducedTransitionNone.has(control), control).toBe(true);
    }
  });
});
