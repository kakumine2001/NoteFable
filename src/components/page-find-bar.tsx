"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { isImeKeyEvent } from "@/lib/ime";
import { findBars } from "@/lib/lazy-dialogs";
import { createLazyUi, LazyFrameFallback } from "@/lib/lazy-ui";
import { useBackToClose } from "@/lib/use-back-to-close";
import { returnFocusToOpener } from "@/lib/use-dialog-focus-return";

// 上部バーで欄を開くボタン（ワークスペース・分割表示の両方）に付ける印（data-page-find-trigger）。開いたときにボタンへフォーカスが無かった（Safari などはクリックでボタンにフォーカスしない）ときの戻し先。
const PAGE_FIND_TRIGGER = "[data-page-find-trigger]";

// 欄の中身（検索欄・数・前後・閉じる）は find-bars.tsx（遅延読み込み）。読み込み済みなら開いたその場で中身まで出し、入力欄にフォーカスする。
// まだなら外枠だけを先に出し（上部バーを覆う）、150ms 過ぎたら枠の中に読み込み中と閉じる、失敗したら再読み込みの案内を出す。
// 届いたら、今までと同じく入力欄にフォーカスする（その間に打たれたキーは預からない）。フォーカスは読み込み中は動かさず、失敗したら「閉じる」へ。
// ただし届くまでの間にエディターなどほかの場所へ移っていたら、入力欄にも「閉じる」にも奪わない（canTakeFocus）。
const LazyPageFindBarBody = createLazyUi(findBars, (mod) => mod.PageFindBarBody, {
  kind: "frame",
  renderFallback: (mode, props) => <LazyFrameFallback mode={mode} onDismiss={props.onClose} autoFocus={mode === "error" && props.canTakeFocus()} />,
});

/**
 * 検索欄の中身（遅延読み込み）が届いたときに、入力欄（失敗なら「閉じる」）へフォーカスを移してよいか。
 * 開いた瞬間のフォーカス（押したボタン。Safari ではボタンに移らないので、それまでいた場所）のまま、または何も持っていない・欄の中なら移す。
 * 届くまでの間に利用者がエディターやほかの入力欄へ移っていたら奪わない（欄は開いたままページを編集できる）。読み込み済みなら開いたその場なので必ず移す。
 */
export function useFindBarFocusGate() {
  const barRef = useRef<HTMLDivElement>(null);
  const [openedFrom] = useState(() => (typeof document === "undefined" ? null : document.activeElement));
  const canTakeFocus = useCallback(() => {
    const active = document.activeElement;
    return !active || active === document.body || active === openedFrom || Boolean(barRef.current?.contains(active));
  }, [openedFrom]);
  return { barRef, canTakeFocus, openedFrom };
}

// ページ内検索の欄（上部バーの Find in page で出る）。上部バーに重ねて出し、開いているページの中だけを探す。
// Esc（欄にフォーカスがあるとき）・端末の「戻る」で閉じる。
// 閉じて欄ごとフォーカスが消えたら（Esc・閉じる・欄の中にいるときの「戻る」）、開いたボタンへ戻す。エディターなど欄の外にフォーカスがあれば動かさない。
export function PageFindBar({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const t = useT();
  // openedFrom は開いた瞬間（最初の描画。入力欄へフォーカスを移す前）のフォーカス先＝開いたボタン。
  const { barRef, canTakeFocus, openedFrom } = useFindBarFocusGate();
  // 欄が画面から外れた後（後始末は DOM から外した後に走る）、フォーカスが body に落ちていれば開いたボタンへ戻す。
  // 指で使う端末で入力欄・本文へは戻さない（returnFocusToOpener）。開いたボタンが分からないときは、同じ上部バーの開くボタンへ。
  useEffect(() => {
    const topbar = barRef.current?.parentElement ?? null;
    return () => {
      const target = openedFrom instanceof HTMLElement && openedFrom !== document.body && openedFrom.isConnected
        ? openedFrom
        : topbar?.querySelector<HTMLElement>(PAGE_FIND_TRIGGER) ?? null;
      returnFocusToOpener(target);
    };
  }, [barRef, openedFrom]);
  // 端末の「戻る」で閉じる（履歴を 1 件積む。中身が届く前も同じ 1 件）。Esc はこの欄にフォーカスがあるときだけ閉じる（下の onKeyDown）：
  // 欄を開いたままページを編集できるので、エディターの中の Esc（メニューを閉じる・選択を外す）は取らない。
  useBackToClose(true, onClose, false);
  return <div ref={barRef} className="page-find-bar" role="search" aria-label={t("Find in page")}
    onKeyDown={(event) => {
      // 変換中の Esc は変換の取り消し。閉じない。
      if (event.key !== "Escape" || isImeKeyEvent(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
    <LazyPageFindBarBody pageId={pageId} onClose={onClose} canTakeFocus={canTakeFocus} />
  </div>;
}
