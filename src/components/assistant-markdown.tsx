"use client";

import { createElement, useMemo } from "react";
import {
  peekAssistantMarkdownBody,
  useAssistantMarkdownStatus,
  type AssistantMarkdownProps,
} from "@/lib/assistant-markdown-loader";
import { plainAnswerBlocks } from "@/lib/plain-answer";

// 回答の Markdown。描き手（assistant-markdown-body.tsx）は別の断片で、assistant-markdown-loader.ts が読む。
// 読み込みが済んでいればその場で描き、まだのときは記号を外した読める文字で出す（会話の一覧と生成中の回答は、少しのあいだ描くのを待つので、
// 普段これが見えるのは読み込みに失敗した・時間がかかりすぎた・オフラインのときだけ）。読み込みが済んだら描き直す。
export {
  ANSWER_RESIZED_EVENT,
  PREVIEW_MATH_PIPE,
  remarkRestorePreviewMathPipes,
  useAssistantMarkdownStatus,
  type AssistantMarkdownStatus,
} from "@/lib/assistant-markdown-loader";

export function AssistantMarkdown(props: AssistantMarkdownProps) {
  const status = useAssistantMarkdownStatus(true);
  // 描き手は読み込まれたら変わらない 1 つの部品（描くたびに作り直していない）。
  const body = status === "ready" ? peekAssistantMarkdownBody() : null;
  if (body) return createElement(body, props);
  return <PlainAnswer content={props.content} />;
}

// ブロックは包まずに並べる（.markdown-body > :first-child などの規則と、聊天の中の検索が探す p / pre がそのまま効く）。
function PlainAnswer({ content }: { content: string }) {
  const blocks = useMemo(() => plainAnswerBlocks(content), [content]);
  return blocks.map((block, index) =>
    block.kind === "code" ? (
      <div key={index} className="markdown-code-shell">
        <pre><code>{block.text}</code></pre>
      </div>
    ) : (
      <p key={index} className="whitespace-pre-wrap">{block.text}</p>
    ),
  );
}
