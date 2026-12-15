import type { NextConfig } from "next";
import { siteApiBlockRewrites, workspaceManifestRewrites } from "./src/lib/hosts";

const nextConfig: NextConfig = {
  // Resolve MathJax's private #default-font import with Node. Include the
  // corresponding SVG glyphs, which tracing cannot follow through that alias.
  serverExternalPackages: ["@napi-rs/canvas", "@mathjax/src"],
  outputFileTracingIncludes: {
    "/api/chat": [
      "./node_modules/@excalidraw/excalidraw/dist/prod/fonts/**/*.woff2",
      "./node_modules/@mathjax/mathjax-newcm-font/package.json",
      "./node_modules/@mathjax/mathjax-newcm-font/mjs/{package.json,common.js,svg.js,svg/*.js,svg/dynamic/*.js}",
    ],
  },
  outputFileTracingExcludes: {
    // The shared local storage fallback otherwise traces unrelated client
    // sources and store screenshots into all page and proposal handlers.
    "/api/**": ["./next.config.ts", "./mobile/**/*", "./docs/**/*", "./evals/**/*", "./public/**/*"],
  },
  // Excalidraw のフォントサブセット用 Worker は import.meta.url を使うが、Turbopack のブラウザバンドルでは
  // file:///ROOT/... に展開されて new Worker() が SecurityError になるため、public/whiteboard/subset-worker/ の同源 URL へ差し替える。
  turbopack: {
    rules: {
      "**/subset-worker.chunk.js": {
        condition: {
          all: [
            "foreign",
            "browser",
            { path: /@excalidraw\/excalidraw\/dist\/(prod|dev)\/subset-worker\.chunk\.js$/ },
          ],
        },
        loaders: ["./scripts/excalidraw-subset-worker-loader.cjs"],
      },
    },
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
