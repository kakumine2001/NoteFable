// ページの AI アシスタントの送り先の決まり（#310、docs/architecture/notes-flow.md「页面里的 AI 助手」）。
// 控え（page-assistant-cache.ts）から先に見せた会話は、サーバーが確かめるまで送り先にしない。その間に押した送信は
// 捨てずに預かり（HeldSend）、預けたときに画面に出ていた会話（target。"" は新しい会話）がそのまま確かめられたら送る。
// 確かめた結果、画面が別の会話に替わったら送らない（本文は入力欄に残る）。会話は、ユーザーが宛先として見ていなかった発言を受け取らない。

export type HeldSend = {
  text: string;
  // 定型ボタンで送ったときの、画面に出す短い名前。
  display?: string;
  // 押したときに画面に出ていた会話（送り先）。"" は新しい会話。
  target: string;
};

// 画面の会話と、それをサーバーが確かめたか。
export type AssistantView = { target: string; confirmed: boolean };

// 預かった送信をどうするか：送る（同じ会話が確かめられた）、捨てる（画面が別の会話に替わった）、待つ（まだ確かめていない）。
export function heldSendAction(held: HeldSend, view: AssistantView): "send" | "drop" | "wait" {
  if (held.target !== view.target) return "drop";
  return view.confirmed ? "send" : "wait";
}
