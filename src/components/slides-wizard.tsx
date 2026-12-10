"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";
import { LazySlidesWizardDialog } from "@/lib/lazy-dialogs";
import { nativeCanShowSlidesWizard, postToNative } from "@/lib/native-bridge";
import {
  closeSlidesWizard, getSlidesJobState, getSlidesWizard, isSlidesWizardBusy, subscribeSlidesWizard,
  workingSlidesNoteIds, type SlidesFlush, type SlidesJob,
} from "@/lib/slides-wizard-jobs";

// 「AI でスライドを作る」の常駐ホストと状態フック（docs/architecture/slides.md の「AI 生成幻灯片」）。
// ダイアログ本体は slides-wizard-dialog.tsx として遅延読み込みし、ネイティブ契約（slidesWizard / slidesJobs）はここで常時保つ。

// 入口（ノート・チャット・新規作成の場所）の要求の状態。メニューの項目が「作成中」を出すのに使う。
export function useSlidesJobState(key: string | null): SlidesJob["state"] {
  return useSyncExternalStore(subscribeSlidesWizard, () => (key ? getSlidesJobState(key) : "idle"), () => "idle");
}

const dismissSlidesWizard = () => {
  closeSlidesWizard();
};

// 画面に 1 つだけ置く。どの入口から開いても、ここに窓を出す。
// embedded: アプリの WebView（/note-embed）。窓が出た・消えたことをアプリに知らせ、「Open slides」はアプリにページを開いてもらう。
// flush: 材料のノートのうち開いているものの入力中の内容を、要求の前に保存する。
export function SlidesWizardHost({ embedded = false, flush }: { embedded?: boolean; flush?: SlidesFlush }) {
  const view = useSyncExternalStore(subscribeSlidesWizard, getSlidesWizard, () => null);
  const busy = useSyncExternalStore(subscribeSlidesWizard, isSlidesWizardBusy, () => false);
  const visible = view !== null;
  const reportedClosedBusy = useRef(false);
  useEffect(() => {
    if (!embedded || !visible || !nativeCanShowSlidesWizard()) return;
    reportedClosedBusy.current = false;
    postToNative({ type: "slidesWizard", state: "open" });
    return () => {
      const stillBusy = isSlidesWizardBusy();
      reportedClosedBusy.current = stillBusy;
      postToNative({ type: "slidesWizard", state: "closed", busy: stillBusy });
    };
  }, [embedded, visible]);
  // 作成中に閉じたあと、裏で動いていた要求が全部終わった（成功・失敗・アウトライン完了とも）らアプリに知らせる。
  useEffect(() => {
    if (!embedded || visible || busy || !reportedClosedBusy.current || !nativeCanShowSlidesWizard()) return;
    reportedClosedBusy.current = false;
    postToNative({ type: "slidesWizard", state: "closed", busy: false });
  }, [embedded, visible, busy]);
  // アプリのノートの「…」メニューが「Generating slides…」を出せるように、作っている最中のノートを知らせる（読み込み直しでは空を送る）。
  useEffect(() => {
    if (!embedded || !nativeCanShowSlidesWizard()) return;
    let reported = "";
    const report = () => {
      const pageIds = workingSlidesNoteIds();
      const next = JSON.stringify(pageIds);
      if (next === reported) return;
      reported = next;
      postToNative({ type: "slidesJobs", pageIds });
    };
    report();
    return subscribeSlidesWizard(report);
  }, [embedded]);
  if (!view) return null;
  return <LazySlidesWizardDialog key={view.key} view={view} embedded={embedded} flush={flush} onLazyDismiss={dismissSlidesWizard} />;
}
