import { createLazyModule } from "@/lib/lazy-ui";
import type { Message } from "@/types/chat";

// AI の提案カードの本体（page-proposal-card.tsx：適用・破棄・元に戻す、変更の中身、キャンバスの改前・改後、白板の説明の訳）は
// 最初の画面に載せず、提案を出すときに読み込む。表示（page-proposal.tsx）と先読みで同じ import() 式を使い、1 つのチャンクにまとめる。
// 先読みするのは、提案が出うると分かった時点：チャットの回答を読み始めた（chat-stream.ts。考えの要約を流すモデルなら、提案が届くのは
// AI がツールの引数を書き上げた後なので間に合う）、提案を含む会話の発言を読んだ（ページの AI アシスタントの控え。page-assistant-cache.ts）、
// /app の空き時間の先頭（lazy-dialogs.ts。回答の流れが提案の直前まで始まらないモデルの分）。
// 省データ設定・低速回線・オフラインでは先読みしない（表示するときに読む）。
export const proposalCardModule = createLazyModule(() => import("@/components/page-proposal-card"));

export function preloadProposalCard() {
  return proposalCardModule.preload();
}

// 提案カードを出す発言があるか（保存済みの提案、またはストリームの途中経過に残った提案）。
export function hasProposalMessages(messages: readonly Message[]) {
  return messages.some((message) => (message.proposals?.length ?? 0) > 0
    || !!message.activity?.some((step) => step.kind === "proposal" || step.kind === "create_proposal"));
}
