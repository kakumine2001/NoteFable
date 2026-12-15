import { useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { WorkspaceView } from "@/components/workspace-nav";
import type { TextDirection } from "@/lib/i18n/locale";
import { recentPages } from "@/lib/notes-home-text";
import { clampSplitRatio, DEFAULT_SPLIT_RATIO, loadSplitPreference, saveSplitPreference, SPLIT_VIEW_MEDIA_QUERY } from "@/lib/split-view";
import { useMediaQuery } from "@/lib/use-media-query";
import type { useNotePages } from "@/lib/use-note-pages";

// 分割表示の状態。開いているかでノートの読み込みが決まるので、ワークスペースのページ（useNotePages）より前に呼ぶ。
export function useSplitViewState(workspaceView: WorkspaceView) {
  // デスクトップ幅（68.75rem 以上）でのチャット＋ノート分割表示。初期値は静的描画とずれないよう描画後に localStorage から復元する。
  const isSplitViewport = useMediaQuery(SPLIT_VIEW_MEDIA_QUERY);
  const [splitOpen, setSplitOpen] = useState(false);
  const [splitRatio, setSplitRatio] = useState(DEFAULT_SPLIT_RATIO);
  const [splitHydrated, setSplitHydrated] = useState(false);
  const splitPageIdRef = useRef<string | null>(null);
  const splitShellRef = useRef<HTMLDivElement>(null);
  const splitActive = workspaceView === "chat" && isSplitViewport && splitOpen;
  return {
    isSplitViewport,
    splitOpen,
    setSplitOpen,
    splitRatio,
    setSplitRatio,
    splitHydrated,
    setSplitHydrated,
    splitPageIdRef,
    splitShellRef,
    splitActive,
  };
}

// 分割表示の設定の復元・保存、開いた直後のノート選び、開閉と仕切りのドラッグ。
// ノートを右側で開く・作る操作は、表示位置の予約（useRevealQueue）を後で受け取る呼び出し元に残す。
export function useSplitView({
  dir,
  notes,
  splitActive,
  splitOpen,
  setSplitOpen,
  splitRatio,
  setSplitRatio,
  splitHydrated,
  setSplitHydrated,
  splitPageIdRef,
  splitShellRef,
}: {
  dir: TextDirection;
  notes: ReturnType<typeof useNotePages>;
  splitActive: boolean;
  splitOpen: boolean;
  setSplitOpen: Dispatch<SetStateAction<boolean>>;
  splitRatio: number;
  setSplitRatio: Dispatch<SetStateAction<number>>;
  splitHydrated: boolean;
  setSplitHydrated: Dispatch<SetStateAction<boolean>>;
  splitPageIdRef: RefObject<string | null>;
  splitShellRef: RefObject<HTMLDivElement | null>;
}) {
  useEffect(() => {
    const pref = loadSplitPreference();
    splitPageIdRef.current = pref.pageId;
    queueMicrotask(() => {
      setSplitOpen(pref.open);
      setSplitRatio(pref.ratio);
      setSplitHydrated(true);
    });
  // 初回マウント時だけ実行する（splitPageIdRef と state の setter は useSplitViewState 内で固定）。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!splitHydrated) return;
    const remembered = notes.activeId ?? splitPageIdRef.current;
    if (notes.activeId) splitPageIdRef.current = notes.activeId;
    saveSplitPreference({ open: splitOpen, pageId: remembered, ratio: splitRatio });
  // splitPageIdRef は useSplitViewState 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splitHydrated, splitOpen, splitRatio, notes.activeId]);

  // 分割表示を開いた直後、まだノートが選ばれていなければ前回開いていたノート（無ければ最近編集したノート）を開く。
  // 同じノートを開こうとするのは 1 回だけ。読み込みに失敗しても loading が戻るたびに取り直し続けない（分割表示を開き直すとまた試す）。
  const splitAutoOpenedRef = useRef<string | null>(null);
  // 分割表示で明示的に開いたページが無かった（ゴミ箱に入った・削除された）：別のページを勝手に開いて「見つからない」を消さない。
  // 分割表示を閉じるか、別のページが開くまで続く。
  const splitOpenFailedRef = useRef(false);
  const selectNote = notes.select;
  useEffect(() => {
    if (!splitActive) { splitAutoOpenedRef.current = null; splitOpenFailedRef.current = false; return; }
    if (notes.activeId) { splitOpenFailedRef.current = false; return; }
    if (splitOpenFailedRef.current || notes.loading || !notes.pages.length) return;
    const preferred = splitPageIdRef.current && notes.pages.some((page) => page.id === splitPageIdRef.current)
      ? splitPageIdRef.current
      : recentPages(notes.pages, 1)[0]?.id;
    if (preferred && splitAutoOpenedRef.current !== preferred) {
      splitAutoOpenedRef.current = preferred;
      splitPageIdRef.current = preferred;
      void selectNote(preferred, "none");
    }
  // splitPageIdRef は useSplitViewState 内の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [splitActive, notes.activeId, notes.loading, notes.pages, selectNote]);

  function toggleSplitView() {
    if (splitOpen) {
      void notes.active?.flush();
      setSplitOpen(false);
      return;
    }
    setSplitOpen(true);
    // チャットにいる間に別のタブ・端末で変わっているかもしれない。開いていたページを出すときも裏で最新版を照合する。
    if (notes.activeId && !notes.openingId) void notes.select(notes.activeId, "none");
  }

  // 分割表示の仕切りをドラッグして幅の比率を変える。RTL では左右の方向を反転する。
  function onSplitDividerPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || !splitShellRef.current) return;
    event.preventDefault();
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const shell = splitShellRef.current;
    const onMove = (moveEvent: PointerEvent) => {
      const rect = shell.getBoundingClientRect();
      if (rect.width <= 0) return;
      const fromEnd = dir === "rtl" ? moveEvent.clientX - rect.left : rect.right - moveEvent.clientX;
      setSplitRatio(clampSplitRatio(fromEnd / rect.width));
    };
    const onEnd = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }

  function resetSplitView() {
    splitPageIdRef.current = null;
    splitAutoOpenedRef.current = null;
    splitOpenFailedRef.current = false;
    if (splitHydrated) {
      saveSplitPreference({ open: splitOpen, pageId: null, ratio: splitRatio });
    }
  }

  return { splitOpenFailedRef, toggleSplitView, onSplitDividerPointerDown, resetSplitView };
}
