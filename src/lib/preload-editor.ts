import { pageKindFeatures, type PageKind } from "@/lib/page-kinds";

// 読み込みが済んだエディター本体。済んでいれば next/dynamic（React.lazy）を通さずそのまま描画する（loadedPageEditor）。
const loadedModules = new Map<string, unknown>();

function remember<M>(kind: string, load: () => Promise<M>): () => Promise<M> {
  return () => load().then((loaded) => {
    loadedModules.set(kind, loaded);
    return loaded;
  });
}

// エディター本体の読み込み口。next/dynamic（開いたとき）と先読みが同じ import を使う：import を別々に書くと
// バンドラーが別のチャンク一覧を作り、先読みしても開いたときに残りのチャンクを取りに行ってしまう。
export const PAGE_EDITOR_LOADERS = {
  note: remember("note", () => import("@/components/note-editor")),
  whiteboard: remember("whiteboard", () => import("@/components/whiteboard/whiteboard-canvas")),
  slides: remember("slides", () => import("@/components/slides/slides-editor")),
};

export type EditorKind = keyof typeof PAGE_EDITOR_LOADERS;
type EditorModule<K extends EditorKind> = Awaited<ReturnType<(typeof PAGE_EDITOR_LOADERS)[K]>>;

// 先読み済みのエディター本体（まだなら null）。
export function loadedPageEditor<K extends EditorKind>(kind: K): EditorModule<K>["default"] | null {
  const loaded = loadedModules.get(kind) as EditorModule<K> | undefined;
  return loaded ? loaded.default : null;
}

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
