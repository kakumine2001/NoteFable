"use client";

import { useEffect } from "react";
import { useT } from "@/components/i18n-provider";
import { requestChatHistory } from "@/lib/chat-history-request";
import { isImeKeyEvent } from "@/lib/ime";
import { findBars } from "@/lib/lazy-dialogs";
import { createLazyUi, LazyFrameFallback } from "@/lib/lazy-ui";
import { useFindBarFocusGate } from "@/components/page-find-bar";
import { useBackToClose } from "@/lib/use-back-to-close";

// 欄の中身（閉じる・検索欄・前後）は find-bars.tsx（遅延読み込み）。読み込み済みなら開いたその場で中身まで出し、入力欄にフォーカスする。
// まだなら外枠だけを先に出し（入力欄と同じ高さを保つ）、150ms 過ぎたら枠の中に読み込み中と閉じる、失敗したら再読み込みの案内を出す。
// 届いたら、今までと同じく入力欄にフォーカスする（その間に打たれたキーは預からない）。フォーカスは読み込み中は動かさず、失敗したら「閉じる」へ。
// ただし届くまでの間にほかの場所へ移っていたら奪わない（useFindBarFocusGate）。
const LazyChatFindBarBody = createLazyUi(findBars, (mod) => mod.ChatFindBarBody, {
  kind: "frame",
  renderFallback: (mode, props) => <LazyFrameFallback mode={mode} onDismiss={props.onClose} autoFocus={mode === "error" && props.canTakeFocus()} />,
});

// 聊天の中の検索欄（上部バーの「Find in chat」で出る）。入力欄の場所に入れ替わりで出す（下書き・添付・引用はそのまま残り、閉じると戻る）。
// Esc（欄にフォーカスがあるとき）・端末の「戻る」で閉じる。探し方と数え直しは本体（find-bars.tsx の ChatFindBarBody）。
export function ChatFindBar({ sessionId, root, contentKey, onReveal, onClose }: {
  sessionId: string;
  root: () => HTMLElement | null;
  contentKey: unknown;
  // 一致へ動かす直前に呼ぶ（会話の最下部への固定・追従を止める。止めないと動かした位置を奪い返される）。
  onReveal: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const { barRef, canTakeFocus } = useFindBarFocusGate();
  // 長い会話の古い発言をまだ組み立て中なら、本体（遅延読み込み）が届くのを待たずに全部を組み立てさせる（workspace-message-list.tsx）。
  useEffect(() => { requestChatHistory(); }, [sessionId]);
  // 端末の「戻る」で閉じる（履歴を 1 件積む。中身が届く前も同じ 1 件）。Esc はこの欄にフォーカスがあるときだけ（下の onKeyDown）。
  useBackToClose(true, onClose, false);
  return <div ref={barRef} className="chat-find-bar notion-page-column" role="search" aria-label={t("Find in chat")}
    onKeyDown={(event) => {
      // 変換中の Esc は変換の取り消し。閉じない。
      if (event.key !== "Escape" || isImeKeyEvent(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
    {/* These native highlight selectors are only needed during Find. Pass them directly to the browser
        because the stylesheet optimizer treats ::highlight() as an unknown pseudo-element. */}
    <style>{`
      ::highlight(chat-find) { background-color: rgba(255, 207, 0, 0.4); color: inherit; }
      ::highlight(chat-find-current) { background-color: rgba(255, 138, 0, 0.75); color: inherit; }
    `}</style>
    <LazyChatFindBarBody sessionId={sessionId} root={root} contentKey={contentKey} onReveal={onReveal} onClose={onClose} canTakeFocus={canTakeFocus} />
  </div>;
}
