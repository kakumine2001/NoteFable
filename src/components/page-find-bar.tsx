"use client";

import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { PageFindSession, type PageFindState } from "@/lib/page-find";

// ページ内検索の欄（「…」メニューの Find in page で出る）。上部バーに重ねて出し、開いているページの中だけを探す。
// Enter で次、Shift+Enter で前、Esc で閉じる。数は「いま / 全部」（3/12）。探し方は各エディターが登録している（page-find.ts）。
export function PageFindBar({ pageId, onClose }: { pageId: string; onClose: () => void }) {
  const t = useT();
  const [state, setState] = useState<PageFindState>({ query: "", count: 0, index: -1 });
  const sessionRef = useRef<PageFindSession | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const session = new PageFindSession(pageId, setState);
    sessionRef.current = session;
    inputRef.current?.focus({ preventScroll: true });
    return () => { sessionRef.current = null; session.close(); };
  }, [pageId]);
  const step = (delta: 1 | -1) => sessionRef.current?.step(delta);
  const searched = state.query.trim().length > 0;
  return <div className="page-find-bar" role="search" aria-label={t("Find in page")}>
    <Search size={16} aria-hidden="true" className="page-find-icon" />
    <input ref={inputRef} type="text" inputMode="search" enterKeyHint="search" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
      className="page-find-input" value={state.query} placeholder={t("Find in page")} aria-label={t("Find in page")}
      onChange={(event) => sessionRef.current?.setQuery(event.target.value)}
      onKeyDown={(event) => {
        // 日本語などの変換を確定する Enter では動かさない。
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter") { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
        else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
      }} />
    <span className="page-find-count" role="status">{searched ? (state.count ? `${state.index + 1}/${state.count}` : t("No results")) : ""}</span>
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
