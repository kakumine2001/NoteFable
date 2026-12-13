import { type RefObject, useLayoutEffect } from "react";

// 文字を打つ場所か（ここへフォーカスが戻ると、指で使う端末では画面キーボードが出る）。
export function isTextEntry(element: Element | null): boolean {
  if (!(element instanceof HTMLElement)) return false;
  if (element.isContentEditable || element.tagName === "TEXTAREA") return true;
  if (element.tagName !== "INPUT") return false;
  const type = (element.getAttribute("type") ?? "text").toLowerCase();
  return !["button", "checkbox", "color", "file", "hidden", "image", "radio", "range", "reset", "submit"].includes(type);
}

// 指で使う端末で、入力欄・本文へはフォーカスを戻さない（戻すと閉じた途端に画面キーボードが出る）。
export function keepsKeyboardDown(opener: Element | null): boolean {
  return isTextEntry(opener) && Boolean(window.matchMedia?.("(pointer: coarse)").matches);
}

// モーダルのダイアログが閉じたあと、フォーカスが行き場を失って document.body に落ちていたら、開いた要素へ戻す。
// useBackToClose が全ダイアログ共通でこれを呼ぶ（showModal() で開いた <dialog> を close() せずに外すと、ブラウザーは戻さないため）。
// すでに別の場所へフォーカスが移っている（close() でブラウザーが戻した・閉じたあとの操作が移した）ときは何もしない。
// 開いた要素がもう画面にないときも何もしない。戻すときは画面を動かさない（close() でブラウザーが戻すときと同じ）。
export function returnFocusToOpener(opener: Element | null) {
  if (!(opener instanceof HTMLElement) || opener === document.body || !opener.isConnected) return;
  const active = document.activeElement;
  if (active && active !== document.body) return;
  if (keepsKeyboardDown(opener)) return;
  opener.focus({ preventScroll: true });
}

// showModal() で開いた <dialog> を、画面から外れる直前に close() する。
// ブラウザーは close() したときだけ、開いた時点でフォーカスしていた要素（開いたボタンなど）へフォーカスを戻す。
// 閉じずに DOM から外すとフォーカスは document.body に落ち、キーボードで操作している人が迷子になる。
// レイアウト副作用の後始末は React が要素を DOM から外す前に走るので、ここで閉じれば戻せる（lazy-ui の仮表示と同じ方法）。
// ただし指で使う端末で、開く前のフォーカスが入力欄・本文だったときは戻さない（閉じた途端にキーボードが出てしまうため。これまでどおり body に落とす）。
export function useDialogFocusReturn(ref: RefObject<HTMLDialogElement | null>) {
  useLayoutEffect(() => {
    const dialog = ref.current;
    // showModal() は描画後（useEffect）に呼ばれ、閉じた <dialog> の中へはフォーカスが入らないので、ここで見えているのが開く前のフォーカス先。
    const opener = document.activeElement;
    return () => {
      if (!dialog?.open || typeof dialog.close !== "function") return;
      if (keepsKeyboardDown(opener)) return;
      dialog.close();
    };
  }, [ref]);
}
