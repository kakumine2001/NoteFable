import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { collectSubsetWorkerFiles } from "./copy-whiteboard-assets.mjs";

const require = createRequire(import.meta.url);
const excalidrawSubsetWorkerLoader = require("./excalidraw-subset-worker-loader.cjs") as (
  this: { resourcePath?: string },
  source: string,
) => string;

const tempDirs: string[] = [];

function makeTempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), "nf-wb-assets-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("collectSubsetWorkerFiles", () => {
  it("collects Excalidraw prod subset-worker.chunk.js and all transitive local chunks", () => {
    const prodDir = path.resolve(process.cwd(), "node_modules/@excalidraw/excalidraw/dist/prod");
    const files = collectSubsetWorkerFiles(prodDir);
    expect(files[0]).toBe("subset-worker.chunk.js");
    // Must include the harfbuzz/woff2 subsetting chunk (not just side-effect imports).
    expect(files.length).toBeGreaterThanOrEqual(4);
    expect(files.every((file) => file.endsWith(".js") && !file.includes("/"))).toBe(true);
  });

  it("handles minified imports without spaces around braces or from", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "subset-worker.chunk.js"),
      'import{a as r,c as t}from"./dep-a.js";import"./dep-b.js";export{r as WorkerUrl};',
    );
    writeFileSync(path.join(dir, "dep-a.js"), 'import{x}from"./dep-c.js";export const a=1,c=x;');
    writeFileSync(path.join(dir, "dep-b.js"), "export const b=2;");
    writeFileSync(path.join(dir, "dep-c.js"), "export const x=3;");
    expect(collectSubsetWorkerFiles(dir)).toEqual([
      "subset-worker.chunk.js",
      "dep-a.js",
      "dep-b.js",
      "dep-c.js",
    ]);
  });

  it("rejects unexpected bare or parent-directory imports", () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, "subset-worker.chunk.js"), 'import x from "some-pkg";');
    expect(() => collectSubsetWorkerFiles(dir)).toThrow(/Unexpected import/);

    writeFileSync(path.join(dir, "subset-worker.chunk.js"), 'import x from "../escape.js";');
    expect(() => collectSubsetWorkerFiles(dir)).toThrow(/Unexpected import/);
  });
});

describe("excalidrawSubsetWorkerLoader", () => {
  function evalWorkerUrl(windowValue: unknown): unknown {
    const output = excalidrawSubsetWorkerLoader.call(
      { resourcePath: "node_modules/@excalidraw/excalidraw/dist/prod/subset-worker.chunk.js" },
      "var s=new URL(import.meta.url);export{s as WorkerUrl};",
    );
    const executable = output.replace(/export\s*\{\s*WorkerUrl\s*\}\s*;/, "return WorkerUrl;");
    return vm.runInNewContext(`(() => { ${executable} })()`, { window: windowValue, URL });
  }

  it("resolves same-origin static worker URL on http and https origins", () => {
    const httpsUrl = evalWorkerUrl({ location: { protocol: "https:", origin: "https://app.notefable.com" } });
    expect(httpsUrl).toBeInstanceOf(URL);
    expect(String(httpsUrl)).toBe("https://app.notefable.com/whiteboard/subset-worker/subset-worker.chunk.js");

    const httpUrl = evalWorkerUrl({ location: { protocol: "http:", origin: "http://127.0.0.1:3685" } });
    expect(String(httpUrl)).toBe("http://127.0.0.1:3685/whiteboard/subset-worker/subset-worker.chunk.js");
  });

  it("returns undefined for SSR, file:, or opaque origins so Excalidraw falls back safely", () => {
    expect(evalWorkerUrl(undefined)).toBeUndefined();
    expect(evalWorkerUrl({ location: { protocol: "file:", origin: "null" } })).toBeUndefined();
    expect(evalWorkerUrl({ location: { protocol: "https:", origin: "null" } })).toBeUndefined();
  });

  it("throws if Excalidraw changes subset-worker.chunk.js and removes WorkerUrl", () => {
    expect(() => excalidrawSubsetWorkerLoader.call({ resourcePath: "subset-worker.chunk.js" }, "export const x = 1;")).toThrow(
      /Expected WorkerUrl export/,
    );
  });
});
