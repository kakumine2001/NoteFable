"use client";

import { Check, Code2, Copy, Eye } from "lucide-react";
import { createContext, Fragment, isValidElement, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { MermaidDiagram } from "@/components/mermaid-diagram";
import { msg } from "@/lib/i18n/translate";
import type { ComponentProps, ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import type { HighlightedCode } from "@/lib/code-highlight";
import { hasDollarMath, prepareMath } from "@/lib/math-markdown";
import { createMarkdownBlockSplitter } from "@/lib/markdown-blocks";
import { writeClipboardText } from "@/lib/clipboard";
import { isAllowedAnswerImageUrl } from "@/lib/answer-image-guard";
import {
  ANSWER_RESIZED_EVENT,
  provideAssistantMarkdownBody,
  remarkRestorePreviewMathPipes,
  type AssistantMarkdownProps,
} from "@/lib/assistant-markdown-loader";
import { useT } from "@/components/i18n-provider";

// 回答の Markdown の描き手。大きい（react-markdown・GFM とその構文解析）ので /app の最初の読み込みには入れず、
// assistant-markdown-loader.ts が別の断片として読む。画面からは assistant-markdown.tsx の AssistantMarkdown を使う。

const languageAliases: Record<string, string> = {
  "c++": "cpp",
  "c#": "csharp",
  html: "xml",
  js: "javascript",
  jsx: "javascript",
  md: "markdown",
  py: "python",
  sh: "bash",
  shell: "bash",
  ts: "typescript",
  tsx: "typescript",
  yml: "yaml",
};

const languageLabels: Record<string, string> = {
  bash: "Bash",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  css: "CSS",
  java: "Java",
  javascript: "JavaScript",
  json: "JSON",
  markdown: "Markdown",
  mermaid: "Mermaid",
  php: "PHP",
  plaintext: msg("Code"),
  python: "Python",
  ruby: "Ruby",
  rust: "Rust",
  sql: "SQL",
  typescript: "TypeScript",
  xml: "HTML",
  yaml: "YAML",
};

function getNodeText(node: ReactNode): string {
  // ReactMarkdown の children は文字列だけでなく React 要素の入れ子になる。
  // コードブロックのコピーでは表示テキストだけが必要なので、再帰的に文字列へ戻す。
  if (typeof node === "string" || typeof node === "number") {
    return String(node);
  }

  if (Array.isArray(node)) {
    return node.map(getNodeText).join("");
  }

  if (isValidElement<{ children?: ReactNode }>(node)) {
    return getNodeText(node.props.children);
  }

  return "";
}

function getNodeLanguage(node: ReactNode): string | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const language = getNodeLanguage(child);
      if (language) return language;
    }
  }

  if (isValidElement<{ className?: string; children?: ReactNode }>(node)) {
    const match = node.props.className?.match(/language-([\w#+.-]+)/);
    if (match?.[1]) return match[1];

    return getNodeLanguage(node.props.children);
  }

  return null;
}

function normalizeLanguage(language: string | null) {
  if (!language) return null;

  const normalized = language.toLowerCase().replace(/^language-/, "");
  return languageAliases[normalized] ?? normalized;
}

function guessLanguage(code: string) {
  if (
    /^\s*(def|class)\s+\w+/m.test(code) ||
    /^\s*(from|import)\s+\w+/m.test(code) ||
    /\b(input|print)\s*\(/.test(code)
  ) {
    return "python";
  }

  return null;
}

// コードの色付け（highlight.js + 17 言語）は大きいので、コードブロックが出たときに初めて読み込む（KaTeX と同じ方式）。
// 読み込みが済むまではそのままの文字を出し、済んだら表示中のすべてのコードブロックを色付けし直す。
type CodeHighlighter = (code: string, guessedLanguage: string | null) => HighlightedCode;
let codeHighlighter: CodeHighlighter | null = null;
let codeHighlighterLoading: Promise<void> | null = null;
const codeHighlighterListeners = new Set<() => void>();

function subscribeCodeHighlighter(listener: () => void) {
  codeHighlighterListeners.add(listener);
  return () => { codeHighlighterListeners.delete(listener); };
}

function loadCodeHighlighter() {
  if (codeHighlighter || codeHighlighterLoading) return;
  codeHighlighterLoading = import("@/lib/code-highlight")
    .then(({ highlightCodeWithHljs }) => {
      codeHighlighter = highlightCodeWithHljs;
      codeHighlighterListeners.forEach((listener) => listener());
    })
    .catch(() => {
      codeHighlighterLoading = null;
      if (codeHighlighterListeners.size) {
        window.setTimeout(() => { if (codeHighlighterListeners.size) loadCodeHighlighter(); }, 5000);
      }
    });
}

function MarkdownCodeBlock({ children }: { children: ReactNode }) {
  const t = useT();
  // アシスタント回答のコードはそのまま使う場面が多い。
  // pre 全体をラップし、言語表示・高亮・コピー操作をまとめて扱う。
  const [copied, setCopied] = useState(false);
  // children から抽出したコード文字列。コピー時にこの値をクリップボードへ渡す。
  const code = getNodeText(children);
  const rawLanguage = getNodeLanguage(children);
  const isMermaid = normalizeLanguage(rawLanguage) === "mermaid";
  const [showCode, setShowCode] = useState(false);
  const [mermaidStatus, setMermaidStatus] = useState<{ rendered: boolean; error: string | null }>({ rendered: false, error: null });
  const handleMermaidStatus = useCallback((next: { rendered: boolean; error: string | null }) => {
    setMermaidStatus((prev) => (prev.rendered === next.rendered && prev.error === next.error ? prev : next));
  }, []);
  const highlighter = useSyncExternalStore(subscribeCodeHighlighter, () => codeHighlighter, () => null);
  useEffect(() => {
    if (!highlighter) loadCodeHighlighter();
  }, [highlighter]);
  const highlighted = useMemo(() => {
    const guessedLanguage = normalizeLanguage(rawLanguage) ?? guessLanguage(code);
    if (guessedLanguage === "mermaid") {
      return { html: null as string | null, language: "mermaid", label: "Mermaid" };
    }
    if (highlighter) {
      const result = highlighter(code, guessedLanguage);
      return {
        html: result.html,
        language: result.language,
        label: languageLabels[result.language] ?? result.language,
      };
    }
    const fallbackLanguage = guessedLanguage && Object.hasOwn(languageLabels, guessedLanguage) ? guessedLanguage : "plaintext";
    return {
      html: null as string | null,
      language: fallbackLanguage,
      label: languageLabels[fallbackLanguage] ?? fallbackLanguage,
    };
  }, [code, rawLanguage, highlighter]);

  async function copyCode() {
    // 空のコードブロックではクリップボード操作を行わない。
    if (!code) return;

    const copiedCode = await writeClipboardText(code);
    if (!copiedCode) return;

    // コピー直後だけアイコンとラベルを変え、短時間で元へ戻す。
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  }

  const showingDiagram = isMermaid && !showCode && mermaidStatus.rendered;

  return (
    <div className="markdown-code-shell">
      <div className="markdown-code-header">
        <span className="markdown-code-language">
          <Code2 size={15} strokeWidth={2.2} />
          {t(highlighted.label)}
        </span>
        <div className="markdown-code-actions">
          {isMermaid && mermaidStatus.rendered && (
            <button
              type="button"
              className="markdown-code-toggle"
              onClick={() => setShowCode((v) => !v)}
              aria-label={showCode ? t("Preview diagram") : t("View code")}
              title={showCode ? t("Preview diagram") : t("View code")}
            >
              {showCode ? <Eye size={15} /> : <Code2 size={15} />}
              <span>{showCode ? t("Preview") : t("Code")}</span>
            </button>
          )}
          <button
            type="button"
            className="markdown-code-copy"
            onClick={copyCode}
            aria-label={copied ? t("Copied code") : t("Copy code")}
            title={copied ? t("Copied") : t("Copy")}
          >
            {copied ? <Check size={18} /> : <Copy size={20} />}
          </button>
        </div>
      </div>
      {isMermaid && !showCode && (
        <div className={showingDiagram ? "markdown-mermaid-body" : "sr-only"}>
          <MermaidDiagram code={code} onStatusChange={handleMermaidStatus} />
        </div>
      )}
      {!showingDiagram && (
        <pre>
          {highlighted.html !== null ? (
            <code
              className={`hljs language-${highlighted.language}`}
              dangerouslySetInnerHTML={{ __html: highlighted.html }}
            />
          ) : (
            <code className={`hljs language-${highlighted.language}`}>
              {code}
            </code>
          )}
        </pre>
      )}
    </div>
  );
}

// リンクの中か（[![x](…)](…) の画像を、リンクの中のリンクにしないため）。
const InsideLink = createContext(false);

function AnswerImage({ src, alt, ...props }: ComponentProps<"img">) {
  const insideLink = useContext(InsideLink);
  if (typeof src === "string" && isAllowedAnswerImageUrl(src)) {
    // eslint-disable-next-line @next/next/no-img-element -- 回答の Markdown の画像。大きさが分からないので next/image は使えない
    return <img src={src} alt={alt ?? ""} {...props} />;
  }
  if (typeof src !== "string" || !src) return alt ? <span>{alt}</span> : null;
  // 外のリンクの中では文字だけにする（押すと外のリンクが開く）。
  if (insideLink) return <span>{alt || src}</span>;
  return <a href={src} target="_blank" rel="noreferrer">{alt || src}</a>;
}

const markdownComponents: Components = {
  // 回答中の HTML は ReactMarkdown 側で無効化し、必要な要素だけ表示を差し替える。
  // 外部リンクは新規タブ、コードはインライン/ブロックで別スタイルにする。
  a: ({ node, ...props }) => {
    void node;
    // ノートの「@」メンション（[@タイトル](page:ID)・[@日付](date:…)）。履歴のプレビューや、ノートを読んだ回答に出る。リンクにはしない。
    if (typeof props.href === "string" && /^(page|date):/.test(props.href)) return <span className="markdown-mention">{props.children}</span>;

    return <InsideLink.Provider value><a {...props} target="_blank" rel="noreferrer" /></InsideLink.Provider>;
  },
  // 画像は、このサイトの読み取り専用の画像（添付・提案の縮小画像・ノートのファイル）だけ読み込む。ほかの画像は表示しただけで URL が送られるので、
  // 押したときだけ開くリンクにする（回答の本文に私的な内容を入れた URL を書かせる攻撃を防ぐ。サーバーの answer-image-guard.ts と同じ規則）。
  img: ({ node, ...props }) => {
    void node;
    return <AnswerImage {...props} />;
  },
  pre: ({ node, children }) => {
    void node;

    return <MarkdownCodeBlock>{children}</MarkdownCodeBlock>;
  },
  code: ({ node, className, children, ...props }) => {
    void node;

    // ReactMarkdown から来る children を文字列化して、末尾改行の調整に使う。
    const value = String(children ?? "");
    // 言語 className がある、または改行を含むものはブロックコードとして扱う。
    const isBlock = className || value.includes("\n");

    if (!isBlock) {
      return (
        <code className="markdown-inline-code" {...props}>
          {children}
        </code>
      );
    }

    return (
      <code className={className} {...props}>
        {value.replace(/\n$/, "")}
      </code>
    );
  },
};

// 数式（LaTeX）の表示。KaTeX は大きいので、数式を含む回答が出たときに初めて読み込む（スタイルと字体も一緒）。
// 読み込みが済むまでは数式を書かれたままの文字で出し、済んだら、表示中のすべての回答を描き直す。
type MathPlugins = { remark: NonNullable<Options["remarkPlugins"]>; rehype: NonNullable<Options["rehypePlugins"]> };
let mathPlugins: MathPlugins | null = null;
let mathLoading: Promise<void> | null = null;
const mathListeners = new Set<() => void>();

function subscribeMath(listener: () => void) {
  mathListeners.add(listener);
  return () => { mathListeners.delete(listener); };
}

function loadMathPlugins() {
  if (mathPlugins || mathLoading) return;
  mathLoading = Promise.all([import("remark-math"), import("rehype-katex"), import("katex/dist/katex.min.css")])
    .then(([remarkMath, rehypeKatex]) => {
      mathPlugins = {
        remark: [remarkGfm, [remarkMath.default, { singleDollarTextMath: true }], remarkRestorePreviewMathPipes],
        // 書き間違いの数式は例外にせず、書かれたままの文字を出す（回答の残りは読めるように）。
        rehype: [[rehypeKatex.default, { throwOnError: false, strict: false, errorColor: "currentColor" }]],
      };
      mathListeners.forEach((listener) => listener());
    })
    .catch(() => {
      // 読み込めなかったら、少し待ってもう一度試す（数式のある回答が表示されている間）。
      mathLoading = null;
      if (mathListeners.size) window.setTimeout(() => { if (mathListeners.size) loadMathPlugins(); }, 5000);
    });
}

const plainRemarkPlugins = [remarkGfm];

// 回答の 1 ブロック（markdown-blocks.ts）。文字とプラグインが同じなら描き直さない：生成中は伸びている最後のブロックだけを
// 読み直し、書き終わったブロックの Markdown の読み取り・コードの色付け・数式の描画はやり直さない。
const MarkdownBlock = memo(function MarkdownBlock({ text, remarkPlugins, rehypePlugins }: {
  text: string;
  remarkPlugins: Options["remarkPlugins"];
  rehypePlugins: Options["rehypePlugins"];
}) {
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={rehypePlugins}
      components={markdownComponents}
      urlTransform={keepMentionUrls}
      skipHtml
    >
      {text}
    </ReactMarkdown>
  );
});

// math:
// - true（既定）: チャットの回答用。prepareMath で \( \)・\[ \] も $…$・$$ ブロックにそろえて描く。
// - "dollars": ノートの履歴プレビュー用。ノートの Markdown は [ や ( を \[ \( とエスケープし、数式だけを $…$ と $$ ブロックで書くので、
//   prepareMath を通さず、$ の数式だけを描く。
// - false: 数式として読まない。
export function AssistantMarkdownBody({ content, math: mathEnabled = true }: AssistantMarkdownProps) {
  const prepared = useMemo(() => (mathEnabled === true ? prepareMath(content) : null), [content, mathEnabled]);
  const needsMath = useMemo(
    () => (mathEnabled === "dollars" ? hasDollarMath(content) : (prepared?.hasMath ?? false)),
    [content, mathEnabled, prepared],
  );
  // 数式のある回答だけが読み込みの完了を待つ（無い回答は、読み込まれても描き直さない）。
  const math = useSyncExternalStore(needsMath ? subscribeMath : subscribeNothing, () => mathPlugins, () => null);
  useEffect(() => {
    if (needsMath) loadMathPlugins();
  }, [needsMath]);
  const useMath = needsMath && math !== null;
  // 数式が後から描かれると回答の高さが変わる。最下部を見ている会話が、その分だけ上に取り残されないよう知らせる。
  useLayoutEffect(() => {
    if (useMath) window.dispatchEvent(new Event(ANSWER_RESIZED_EVENT));
  }, [useMath]);

  // 上のレベルのブロックごとに描く。前に分けた結果を覚えておき、伸びた回答は終わりの方だけ分け直す。
  const [splitBlocks] = useState(createMarkdownBlockSplitter);
  const text = useMath && prepared ? prepared.text : content;
  const { blocks } = useMemo(() => splitBlocks(text, useMath), [splitBlocks, text, useMath]);
  const remarkPlugins = useMath ? math.remark : plainRemarkPlugins;
  const rehypePlugins = useMath ? math.rehype : undefined;

  // ブロックは包まずに並べる（.markdown-body > :first-child などの規則はそのまま効く）。間の改行は、全体を一度に描いたときに
  // react-markdown がブロックの間に入れる改行と同じもの。
  return blocks.map((block, index) => (
    <Fragment key={index}>
      {index > 0 && "\n"}
      <MarkdownBlock text={block} remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} />
    </Fragment>
  ));
}

// 既定の変換は page: / date: を空にするので、メンションと見分けられるよう残す（a で文字として描く）。
function keepMentionUrls(url: string) {
  return /^(page|date):[\w-]+$/.test(url) ? url : defaultUrlTransform(url);
}

function subscribeNothing() {
  return () => {};
}

// この断片が読まれたら（遅延読み込み・ノートの AI パネルや履歴と一緒に読まれたとき）、すぐ描けるよう登録する。
// displayName はビルド時の早期先読み（early-workspace-chunks.ts）がこの断片を識別するためにも使う。
AssistantMarkdownBody.displayName = "NoteFableAssistantMarkdownBody";
provideAssistantMarkdownBody(AssistantMarkdownBody);
