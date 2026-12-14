"use client";

import { type RefObject, useEffect, useState } from "react";
import { onQuoteSelectionButtonReady, preloadQuoteSelectionButton, quoteSelectionButton } from "@/lib/lazy-dialogs";
import { createLazyUi } from "@/lib/lazy-ui";

type QuoteSelectionProps = {
  container: RefObject<HTMLElement | null>;
  disabled?: boolean;
  onQuote: (text: string) => void;
};

// 本体（選択の近くのボタン・引用の組み立て）は quote-selection-button.tsx（遅延読み込み）。
// 小さな部品なので、届くまでの読み込み中も失敗も何も出さない（選択とコピーはそのまま使える）。
const LazyQuoteSelectionButton = createLazyUi(quoteSelectionButton, (mod) => mod.QuoteSelectionButton, {
  kind: "frame",
  renderFallback: () => null,
});

/** 選択が会話の中の引用できる回答（data-quotable）で文字を選んでいるか（本体を待たずに読み込むかの判定だけ。範囲の細かい判定は本体）。 */
function selectingInQuotable(container: HTMLElement | null) {
  const selection = window.getSelection();
  if (!container || !selection || selection.isCollapsed || !selection.rangeCount) return false;
  const node = selection.anchorNode;
  const element = node instanceof Element ? node : node?.parentElement;
  const quotable = element?.closest("[data-quotable]");
  return Boolean(quotable && container.contains(quotable));
}

/**
 * 回答の一部を選んだときの「NoteFable に聞く」の待ち受け。本体が届くまでは、選択の変化だけを見る。
 * ・最初の選択の変化で本体を先読みする（ふつうは最初のクリックで届き、選んだときには今までと同じフレームにボタンが出る）。空き時間の先読みでも届く。
 * ・届いたら本体に替える（本体が選択の変化・スクロール・幅の変化を見て、ボタンを出す）。
 * ・届く前に回答の文字を選んだら、その場で読み込み（省データでも）、届いたときの選択にボタンを出す。選択には触れない。
 */
export function QuoteSelectionButton(props: QuoteSelectionProps) {
  const { container, disabled } = props;
  const [armed, setArmed] = useState(() => typeof window !== "undefined" && quoteSelectionButton.peek() !== null);
  useEffect(() => {
    if (armed) return;
    const arm = () => setArmed(true);
    const stopWaiting = onQuoteSelectionButtonReady(arm);
    // 描画してから待ち受けを付けるまでの間に先読みが届いていた。
    if (quoteSelectionButton.peek() !== null) arm();
    const onSelectionChange = () => {
      if (!disabled && selectingInQuotable(container.current)) {
        arm();
        return;
      }
      void preloadQuoteSelectionButton();
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => {
      stopWaiting();
      document.removeEventListener("selectionchange", onSelectionChange);
    };
  }, [armed, container, disabled]);
  return armed ? <LazyQuoteSelectionButton {...props} /> : null;
}
