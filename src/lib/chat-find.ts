// 聊天の中の検索（Find in chat。クライアント専用）。開いている聊天の一覧（.chat-message-list）の文字を探す。
// 文字の照合とスクロールはノートと同じ（page-find.ts）。聊天の強調には CSS Custom Highlight を使う。
// iOS は Core/Chat/ChatFind.swift、Android は ui/ChatFind.kt が同じ範囲（発言の本文と回答の本文）を探す。

import { createDomPageFind, type DomFindOptions, type PageFindProvider } from "@/lib/page-find";

// 1 つの文字列として読むまとまり：回答（.markdown-body）の段落・見出し・項目・表のセル・コードと、
// 自分の発言の本文と引用。役名・途中経過・添付の名前・操作ボタン・提案カードは探さない。
export const CHAT_FIND_GROUP = [
  ".markdown-body :is(p, li, h1, h2, h3, h4, h5, h6, td, th, pre)",
  ".notion-user-block :is(.chat-quote-text, .whitespace-pre-wrap)",
].join(", ");

// まとまりの中にあっても探さないもの：ボタン、コードの見出し（言語名・コピー）、数式（KaTeX は見えない MathML と LaTeX の原文も持つ）、
// 提案カード、編集中の発言（textarea）、読み上げ専用の文字。
export const CHAT_FIND_EXCLUDE = "button, select, textarea, .katex, .markdown-code-header, .page-edit, .sr-only";

// ページ内検索（分割表示で同時に開ける）と別の名前。色は globals.css。
export const CHAT_FIND_OPTIONS: DomFindOptions = {
  group: CHAT_FIND_GROUP,
  exclude: CHAT_FIND_EXCLUDE,
  highlightAll: "chat-find",
  highlightCurrent: "chat-find-current",
};

// PageFindSession に登録するときの名前（ページの ID とぶつからないよう前に chat: を付ける）。
export function chatFindKey(sessionId: string) {
  return `chat:${sessionId}`;
}

// 開いている聊天の一覧を探す。root は一覧を包む要素（まだ無ければ null）。
export function createChatFind(root: () => HTMLElement | null): PageFindProvider {
  return createDomPageFind(root, CHAT_FIND_OPTIONS);
}
