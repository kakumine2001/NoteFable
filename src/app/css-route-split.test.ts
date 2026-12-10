import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postcss, { type ChildNode } from "postcss";
import { describe, expect, it } from "vitest";

const APP_DIR = fileURLToPath(new URL(".", import.meta.url));
const SRC_DIR = path.resolve(APP_DIR, "..");

const COPIED_SECTION_MARKER = "/* ===== Copied from globals.css and motion.css (do not edit in one place only) =====";

// Every rule copied into base.css, in order: its enclosing at-rules and the first 60 characters of its selector.
// The first test proves each copy still equals its original; this list proves no copy was dropped or added by accident.
// Non-workspace routes (landing, legal pages, error screens, not-found) receive ONLY these rules from globals.css and motion.css.
const EXPECTED_COPIES = [
  ".notion-icon-button:focus-visible, .notion-button:focus-visi",
  ":root",
  ".chat-actions-menu",
  ".chat-actions-menu::backdrop",
  ".chat-menu-item",
  ".chat-menu-item:hover:not(:disabled), .chat-menu-item:focus-",
  ".chat-menu-item:disabled",
  ".language-menu-name",
  ".language-menu-check",
  ".language-menu-error",
  "@media (max-width: 639px) :: .chat-menu-item",
  ".nf-char",
  ".nf-char-actor",
  ".nf-char-accent",
  ".nf-char-gaze",
  ".nf-char-eye",
  ".notion-button",
  ".notion-button:hover",
  ".notion-button-primary",
  ".notion-button-primary:hover:not(:disabled)",
  ".notion-button-primary:disabled",
  ".app-error-screen",
  ".app-error-card",
  ".app-error-card h1",
  ".app-error-card p",
  ".app-error-actions",
  "@media (prefers-reduced-motion: reduce) :: .motion-menu, .motion-fade-in, .motion-sidebar-panel, .motio",
  "html, .notes-workspace",
  ".chat-actions-menu.language-menu",
  ".language-menu[open]",
  ".language-menu-search",
  ".language-menu-search:focus-within",
  ".language-menu-search input",
  "@media (max-width: 639px), (pointer: coarse) :: .language-menu-search input",
  ".language-menu-options",
  ".language-menu .language-menu-name",
  ".language-menu-name small",
  ".language-menu [aria-checked=\"true\"]",
  ".language-menu-empty",
  "[dir=\"rtl\"] .rtl-mirror, [dir=\"rtl\"] .signin-back svg, [dir=",
  ":lang(ar) :is(h1, h2, h3, h4, h5, h6, .notes-title, .signin-",
  ":root[data-theme=\"dark\"]",
  ":root[data-theme=\"dark\"] .notion-send:not(:disabled), :root[",
  ":root[data-theme=\"dark\"] .notion-composer, :root[data-theme=",
  ":root",
  ".notion-button, .notion-icon-button, .notion-sidebar-action,",
  ".notion-button:active:not(:disabled), .notion-icon-button:ac",
  "@media (prefers-reduced-motion: reduce) :: .notion-button, .notion-icon-button, .notion-sidebar-action,",
  "@media (prefers-reduced-motion: reduce) :: .notion-button:active, .notion-icon-button:active, .notion-s",
];

function readAppFile(relPath: string): string {
  return readFileSync(path.join(APP_DIR, relPath), "utf8");
}

function cssImports(source: string): string[] {
  return [...source.matchAll(/^\s*import\s+["']([^"']+\.css)["']\s*;?/gm)].map((match) => match[1]);
}

function listCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listCssFiles(full));
    else if (entry.name.endsWith(".css")) out.push(full);
  }
  return out;
}

type ExtractedRule = {
  source: string;
  line: number;
  wrappers: string[];
  selector: string;
  key: string;
};

function extractRules(cssText: string, source: string, lineOffset = 0): ExtractedRule[] {
  const root = postcss.parse(cssText);
  const out: ExtractedRule[] = [];

  function walk(nodes: ChildNode[], wrappers: string[]) {
    for (const node of nodes) {
      if (node.type === "rule") {
        const raw = node.toString();
        out.push({
          source,
          line: (node.source?.start?.line ?? 1) + lineOffset,
          wrappers,
          selector: node.selector.replace(/\s+/g, " ").trim(),
          key: `${wrappers.join(" > ")} || ${raw}`,
        });
      } else if (node.type === "atrule") {
        const head = `@${node.name} ${node.params}`.trim();
        if (node.name === "keyframes") {
          out.push({
            source,
            line: (node.source?.start?.line ?? 1) + lineOffset,
            wrappers,
            selector: head,
            key: `${wrappers.join(" > ")} || AT || ${node.toString()}`,
          });
        } else if (node.name === "theme" || node.name === "import" || node.name === "reference" || !node.nodes) {
          continue;
        } else {
          walk(node.nodes, [...wrappers, head]);
        }
      }
    }
  }

  walk(root.nodes, []);
  return out;
}

describe("route-level CSS split", () => {
  it("keeps every copied rule in base.css byte-identical to its original in globals.css or motion.css and in the same relative order", () => {
    const base = readAppFile("./base.css");
    const globals = readAppFile("./globals.css");
    const motion = readAppFile("./motion.css");

    const markerIdx = base.indexOf(COPIED_SECTION_MARKER);
    expect(
      markerIdx,
      "src/app/base.css must contain the copied-section header comment separating the moved prefix from copied rules",
    ).toBeGreaterThan(0);

    const prefixCss = base.slice(0, markerIdx);
    const copiedCss = base.slice(markerIdx);
    const copiedLineOffset = prefixCss.split("\n").length - 1;

    // Prefix holds only the moved foundational rules (:root, html/body/form/*/button defaults).
    const prefixRules = extractRules(prefixCss, "src/app/base.css(prefix)");
    expect(prefixRules.map((rule) => rule.selector)).toEqual([
      ":root",
      "html, body",
      "body",
      "button, select, textarea, input",
      "*",
      "button",
      "button:disabled",
    ]);

    const copiedRoot = postcss.parse(copiedCss);
    copiedRoot.walkAtRules((atRule) => {
      if (atRule.name === "import" || atRule.name === "theme" || atRule.name === "reference") {
        expect.fail(`Unexpected @${atRule.name} directive in the copied section of src/app/base.css`);
      }
    });

    const copiedRules = extractRules(copiedCss, "src/app/base.css", copiedLineOffset);
    expect(copiedRules.length).toBeGreaterThan(0);

    const originals = [
      ...extractRules(globals, "src/app/globals.css"),
      ...extractRules(motion, "src/app/motion.css"),
    ];

    let lastMatchedIndex = -1;
    let lastMatchedDesc = "(start)";
    for (const copied of copiedRules) {
      const ctx = copied.wrappers.length ? `${copied.wrappers.join(" > ")} :: ` : "";
      const forwardIndex = originals.findIndex((orig, i) => i > lastMatchedIndex && orig.key === copied.key);

      if (forwardIndex < 0) {
        const anyIndex = originals.findIndex((orig) => orig.key === copied.key);
        if (anyIndex >= 0) {
          const orig = originals[anyIndex]!;
          expect.fail(
            `Copied rule at src/app/base.css:${copied.line} (${ctx}${copied.selector}) is out of order: ` +
            `its original is at ${orig.source}:${orig.line}, which precedes the previous copied rule (${lastMatchedDesc}). ` +
            `Keep copied rules in src/app/base.css in the exact relative order of src/app/globals.css followed by src/app/motion.css.`,
          );
        }
        expect.fail(
          `Copied rule at src/app/base.css:${copied.line} (${ctx}${copied.selector}) does not match any rule ` +
          `byte-for-byte in src/app/globals.css or src/app/motion.css (including its enclosing at-rule condition). ` +
          `Whenever you edit a copied rule in globals.css or motion.css, update the matching copy in src/app/base.css as well.`,
        );
      }

      lastMatchedIndex = forwardIndex;
      const matched = originals[forwardIndex]!;
      lastMatchedDesc = `${matched.source}:${matched.line} (${matched.selector})`;
    }
  });

  it("copies exactly the pinned set of rules into base.css", () => {
    const base = readAppFile("./base.css");
    const copiedRules = extractRules(base.slice(base.indexOf(COPIED_SECTION_MARKER)), "src/app/base.css");
    const labels = copiedRules.map((rule) => `${rule.wrappers.length ? `${rule.wrappers.join(" > ")} :: ` : ""}${rule.selector.slice(0, 60)}`);
    expect(
      labels,
      "The set of rules copied into src/app/base.css changed. If a non-workspace route really needs a rule added or no longer needs one, " +
      "update EXPECTED_COPIES in this file in the same change; otherwise restore the copy.",
    ).toEqual(EXPECTED_COPIES);
  });

  it('keeps the single @import "tailwindcss" in base.css and keeps Tailwind processing enabled on globals.css', () => {
    const cssFiles = listCssFiles(SRC_DIR);
    const tailwindImporters = cssFiles
      .filter((file) => /@import\s+["']tailwindcss["']/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(SRC_DIR, file).replace(/\\/g, "/"));

    expect(tailwindImporters).toEqual(["app/base.css"]);

    const base = readAppFile("./base.css");
    expect(base.match(/@import\s+["']tailwindcss["']/g)).toHaveLength(1);

    const globals = readAppFile("./globals.css");
    expect(globals.trimStart().startsWith('@reference "./base.css";')).toBe(true);
  });

  it("imports only base.css in the root layout and global-error.tsx", () => {
    expect(cssImports(readAppFile("./layout.tsx"))).toEqual(["./base.css"]);
    expect(cssImports(readAppFile("./global-error.tsx"))).toEqual(["./base.css"]);
  });

  it("loads globals.css before motion.css in the workspace, note-embed, and public share layouts", () => {
    const workspaceLayouts = [
      "./[locale]/app/layout.tsx",
      "./[locale]/note-embed/layout.tsx",
      "./s/[token]/layout.tsx",
    ];
    for (const file of workspaceLayouts) {
      const imports = cssImports(readAppFile(file));
      expect(imports, file).toEqual(["../../globals.css", "../../motion.css"]);
    }
  });

  it("does not import globals.css or motion.css in landing, legal, or error entry points", () => {
    const nonWorkspaceFiles = [
      "./[locale]/layout.tsx",
      "./[locale]/page.tsx",
      "./[locale]/error.tsx",
      "./privacy/page.tsx",
      "./terms/page.tsx",
      "./legal-notice/page.tsx",
      "./delete-account/page.tsx",
    ];
    for (const file of nonWorkspaceFiles) {
      const imports = cssImports(readAppFile(file));
      expect(imports.some((spec) => spec.endsWith("globals.css")), file).toBe(false);
      expect(imports.some((spec) => spec.endsWith("motion.css")), file).toBe(false);
    }
  });

  it("keeps the /app and /note-embed layouts static (no next/headers imports)", () => {
    for (const file of ["./[locale]/app/layout.tsx", "./[locale]/note-embed/layout.tsx"]) {
      const src = readAppFile(file);
      expect(src, file).not.toMatch(/from\s+["']next\/headers["']/);
    }
  });
});
