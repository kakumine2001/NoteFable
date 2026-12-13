// 長い会話は、新しい発言から順に少しずつ画面に組み立てる（workspace-message-list.tsx）。
// まだ組み立てていない古い発言が今すぐ要るとき（聊天の中の検索、検索結果・リンクからその発言へ動かすとき）に、ここから頼む。
// クライアント専用。会話の中身は持たず、頼まれた発言の ID だけを短い間覚える。

// 発言を指した頼みは、会話の読み込みが終わってから一覧ができることもあるので、この間だけ残す（search-reveal.ts が待つ 4 秒より長く）。
const TARGET_TTL_MS = 10_000;

type Listener = (messageId: string | null) => void;
const listeners = new Set<Listener>();
let pendingTarget: { messageId: string; expires: number } | null = null;

// messageId を渡すと、その発言（とそれより新しい発言）をすぐ組み立てさせる。渡さなければ、開いている会話の全部。
// 全部の頼みは、いま出ている一覧にだけ効く（後から開いた別の会話には持ち越さない）。
// 全部の頼みは、待っている発言の頼みを消さない（一覧がまだ無ければ、その発言を出し終えるまで覚えておく）。
export function requestChatHistory(messageId: string | null = null) {
  if (messageId) pendingTarget = { messageId, expires: Date.now() + TARGET_TTL_MS };
  listeners.forEach((listener) => listener(messageId));
}

// 一覧ができたとき・発言が変わったときに、まだ済んでいない発言の頼みを見る。
export function pendingChatHistoryTarget(): string | null {
  if (pendingTarget && Date.now() > pendingTarget.expires) pendingTarget = null;
  return pendingTarget?.messageId ?? null;
}

// その発言を組み立てた（もう頼みは要らない）。
export function settleChatHistoryTarget(messageId: string) {
  if (pendingTarget?.messageId === messageId) pendingTarget = null;
}

export function subscribeChatHistoryRequest(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
