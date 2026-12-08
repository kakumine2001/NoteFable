import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import tsconfigPaths from "vite-tsconfig-paths";

// worktree で node_modules をジャンクション／シンボリックリンク共有している場合、
// Vite の fs 制限が実体パスを弾くため、実在する node_modules の実体先も許可する。
const configDir = path.dirname(fileURLToPath(import.meta.url));
const fsAllow = [configDir];
const nodeModulesPath = path.resolve(configDir, "node_modules");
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
    exclude: [...configDefaults.exclude, ".codex-temp/**", "evals/**/*.eval.ts"],
  },
});
