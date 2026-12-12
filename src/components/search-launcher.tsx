"use client";

import { useEffect, useRef } from "react";
// 検索の小窓の見た目。ノートの目次・リンク・ネイティブからの移動で使う強調（search-reveal.ts の search-reveal-flash）もここにあり、
// 小窓を開く前から要るので、本体（search-dialog.tsx）と一緒に遅延読み込みせず、最初の読み込みに残す。
import "@/components/search-dialog.css";
import type { SearchDialogProps } from "@/components/search-dialog";
import { LazySearchDialog, preloadSearchDialog } from "@/lib/lazy-dialogs";
import { isSearchShortcut } from "@/lib/search-shortcut";

export function useSearchShortcut(onOpen: () => void) {
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  }, [onOpen]);

  useEffect(() => {
    function onKeyDown(event: globalThis.KeyboardEvent) {
      // Ctrl / Cmd を押し始めたら、K より前に小窓の本体を先読みしておく（押したまま K を押すまでの間に届く）。
      if ((event.key === "Control" || event.key === "Meta") && !event.repeat) {
        void preloadSearchDialog();
        return;
      }
      if (!isSearchShortcut(event)) return;
      // 確認ダイアログなど、画面全体を覆う小窓が開いている間は開かない。
      if (document.querySelector("dialog[open]")) return;
      // ブラウザの「検索バーへ移動」（Ctrl+K）を止めて、アプリの検索を開く。
      event.preventDefault();
      onOpenRef.current();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}

// Chats と Notes をまとめて探す小窓（Ctrl/Cmd+K）。開いている間だけ本体（search-dialog.tsx）を載せる。
// 本体は遅延読み込みで、読み込み済みなら開いたその場で出る。まだなら 150ms 後に読み込み中の表示を出し、Esc・「戻る」・背景で取り消せる。
export function SearchDialog({ open, onClose, ...props }: SearchDialogProps) {
  if (!open) return null;
  return <LazySearchDialog {...props} onClose={onClose} onLazyDismiss={onClose} />;
}
