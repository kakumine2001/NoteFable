import { isColumnContainer } from "@/lib/note-columns";
import { MAX_NOTE_BLOCK_DEPTH, validNoteAlignment, validNoteColor, validNoteHref } from "@/lib/note-document";

type Props = Record<string, unknown>;

// 他アプリ由来の装飾をノートで表現できる範囲に合わせる。本文・ブロック ID・ファイルの URL には触れない。
// ProseMirror での貼り付け/ドロップと、以前のエディターで保存できなかった端末の下書きで共用。
export function normalizeNoteProps(type: string, props: Props): Props {
  let next = props;
  const set = (key: string, value: unknown) => {
    if (next === props) next = { ...props };
    next[key] = value;
  };
  for (const key of ["textColor", "backgroundColor"]) {
    if (typeof props[key] === "string" && !validNoteColor(props[key])) set(key, "default");
  }
  if (typeof props.textAlignment === "string" && !validNoteAlignment(props.textAlignment)) set("textAlignment", "left");
  if (type === "heading" && typeof props.level === "number" && [4, 5, 6].includes(props.level)) set("level", 3);
  if (type === "numberedListItem" && typeof props.start === "number" && (!Number.isInteger(props.start) || props.start < 1)) set("start", 1);
  if (type === "image" || type === "file") {
    for (const key of ["name", "caption"]) {
      const value = props[key];
      if (typeof value === "string" && /[\u0000-\u001f\u007f]/.test(value)) set(key, value.replace(/[\u0000-\u001f\u007f]/g, " "));
    }
  }
  if (type === "image" && typeof props.previewWidth === "number" && (props.previewWidth < 16 || props.previewWidth > 4000)) {
    set("previewWidth", Math.max(16, Math.min(props.previewWidth, 4000)));
  }
  return next;
}

function record(value: unknown): value is Props {
  return typeof value === "object" && !!value && !Array.isArray(value);
}

// 入れ子の上限に来たら、以降の本文は ID・順序・書式を残し、同じ深さの兄弟にする。
// 段の中には段組みを直接置けないので、上限より下の段組みは左から順に本文を取り出す。
export function flattenNoteLevel<T extends { children: T[] }>(root: T): T[];
export function flattenNoteLevel(root: unknown): unknown[];
export function flattenNoteLevel(root: unknown): unknown[] {
  const result: unknown[] = [];
  const pending = [root];
  while (pending.length) {
    const block = pending.pop();
    if (!record(block) || !Array.isArray(block.children) || !block.children.length) {
      result.push(block);
      continue;
    }
    if (!isColumnContainer(block)) result.push({ ...block, children: [] });
    for (let i = block.children.length - 1; i >= 0; i--) pending.push(block.children[i]);
  }
  return result;
}

// JSON.parse 直後の未検証の端末下書き専用。直せるのは書式だけで、復元前に必ず validateNoteContent を再実行する。
export function repairDraftFormatting(blocks: unknown) {
  function repairInline(content: unknown[]) {
    return content.flatMap((entry) => {
      const link = record(entry) && entry.type === "link" && Array.isArray(entry.content);
      const parts = link ? entry.content as unknown[] : [entry];
      for (const part of parts) {
        if (!record(part) || part.type !== "text" || !record(part.styles)) continue;
        for (const key of ["textColor", "backgroundColor"]) {
          if (typeof part.styles[key] === "string" && !validNoteColor(part.styles[key])) delete part.styles[key];
        }
      }
      return link && !validNoteHref(entry.href) ? parts : [entry];
    });
  }
  function repair(block: unknown) {
    if (!record(block) || typeof block.type !== "string") return;
    if (record(block.props)) block.props = normalizeNoteProps(block.type, block.props);
    if (Array.isArray(block.content)) block.content = repairInline(block.content);
    if (block.type !== "table" || !record(block.content) || !Array.isArray(block.content.rows)) return;
    for (const row of block.content.rows) {
      if (!record(row) || !Array.isArray(row.cells)) continue;
      row.cells = row.cells.map((cell) => {
        if (Array.isArray(cell)) return repairInline(cell);
        if (record(cell) && cell.type === "tableCell") repair(cell);
        return cell;
      });
    }
  }
  function visit(list: unknown[], depth: number): unknown[] {
    return list.flatMap((block) => {
      if (!record(block) || !Array.isArray(block.children) || !block.children.length) {
        repair(block);
        return [block];
      }
      if (depth === MAX_NOTE_BLOCK_DEPTH && !isColumnContainer(block)) {
        const flat = flattenNoteLevel(block);
        flat.forEach(repair);
        return flat;
      }
      repair(block);
      block.children = visit(block.children, isColumnContainer(block) ? depth : depth + 1);
      return [block];
    });
  }
  return Array.isArray(blocks) ? visit(blocks, 0) : blocks;
}

const MARKDOWN_EDITOR_MODES = new Set(["markdown", "md", "mdx", "rmd", "quarto"]);
const PLAIN_EDITOR_MODES = new Set(["plaintext", "text"]);
const ALLOWED_HTML_CODE_LANGS = new Set(["markdown", "md", "mdx", "plaintext", "text", "plain", "none", "nohighlight"]);

export function looksLikeMarkdown(text: string): boolean {
  const sample = text.trim();
  if (!sample) return false;
  // 明確に Markdown 固有の構造（コードフェンス・表・リンク・タスクリスト）は単体でも採用する。
  if (
    /^\s{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?\n\s{0,3}\1\s*$/m.test(sample) ||
    /^\s*\|?.+\|.+\r?\n\s*\|?\s*:?-{3,}:?\s*\|/m.test(sample) ||
    /!?\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/.test(sample) ||
    /^\s{0,3}[-*+]\s+\[[ xX]\]\s+\S/m.test(sample)
  ) {
    return true;
  }
  // Python/Bash の # コメントや YAML のリストと誤認しないよう、弱いシグナルは 2 種類以上の組み合わせを要求する。
  let signals = 0;
  // 見出しの直後に空行＋非コメント行が続く（Bash/Python の先頭コメント行と区別）。
  if (/^\s{0,3}#{1,6}\s+\S[^\n]*\r?\n\r?\n(?!\s*#)\S/m.test(sample)) signals++;
  if (/(\*\*|__|~~)(?!\s)[^\n]+?(?<!\s)\1/.test(sample)) signals++;
  if (/(?:^|\n)\s{0,3}[-*+]\s+\S[^\n]*\n\s{0,3}[-*+]\s+\S/.test(sample)) signals++;
  if (/(?:^|\n)\s{0,3}\d+\.\s+\S[^\n]*\n\s{0,3}\d+\.\s+\S/.test(sample)) signals++;
  if (/^\s{0,3}>\s+\S/m.test(sample)) signals++;
  return signals >= 2;
}

function htmlCodeLanguage(html: string): string | null {
  const dataLang = html.match(/data-language=["']([^"']+)["']/i)?.[1];
  if (dataLang) return dataLang.trim().toLowerCase();
  const classLang = html.match(/\b(?:language|lang)-([a-z0-9_+#.-]+)/i)?.[1];
  return classLang ? classLang.trim().toLowerCase() : null;
}

function isCodeWrapperHtml(html: string): boolean {
  const lang = htmlCodeLanguage(html);
  if (lang && !ALLOWED_HTML_CODE_LANGS.has(lang)) return false;
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?(?:html|head|body|meta|style|div|span)[^>]*>/gi, "")
    .trim();
  return /^<pre(?:\s[^>]*)?>[\s\S]*<\/pre>$/i.test(cleaned) || /^<code(?:\s[^>]*)?>[\s\S]*<\/code>$/i.test(cleaned);
}

export type MarkdownPasteOverride = { kind: "markdown" | "text"; text: string };

// VS Code / Cursor などのエディターやウェブの <pre> からコピーした Markdown が、
// BlockNote の vscode-editor-data / HTML 優先処理でコードブロック化されるのを防ぐ。
export function resolveMarkdownPaste(
  data: Pick<DataTransfer, "types" | "getData"> | null | undefined,
): MarkdownPasteOverride | null {
  if (!data) return null;
  if (data.types.includes("blocknote/html")) return null;
  const text = data.getData("text/plain");
  if (!text) return null;

  if (data.types.includes("vscode-editor-data")) {
    let mode = "";
    try {
      const parsed = JSON.parse(data.getData("vscode-editor-data")) as { mode?: unknown };
      if (typeof parsed?.mode === "string") mode = parsed.mode.trim().toLowerCase();
    } catch {
      mode = "";
    }
    if (MARKDOWN_EDITOR_MODES.has(mode)) return { kind: "markdown", text };
    if (PLAIN_EDITOR_MODES.has(mode)) return { kind: looksLikeMarkdown(text) ? "markdown" : "text", text };
    return null;
  }

  if (!data.types.includes("text/markdown")) {
    const html = data.getData("text/html");
    if (html && isCodeWrapperHtml(html) && looksLikeMarkdown(text)) {
      return { kind: "markdown", text };
    }
  }

  return null;
}
