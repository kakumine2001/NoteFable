import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postcss, { type AtRule, type Rule } from "postcss";
import { describe, expect, it } from "vitest";

const SRC_DIR = fileURLToPath(new URL("..", import.meta.url));

// Every stylesheet of ours that the workspace routes (/app, /note-embed, /s/[token]) load: base.css from the root layout,
// globals.css and motion.css from the workspace layouts, and the component / feature stylesheets their code imports.
const WORKSPACE_STYLESHEETS = [
  "app/base.css",
  "app/globals.css",
  "app/motion.css",
  "components/answer-actions.css",
  "components/answer-sources.css",
  "components/chat-project-settings.css",
  "components/note-assistant.css",
  "components/note-trash-history.css",
  "components/project-hub.css",
  "components/search-dialog.css",
  "components/settings-dialog.css",
  "components/slides/slides.css",
  "components/whiteboard/whiteboard.css",
];
// Stylesheets the workspace routes never load (the landing page only). They are checked the same way: the other
// non-workspace routes (legal pages, Not Found, errors) load only base.css, which is in the list above.
const NON_WORKSPACE_STYLESHEETS = ["app/[locale]/landing.css"];
const AUDITED_STYLESHEETS = [...WORKSPACE_STYLESHEETS, ...NON_WORKSPACE_STYLESHEETS];

// The individual transform properties count as transforms too.
const TRANSFORM_PROPS = ["transform", "scale", "translate", "rotate"] as const;
const TRANSFORM_TRANSITION_PROPS = new Set(["transform", "scale", "translate", "rotate", "all"]);
const TIMING_KEYWORDS = new Set(["ease", "ease-in", "ease-out", "ease-in-out", "linear", "step-start", "step-end"]);
const STATE_PSEUDO = /:(active|hover|focus|focus-visible|focus-within)(?![\w-])/;
// A reset may keep a transform that only centres the element (translate(-50%, -50%), translateY(-50%)): that is layout,
// not motion. On a right-to-left selector it may also keep the mirroring (scaleX(-1)) that flips an arrow for RTL text.
// Anything that scales, rotates or shifts by any other amount is not a reset.
const CENTER_OFFSET = String.raw`\s*(?:0|0%|-?50%)\s*`;
const CENTERING = String.raw`translate[XY]?\(${CENTER_OFFSET}(?:,${CENTER_OFFSET})?\)`;
const CENTERING_ONLY = new RegExp(String.raw`^(?:\s*${CENTERING})+\s*$`);
const CENTERING_OR_MIRRORING_ONLY = new RegExp(String.raw`^(?:\s*(?:${CENTERING}|scaleX\(\s*-1\s*\)))+\s*$`);
const RTL_SELECTOR = /\[dir=["']?rtl["']?\]|:dir\(rtl\)/;
// transition-duration this short counts as no transition (the 0.01ms trick keeps transitionend firing).
const NO_DURATION = /^\s*(0|0s|0ms|0\.01ms)(\s*,\s*(0|0s|0ms|0\.01ms))*\s*$/;

function listCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCssFiles(full));
    else if (entry.name.endsWith(".css")) out.push(path.relative(SRC_DIR, full).replace(/\\/g, "/"));
  }
  return out;
}

// Splits a comma-separated list on top-level commas (commas inside :not(...) / :is(...) stay with their selector).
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

// Which prefers-reduced-motion media block (if any) the rule sits in. "reduce-only" means the rule sits only in plain
// `@media (prefers-reduced-motion: reduce)` blocks, so it applies on every viewport once reduced motion is on: only such
// rules count as resets. A reduce block with extra conditions (a viewport width, hover) covers just part of the cases.
function reducedMotionContext(rule: Rule): "reduce-only" | "reduce-partial" | "no-preference" | null {
  let reduce = false;
  let onlyPlainReduce = true;
  for (let parent = rule.parent; parent && parent.type !== "root"; parent = parent.parent) {
    if (parent.type !== "atrule") continue;
    const atRule = parent as AtRule;
    const params = atRule.params.replace(/\s+/g, " ").trim();
    if (atRule.name === "media" && /prefers-reduced-motion/.test(params)) {
      // `not (prefers-reduced-motion: reduce)` applies only when reduced motion is off, like no-preference.
      if (/prefers-reduced-motion:\s*no-preference/.test(params) || /\bnot\b/.test(params)) return "no-preference";
      reduce = true;
      if (params !== "(prefers-reduced-motion: reduce)") onlyPlainReduce = false;
    } else {
      onlyPlainReduce = false;
    }
  }
  if (!reduce) return null;
  return onlyPlainReduce ? "reduce-only" : "reduce-partial";
}

// The properties a transition list animates. An item without a property name (`transition: 150ms ease`) animates `all`;
// vendor prefixes are dropped (`-webkit-transform` -> `transform`).
function transitionedProperties(value: string, isShorthand: boolean): string[] {
  return splitSelectors(value).map((item) => {
    const first = item.split(" ")[0]!.toLowerCase();
    const isPropertyName = /^-?[a-z][a-z-]*$/.test(first) && !TIMING_KEYWORDS.has(first);
    if (isShorthand && !isPropertyName) return "all";
    return first.replace(/^-(webkit|moz|ms|o)-/, "");
  });
}

function transitionAnimatesTransform(rule: Rule): boolean {
  const transition = declValue(rule, "transition");
  if (transition && transitionedProperties(transition.value, true).some((prop) => TRANSFORM_TRANSITION_PROPS.has(prop))) return true;
  const property = declValue(rule, "transition-property");
  return !!property && transitionedProperties(property.value, false).some((prop) => TRANSFORM_TRANSITION_PROPS.has(prop));
}

type MotionRules = {
  // `offset` is the rule's position in the file (compared to tell "after"); `line` is for messages.
  pressOrHoverTransforms: { selector: string; prop: string; line: number; offset: number }[];
  transformTransitions: { selector: string; line: number; offset: number }[];
  // Per transform property, the selectors the reduced-motion block resets with `<prop>: none !important`.
  reducedTransformNone: Map<string, Set<string>>;
  // Per transform property and selector, the offsets of reduced-motion resets that remove the motion
  // (`none !important`, or a centring-only transform with !important; on RTL selectors also a mirroring one).
  reducedTransformReset: Map<string, Map<string, number[]>>;
  reducedTransitionNone: Set<string>;
  // Selector -> offsets of reduced-motion rules that stop its transitions (`transition: none !important`,
  // or `transition-duration: 0.01ms !important`).
  reducedTransitionReset: Map<string, number[]>;
};

function addOffset(map: Map<string, number[]>, key: string, offset: number) {
  const offsets = map.get(key) ?? [];
  offsets.push(offset);
  map.set(key, offsets);
}

function collect(cssText: string): MotionRules {
  const root = postcss.parse(cssText);
  const result: MotionRules = {
    pressOrHoverTransforms: [],
    transformTransitions: [],
    reducedTransformNone: new Map(TRANSFORM_PROPS.map((prop) => [prop, new Set<string>()])),
    reducedTransformReset: new Map(TRANSFORM_PROPS.map((prop) => [prop, new Map<string, number[]>()])),
    reducedTransitionNone: new Set(),
    reducedTransitionReset: new Map(),
  };

  root.walkRules((rule) => {
    // Keyframe steps are animations, not controls.
    if (rule.parent?.type === "atrule" && (rule.parent as AtRule).name === "keyframes") return;
    const selectors = splitSelectors(rule.selector);
    const line = rule.source?.start?.line ?? 0;
    const offset = rule.source?.start?.offset ?? 0;

    const context = reducedMotionContext(rule);
    // Rules that only apply when the user has not asked for reduced motion need no override.
    if (context === "no-preference") return;
    // Rules in a reduce block that has extra conditions are reduced-motion styles themselves, but do not count as resets.
    if (context === "reduce-partial") return;
    if (context === "reduce-only") {
      for (const prop of TRANSFORM_PROPS) {
        const value = declValue(rule, prop);
        if (!value?.important) continue;
        if (value.value === "none") {
          for (const s of selectors) result.reducedTransformNone.get(prop)!.add(s);
        }
        for (const s of selectors) {
          const isReset =
            value.value === "none" ||
            CENTERING_ONLY.test(value.value) ||
            (RTL_SELECTOR.test(s) && CENTERING_OR_MIRRORING_ONLY.test(value.value));
          if (isReset) addOffset(result.reducedTransformReset.get(prop)!, s, offset);
        }
      }
      const transition = declValue(rule, "transition");
      if (transition?.value === "none" && transition.important) {
        for (const s of selectors) result.reducedTransitionNone.add(s);
      }
      const duration = declValue(rule, "transition-duration");
      if ((transition?.value === "none" && transition.important) || (duration?.important && NO_DURATION.test(duration.value))) {
        for (const s of selectors) addOffset(result.reducedTransitionReset, s, offset);
      }
      return;
    }

    for (const prop of TRANSFORM_PROPS) {
      const value = declValue(rule, prop);
      if (!value || value.value === "none") continue;
      for (const s of selectors) {
        if (STATE_PSEUDO.test(s)) result.pressOrHoverTransforms.push({ selector: s, prop, line, offset });
      }
    }
    if (transitionAnimatesTransform(rule)) {
      for (const s of selectors) result.transformTransitions.push({ selector: s, line, offset });
    }
  });

  return result;
}

// A reset counts when it names the selector (exactly or without its :not(...) guards) later in the same file.
function resetAfter(resets: Map<string, number[]>, selector: string, offset: number): boolean {
  return [selector, withoutNotGuards(selector)].some((s) => (resets.get(s) ?? []).some((resetOffset) => resetOffset > offset));
}

const STYLESHEETS = AUDITED_STYLESHEETS.map((file) => ({
  file,
  rules: collect(readFileSync(path.join(SRC_DIR, file), "utf8")),
}));
const rulesOf = (file: string) => STYLESHEETS.find((sheet) => sheet.file === file)!.rules;

// Selector -> property -> value of the !important declarations in plain `@media (prefers-reduced-motion: reduce)` blocks.
function reducedImportantDecls(file: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  postcss.parse(readFileSync(path.join(SRC_DIR, file), "utf8")).walkRules((rule) => {
    if (reducedMotionContext(rule) !== "reduce-only") return;
    rule.walkDecls((decl) => {
      if (!decl.important) return;
      for (const s of splitSelectors(rule.selector)) {
        const decls = out.get(s) ?? new Map<string, string>();
        decls.set(decl.prop, decl.value.trim());
        out.set(s, decls);
      }
    });
  });
  return out;
}

describe("our stylesheets under prefers-reduced-motion: reduce", () => {
  it("audits every stylesheet in src (new ones must be classified here)", () => {
    expect([...listCssFiles(SRC_DIR)].sort()).toEqual([...AUDITED_STYLESHEETS].sort());
  });

  it("finds the press transforms and transform transitions it guards", () => {
    // Sanity check: if the parser stopped seeing rules, the checks below would pass vacuously.
    const motion = rulesOf("app/motion.css");
    expect(motion.pressOrHoverTransforms.map((r) => r.selector)).toEqual(
      expect.arrayContaining([
        ".ws-util-pill:active:not(:disabled)",
        ".ws-filter-pill:active:not(:disabled)",
        ".ws-create-card:active:not(:disabled)",
        ".note-ai-fab:active",
      ]),
    );
    expect(motion.transformTransitions.map((r) => r.selector)).toEqual(
      expect.arrayContaining([".ws-util-pill", ".ws-filter-pill", ".notion-button"]),
    );
    expect(motion.reducedTransformNone.get("transform")!.size).toBeGreaterThan(0);
    expect(motion.reducedTransitionNone.size).toBeGreaterThan(0);

    const globals = rulesOf("app/globals.css");
    expect(globals.pressOrHoverTransforms.map((r) => r.selector)).toEqual(
      expect.arrayContaining([
        ".ws-circle-btn:active:not(:disabled)",
        ".sidebar-footer-cta:active",
        ".nf-starters button:hover",
        ".ws-create-card:hover:not(:disabled) .ws-create-icon",
        ".notes-floating-toc:focus-within .notes-floating-toc-panel",
      ]),
    );
    expect(globals.transformTransitions.map((r) => r.selector)).toEqual(
      expect.arrayContaining([".ws-circle-btn", ".sidebar-footer-cta", ".nf-starters button", ".ws-create-icon", ".ws-create-plus"]),
    );
    expect(rulesOf("components/project-hub.css").pressOrHoverTransforms.map((r) => r.selector)).toContain(".project-color-swatch:hover");

    const landing = rulesOf("app/[locale]/landing.css");
    expect(landing.pressOrHoverTransforms.map((r) => r.selector)).toEqual(
      expect.arrayContaining([
        ".tl-composer:hover",
        ".tl-composer:hover .tl-composer-send",
        ".tl-card:hover",
        ".tl-finale-cta:hover",
        ".tl-nav-cta:hover svg",
        '[dir="rtl"] .tl-nav-cta:hover svg',
        '[dir="rtl"] .tl-finale-cta:hover svg',
      ]),
    );
    expect(landing.transformTransitions.map((r) => r.selector)).toEqual(
      expect.arrayContaining([".tl-composer", ".tl-composer-send", ".tl-card", ".tl-finale-cta", ".tl-nav-cta svg", ".tl-node::after", ".tl-live .tl-card"]),
    );
  });

  it("cancels every :active / :hover / :focus transform with !important after it, in the same file", () => {
    const missing = STYLESHEETS.flatMap(({ file, rules }) =>
      rules.pressOrHoverTransforms
        .filter(({ selector, prop, offset }) => !resetAfter(rules.reducedTransformReset.get(prop)!, selector, offset))
        .map(({ selector, prop, line }) => `src/${file}:${line} ${selector} (expected "${withoutNotGuards(selector)} { ${prop}: none !important }" in a reduced-motion block after it)`),
    );
    expect(missing, "Add these selectors to a prefers-reduced-motion: reduce block later in the same file (and its copy in base.css, if copied)").toEqual([]);
  });

  it("cancels every transform transition with transition: none !important after it, in the same file", () => {
    const missing = STYLESHEETS.flatMap(({ file, rules }) =>
      rules.transformTransitions
        .filter(({ selector, offset }) => !resetAfter(rules.reducedTransitionReset, selector, offset))
        .map(({ selector, line }) => `src/${file}:${line} ${selector}`),
    );
    expect(missing, "Add these selectors to a `transition: none !important` rule in a prefers-reduced-motion: reduce block later in the same file (and its copy in base.css, if copied)").toEqual([]);
  });

  it("cancels motion.css's press transforms with <property>: none !important", () => {
    const motion = rulesOf("app/motion.css");
    const missing = motion.pressOrHoverTransforms
      .filter(({ selector, prop }) => !motion.reducedTransformNone.get(prop)!.has(withoutNotGuards(selector)))
      .map(({ selector, prop, line }) => `src/app/motion.css:${line} ${selector} (expected "${withoutNotGuards(selector)} { ${prop}: none !important }" in the reduced-motion block)`);
    expect(missing, "Add these selectors to the reduced-motion block of motion.css (and its copy in base.css)").toEqual([]);
  });

  it("cancels motion.css's transform transitions with transition: none !important", () => {
    const motion = rulesOf("app/motion.css");
    const missing = motion.transformTransitions
      .filter(({ selector }) => !motion.reducedTransitionNone.has(withoutNotGuards(selector)))
      .map(({ selector, line }) => `src/app/motion.css:${line} ${selector}`);
    expect(missing, "Add these selectors to the `transition: none !important` rule in the reduced-motion block of motion.css (and its copy in base.css)").toEqual([]);
  });

  it("keeps the right-to-left mirroring of the landing page arrows while stopping their hover shift", () => {
    const decls = reducedImportantDecls("app/[locale]/landing.css");
    for (const arrow of [".tl-nav-cta", ".tl-finale-cta"]) {
      expect(decls.get(`${arrow}:hover svg`)?.get("transform"), arrow).toBe("none");
      expect(decls.get(`[dir="rtl"] ${arrow}:hover svg`)?.get("transform"), arrow).toBe("scaleX(-1)");
    }
  });

  // The library stylesheets our routes import (note-editor.tsx, whiteboard-editor.tsx; Excalidraw's production build).
  const BLOCKNOTE_CSS = readFileSync(path.join(SRC_DIR, "../node_modules/@blocknote/ariakit/dist/style.css"), "utf8");
  const EXCALIDRAW_CSS = readFileSync(path.join(SRC_DIR, "../node_modules/@excalidraw/excalidraw/dist/prod/index.css"), "utf8");
  // A reset only works while the library still uses the class names it targets: fail when an upgrade renames one.
  function expectLibraryClasses(libraryCss: string, selector: string) {
    for (const className of selector.match(/\.[\w-]+/g) ?? []) {
      if (className === ".notes-block-editor") continue;
      expect(libraryCss.includes(className), `${className} (from ${selector}) no longer appears in the library CSS`).toBe(true);
    }
  }

  it("stops the decorative motion of BlockNote and Excalidraw that the libraries leave running", () => {
    // These come from the libraries' own CSS (node_modules), which the generic checks above do not read; pin our resets.
    const globals = reducedImportantDecls("app/globals.css");
    for (const selector of [
      '.notes-block-editor .bn-block-outer:not([data-block-dragging="true"])',
      ".notes-block-editor .bn-block-content",
      ".notes-block-editor .bn-block-content::before",
      ".notes-block-editor .bn-block-group .bn-block-group > .bn-block-outer::before",
      ".prosemirror-dropcursor-block",
      ".prosemirror-dropcursor-vertical",
    ]) {
      expect(globals.get(selector)?.get("transition"), selector).toBe("none");
      expectLibraryClasses(BLOCKNOTE_CSS, selector);
    }
    const whiteboard = reducedImportantDecls("components/whiteboard/whiteboard.css");
    for (const selector of [
      ".excalidraw .Avatar:active",
      ".excalidraw .library-unit:active .library-unit__adder",
      ".excalidraw .viewport-status-frame__badge--clickable:active",
      ".excalidraw .PasteChartDialog .PasteChartDialog__reshuffleBtn:active",
      ".excalidraw .PasteChartDialog .ChartPreview:active",
      ".excalidraw .UnlockPopup:active svg",
      ".excalidraw .Modal__content",
    ]) {
      expect(whiteboard.get(selector)?.get("transform"), selector).toBe("none");
      expectLibraryClasses(EXCALIDRAW_CSS, selector);
    }
    for (const selector of [
      ".excalidraw .PasteChartDialog .PasteChartDialog__reshuffleBtn",
      ".excalidraw .Switch::before",
      ".excalidraw .top-picks-dnd.is-dnd-active .top-picks-dnd__pick",
      ".excalidraw-top-picks-dnd-ghost",
      ".excalidraw-top-picks-dnd-ghost__content",
      ".excalidraw-top-picks-dnd-ghost--dropping",
      ".excalidraw .layer-ui__wrapper.animate",
      ".reset-zoom-button-wrapper",
    ]) {
      expect(whiteboard.get(selector)?.get("transition-duration"), selector).toMatch(NO_DURATION);
      expectLibraryClasses(EXCALIDRAW_CSS, selector);
    }
    for (const selector of [".excalidraw .library-unit__adder", ".excalidraw .ExcButton .ExcButton__statusIcon", ".excalidraw .top-picks-dnd__pick.is-dnd-duplicate"]) {
      expect(whiteboard.get(selector)?.get("animation"), selector).toBe("none");
      expectLibraryClasses(EXCALIDRAW_CSS, selector);
    }
    expect(whiteboard.get(".excalidraw .Modal__content")?.get("animation-name")).toBe("whiteboard-modal-fade-in");
  });

  it("covers the workspace utility pills, filter pills and create cards", () => {
    // .ws-create-card has no transition rule in motion.css (its transition lives in globals.css), so the generic check
    // above would not notice it dropping out of the transition list; pin it here.
    const motion = rulesOf("app/motion.css");
    for (const control of [".ws-util-pill", ".ws-filter-pill", ".ws-create-card"]) {
      expect(motion.reducedTransformNone.get("transform")!.has(`${control}:active`), control).toBe(true);
      expect(motion.reducedTransitionNone.has(control), control).toBe(true);
    }
  });
});
