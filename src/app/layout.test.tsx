import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CHUNK_RETRY_SCRIPT } from "@/lib/chunk-retry";
import { THEME_INIT_SCRIPT } from "@/lib/theme-init";
import RootLayout from "./layout";

// next/font と計測・配色の同期部品はこの検査に関係しないので、空の代わりにする。
// フォント変数の名前は Tailwind のクラス名にならないものにする（Tailwind はテストのファイルも読んでクラスを作る）。
vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "stub-geist-variable" }),
  Geist_Mono: () => ({ variable: "stub-geist-mono-variable" }),
}));
vi.mock("@/components/telemetry", () => ({ Telemetry: () => null }));
vi.mock("@/components/theme-sync", () => ({ ThemeSync: () => null }));

describe("root layout", () => {
  it("inlines the chunk retry script first in <head>, before the theme script and the page", () => {
    const html = renderToStaticMarkup(<RootLayout><main>page</main></RootLayout>);
    const head = html.slice(html.indexOf("<head>") + "<head>".length, html.indexOf("</head>"));
    expect(head).toBe(`<script>${CHUNK_RETRY_SCRIPT}</script><script>${THEME_INIT_SCRIPT}</script>`);
    expect(html.indexOf(CHUNK_RETRY_SCRIPT)).toBeLessThan(html.indexOf("<main>"));
  });
});
