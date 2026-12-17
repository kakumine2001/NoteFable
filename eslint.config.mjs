import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    ".codex-temp/**",
    // mobile/ はネイティブクライアント（Kotlin / Swift）なので、このアプリの lint 対象外。
    "mobile/**",
    // ホワイトボードが読む node_modules からの写し（scripts/copy-whiteboard-assets.mjs、リポジトリに入れない）。
    "public/whiteboard/**",
    // ローカル配信用の絵文字 SVG（scripts/copy-emoji-assets.mjs、リポジトリに入れない）。
    "public/emoji/**",
  ]),
]);

export default eslintConfig;
