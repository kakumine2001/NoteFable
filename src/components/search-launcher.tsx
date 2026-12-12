"use client";

import { useEffect, useRef, useState } from "react";
// 検索の小窓の見た目は先に読み、移動先の強調は /note-embed と共有する globals.css に置く。
import "@/components/search-dialog.css";
import type { SearchDialogProps } from "@/components/search-dialog";
import { LazySearchDialog, preloadSearchDialog } from "@/lib/lazy-dialogs";
import { MAX_SEARCH_QUERY_CHARS } from "@/types/search";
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
  return open ? <OpenSearch {...props} onClose={onClose} /> : null;
}

// 閉じたら途中の入力も捨てる。検索欄が届くまでは、元の入力欄からフォーカスが外れた間の文字だけ預かる。
function OpenSearch({ onClose, ...props }: Omit<SearchDialogProps, "open">) {
  const [initialQuery, setInitialQuery] = useState("");
  const pending = useRef(false);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!pending.current || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      // 読み込み中・失敗時には <dialog> が開いているため、通常のショートカット処理は働かない。
      if (isSearchShortcut(event)) {
        event.preventDefault();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const active = document.activeElement;
      if (active !== document.body && !active?.classList.contains("lazy-dialog-loading")) return;
      const key = event.key;
      if (key !== "Backspace" && Array.from(key).length !== 1) return;
      event.preventDefault();
      setInitialQuery((text) => {
        if (key === "Backspace") return Array.from(text).slice(0, -1).join("");
        return text.length + key.length <= MAX_SEARCH_QUERY_CHARS ? text + key : text;
      });
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);
  return <LazySearchDialog {...props} initialQuery={initialQuery} onClose={onClose} onLazyDismiss={onClose}
    onLazyPendingChange={(value) => { pending.current = value; }} />;
}
