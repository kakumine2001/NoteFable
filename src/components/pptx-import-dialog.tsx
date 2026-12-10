"use client";

import { useEffect, useSyncExternalStore } from "react";
import { LazyPptxImportDialog } from "@/lib/lazy-dialogs";
import { nativeCanShowPptxImport, postToNative } from "@/lib/native-bridge";
import { closePptxImport, getPptxImport, isPptxImportSaving, subscribePptxImport } from "@/lib/pptx-import-jobs";
import type { ProjectOption } from "@/components/note-group-dialogs";

// PowerPoint（.pptx）取り込みの常駐ホスト（docs/architecture/slides.md）。
// ダイアログ本体は pptx-import-body.tsx として遅延読み込みし、ネイティブ契約（pptxImport open / closed）はここで常時保つ。

const dismissPptxImport = () => {
  if (isPptxImportSaving()) return false;
  closePptxImport();
};

export function PptxImportHost({ embedded = false, projects, groups }: { embedded?: boolean; projects?: readonly ProjectOption[]; groups?: readonly ProjectOption[] }) {
  const view = useSyncExternalStore(subscribePptxImport, getPptxImport, () => null);
  const visible = view !== null;
  useEffect(() => {
    if (!embedded || !visible || !nativeCanShowPptxImport()) return;
    postToNative({ type: "pptxImport", state: "open" });
    return () => {
      postToNative({ type: "pptxImport", state: "closed" });
    };
  }, [embedded, visible]);
  if (!view) return null;
  return (
    <LazyPptxImportDialog
      key={view.key}
      view={view}
      embedded={embedded}
      initialProjects={projects ?? groups}
      onLazyDismiss={dismissPptxImport}
    />
  );
}
