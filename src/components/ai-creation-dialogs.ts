// AI 生成系 4 ダイアログ本体（ワークスペース生成・スライド作成・PowerPoint 取り込み・画成図）を 1 チャンクへまとめる入口。
// 同じメニュー群（新規作成・ページメニュー・AI パネル・ホーム・アプリ）から開かれ、共通の UI 部品とテーマ定義を共有するため、
// 細かいチャンクに細分化せず 1 回の先読み／取得で 4 つすべてを即座に開けるようにする。
export { AiGenerateDialog } from "@/components/ai-generate-dialog";
export { SlidesWizardDialog } from "@/components/slides-wizard-dialog";
export { PptxImportDialog } from "@/components/pptx-import-body";
export { DrawDiagramDialog } from "@/components/draw-diagram-body";
