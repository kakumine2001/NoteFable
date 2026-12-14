// 長い会話を新しい発言から順に組み立てるときの、量の決め方（workspace-message-list.tsx が使う。純粋な計算だけ）。
// 「重さ」は発言を組み立てる手間と画面での高さのおおよその目安：発言 1 つごとの決まった手間 + 本文の文字数 + 画像・添付・提案カード。

import type { Message } from "@/types/chat";

// 発言 1 つの決まった手間（役名・キャラクター・操作の行など、本文が短くても組み立てる部品の分）。
const BASE_WEIGHT = 400;
// 画像・添付・提案カード 1 つ（文字は少なくても高さと手間がある）。
const MEDIA_WEIGHT = 1500;
// 途中経過 1 行。
const STEP_WEIGHT = 100;

// 開いたときにすぐ組み立てる新しい発言の重さ。画面を何枚分か埋める量（本文の短い会話なら十数件、Markdown とコードの多い回答なら 2〜3 往復）。
export const FIRST_PAINT_WEIGHT = 6000;
// 残りがこれより軽ければ、最初から全部を組み立てる（短い会話は今までと同じく 1 回で出す）。
export const SMALL_REST_WEIGHT = FIRST_PAINT_WEIGHT / 2;

// 1 回に足す量の目標時間（ms）。描画 1 回分（約 16ms）に、スタイル計算と描画の分を残して収まるように。
export const CHUNK_TARGET_MS = 12;
// まだ速さを測っていないときの 1 回の重さ（およそ 1〜2 往復）。
const FIRST_CHUNK_WEIGHT = 3000;
const MIN_CHUNK_WEIGHT = 600;
const MAX_CHUNK_WEIGHT = 40_000;

// React の key（楽観表示からサーバー保存済み ID へ替わっても同じ部品として扱う）。
export function messageRenderKey(message: Message) {
  return message.renderKey ?? message.id;
}

export function messageWeight(message: Message) {
  const media = (message.attachments?.length ?? 0) + (message.generatedImages?.length ?? 0) + (message.proposals?.length ?? 0)
    + (message.pages?.length ? 1 : 0);
  return BASE_WEIGHT + message.content.length + MEDIA_WEIGHT * media + STEP_WEIGHT * (message.activity?.length ?? 0);
}

// 回答から始まらないよう、すぐ前が自分の発言なら 1 つ前へ寄せる（質問と回答を一緒に出す）。
export function alignToTurnStart(messages: Message[], index: number) {
  return index > 0 && messages[index]?.role === "ASSISTANT" && messages[index - 1]?.role === "USER" ? index - 1 : index;
}

// 開いたときに組み立てる、いちばん古い発言の位置。0 なら全部。
export function firstMountedIndex(messages: Message[]) {
  let weight = 0;
  let index = messages.length;
  while (index > 0 && weight < FIRST_PAINT_WEIGHT) {
    index -= 1;
    weight += messageWeight(messages[index]);
  }
  index = alignToTurnStart(messages, index);
  let rest = 0;
  for (let i = 0; i < index && rest < SMALL_REST_WEIGHT; i += 1) rest += messageWeight(messages[i]);
  return rest < SMALL_REST_WEIGHT ? 0 : index;
}

// start より古い発言を、重さ budget ほど足したときの新しい start（最低 1 件）と、足した重さ。
export function nextMountedIndex(messages: Message[], start: number, budget: number) {
  let index = start;
  let weight = 0;
  while (index > 0 && (index === start || weight < budget)) {
    index -= 1;
    weight += messageWeight(messages[index]);
  }
  const aligned = alignToTurnStart(messages, index);
  if (aligned < index) weight += messageWeight(messages[aligned]);
  // 残りがわずかなら一緒に足す（最後に小さな 1 回を残さない）。
  let rest = 0;
  for (let i = 0; i < aligned && rest < MIN_CHUNK_WEIGHT; i += 1) rest += messageWeight(messages[i]);
  if (rest < MIN_CHUNK_WEIGHT) return { index: 0, weight: weight + rest };
  return { index: aligned, weight };
}

// 測った速さ（重さ 1 あたりの ms）から、次の 1 回の重さを決める。
export function nextChunkWeight(msPerWeight: number | null) {
  if (msPerWeight === null || !Number.isFinite(msPerWeight) || msPerWeight <= 0) return FIRST_CHUNK_WEIGHT;
  return Math.min(MAX_CHUNK_WEIGHT, Math.max(MIN_CHUNK_WEIGHT, Math.round(CHUNK_TARGET_MS / msPerWeight)));
}
