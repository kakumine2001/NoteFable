"use client";

import { useEffect } from "react";
import { isDataSaverConnection, scheduleIdleTask, scheduleStaggeredIdleTasks } from "@/lib/idle-preload";
import { createLazyModule, createLazyUi } from "@/lib/lazy-ui";
import { preloadProposalCard } from "@/lib/proposal-card-preload";

// 先読みと実際の表示で必ず同じ import() 式を使い、バンドラーが 1 つのチャンクにまとめるようにする（preload-editor.ts と同方針）。

// 1) AI 生成系 4 ダイアログ本体（1 チャンク共有）。
const aiCreationDialogs = createLazyModule(() => import("@/components/ai-creation-dialogs"));

export const LazyAiGenerateDialog = createLazyUi(aiCreationDialogs, (mod) => mod.AiGenerateDialog);
export const LazySlidesWizardDialog = createLazyUi(aiCreationDialogs, (mod) => mod.SlidesWizardDialog);
export const LazyPptxImportDialog = createLazyUi(aiCreationDialogs, (mod) => mod.PptxImportDialog);
export const LazyDrawDiagramDialog = createLazyUi(aiCreationDialogs, (mod) => mod.DrawDiagramDialog);

export function preloadAiCreationDialogs() {
  return aiCreationDialogs.preload();
}

// 2) ページのバージョン履歴ダイアログ（独立チャンク：note-markdown / canvas-document を AI 生成系と分離）。
const noteHistoryDialog = createLazyModule(() => import("@/components/note-history-dialog"));

export const LazyNoteHistoryDialog = createLazyUi(noteHistoryDialog, (mod) => mod.NoteHistoryDialog);

export function preloadNoteHistoryDialog() {
  return noteHistoryDialog.preload();
}

// 3) エディター未対応キャンバス種別向けの読み取り専用プレースホルダー（通常は開かないためアイドル先読みしない）。
const canvasPagePlaceholder = createLazyModule(() => import("@/components/canvas-page-placeholder"));

export const LazyCanvasPagePlaceholder = createLazyUi(
  canvasPagePlaceholder,
  (mod) => mod.CanvasPagePlaceholder,
  { kind: "inline" },
);

// 4) 設定画面（settings-dialog.css と、ログアウトに使う next-auth/react ごと）。サイドバー下部の歯車・プロフィールの行から開く。
// 本体は body へ portal するので、仮表示も body に出す（幅によって隠れるサイドバーの中に置かない）。
const settingsDialog = createLazyModule(() => import("@/components/settings-dialog"));

export const LazySettingsDialog = createLazyUi(settingsDialog, (mod) => mod.SettingsDialog, { portal: true });

export function preloadSettingsDialog() {
  return settingsDialog.preload();
}

// 5) ログインの窓（next-auth/react の signIn ごと）。「ログイン」ボタン（サイドバー下部・上限の案内）は常駐のまま。
const signInDialog = createLazyModule(() => import("@/components/sign-in-dialog"));

export const LazySignInDialog = createLazyUi(signInDialog, (mod) => mod.SignInDialog);

export function preloadSignInDialog() {
  return signInDialog.preload();
}

// 「ログイン」ボタンが画面にある間だけ、空き時間の先読みでログインの窓を取る（ログイン済みの人には取らない）。
let signInEntries = 0;

export function useSignInEntryPresence() {
  useEffect(() => {
    signInEntries += 1;
    return () => { signInEntries -= 1; };
  }, []);
}

// 6) 検索の小窓の本体（Ctrl/Cmd+K の受付と search-dialog.css は search-launcher.tsx に常駐）。
const searchDialog = createLazyModule(() => import("@/components/search-dialog"));

export const LazySearchDialog = createLazyUi(searchDialog, (mod) => mod.SearchDialogBody, { portal: true, captureFocus: true });

export function preloadSearchDialog() {
  return searchDialog.preload();
}

// 7) 画像の拡大表示（チャットの生成画像・添付画像を押すと開く）。
const imageViewer = createLazyModule(() => import("@/components/image-viewer"));

export const LazyImageViewer = createLazyUi(imageViewer, (mod) => mod.ImageViewer, { portal: true });

export function preloadImageViewer() {
  return imageViewer.preload();
}

// 開ける画像が画面に出たら、空き時間に先読みする（押した瞬間に開けるように）。起動直後の先読み（ページ一覧・チャット・絵文字など）と
// 競らないよう、最初のダイアログと次のダイアログの間を使う。予約は 1 回だけで、予約したのに読まれないまま時間がたった
// （実行の時点でオフライン・省データだったので見送られた）ときだけ、次に画像が出たときに予約し直す。
const IMAGE_VIEWER_IDLE_DELAY_MS = 4250;
const IMAGE_VIEWER_IDLE_RETRY_MS = 15_000;
let imageViewerIdleScheduledAt: number | null = null;

export function preloadImageViewerWhenIdle() {
  if (imageViewer.peek() !== null || isDataSaverConnection()) return;
  const now = Date.now();
  if (imageViewerIdleScheduledAt !== null && now - imageViewerIdleScheduledAt < IMAGE_VIEWER_IDLE_RETRY_MS) return;
  imageViewerIdleScheduledAt = now;
  scheduleIdleTask(() => { void imageViewer.preload(); }, { delayMs: IMAGE_VIEWER_IDLE_DELAY_MS });
}

// 8) サイドバーのチャット・プロジェクトの行の「…」メニューと、そこから進む小窓（名前の変更・移動・削除・プロジェクトの編集と設定）。
const chatActions = createLazyModule(() => import("@/components/chat-actions"));

export const LazyChatActions = createLazyUi(chatActions, (mod) => mod.ChatActions);

export function preloadChatActions() {
  return chatActions.preload();
}

// 9) ページを操作する小窓（公開共有・ゴミ箱の一覧・移動・確認・取り込み先。page-dialogs.ts で 1 チャンク）。
const pageDialogs = createLazyModule(() => import("@/components/page-dialogs"));

export const LazyNoteShareDialog = createLazyUi(pageDialogs, (mod) => mod.NoteShareDialog);
export const LazyNoteTrashDialog = createLazyUi(pageDialogs, (mod) => mod.NoteTrashDialog);
export const LazyConfirmDialog = createLazyUi(pageDialogs, (mod) => mod.ConfirmDialog);
export const LazyImportTargetDialog = createLazyUi(pageDialogs, (mod) => mod.ImportTargetDialog);
export const LazyMoveNoteDialog = createLazyUi(pageDialogs, (mod) => mod.MoveNoteDialog);

export function preloadPageDialogs() {
  return pageDialogs.preload();
}

// 10) チャットの入力欄から開くページの小窓（ページを添付・この会話からページを作る。composer-page-dialogs.ts で 1 チャンク）。
// ページを添付の本体は body へ portal するので、仮表示も body に出す。
const composerPageDialogs = createLazyModule(() => import("@/components/composer-page-dialogs"));

export const LazyAttachPageDialog = createLazyUi(composerPageDialogs, (mod) => mod.AttachPageDialog, { portal: true });
export const LazyCreatePageDialog = createLazyUi(composerPageDialogs, (mod) => mod.CreatePageDialog);

export function preloadComposerPageDialogs() {
  return composerPageDialogs.preload();
}

// ボタン・メニュー項目への操作意図（ホバー・フォーカス・押下開始）で先読みする共通ハンドラー。
export const AI_CREATION_INTENT_HANDLERS = {
  onPointerEnter: (event: { pointerType?: string }) => {
    if (event.pointerType !== "touch") void preloadAiCreationDialogs();
  },
  onFocus: () => {
    void preloadAiCreationDialogs();
  },
  onPointerDown: () => {
    void preloadAiCreationDialogs();
  },
} as const;

export const NOTE_HISTORY_INTENT_HANDLERS = {
  onPointerEnter: (event: { pointerType?: string }) => {
    if (event.pointerType !== "touch") void preloadNoteHistoryDialog();
  },
  onFocus: () => {
    void preloadNoteHistoryDialog();
  },
  onPointerDown: () => {
    void preloadNoteHistoryDialog();
  },
} as const;

// 上と同じ形（ホバーはタッチ以外・フォーカス・押下開始）の先読みハンドラーを作る。
function intentHandlers(preload: () => Promise<unknown>) {
  return {
    onPointerEnter: (event: { pointerType?: string }) => {
      if (event.pointerType !== "touch") void preload();
    },
    onFocus: () => {
      void preload();
    },
    onPointerDown: () => {
      void preload();
    },
  } as const;
}

export const SETTINGS_INTENT_HANDLERS = intentHandlers(preloadSettingsDialog);
export const SIGN_IN_INTENT_HANDLERS = intentHandlers(preloadSignInDialog);
export const SEARCH_INTENT_HANDLERS = intentHandlers(preloadSearchDialog);
export const IMAGE_VIEWER_INTENT_HANDLERS = intentHandlers(preloadImageViewer);
export const CHAT_ACTIONS_INTENT_HANDLERS = intentHandlers(preloadChatActions);
export const PAGE_DIALOGS_INTENT_HANDLERS = intentHandlers(preloadPageDialogs);

// ワークスペース（/app）だけで、AI 生成系・バージョン履歴より先に読むもの。AI の提案カードの本体は、押す前の操作意図（ポインター・
// フォーカス・キー）が無いまま出る（回答に提案が届く・提案のある会話を開く）。回答の流れは提案のツールを実行する直前まで始まらないことが
// あり（考えの要約を流さないモデル）、そこからでは間に合わないので、空き時間の先頭で読む（proposal-card-preload.ts）。
const WORKSPACE_FIRST_IDLE_PRELOADS: readonly (() => void)[] = [
  () => { void preloadProposalCard(); },
];

// ワークスペース（/app）だけで、AI 生成系・バージョン履歴の後に続けて先読みするもの（使われやすい順）。
// 検索は Ctrl/Cmd+K で開くとボタンへの操作意図が無いので先頭。ログインの窓は「ログイン」ボタンが出ているときだけ。
// 画像の拡大表示は開ける画像が出た時点でも先読みする（preloadImageViewerWhenIdle）。
const WORKSPACE_IDLE_PRELOADS: readonly (() => void)[] = [
  () => { void preloadSearchDialog(); },
  () => { void preloadSettingsDialog(); },
  () => { if (signInEntries > 0) void preloadSignInDialog(); },
  () => { void preloadChatActions(); },
  () => { void preloadPageDialogs(); },
  () => { void preloadComposerPageDialogs(); },
  () => { void preloadImageViewer(); },
];

// 初回描画・操作可能化および既存のアイドル先読み（ページ一覧 400ms / チャット 600ms / 絵文字 800ms / タッチエディター 500ms+）の後に、
// 遅延ダイアログのチャンクを優先順（workspace のときは WORKSPACE_FIRST_IDLE_PRELOADS → AI 生成系 → バージョン履歴 → workspace のときは
// WORKSPACE_IDLE_PRELOADS → extra）に 1 つずつ裏で先読みする。
// 省データ・低速回線（2G / slow-2g）・オフライン時は scheduleStaggeredIdleTasks 側で自動的に見送る。
export function useIdlePreloadLazyDialogs({
  enabled = true,
  delayMs = 3500,
  workspace = false,
  extra,
}: {
  enabled?: boolean;
  delayMs?: number;
  /** /app のワークスペース用：AI の提案カードを先頭に、小窓（検索・設定・ログイン・チャット行の操作・ページの小窓・画像の拡大表示）を続けて先読みする。 */
  workspace?: boolean;
  /** 最後に続けて先読みするもの（/note-embed の提案プレビューなど）。描画ごとに作り直さない（モジュールの定数にする）。 */
  extra?: readonly (() => void)[];
} = {}) {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let cancelSchedule: (() => void) | null = null;
    const start = () => {
      cancelSchedule = scheduleStaggeredIdleTasks(
        [
          ...(workspace ? WORKSPACE_FIRST_IDLE_PRELOADS : []),
          () => { void preloadAiCreationDialogs(); },
          () => { void preloadNoteHistoryDialog(); },
          ...(workspace ? WORKSPACE_IDLE_PRELOADS : []),
          ...(extra ?? []),
        ],
        { delayMs, staggerMs: 1500, timeoutMs: 6000, fallbackDelayMs: 1500 },
      );
    };
    if (typeof document === "undefined" || document.readyState === "complete") {
      start();
      return () => { cancelSchedule?.(); };
    }
    window.addEventListener("load", start, { once: true });
    return () => {
      window.removeEventListener("load", start);
      cancelSchedule?.();
    };
  }, [enabled, delayMs, workspace, extra]);
}
