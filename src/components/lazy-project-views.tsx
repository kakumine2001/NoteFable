"use client";

import { LoaderCircle, WifiOff } from "lucide-react";
import { useT } from "@/components/i18n-provider";
import { ProjectBadge } from "@/components/project-badge";
import { projectViews } from "@/lib/lazy-dialogs";
import { NETWORK_FAILURE_MESSAGE } from "@/lib/i18n/translate";
import { createLazyUi, LazyFrameFallback, useOffline, type LazyUiFallbackMode } from "@/lib/lazy-ui";
import type { ChatProjectSummary } from "@/types/chat";
import "@/components/project-hub.css";

// プロジェクトの画面（ProjectHub・ProjectsOverview）を遅延読み込みで載せる（本体は project-views.ts のチャンク）。
// 読み込み済みなら開いたその場で本体を出す（今までと同じ）。まだなら 150ms は何も出さず、過ぎたらその画面の見出しと読み込み中
// （プロジェクトのページが詳細を読んでいる間と同じ丸い印）を出す。失敗したら見出しの下に「ページを再読み込み」の案内を出す
// （画面なので「閉じる」は置かない。サイドバー・上部バー・入力欄はそのまま使える）。
// オフラインの間はチャンクのやり直しが接続を待つ（chunk-retry.ts）ので、丸い印の代わりに接続の案内を出し、つながれば印に戻って本体が開く。
// 画面の切り替え・履歴・URL は page.tsx のまま（ここでは扱わない）。

function ProjectViewStatus({ mode }: { mode: LazyUiFallbackMode }) {
  const t = useT();
  // 失敗の案内で勝手にフォーカスを動かさない（開いたサイドバーの行に残す）。「ページを再読み込み」は Enter 一つで起こさない。
  const offline = useOffline();
  if (mode === "error") return <LazyFrameFallback mode="error" autoFocus={false} />;
  if (offline) {
    return (
      <div className="project-hub-empty flex items-center justify-center gap-2" role="status">
        <WifiOff size={16} className="shrink-0" aria-hidden="true" />
        <span>{t(NETWORK_FAILURE_MESSAGE)}</span>
      </div>
    );
  }
  return (
    <div className="project-hub-empty" role="status">
      <LoaderCircle size={16} className="inline animate-spin" aria-hidden="true" />
      <span className="sr-only">{t("Loading…")}</span>
    </div>
  );
}

// プロジェクトのページが届くまでの仮表示：本体と同じ見出し（印・名前・説明）を同じ位置に出す。操作のボタンは届いてから出す。
function ProjectHubFallback({ mode, project }: { mode: LazyUiFallbackMode; project: ChatProjectSummary }) {
  const t = useT();
  const offline = useOffline();
  return (
    <div className="project-hub" aria-busy={mode === "loading" && !offline ? true : undefined}>
      <div className="project-hub-hero">
        <div className="flex min-w-0 flex-1 items-center gap-3.5">
          <ProjectBadge icon={project.icon} color={project.color} size="lg" />
          <div className="min-w-0 flex-1">
            <h1 className="project-hub-title truncate">{project.name}</h1>
            {project.description ? (
              <p className="project-hub-desc">{project.description}</p>
            ) : (
              // 本体の「説明を追加」の行の高さだけ取っておく（押せないものは見せない）。
              <span className="project-hub-add-desc invisible inline-block" aria-hidden="true">{t("Add a description…")}</span>
            )}
          </div>
        </div>
      </div>
      <ProjectViewStatus mode={mode} />
    </div>
  );
}

// プロジェクトの一覧が届くまでの仮表示：本体と同じ見出しと説明。
function ProjectsOverviewFallback({ mode }: { mode: LazyUiFallbackMode }) {
  const t = useT();
  const offline = useOffline();
  return (
    <div className="projects-overview" aria-busy={mode === "loading" && !offline ? true : undefined}>
      <div className="projects-overview-header">
        <div>
          <h1 className="projects-overview-title">{t("Projects")}</h1>
          <p className="mt-1 text-sm text-[var(--notion-muted)]">
            {t("Group chats, standing instructions, files, and Workspace pages into dedicated hubs.")}
          </p>
        </div>
      </div>
      <ProjectViewStatus mode={mode} />
    </div>
  );
}

export const LazyProjectHub = createLazyUi(projectViews, (mod) => mod.ProjectHub, {
  kind: "frame",
  renderFallback: (mode, props) => <ProjectHubFallback mode={mode} project={props.project} />,
});

export const LazyProjectsOverview = createLazyUi(projectViews, (mod) => mod.ProjectsOverview, {
  kind: "frame",
  renderFallback: (mode) => <ProjectsOverviewFallback mode={mode} />,
});
