// ページの AI パネルで会話が増えた・進んだことを、Chats の一覧（/app のサイドバー）やバックリンクへ知らせるイベント。
// パネルの本体（page-assistant-panel.tsx）は開くときに読み込むので、聞く側はこの小さなファイルから名前だけを読む。
export const NOTE_CHAT_SAVED_EVENT = "notefable:note-chat-saved";
// Chats（/app）で会話を消したことを、ページの AI パネルの控え（page-assistant-cache.ts）へ知らせるイベント。detail は { id }。
export const NOTE_CHAT_DELETED_EVENT = "notefable:note-chat-deleted";
