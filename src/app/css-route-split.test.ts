import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

function readAppFile(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), "utf8");
}

function cssImports(source: string): string[] {
  return [...source.matchAll(/^\s*import\s+["']([^"']+\.css)["'];?/gm)].map((match) => match[1]);
}

describe("route-level CSS split", () => {
  it("loads only globals.css in the root layout and global-error boundary", () => {
    for (const file of ["./layout.tsx", "./global-error.tsx"]) {
      const imports = cssImports(readAppFile(file));
      expect(imports, file).toContain("./globals.css");
      expect(imports.some((spec) => spec.endsWith("workspace.css")), file).toBe(false);
      expect(imports.some((spec) => spec.endsWith("motion.css")), file).toBe(false);
    }
  });

  it("keeps workspace.css and motion.css out of site, legal, and locale error entrypoints", () => {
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
      expect(imports.some((spec) => spec.endsWith("workspace.css")), file).toBe(false);
      expect(imports.some((spec) => spec.endsWith("motion.css")), file).toBe(false);
    }
  });

  it("loads workspace.css before motion.css in the workspace, note-embed, and public share layouts", () => {
    const workspaceLayouts = [
      "./[locale]/app/layout.tsx",
      "./[locale]/note-embed/layout.tsx",
      "./s/[token]/layout.tsx",
    ];
    for (const file of workspaceLayouts) {
      const imports = cssImports(readAppFile(file));
      const wsIndex = imports.findIndex((spec) => spec.endsWith("/workspace.css"));
      const motionIndex = imports.findIndex((spec) => spec.endsWith("/motion.css"));
      expect(wsIndex, `${file} imports workspace.css`).toBeGreaterThanOrEqual(0);
      expect(motionIndex, `${file} imports motion.css`).toBeGreaterThan(wsIndex);
    }
  });

  it("keeps the /app and /note-embed layouts static (no next/headers imports)", () => {
    for (const file of ["./[locale]/app/layout.tsx", "./[locale]/note-embed/layout.tsx"]) {
      const src = readAppFile(file);
      expect(src, file).not.toMatch(/from\s+["']next\/headers["']/);
    }
  });

  it("keeps Tailwind's single @import in globals.css and keeps workspace-only rules in workspace.css", () => {
    const globals = readAppFile("./globals.css");
    const workspace = readAppFile("./workspace.css");
    const motion = readAppFile("./motion.css");

    expect(globals).toContain('@import "tailwindcss";');
    expect(workspace).not.toContain('@import "tailwindcss"');
    expect(motion).not.toContain('@import "tailwindcss"');

    // Workspace-only sections must not silently migrate back into the root stylesheet.
    for (const workspaceSelector of [
      ".notion-sidebar {",
      ".notes-column {",
      ".notes-block-editor .bn-editor",
      ".image-viewer-stage",
      ".ai-gen-dialog",
    ]) {
      expect(globals, `globals.css must not contain ${workspaceSelector}`).not.toContain(workspaceSelector);
      expect(workspace, `workspace.css should contain ${workspaceSelector}`).toContain(workspaceSelector);
    }
  });
});
