// ページを操作する小窓（公開共有・ゴミ箱の一覧・移動・ゴミ箱へ移す／プロジェクト削除の確認・Markdown の取り込み先）を 1 チャンクへまとめる入口。
// どれもワークスペースのページメニュー（上部バーの「…」）・サイドバーの行メニューとゴミ箱・ホームの移動ボタン・取り込みから開くので、
// 1 回の先読みで全部を即座に開けるようにする（note-trash-history.css もここで読む。版の履歴の窓と共用）。
export { NoteShareDialog } from "@/components/note-share-dialog";
export { NoteTrashDialog } from "@/components/note-trash-dialog";
export { ConfirmDialog, ImportTargetDialog, MoveNoteDialog } from "@/components/note-group-dialogs";
