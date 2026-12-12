import { useState, type MouseEvent, type PointerEvent } from "react";

// サイドバーの行のアイコン（チャット・ワークスペースのページ）を押したときの動き（docs/architecture/chat-flow.md「侧栏行首图标」）。
// 指で触れたとき（タッチ）は題名と同じく行を開く：一覧を触っただけで選択画面が開いてしまう誤操作を防ぐ（スマホの Web・タッチパネルのパソコン）。
// マウス・ペン・キーボード・読み上げは今まで通り選択画面を開く（パソコンの Web はアイコンを押して変え、ツールチップも出る）。
// タッチとマウスの両方があるパソコンでは、その 1 回の押し方で分ける。タッチで変えるのは「…」の Change icon から。
export type RowIconPress = "open" | "picker";

type ClickLike = { detail: number; nativeEvent: Event };

// lastPointerType はこの 1 回の pointerdown の種類（なければ null）。
export function rowIconPress(event: ClickLike, lastPointerType: string | null): RowIconPress {
  // キーボード（Enter・Space）と読み上げからの操作は detail が 0：選択画面を開く。
  if (event.detail === 0) return "picker";
  // pointerdown の種類を先に見る：WebKit は指のタップでも後から来る click の pointerType を "mouse" にするので、
  // click の値だけでは指とマウスを分けられない。pointerdown がない click（支援技術など）だけ click の値を見る。
  const native = (event.nativeEvent as { pointerType?: unknown }).pointerType;
  const type = lastPointerType ?? (typeof native === "string" && native ? native : null);
  return type === "touch" ? "open" : "picker";
}

// 1 つのサイドバーで使う記録：pointerdown で押し方を覚え、click で判定して忘れる。
// 指がスクロールなどに変わったとき（pointercancel）も忘れるので、次の操作に前の押し方が残らない。
export function createRowIconPressTracker() {
  let last: string | null = null;
  return {
    pointerDown(pointerType: string) { last = pointerType || null; },
    pointerCancel() { last = null; },
    resolve(event: ClickLike): RowIconPress {
      const press = rowIconPress(event, last);
      last = null;
      return press;
    },
  };
}

// 行のアイコンのボタンに付ける：onPointerDown / onPointerCancel で押し方を覚え、onClick で resolve する。
export function useRowIconPress() {
  const [current] = useState(createRowIconPressTracker);
  return {
    onPointerDown: (event: PointerEvent) => current.pointerDown(event.pointerType),
    onPointerCancel: () => current.pointerCancel(),
    resolve: (event: MouseEvent): RowIconPress => current.resolve(event),
  };
}
