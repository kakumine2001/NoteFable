import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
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

// TypeScript の構文木で、ファイルの一番外側の宣言（function / const / let / export default）ごとに、コメントを外した本文を取り出す。
// コメント（「showModal() より前に…」のような説明文）や文字列の中の「//」に惑わされない。
const printer = ts.createPrinter({ removeComments: true });

function topLevelBlocks(file: string, source: string): Array<{ name: string; body: string }> {
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  return sourceFile.statements.map((statement) => {
    let name = "(module)";
    if (ts.isFunctionDeclaration(statement)) name = statement.name?.text ?? "default";
    else if (ts.isVariableStatement(statement)) {
      const first = statement.declarationList.declarations[0];
      name = first && ts.isIdentifier(first.name) ? first.name.text : "(variables)";
    } else if (ts.isClassDeclaration(statement)) name = statement.name?.text ?? "default";
    else if (ts.isExportAssignment(statement)) name = "default";
    return { name, body: printer.printNode(ts.EmitHint.Unspecified, statement, sourceFile) };
  });
}

function modalDialogComponents() {
  const found: Array<{ id: string; body: string }> = [];
  for (const file of sourceFiles(ROOT)) {
    const source = readFileSync(file, "utf8");
    if (!source.includes("showModal(")) continue;
    const rel = path.relative(ROOT, file).split(path.sep).join("/");
    for (const block of topLevelBlocks(file, source)) {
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

  it("each component that calls showModal() also calls useBackToClose(true, …) (which restores focus), or is a listed self-closing exception", () => {
    const missing = components
      // 開いている間ずっと効いている呼び出し（useBackToClose(true, …)）が要る。useBackToClose(phone, …) のような条件付きだけでは、条件が外れたとき戻らない。
      .filter((component) => !/\buseBackToClose\(\s*true\b/.test(component.body))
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
