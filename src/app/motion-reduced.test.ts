import { readFileSync } from "node:fs";
import postcss, { type AtRule, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

const MOTION_CSS = readFileSync(new URL("./motion.css", import.meta.url), "utf8");
// The individual transform properties count as transforms too.
const TRANSFORM_PROPS = ["transform", "scale", "translate", "rotate"] as const;
const ANIMATES_TRANSFORM = /(^|[\s,])(transform|scale|translate|rotate|all)(?=[\s,]|$)/;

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

// Which prefers-reduced-motion media block (if any) the rule sits in.
function reducedMotionContext(rule: Rule): "reduce" | "no-preference" | null {
  for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
    if (parent.type !== "atrule" || (parent as AtRule).name !== "media") continue;
    const params = (parent as AtRule).params;
    if (/prefers-reduced-motion:\s*reduce/.test(params)) return "reduce";
    if (/prefers-reduced-motion:\s*no-preference/.test(params)) return "no-preference";
  }
  return null;
}

function transitionAnimatesTransform(rule: Rule): boolean {
  const transition = declValue(rule, "transition");
  if (transition && ANIMATES_TRANSFORM.test(transition.value)) return true;
  const property = declValue(rule, "transition-property");
  return !!property && ANIMATES_TRANSFORM.test(property.value);
}

type MotionRules = {
  pressOrHoverTransforms: { selector: string; prop: string; line: number }[];
  transformTransitions: { selector: string; line: number }[];
  // Per transform property, the selectors the reduced-motion block resets with `<prop>: none !important`.
  reducedTransformNone: Map<string, Set<string>>;
  reducedTransitionNone: Set<string>;
};

function collect(cssText: string): MotionRules {
  const root = postcss.parse(cssText);
  const result: MotionRules = {
    pressOrHoverTransforms: [],
    transformTransitions: [],
    reducedTransformNone: new Map(TRANSFORM_PROPS.map((prop) => [prop, new Set<string>()])),
    reducedTransitionNone: new Set(),
  };

  root.walkRules((rule) => {
    // Keyframe steps are animations, not controls.
    if (rule.parent?.type === "atrule" && (rule.parent as AtRule).name === "keyframes") return;
    const selectors = splitSelectors(rule.selector);
    const line = rule.source?.start?.line ?? 0;

    const context = reducedMotionContext(rule);
    // Rules that only apply when the user has not asked for reduced motion need no override.
    if (context === "no-preference") return;
    if (context === "reduce") {
      for (const prop of TRANSFORM_PROPS) {
        const value = declValue(rule, prop);
        if (value?.value === "none" && value.important) {
          for (const s of selectors) result.reducedTransformNone.get(prop)!.add(s);
        }
      }
      const transition = declValue(rule, "transition");
      if (transition?.value === "none" && transition.important) {
        for (const s of selectors) result.reducedTransitionNone.add(s);
      }
      return;
    }

    for (const prop of TRANSFORM_PROPS) {
      const value = declValue(rule, prop);
      if (!value || value.value === "none") continue;
      for (const s of selectors) {
        if (/:(active|hover)\b/.test(s)) result.pressOrHoverTransforms.push({ selector: s, prop, line });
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
    expect(rules.reducedTransformNone.get("transform")!.size).toBeGreaterThan(0);
    expect(rules.reducedTransitionNone.size).toBeGreaterThan(0);
  });

  it("cancels every :active / :hover transform with <property>: none !important", () => {
    const missing = rules.pressOrHoverTransforms
      .filter(({ selector, prop }) => !rules.reducedTransformNone.get(prop)!.has(withoutNotGuards(selector)))
      .map(({ selector, prop, line }) => `src/app/motion.css:${line} ${selector} (expected "${withoutNotGuards(selector)} { ${prop}: none !important }" in the reduced-motion block)`);
    expect(missing, "Add these selectors to the reduced-motion block of motion.css (and its copy in base.css)").toEqual([]);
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
      expect(rules.reducedTransformNone.get("transform")!.has(`${control}:active`), control).toBe(true);
      expect(rules.reducedTransitionNone.has(control), control).toBe(true);
    }
  });
});
