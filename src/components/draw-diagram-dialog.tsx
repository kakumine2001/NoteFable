"use client";

import { useCallback, useSyncExternalStore } from "react";
import { LazyDrawDiagramDialog } from "@/lib/lazy-dialogs";
import {
  closeDiagramDialog, dismissDiagramJob, getDiagramDialog, getDiagramJob, subscribeDiagramJobs, type DiagramJob,
} from "@/lib/draw-diagram-jobs";

// 「画成図」の常駐ホストと状態フック（要求と状態は src/lib/draw-diagram-jobs.ts）。
// ダイアログ本体は draw-diagram-body.tsx として遅延読み込みする。

// 元（回答・ノート）の要求の状態。メニューの項目が「作成中」を出すのに使う。
export function useDiagramJob(key: string | null): DiagramJob | null {
  return useSyncExternalStore(subscribeDiagramJobs, () => (key ? getDiagramJob(key) : null), () => null);
}

// 画面に 1 つだけ置く。どの入口から開いても、ここに窓を出す。
// embedded: アプリの WebView（/note-embed）。「Open whiteboard」はアプリにページを開いてもらい、WebView の中では移動しない。
export function DrawDiagramHost({ embedded = false }: { embedded?: boolean }) {
  const dialog = useSyncExternalStore(subscribeDiagramJobs, getDiagramDialog, () => null);
  const dialogKey = dialog?.key ?? null;
  const dismiss = useCallback(() => {
    if (dialogKey) dismissDiagramJob(dialogKey);
    closeDiagramDialog();
  }, [dialogKey]);
  if (!dialog) return null;
  return (
    <LazyDrawDiagramDialog
      key={dialog.key}
      jobKey={dialog.key}
      notice={dialog.notice}
      embedded={embedded}
      onLazyDismiss={dismiss}
    />
  );
}
