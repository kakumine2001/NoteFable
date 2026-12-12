import { type RefObject, useLayoutEffect } from "react";

// showModal() で開いた <dialog> を、画面から外れる直前に close() する。
// ブラウザーは close() したときだけ、開いた時点でフォーカスしていた要素（開いたボタンなど）へフォーカスを戻す。
// 閉じずに DOM から外すとフォーカスは document.body に落ち、キーボードで操作している人が迷子になる。
// レイアウト副作用の後始末は React が要素を DOM から外す前に走るので、ここで閉じれば戻せる（lazy-ui の仮表示と同じ方法）。
export function useDialogFocusReturn(ref: RefObject<HTMLDialogElement | null>) {
  useLayoutEffect(() => {
    const dialog = ref.current;
    return () => {
      if (dialog?.open && typeof dialog.close === "function") dialog.close();
    };
  }, [ref]);
}
