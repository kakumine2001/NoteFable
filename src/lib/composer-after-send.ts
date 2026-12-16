// 送信したあとに入力欄から「送った分」だけを取り除く。送信を待つ間に書き足した本文や、足した添付は消さない。

// 入力欄の今の本文から、送った本文を取り除いた残り。送った本文のまま → 空。送った本文の後ろに書き足した → 書き足した分。
// 書き換えられていて送った本文で始まらない → そのまま残す（別の下書きなので消さない）。
export function remainingComposerText(live: string, submitted: string, restoredPrefix = ""): string {
  // A refusal from another chat can prepend text while a paste is loading.
  // Only an unchanged prefix and submission are safe to remove from the live input.
  if (!submitted || !live.startsWith(restoredPrefix + submitted)) return live;
  const remaining = live.slice(restoredPrefix.length + submitted.length).trimStart();
  return remaining ? restoredPrefix + remaining : restoredPrefix.trimEnd();
}

// 一覧（添付・ページ）から、送ったものだけを外す。同じものかは key で比べる。
export function withoutSent<T>(current: readonly T[], sent: readonly T[], key: (item: T) => unknown): T[] {
  const sentKeys = new Set(sent.map(key));
  return current.filter((item) => !sentKeys.has(key(item)));
}

// 送信直後の入力イベント 1 回分。previous はイベント前の本文、next はイベント後の本文。
export type ComposerInputEdit = {
  previous: string;
  next: string;
  // InputEvent.inputType / data。取れないイベントは undefined / null。
  inputType?: string;
  data?: string | null;
  // 送信より前に始まって送信をまたいだ変換（IME）の続きか。
  staleComposition: boolean;
};

// ユーザーが自分で入れた文字の種類。貼り付け・ドロップはブラウザが勝手に戻すことはない。
const USER_INSERT_TYPES = new Set(["insertFromPaste", "insertFromPasteAsQuotation", "insertFromDrop", "insertFromYank"]);

// next が previous の一か所に data を入れた（置き換えた）結果として説明できるか。
function isInsertionOf(previous: string, next: string, data: string): boolean {
  if (next.length < data.length) return false;
  let common = 0;
  const shorter = Math.min(previous.length, next.length);
  while (common < shorter && previous[common] === next[common]) common += 1;
  let tail = 0;
  while (tail < shorter && previous[previous.length - 1 - tail] === next[next.length - 1 - tail]) tail += 1;
  // 入れた位置 start の前は previous の先頭、data の後ろは previous の末尾と同じでなければならない。
  const lastStart = Math.min(common, next.length - data.length);
  for (let start = Math.max(0, next.length - data.length - tail); start <= lastStart; start += 1) {
    const after = next.length - start - data.length;
    if (start + after > previous.length) continue;
    if (next.startsWith(data, start)) return true;
  }
  return false;
}

// 送った本文 sent が入力欄の先頭に現れたとき、それがブラウザや IME による送信済み本文の書き戻しか。
// 書き戻しなら呼び出し側はその部分を落とす。ユーザーが貼り付けた・打った・新しく変換した本文は書き戻しではない。
export function isRestoredSentText(sent: string, edit: ComposerInputEdit): boolean {
  if (!sent || !edit.next.startsWith(sent)) return false;
  // 送った本文で始まる下書きがもともと残っていた（このイベントが戻したのではない）。
  if (edit.previous.startsWith(sent)) return false;
  if (edit.inputType && USER_INSERT_TYPES.has(edit.inputType)) return false;
  // 送信をまたいだ変換の確定は、送った文字をもう一度入れ直すことがある。
  if (edit.staleComposition) return true;
  // このイベントで入れた文字だけで本文の変化が説明できるなら、送った本文もユーザーが入れたもの。
  if (typeof edit.data === "string" && edit.data) {
    const normalizedData = edit.data.replace(/\r\n?/g, "\n");
    if (isInsertionOf(edit.previous, edit.next, normalizedData)) return false;
  }
  return true;
}
