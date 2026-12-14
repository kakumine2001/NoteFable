// Turbopack loader for @excalidraw/excalidraw's subset-worker.chunk.js.
// Excalidraw exports `WorkerUrl = new URL(import.meta.url)` from subset-worker.chunk.js,
// but Turbopack rewrites `import.meta.url` to `file:///ROOT/node_modules/...`, which fails
// `new Worker(url, { type: "module" })` with SecurityError in browsers.
// Instead, expose the same-origin static copy emitted by scripts/copy-whiteboard-assets.mjs.
"use strict";

const SUBSET_WORKER_PATH = "/whiteboard/subset-worker/subset-worker.chunk.js";

module.exports = function excalidrawSubsetWorkerLoader(source) {
  if (typeof source !== "string" || !/\bWorkerUrl\b/.test(source)) {
    throw new Error(
      `[excalidraw-subset-worker-loader] Expected WorkerUrl export in ${this.resourcePath || "subset-worker.chunk.js"}`,
    );
  }
  return [
    `const WorkerUrl = typeof window !== "undefined" && window.location && /^https?:$/.test(window.location.protocol) && window.location.origin && window.location.origin !== "null"`,
    `  ? new URL(${JSON.stringify(SUBSET_WORKER_PATH)}, window.location.origin)`,
    `  : undefined;`,
    `export { WorkerUrl };`,
    "",
  ].join("\n");
};
