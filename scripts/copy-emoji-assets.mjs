#!/usr/bin/env node
// ローカル配信用の絵文字 SVG を node_modules/@iconify-json/twemoji から public/emoji/twemoji/ へ展開する
// （外部 CDN からは読まない。自分のサイトから配る）。
// npm run dev / npm run build の前に自動で動く（package.json の predev / prebuild）。出力先は .gitignore 済み。
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ASSET_FORMAT_VERSION = 1;
const SPOT_CHECK_FILES = ["1f600.svg", "1f4c4.svg", "2764.svg", "270b.svg", "LICENSE.txt"];
const TWEMOJI_LICENSE_NOTICE = [
  "Twitter Emoji (Twemoji) graphics",
  "Copyright 2020 Twitter, Inc and other contributors / jdecked/twemoji",
  "Graphics licensed under CC-BY 4.0: https://creativecommons.org/licenses/by/4.0/",
  "Source package: @iconify-json/twemoji",
  "",
].join("\n");

export function normalizeEmojiUnified(unified) {
  const trimmed = String(unified).trim().toLowerCase();
  if (!trimmed) return "";
  const parts = trimmed
    .split("-")
    .map((part) => (/^[0-9a-f]+$/.test(part) ? part.replace(/^0+/, "") || "0" : ""))
    .filter((part) => part !== "fe0f");
  if (parts.length === 0 || parts.some((part) => !part)) return "";
  return parts.join("-");
}

function resolveIcon(iconsData, iconName) {
  const alias = iconsData.aliases?.[iconName];
  const base = iconsData.icons?.[alias ? alias.parent : iconName];
  if (!base || typeof base.body !== "string") return null;
  const left = base.left ?? iconsData.left ?? 0;
  const top = base.top ?? iconsData.top ?? 0;
  const width = base.width ?? iconsData.width ?? 36;
  const height = base.height ?? iconsData.height ?? 36;
  return { left, top, width, height, body: base.body };
}

export function buildEmojiSvg(icon) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${icon.left} ${icon.top} ${icon.width} ${icon.height}">${icon.body}</svg>`;
}

export function copyEmojiAssets(root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")) {
  const pkgDir = path.join(root, "node_modules", "@iconify-json", "twemoji");
  const pkgJsonPath = path.join(pkgDir, "package.json");
  const charsPath = path.join(pkgDir, "chars.json");
  const iconsPath = path.join(pkgDir, "icons.json");

  for (const source of [pkgJsonPath, charsPath, iconsPath]) {
    if (!existsSync(source)) {
      console.error(`[emoji-assets] ${source} is missing. Run npm install first.`);
      process.exit(1);
    }
  }

  const version = JSON.parse(readFileSync(pkgJsonPath, "utf8")).version;
  const target = path.join(root, "public", "emoji", "twemoji");
  const stampPath = path.join(target, ".version");
  const expectedStamp = `@iconify-json/twemoji ${version}, assets ${ASSET_FORMAT_VERSION}`;

  if (
    existsSync(stampPath)
    && readFileSync(stampPath, "utf8").trim() === expectedStamp
    && SPOT_CHECK_FILES.every((file) => existsSync(path.join(target, file)))
  ) {
    return { copied: false, count: 0, target };
  }

  const chars = JSON.parse(readFileSync(charsPath, "utf8"));
  const iconsData = JSON.parse(readFileSync(iconsPath, "utf8"));

  const normalizedEntries = new Map();
  for (const [charKey, iconName] of Object.entries(chars)) {
    const normalized = normalizeEmojiUnified(charKey);
    if (!normalized || !/^[0-9a-f-]+$/.test(normalized)) continue;
    if (normalizedEntries.has(normalized)) continue;
    const icon = resolveIcon(iconsData, iconName);
    if (!icon) continue;
    normalizedEntries.set(normalized, icon);
  }

  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });

  for (const [normalized, icon] of normalizedEntries) {
    writeFileSync(path.join(target, `${normalized}.svg`), buildEmojiSvg(icon));
  }
  writeFileSync(path.join(target, "LICENSE.txt"), TWEMOJI_LICENSE_NOTICE);
  writeFileSync(stampPath, `${expectedStamp}\n`);
  console.log(`[emoji-assets] generated ${normalizedEntries.size} SVGs (${expectedStamp})`);
  return { copied: true, count: normalizedEntries.size, target };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) copyEmojiAssets();
