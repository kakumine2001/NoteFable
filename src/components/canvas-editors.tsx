"use client";

import dynamic from "next/dynamic";
import { useState, type ComponentProps, type ComponentType, type ReactNode } from "react";
import type { MentionPage } from "@/components/note-mention";
import { useT } from "@/components/i18n-provider";
import type { CanvasData } from "@/lib/canvas-document";
import type { CanvasKind } from "@/lib/page-kinds";
import type { PageSelection } from "@/lib/page-ai/types";
import type { NoteSaveStatus } from "@/types/notes";
import { PAGE_EDITOR_LOADERS, loadedPageEditor, type EditorKind } from "@/lib/preload-editor";

// ホワイトボード・スライドのエディターが受け取るもの（docs/architecture/notes-flow.md の「页面类型」）。
// 保存は NotesWorkspace が持つ保存キュー（ノートと同じ NoteSaveQueue）がする。エディターは変わった本体を onChange で渡すだけ。
// 履歴の復元・チャットからの更新・「最新版を読み込む」のときは、NotesWorkspace が key を替えて作り直す（data が新しい本体になる）。
export type CanvasEditorProps = {
  pageId: string;
  kind: CanvasKind;
  title: string;
  icon: string | null;
  // 開いた時点の本体（保存キューが持つ最新の内容）。
  data: CanvasData;
  // 保存済みの版（保存のたびに進む）。0 は作ってから一度も保存していないページ。
  version: number;
  // 保存キューの世代（最新の版を読む・版の復元で中身を置き換えると進む）。開き直した同じページのエディターどうしで、
  // 置き換える前のエディターの変更を、置き換えた後のエディターへ渡さないために使う。
  generation?: number;
  // ロック中・作成や削除の途中は false（見る・放映する・書き出すだけ）。
  editable: boolean;
  // Android / iOS アプリの WebView（/note-embed）。上部バーとメニューはアプリが描く。
  embedded: boolean;
  // デスクトップの分割表示（チャットと並べた狭い枠）。
  split: boolean;
  saveStatus: NoteSaveStatus;
  onChange: (data: CanvasData | ((latest: CanvasData) => CanvasData | null)) => void;
  onTitleChange: (title: string) => void;
  // 選んだ要素・スライドについて AI に聞く（エディターの「Ask NoteFable / Ask AI」）。AI パネルが開き、text は引用、ids は要素・スライドの ID として送られる。
  onAskAi?: (selection: PageSelection) => void;
  // キャンバス上の選択が変わったことをリアルタイムに伝える（AI パネルが開いている時や、右下の AI キャラクターを押した時にも現在の選択を自動で添付する）。
  onSelectionChange?: (selection: PageSelection | null) => void;
  // AI ボタンの置き場所。エディターは自分の操作を避けた場所（スライドは単ページ編集の面の右下）にこれを置く。
  // 中身は見えない目印で、ボタンを動かしていない間はそこにボタンが重なる（page-assistant.tsx の anchor）。
  // 目印を包む枠は押せなくなる（note-assistant.css）。分割表示では渡さない。
  aiSlot?: ReactNode;
  // 増えるたびに AI 画像生成ダイアログを開く（ページの AI パネルの「＋」メニューから呼ぶ）。
  generateImageSignal?: number;
  // ダイアログを閉じたときに親の要求を消費して、ページを切り替えて戻った際の再表示を防ぐ。
  onConsumeGenerateImage?: () => void;
  // アイコンを変える（ノートと同じく自動保存に乗る）。
  onIconChange?: (icon: string | null) => void;
  // 中のリンク・埋め込みがアプリ内のページを指すとき、その場で開く（/app は画面を切り替え、/note-embed はアプリに openPage を送る）。開けたら true。
  onOpenPage?: (id: string, reveal?: string) => boolean;
  // リンク先を選ぶためのページの一覧。/note-embed では渡さない（エディターが必要な時に GET /api/pages で読む）。
  pages?: MentionPage[];
};

// 種類ごとのエディター。PAGE_KIND_FEATURES[kind].editor が true で、ここに登録があるときだけ使う（無ければ読み取り専用の仮の画面）。
// エディターは大きいので、それぞれ next/dynamic で開いたときに読み込む。
function EditorLoading() {
  const t = useT();
  return <p className="notes-loading canvas-editor-loading">{t("Loading editor…")}</p>;
}

// 先読みが済んでいるエディターは next/dynamic（React.lazy）を通さず直接描画する。lazy は読み込み済みでも一度
// 「Loading editor…」を出し、React は一度出した fallback を約 300ms は保つので、開くたびにその分だけ待たされる。
// どちらを使うかはマウント時に一度だけ決める（途中で入れ替えるとエディターが作り直される）。
type PageEditorProps<K extends EditorKind> = ComponentProps<NonNullable<ReturnType<typeof loadedPageEditor<K>>>>;

export function pageEditor<K extends EditorKind>(kind: K, Loading?: ComponentType): ComponentType<PageEditorProps<K>>;
export function pageEditor(kind: EditorKind, Loading: ComponentType = EditorLoading): ComponentType<Record<string, unknown>> {
  type Editor = ComponentType<Record<string, unknown>>;
  const Lazy = dynamic(PAGE_EDITOR_LOADERS[kind] as unknown as () => Promise<{ default: Editor }>, {
    ssr: false, loading: () => <Loading />,
  });
  return function PageEditor(props) {
    const [Loaded] = useState<Editor | null>(() => loadedPageEditor(kind) as Editor | null);
    return Loaded ? <Loaded {...props} /> : <Lazy {...props} />;
  };
}

export const CANVAS_EDITORS: Partial<Record<CanvasKind, ComponentType<CanvasEditorProps>>> = {
  // ホワイトボード（#152、Excalidraw をもとにしたもの。約 1 MB なので開いた時だけ読む。SSR しない）。
  whiteboard: pageEditor("whiteboard"),
  slides: pageEditor("slides"),
};
