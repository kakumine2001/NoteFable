"use client";

import { RotateCw } from "lucide-react";
import { usePathname } from "next/navigation";
import { useEffect } from "react";
import { useT } from "@/components/i18n-provider";
import { CHUNK_LOAD_FAILED_MESSAGE, isChunkLoadError, reloadPage } from "@/lib/chunk-load-error";
import { keepDraftsForReload } from "@/lib/pending-draft";

// 画面の描画中に例外が起きたときの代わりの画面（app/[locale]/error.tsx と app/global-error.tsx が使う）。
// 境界がないと React は画面全体を外して真っ白な「Application error」になるため、ここで受け止めて再試行できるようにする。
// ブラウザの翻訳機能や拡張が DOM を書き換えて React の更新が失敗する場合もここに来る。
export function AppErrorScreen({ error, retry }: { error: Error & { digest?: string }; retry: () => void }) {
  const t = useT();
  // Android アプリの中のノート編集（/note-embed）には翻訳も拡張もないので、その案内は出さない。
  const embedded = usePathname()?.includes("note-embed") ?? false;
  // 画面のコード（チャンク）をダウンロードできずに止まったときは、同じページでやり直しても読めない（chunk-load-error.ts）。
  // 「もう一度試す」と翻訳・拡張の案内は出さず、接続を確かめて再読み込みするよう勧める。
  const chunkFailed = isChunkLoadError(error);
  useEffect(() => { console.error(error); }, [error]);
  useEffect(() => {
    if (chunkFailed) keepDraftsForReload();
  }, [chunkFailed]);
  if (chunkFailed) {
    return (
      <main className="app-error-screen" translate="no">
        <div className="app-error-card" role="alert">
          <h1>{t("Something went wrong")}</h1>
          <p>{t(CHUNK_LOAD_FAILED_MESSAGE)}</p>
          <div className="app-error-actions">
            <button type="button" className="notion-button notion-button-primary" onClick={reloadPage}>{t("Reload page")}</button>
          </div>
        </div>
      </main>
    );
  }
  return (
    <main className="app-error-screen" translate="no">
      <div className="app-error-card" role="alert">
        <h1>{t("Something went wrong")}</h1>
        <p>{t("This screen ran into a problem and stopped. Try again, or reload the page.")}</p>
        {!embedded && <p>{t("If it keeps happening, try turning off page translation or browser extensions for this site.")}</p>}
        <div className="app-error-actions">
          <button type="button" className="notion-button" onClick={() => window.location.reload()}>{t("Reload page")}</button>
          <button type="button" className="notion-button notion-button-primary" onClick={retry}>
            <RotateCw size={14} aria-hidden="true" />{t("Try again")}
          </button>
        </div>
      </div>
    </main>
  );
}
