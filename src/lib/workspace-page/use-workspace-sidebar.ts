import { useEffect, useRef, useState } from "react";
import type { TextDirection } from "@/lib/i18n/locale";
import { useBackToClose } from "@/lib/use-back-to-close";
import { useSwipeDismiss } from "@/lib/use-swipe-dismiss";
import { DESKTOP_MEDIA_QUERY } from "@/lib/breakpoints";

export function useWorkspaceSidebar(dir: TextDirection) {
  // モバイル表示でサイドバーのオーバーレイを開いているかどうか。
  const [sidebarOpen, setSidebarOpen] = useState(false);

  // モバイルのドロワーを開いている間は履歴を 1 件積み、端末の「戻る」でアプリを閉じずにドロワーだけ閉じる。
  // ドロワーの上にアイコン選択などが重なっているときは、先にそちらが閉じる（共通のフックが一番上だけを閉じる）。
  useBackToClose(sidebarOpen, () => setSidebarOpen(false));
  // ドロワーは、開始端（LTR は左、RTL は右）へ指で引いて閉じられる。
  const { attach: attachDrawer, bind: drawerBind } = useSwipeDismiss<HTMLDivElement>({ axis: "x", direction: dir === "rtl" ? 1 : -1, onDismiss: () => setSidebarOpen(false) });
  useEffect(() => {
    if (!sidebarOpen) return;
    // 画面を広げてデスクトップ表示になったら、見えなくなったドロワーの履歴が残らないよう閉じる。
    const desktop = window.matchMedia(DESKTOP_MEDIA_QUERY);
    function onResize() {
      if (desktop.matches) setSidebarOpen(false);
    }
    desktop.addEventListener("change", onResize);
    return () => desktop.removeEventListener("change", onResize);
  }, [sidebarOpen]);
  // ドロワーを開いている間は、フォーカスをドロワーへ移す。後ろの画面は描画で inert にする（Tab で隠れたボタンへ行かない。
  // 描画で外すので、閉じる同じ更新の中で入力欄などへ移すフォーカスも効く）。閉じたらメニューのボタンへ戻す。
  // 戻す先は document.activeElement ではなくボタンそのもの（iOS はボタンをタップしてもフォーカスしないので、
  // 開く前の入力欄が「開いた要素」に見え、閉じたときにキーボードが出てしまう）。ほかの場所へ移ったフォーカスは奪わない。
  const drawerRootRef = useRef<HTMLDivElement>(null);
  const menuToggleRef = useRef<HTMLButtonElement>(null);
  const pageBackRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const drawer = drawerRootRef.current;
    if (!sidebarOpen || !drawer || getComputedStyle(drawer).display === "none") return;
    drawer.querySelector<HTMLElement>('.motion-sidebar-panel :is(button, a[href], input, textarea, [tabindex]):not([disabled], [tabindex="-1"])')
      ?.focus({ preventScroll: true });
    return () => {
      const focused = document.activeElement;
      if (focused && focused !== document.body && !drawer.contains(focused)) return;
      // スマホ幅でページを開いている間はメニューのボタンが隠れている（.phone-page-hidden）ので、見えている「<」へ戻す。
      // 閉じた時点のボタンを見る（「<」は引き出しからページを選んだあとに現れる）。
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const toggle = menuToggleRef.current;
      // eslint-disable-next-line react-hooks/exhaustive-deps
      const target = toggle?.isConnected && toggle.offsetParent ? toggle : pageBackRef.current;
      target?.focus({ preventScroll: true });
    };
  }, [sidebarOpen]);
  // デスクトップ表示でサイドバー自体を表示するかどうか。
  const [sidebarVisible, setSidebarVisible] = useState(true);

  useEffect(() => {
    function toggleSidebarShortcut(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "b") {
        return;
      }

      // 編集中の Ctrl+B は区画編集器の太字ショートカットに渡す。
      if (event.target instanceof HTMLElement && event.target.closest('[contenteditable="true"], input, textarea')) return;
      // 検索などのモーダルを開いている間は切り替えない（後ろでドロワーが開き、フォーカスがモーダルの外へ移ってしまう）。
      if (document.querySelector('dialog:modal, [role="dialog"][aria-modal="true"]')) return;

      event.preventDefault();
      if (window.matchMedia(DESKTOP_MEDIA_QUERY).matches) {
        setSidebarVisible((current) => !current);
      } else {
        setSidebarOpen((current) => !current);
      }
    }

    window.addEventListener("keydown", toggleSidebarShortcut);
    return () => window.removeEventListener("keydown", toggleSidebarShortcut);
  }, []);

  const closeSidebar = () => {
    if (window.matchMedia(DESKTOP_MEDIA_QUERY).matches) setSidebarVisible(false);
    else setSidebarOpen(false);
  };

  return {
    sidebarOpen,
    setSidebarOpen,
    sidebarVisible,
    setSidebarVisible,
    closeSidebar,
    attachDrawer,
    drawerBind,
    drawerRootRef,
    menuToggleRef,
    pageBackRef,
  };
}
