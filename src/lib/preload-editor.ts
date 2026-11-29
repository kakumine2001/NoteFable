import { pageKindFeatures, type PageKind } from "@/lib/page-kinds";

// エディター本体の読み込み口。next/dynamic（開いたとき）と先読みが同じ import を使う：import を別々に書くと
// バンドラーが別のチャンク一覧を作り、先読みしても開いたときに残りのチャンクを取りに行ってしまう。
export const PAGE_EDITOR_LOADERS = {
  note: () => import("@/components/note-editor"),
  whiteboard: () => import("@/components/whiteboard/whiteboard-canvas"),
  slides: () => import("@/components/slides/slides-editor"),
} satisfies Partial<Record<PageKind, () => Promise<unknown>>>;

const preloaded = new Set<PageKind>();

// サイドバーやホームでページ行にポインターを乗せた時点で、その種類のエディター本体（JS チャンク）も先読みする。
// 初回にホワイトボード（Excalidraw）やスライドを開く時の「Loading editor…」待ちを短くする。
export function preloadPageEditor(kind: PageKind) {
  if (typeof window === "undefined" || preloaded.has(kind)) return;
  if (!pageKindFeatures(kind).editor) return;
  const loader = (PAGE_EDITOR_LOADERS as Partial<Record<PageKind, () => Promise<unknown>>>)[kind];
  if (!loader) return;
  preloaded.add(kind);
  void loader().catch(() => { preloaded.delete(kind); });
}
