"use client";

import { useEffect, useState, type RefObject } from "react";

export type ScrollEdges = { start: boolean; end: boolean };

// 横にスクロールする帯の、開始側・終了側にまだ隠れた中身があるか。RTL の scrollLeft は 0 から負へ進む（Chrome・Safari・Firefox 共通）。
export function scrollEdgesOf(scrollLeft: number, scrollWidth: number, clientWidth: number): ScrollEdges {
  const max = scrollWidth - clientWidth;
  if (max <= 1) return { start: false, end: false };
  const position = Math.abs(scrollLeft);
  return { start: position > 1, end: position < max - 1 };
}

// 横スクロールの帯の端に「続きがある」ことを見せる（端をぼかす）ための状態。enabled が false の間は見ない。
export function useScrollEdges(ref: RefObject<HTMLElement | null>, enabled = true): ScrollEdges {
  const [edges, setEdges] = useState<ScrollEdges>({ start: false, end: false });
  useEffect(() => {
    const element = ref.current;
    if (!enabled || !element) return;
    const update = () => {
      const next = scrollEdgesOf(element.scrollLeft, element.scrollWidth, element.clientWidth);
      setEdges((current) => (current.start === next.start && current.end === next.end ? current : next));
    };
    update();
    element.addEventListener("scroll", update, { passive: true });
    // 帯の幅（画面の回転・分割）と中身の幅（ボタンの出し入れ）のどちらが変わっても測り直す。
    const resize = new ResizeObserver(update);
    const watch = () => { resize.disconnect(); resize.observe(element); for (const child of element.children) resize.observe(child); };
    watch();
    const mutation = new MutationObserver(() => { watch(); update(); });
    mutation.observe(element, { childList: true });
    return () => {
      element.removeEventListener("scroll", update);
      resize.disconnect();
      mutation.disconnect();
    };
  }, [ref, enabled]);
  return enabled ? edges : { start: false, end: false };
}
