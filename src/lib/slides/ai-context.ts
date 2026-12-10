// スライドの AI（#150）のための接続点。エディターは選んでいる枚・要素を window のイベントで知らせ、
// AI の面板（#158 の共通の面板）はそれを読んで文脈にする。エディターへの操作（検索の一致へ移る・放映・書き出し）も同じくイベントで渡す。
// 選区テキスト組み立て（slidesContextText / slidesSelectionIds）は slides/context-text.ts に分離し、
// 初期バンドルに slides/model・layouts・rich-text を入れない。
export const SLIDES_EVENTS = {
  // detail: SlidesSelectionDetail。選んでいる枚・要素が変わるたびに出す。
  selection: "notefable:slides-selection",
  // detail: 枚の ID。検索の一致（blockId）からその枚を開く（search-reveal.ts）。
  reveal: "notefable:reveal-canvas-item",
  // detail: { action: "present" | "end" | "next" | "previous" | "goto" | "export", format?, index? }。アプリの「…」メニュー・戻るボタンから。
  command: "notefable:slides-command",
} as const;

// 放映・書き出しコマンド（SLIDES_EVENTS.command）を受け取れるスライドエディターがマウント済みかを追跡する（参照カウント）。
// 遅延ロード（Loading editor…）中にページメニューから送って取りこぼすのを防ぐ。
const slidesCommandHosts = new Map<string, number>();
const slidesCommandListeners = new Set<() => void>();

export function registerSlidesCommandHost(pageId: string): () => void {
  slidesCommandHosts.set(pageId, (slidesCommandHosts.get(pageId) ?? 0) + 1);
  slidesCommandListeners.forEach((fn) => fn());
  return () => {
    const next = (slidesCommandHosts.get(pageId) ?? 1) - 1;
    if (next <= 0) slidesCommandHosts.delete(pageId);
    else slidesCommandHosts.set(pageId, next);
    slidesCommandListeners.forEach((fn) => fn());
  };
}

export function isSlidesCommandHostReady(pageId: string | null | undefined): boolean {
  return Boolean(pageId && (slidesCommandHosts.get(pageId) ?? 0) > 0);
}

export function subscribeSlidesCommandHost(listener: () => void): () => void {
  slidesCommandListeners.add(listener);
  return () => { slidesCommandListeners.delete(listener); };
}

export type SlidesSelectionDetail = { pageId: string; slideIds: string[]; elementIds: string[] };
