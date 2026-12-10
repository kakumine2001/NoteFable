"use client";

import { useEffect } from "react";
import { scheduleStaggeredIdleTasks } from "@/lib/idle-preload";
import { createLazyModule, createLazyUi } from "@/lib/lazy-ui";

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

// 2) ページのバージョン履歴ダイアログ（独立チャンク：note-markdown / canvas-document / note-trash-history.css を AI 生成系と分離）。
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

// 初回描画・操作可能化および既存のアイドル先読み（ページ一覧 400ms / チャット 600ms / 絵文字 800ms / タッチエディター 500ms+）の後に、
// 遅延ダイアログのチャンクを優先順（AI 生成系 → バージョン履歴）に 1 つずつ裏で先読みする。
// 省データ・低速回線（2G / slow-2g）・オフライン時は scheduleStaggeredIdleTasks 側で自動的に見送る。
export function useIdlePreloadLazyDialogs({
  enabled = true,
  delayMs = 3500,
}: {
  enabled?: boolean;
  delayMs?: number;
} = {}) {
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let cancelSchedule: (() => void) | null = null;
    const start = () => {
      cancelSchedule = scheduleStaggeredIdleTasks(
        [
          () => { void preloadAiCreationDialogs(); },
          () => { void preloadNoteHistoryDialog(); },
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
  }, [enabled, delayMs]);
}
