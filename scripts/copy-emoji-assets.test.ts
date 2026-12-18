import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import emojiData from "emoji-picker-react/data/emojis-en";
import { afterEach, describe, expect, it } from "vitest";
import { copyEmojiAssets, normalizeEmojiUnified } from "./copy-emoji-assets.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("copy-emoji-assets", () => {
  it("generates normalized SVG files idempotently from @iconify-json/twemoji", () => {
    const tempRoot = mkdtempSync(path.join(os.tmpdir(), "nf-emoji-assets-"));
    tempDirs.push(tempRoot);
    const pkgDir = path.join(tempRoot, "node_modules", "@iconify-json", "twemoji");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, "package.json"), JSON.stringify({ version: "1.2.5" }));
    writeFileSync(
      path.join(pkgDir, "chars.json"),
      JSON.stringify({
        "1f600": "grinning-face",
        "1f4c4": "page-facing-up",
        "2764-fe0f": "red-heart",
        "270b": "raised-hand",
        "0031-fe0f-20e3": "keycap-1",
      }),
    );
    writeFileSync(
      path.join(pkgDir, "icons.json"),
      JSON.stringify({
        width: 36,
        height: 36,
        icons: {
          "grinning-face": { body: '<circle cx="18" cy="18" r="16" fill="#ffcc4d"/>' },
          "page-facing-up": { body: '<rect width="36" height="36" fill="#ccd6dd"/>' },
          "red-heart": { body: '<path fill="#dd2e44" d="M18 32L4 16z"/>' },
          "raised-hand": { body: '<circle cx="18" cy="18" r="12" fill="#ffdc5d"/>' },
          "keycap-1": { body: '<rect width="36" height="36" fill="#3b88c3"/>' },
        },
      }),
    );

    const first = copyEmojiAssets(tempRoot);
    expect(first.copied).toBe(true);
    expect(first.count).toBe(5);

    const heartSvg = readFileSync(path.join(first.target, "2764.svg"), "utf8");
    expect(heartSvg).toBe('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><path fill="#dd2e44" d="M18 32L4 16z"/></svg>');
    expect(existsSync(path.join(first.target, "31-20e3.svg"))).toBe(true);
    expect(existsSync(path.join(first.target, "LICENSE.txt"))).toBe(true);

    const second = copyEmojiAssets(tempRoot);
    expect(second.copied).toBe(false);
  });

  it("covers 100% of emoji-picker-react emojis and skin tone variations locally", () => {
    const chars = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "node_modules", "@iconify-json", "twemoji", "chars.json"), "utf8"),
    ) as Record<string, string>;
    const normalizedKeys = new Set(Object.keys(chars).map((key) => normalizeEmojiUnified(key)));

    const missing: string[] = [];
    for (const list of Object.values(emojiData.emojis)) {
      for (const entry of list) {
        for (const unified of [entry.u, ...(entry.v ?? [])]) {
          if (!normalizedKeys.has(normalizeEmojiUnified(unified))) {
            missing.push(unified);
          }
        }
      }
    }
    expect(missing).toEqual([]);
  });
});
