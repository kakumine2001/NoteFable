#!/usr/bin/env node
// ホワイトボードが読む静的なファイルを node_modules から public/whiteboard/ へ写す（CDN からは読まない。自分のサイトから配る）。
// - fonts/：Excalidraw の図形用フォント（window.EXCALIDRAW_ASSET_PATH = "/whiteboard/"、src/components/whiteboard/whiteboard-editor.tsx）
// - subset-worker/：Excalidraw の SVG 書き出し用フォントサブセット Web Worker と依存チャンク（next.config.ts の loader から同源 URL を渡す）
// - pdf.worker.min.mjs：PDF の取り込みで使う pdf.js の worker（src/lib/whiteboard/pdf-import.ts。古い Safari / iOS 17.0〜17.3 でも動く legacy 版）
// - pdfjs/：pdf.js が必要な時だけ読む CMap（CJK のフォント）・標準フォント・wasm（JPEG 2000 など）・ICC プロファイル
// npm run dev / npm run build の前に自動で動く（package.json の predev / prebuild）。写した先は .gitignore 済み。
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const STATIC_IMPORT_RE = /(?:^|[;\n])\s*(?:import|export)\s*(?:[^;"'`\n]*?\bfrom\s*)?["']([^"']+)["']/g;

// subset-worker.chunk.js と、その中から相対 import される同ディレクトリの JS チャンクを再帰的に集める。
export function collectSubsetWorkerFiles(prodDir, entryName = "subset-worker.chunk.js") {
  const visited = new Set();
  const queue = [entryName];
  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    const fullPath = path.join(prodDir, file);
    if (!existsSync(fullPath)) {
      throw new Error(`[whiteboard-assets] Missing subset worker file: ${fullPath}`);
    }
    visited.add(file);
    const source = readFileSync(fullPath, "utf8");
    for (const match of source.matchAll(STATIC_IMPORT_RE)) {
      const specifier = match[1];
      if (!specifier.startsWith("./") || specifier.includes("..") || !specifier.endsWith(".js")) {
        throw new Error(`[whiteboard-assets] Unexpected import "${specifier}" in ${file}`);
      }
      const nextFile = specifier.slice(2);
      if (nextFile.includes("/") || nextFile.includes("\\")) {
        throw new Error(`[whiteboard-assets] Nested import "${specifier}" in ${file} is not supported`);
      }
      if (!visited.has(nextFile)) queue.push(nextFile);
    }
  }
  return [...visited];
}

export function copyWhiteboardAssets(root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) {
  const modules = path.join(root, "node_modules");
  const excalidraw = path.join(modules, "@excalidraw", "excalidraw");
  const excalidrawProd = path.join(excalidraw, "dist", "prod");
  const pdfjs = path.join(modules, "pdfjs-dist");
  const fontsSource = path.join(excalidrawProd, "fonts");
  const workerSource = path.join(pdfjs, "legacy", "build", "pdf.worker.min.mjs");
  // pdf.js が読む資源（getDocument の cMapUrl・standardFontDataUrl・wasmUrl・iccUrl）。
  const pdfjsDirs = ["cmaps", "standard_fonts", "wasm", "iccs"];
  const target = path.join(root, "public", "whiteboard");
  const subsetWorkerTarget = path.join(target, "subset-worker");
  const stamp = path.join(target, ".version");

  for (const source of [fontsSource, path.join(excalidrawProd, "subset-worker.chunk.js"), workerSource, ...pdfjsDirs.map((dir) => path.join(pdfjs, dir))]) {
    if (!existsSync(source)) {
      console.error(`[whiteboard-assets] ${source} is missing. Run npm install first.`);
      process.exit(1);
    }
  }
  const subsetWorkerFiles = collectSubsetWorkerFiles(excalidrawProd);
  const version = (dir) => JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")).version;
  // 写すものが増えたら末尾の番号を上げる（同じ版でも写し直す）。
  const versions = `excalidraw ${version(excalidraw)}, pdfjs-dist ${version(pdfjs)}, assets 3`;
  if (
    existsSync(stamp)
    && readFileSync(stamp, "utf8").trim() === versions
    && existsSync(path.join(target, "fonts"))
    && subsetWorkerFiles.every((file) => existsSync(path.join(subsetWorkerTarget, file)))
    && existsSync(path.join(target, "pdf.worker.min.mjs"))
    && pdfjsDirs.every((dir) => existsSync(path.join(target, "pdfjs", dir)))
  ) {
    return;
  }

  rmSync(target, { recursive: true, force: true });
  mkdirSync(subsetWorkerTarget, { recursive: true });
  cpSync(fontsSource, path.join(target, "fonts"), { recursive: true });
  for (const file of subsetWorkerFiles) {
    copyFileSync(path.join(excalidrawProd, file), path.join(subsetWorkerTarget, file));
  }
  copyFileSync(workerSource, path.join(target, "pdf.worker.min.mjs"));
  for (const dir of pdfjsDirs) cpSync(path.join(pdfjs, dir), path.join(target, "pdfjs", dir), { recursive: true });
  writeFileSync(stamp, `${versions}\n`);
  console.log(`[whiteboard-assets] copied ${versions}`);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) copyWhiteboardAssets();
