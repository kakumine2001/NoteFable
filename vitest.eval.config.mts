import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

// AI 評価ハーネス専用の Vitest 設定（通常の npm test では拾わない）。
// ライブ評価は複数ラウンドの上流 API 呼び出しを伴うため、タイムアウトを長めにし直列実行する。
const fsAllow = [process.cwd()];
const nodeModulesPath = path.resolve(process.cwd(), "node_modules");
if (existsSync(nodeModulesPath)) {
  const realNodeModules = realpathSync(nodeModulesPath);
  if (realNodeModules !== nodeModulesPath) fsAllow.push(realNodeModules);
}

export default defineConfig({
  plugins: [tsconfigPaths()],
  server: {
    fs: {
      allow: fsAllow,
    },
  },
  test: {
    environment: "node",
    include: ["evals/**/*.eval.ts"],
    testTimeout: 180_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    sequence: {
      concurrent: false,
    },
  },
});
