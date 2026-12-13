"use client";

import { useT } from "@/components/i18n-provider";
import { isImeKeyEvent } from "@/lib/ime";
import { findBars } from "@/lib/lazy-dialogs";
import { createLazyUi, LazyFrameFallback } from "@/lib/lazy-ui";
import { useBackToClose } from "@/lib/use-back-to-close";

// 欄の中身（検索欄・数・前後・閉じる）は find-bars.tsx（遅延読み込み）。読み込み済みなら開いたその場で中身まで出し、入力欄にフォーカスする。
// まだなら外枠だけを先に出し（上部バーを覆う）、150ms 過ぎたら枠の中に読み込み中と閉じる、失敗したら再読み込みの案内を出す。
// 届いたら、今までと同じく入力欄にフォーカスする（その間に打たれたキーは預からない）。フォーカスは読み込み中は動かさず、失敗したら「閉じる」へ。
const LazyPageFindBarBody = createLazyUi(findBars, (mod) => mod.PageFindBarBody, {
  kind: "frame",
  renderFallback: (mode, props) => <LazyFrameFallback mode={mode} onDismiss={props.onClose} autoFocus={mode === "error"} />,
});

// ページ内検索の欄（上部バーの Find in page で出る）。上部バーに重ねて出し、開いているページの中だけを探す。
// Esc（欄にフォーカスがあるとき）・端末の「戻る」で閉じる。
export function PageFindBar({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const t = useT();
  // 端末の「戻る」で閉じる（履歴を 1 件積む。中身が届く前も同じ 1 件）。Esc はこの欄にフォーカスがあるときだけ閉じる（下の onKeyDown）：
  // 欄を開いたままページを編集できるので、エディターの中の Esc（メニューを閉じる・選択を外す）は取らない。
  useBackToClose(true, onClose, false);
  return <div className="page-find-bar" role="search" aria-label={t("Find in page")}
    onKeyDown={(event) => {
      // 変換中の Esc は変換の取り消し。閉じない。
      if (event.key !== "Escape" || isImeKeyEvent(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
    <LazyPageFindBarBody pageId={pageId} onClose={onClose} />
  </div>;
}
