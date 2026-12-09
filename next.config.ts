import type { NextConfig } from "next";
import { siteApiBlockRewrites, workspaceManifestRewrites } from "./src/lib/hosts";

const nextConfig: NextConfig = {
  outputFileTracingExcludes: {
    "/api/*": ["./next.config.ts"],
  },
  // 紹介サイトのホスト（notefable.com）の /api/* は 421 を返す（src/lib/hosts.ts）。API はワークスペースのホストだけで配る。
  // ワークスペースのホスト（app.notefable.com）の PWA マニフェストは / から始まるもの（workspaceManifestRewrites）。
  async rewrites() {
    return { beforeFiles: [...siteApiBlockRewrites(), ...workspaceManifestRewrites()], afterFiles: [], fallback: [] };
  },
  // iOS Universal Links は拡張子なしの /.well-known/apple-app-site-association に application/json を要求する。
  async headers() {
    return [
      {
        source: "/.well-known/apple-app-site-association",
        headers: [{ key: "Content-Type", value: "application/json" }],
      },
    ];
  },
};

export default nextConfig;
