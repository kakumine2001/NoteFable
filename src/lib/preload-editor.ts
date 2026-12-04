import { isDataSaverConnection } from "@/lib/idle-preload";
import { DEFAULT_LOCALE, localeFromTag, type Locale } from "@/lib/i18n/locale";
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

function resolveActiveLocale(): Locale {
  if (typeof document === "undefined") return DEFAULT_LOCALE;
  const rootLang = typeof document.querySelector === "function"
    ? document.querySelector("[data-locale-root]")?.getAttribute("lang")
    : null;
  return localeFromTag(rootLang) ?? localeFromTag(document.documentElement?.lang) ?? DEFAULT_LOCALE;
}

export function isPageEditorPreloaded(kind: PageKind): boolean {
  return preloaded.has(kind);
}

// サイドバーやホームでページ行にポインターを乗せた時点（またはタッチ端末の空き時間）で、その種類のエディター本体（JS チャンク）も先読みする。
// ノートは BlockNote の表示言語辞書も並行して先読みし、非英語 UI の初回オープン時に「Loading editor…」で待たされないようにする。
// 初回にホワイトボード（Excalidraw）やスライドを開く時の「Loading editor…」待ちを短くする。
export function preloadPageEditor(kind: PageKind, locale?: Locale) {
  if (typeof window === "undefined") return;
  if (!pageKindFeatures(kind).editor) return;
  // 省データ回線では辞書を先読みしない（開いたときにエディター自身が読む）。
  if (kind === "note" && !isDataSaverConnection()) {
    const targetLocale = locale ?? resolveActiveLocale();
    // 英語辞書は @blocknote/core に同梱済みのため追加読み込み不要。非英語のみ辞書ローダーを動的 import して初期バンドルに載せない。
    if (targetLocale !== DEFAULT_LOCALE) {
      void import("@/lib/i18n/blocknote-locales")
        .then(({ loadBlockNoteDictionary }) => loadBlockNoteDictionary(targetLocale))
        .catch(() => {});
    }
  }
  if (preloaded.has(kind)) return;
  const loader = (PAGE_EDITOR_LOADERS as Partial<Record<PageKind, () => Promise<unknown>>>)[kind];
  if (!loader) return;
  preloaded.add(kind);
  void loader().catch(() => { preloaded.delete(kind); });
}
