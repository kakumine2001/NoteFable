import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// モーダルの <dialog>（showModal()）を閉じたとき、フォーカスが開いた要素へ戻ることを、全ダイアログについて構造で守る。
// 戻す処理は useBackToClose が全ダイアログ共通で持つ（returnFocusToOpener）。だから showModal() を呼ぶコンポーネントは
// 必ず同じコンポーネントの中で useBackToClose を呼ぶ。ここを外した新しいダイアログを足すと、このテストが落ちる。
// 例外は自分で close() して戻すもの（下の SELF_CLOSING）だけで、理由を添えて名前で挙げる。

const ROOT = path.resolve(__dirname, "..");

// 自分の後始末（useLayoutEffect）で close() し、ブラウザーにフォーカスを戻させるもの。
const SELF_CLOSING: Record<string, string> = {
  // 遅延読み込みの「読み込み中・失敗」の仮表示。外側の LazyUi が useBackToClose と、開いた要素への戻しを持つ。
  "lib/lazy-ui.tsx#LazyDialogFallback": "closes itself in a layout cleanup; LazyUi owns useBackToClose and its own opener restore",
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "generated" || name === "node_modules") continue;
      out.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

// コメントを外す（「showModal() より前に…」のような説明文を数えない）。
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1")
    .replace(/\{\s*\}/g, "{}");
}

// ファイルを、行頭から始まる宣言（function / const / let）ごとに切り分ける。コンポーネントはどれもこの形で書かれている。
function topLevelBlocks(source: string): Array<{ name: string; body: string }> {
  const lines = source.split("\n");
  const blocks: Array<{ name: string; body: string }> = [];
  let current: { name: string; lines: string[] } = { name: "(module)", lines: [] };
  const declaration = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\s+(\w+)|(?:const|let)\s+(\w+))/;
  for (const line of lines) {
    const match = declaration.exec(line);
    if (match) {
      blocks.push({ name: current.name, body: current.lines.join("\n") });
      current = { name: match[1] ?? match[2] ?? "(anonymous)", lines: [] };
    }
    current.lines.push(line);
  }
  blocks.push({ name: current.name, body: current.lines.join("\n") });
  return blocks;
}

function modalDialogComponents() {
  const found: Array<{ id: string; body: string }> = [];
  for (const file of sourceFiles(ROOT)) {
    const source = stripComments(readFileSync(file, "utf8"));
    if (!source.includes("showModal(")) continue;
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    for (const block of topLevelBlocks(source)) {
      if (/\.showModal\(\)/.test(block.body)) found.push({ id: `${rel}#${block.name}`, body: block.body });
    }
  }
  return found;
}

describe("every modal <dialog> returns focus to its opener when it closes", () => {
  const components = modalDialogComponents();

  it("finds the app's modal dialogs (the scan itself works)", () => {
    // 2026-12 時点で 30 前後。大きく減ったら切り分けが壊れている。
    expect(components.length).toBeGreaterThanOrEqual(25);
    const ids = components.map((component) => component.id);
    for (const expected of [
      "components/workspace-image-dialog.tsx#WorkspaceImageDialog",
      "components/note-share-dialog.tsx#NoteShareDialog",
      "components/chat-actions.tsx#Dialog",
      "components/answer-actions.tsx#AnswerMenu",
      "components/sign-in-dialog.tsx#SignInDialog",
      "components/language-menu.tsx#LanguageMenuPanel",
      "lib/lazy-ui.tsx#LazyDialogFallback",
    ]) {
      expect(ids).toContain(expected);
    }
  });

  it("each component that calls showModal() also calls useBackToClose (which restores focus), or is a listed self-closing exception", () => {
    const missing = components
      .filter((component) => !/\buseBackToClose\(/.test(component.body))
      .filter((component) => !(component.id in SELF_CLOSING))
      .map((component) => component.id);
    expect(missing, "Call useBackToClose(true, onClose) in these dialogs: it gives the Back key and Esc, and returns focus to the opener on close").toEqual([]);
  });

  it("listed self-closing exceptions still close() themselves in a layout cleanup", () => {
    for (const id of Object.keys(SELF_CLOSING)) {
      const component = components.find((entry) => entry.id === id);
      expect(component, id).toBeDefined();
      expect(component!.body).toMatch(/useLayoutEffect\(/);
      expect(component!.body).toMatch(/\.close\(\)/);
    }
  });

  it("useBackToClose keeps the shared focus return", () => {
    const source = readFileSync(path.join(ROOT, "lib/use-back-to-close.ts"), "utf8");
    expect(source).toMatch(/import \{ returnFocusToOpener \} from "@\/lib\/use-dialog-focus-return";/);
    expect(source).toMatch(/returnFocusToOpener\(opener\)/);
  });
});
