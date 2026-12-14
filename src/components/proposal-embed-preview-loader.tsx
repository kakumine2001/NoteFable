"use client";

import { useT } from "@/components/i18n-provider";
import { NETWORK_FAILURE_MESSAGE } from "@/lib/i18n/translate";
import { useOffline, createLazyModule, createLazyUi, LazyFrameFallback, type LazyUiFallbackMode } from "@/lib/lazy-ui";

// /note-embed のキャンバス提案プレビュー（proposal-embed-preview.tsx）の読み込み口。プレビューは ?proposal=<id> の画面（アプリの
// 別の WebView）と、常駐 WebView のまま出す notefableEmbed.proposalPreview でだけ使うので、ノートを開くときの最初の読み込みには載せない。
// 中身（改前・改後）は部品と同時に取り始める（proposal-content-prefetch.ts）。常駐 WebView は空き時間に先読みしておく（note-embed.tsx）。

// 部品のダウンロードを打ち切った（chunk-retry.ts のやり直しの後）。同じページの中では取り直せないので、常駐 WebView の
// proposalPreview は断り、アプリに別の WebView で開いてもらう。
let unavailable = false;

const proposalEmbedPreview = createLazyModule(() => import("@/components/proposal-embed-preview").catch((error: unknown) => {
  unavailable = true;
  throw error;
}));

export function preloadProposalEmbedPreview() {
  return proposalEmbedPreview.preload();
}

export function proposalEmbedPreviewUnavailable() {
  return unavailable;
}

// 部品が届くまでの画面（150ms たっても届かないときだけ出す）：プレビューと同じ枠と見出しに「読み込み中」。
// 失敗したとき、?proposal= の画面は「ページを再読み込み」を出す（その WebView だけを読み直す）。常駐 WebView の中では読み直さない
// （編集中のページやアプリとの状態を崩さない）。閉じて開き直せば、アプリは別の WebView で開く（proposalEmbedPreviewUnavailable）。
function PreviewFallback({ mode, inPlace }: { mode: LazyUiFallbackMode; inPlace: boolean }) {
  const t = useT();
  const offline = useOffline();
  return (
    <main className="proposal-embed-shell" aria-busy={mode === "loading" && !offline ? true : undefined}>
      <header className="proposal-embed-header">
        <h1 className="proposal-embed-title">{t("Visual preview")}</h1>
      </header>
      {mode === "loading" ? <p className="proposal-preview-status" role="status">{t(offline ? NETWORK_FAILURE_MESSAGE : "Loading preview…")}</p>
        : inPlace ? <p className="proposal-preview-stale" role="alert">{t("Could not load preview.")}</p>
        : <LazyFrameFallback mode="error" autoFocus={false} />}
    </main>
  );
}

export const LazyProposalEmbedPreview = createLazyUi(proposalEmbedPreview, (mod) => mod.ProposalEmbedPreview, {
  kind: "frame",
  renderFallback: (mode) => <PreviewFallback mode={mode} inPlace={false} />,
});

export const LazyInPlaceProposalPreview = createLazyUi(proposalEmbedPreview, (mod) => mod.ProposalEmbedPreview, {
  kind: "frame",
  renderFallback: (mode) => <PreviewFallback mode={mode} inPlace />,
});
