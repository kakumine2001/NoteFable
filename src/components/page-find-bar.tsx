"use client";

import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FindCount } from "@/components/find-count";
import { useT } from "@/components/i18n-provider";
import { isImeKeyEvent } from "@/lib/ime";
import { PageFindSession, type PageFindState } from "@/lib/page-find";
import { useBackToClose } from "@/lib/use-back-to-close";
import { returnFocusToOpener } from "@/lib/use-dialog-focus-return";

// 上部バーで欄を開くボタン（ワークスペース・分割表示の両方）に付ける印（data-page-find-trigger）。開いたときにボタンへフォーカスが無かった（Safari などはクリックでボタンにフォーカスしない）ときの戻し先。
const PAGE_FIND_TRIGGER = "[data-page-find-trigger]";

// ページ内検索の欄（「…」メニューの Find in page で出る）。上部バーに重ねて出し、開いているページの中だけを探す。
// Enter で次、Shift+Enter で前、Esc（欄にフォーカスがあるとき）・端末の「戻る」で閉じる。数は「いま / 全部」（3/12）。探し方は各エディターが登録している（page-find.ts）。
// 閉じて欄ごとフォーカスが消えたら（Esc・閉じる・欄の中にいるときの「戻る」）、開いたボタンへ戻す。エディターなど欄の外にフォーカスがあれば動かさない。
export function PageFindBar({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const t = useT();
  const [state, setState] = useState<PageFindState>({ query: "", count: 0, index: -1 });
  const sessionRef = useRef<PageFindSession | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  // 開いた要素。描画直後（入力欄へフォーカスを移す前）に控える。開発時の StrictMode の再実行では、もう欄の中にあるので控え直さない。
  const openerRef = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (!barRef.current?.contains(active)) openerRef.current = active;
  }, []);
  // 欄が画面から外れた後（後始末は DOM から外した後に走る）、フォーカスが body に落ちていれば開いたボタンへ戻す。
  // 指で使う端末で入力欄・本文へは戻さない（returnFocusToOpener）。開いたボタンが分からないときは、同じ上部バーの開くボタンへ。
  useEffect(() => {
    const topbar = barRef.current?.parentElement ?? null;
    return () => {
      const opener = openerRef.current;
      const target = opener instanceof HTMLElement && opener !== document.body && opener.isConnected
        ? opener
        : topbar?.querySelector<HTMLElement>(PAGE_FIND_TRIGGER) ?? null;
      returnFocusToOpener(target);
    };
  }, []);
  useEffect(() => {
    const session = new PageFindSession(pageId, setState);
    sessionRef.current = session;
    inputRef.current?.focus({ preventScroll: true });
    return () => { sessionRef.current = null; session.close(); };
  }, [pageId]);
  // 端末の「戻る」で閉じる（履歴を 1 件積む）。Esc はこの欄にフォーカスがあるときだけ閉じる（下の onKeyDown）：
  // 欄を開いたままページを編集できるので、エディターの中の Esc（メニューを閉じる・選択を外す）は取らない。
  useBackToClose(true, onClose, false);
  const step = (delta: 1 | -1) => sessionRef.current?.step(delta);
  const searched = state.query.trim().length > 0;
  return <div ref={barRef} className="page-find-bar" role="search" aria-label={t("Find in page")}
    onKeyDown={(event) => {
      // 変換中の Esc は変換の取り消し。閉じない。
      if (event.key !== "Escape" || isImeKeyEvent(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
    <Search size={16} aria-hidden="true" className="page-find-icon" />
    <input ref={inputRef} type="text" inputMode="search" enterKeyHint="search" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
      className="page-find-input" value={state.query} placeholder={t("Find in page")} aria-label={t("Find in page")}
      onChange={(event) => sessionRef.current?.setQuery(event.target.value)}
      onKeyDown={(event) => {
        // 日本語などの変換を確定する Enter では動かさない（Safari は isComposing を立てないので ime.ts で見る）。
        if (event.key === "Enter" && !isImeKeyEvent(event.nativeEvent)) { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      }} />
    <FindCount className="page-find-count" searched={searched} count={state.count} index={state.index} />
    <button type="button" className="notion-icon-button grid" disabled={!state.count} onClick={() => step(-1)} aria-label={t("Previous match")} title={t("Previous match")}>
      <ChevronUp size={18} />
    </button>
    <button type="button" className="notion-icon-button grid" disabled={!state.count} onClick={() => step(1)} aria-label={t("Next match")} title={t("Next match")}>
      <ChevronDown size={18} />
    </button>
    <button type="button" className="notion-icon-button grid" onClick={onClose} aria-label={t("Close")} title={t("Close")}>
      <X size={18} />
    </button>
  </div>;
}
