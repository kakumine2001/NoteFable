// プロジェクトの画面（プロジェクトのページと一覧）。遅延読み込みの 1 チャンク（lazy-dialogs.ts の projectViews）。
// 知識を足す小窓（project-knowledge-dialog.tsx）と作成・編集の小窓（project-editor-dialog.tsx）もここから読み込まれる。
// 載せる側と届くまでの仮表示は lazy-project-views.tsx。
export { ProjectHub } from "@/components/project-hub";
export { ProjectsOverview } from "@/components/projects-overview";
