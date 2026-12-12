import { useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import { NOTE_CHAT_SAVED_EVENT } from "@/lib/page-assistant-events";
import type { WorkspaceView } from "@/components/workspace-nav";
import { parseChatStreamDone, type ChatStreamDone } from "@/lib/chat-turn-done";
import { msg } from "@/lib/i18n/translate";
import { PAGES_TRASHED_EVENT } from "@/lib/proposal-sync";
import { afterSheetHistory } from "@/lib/use-back-to-close";
import type { ErrorText } from "@/lib/workspace-page/helpers";

// 会話・メッセージへのリンク（?chat= / &message=）の ID の形。DB の ID は英数字だけ。
const LINK_ID = /^[\w-]{1,64}$/;

type ProjectSurface = { kind: "hub"; projectId: string } | { kind: "overview" } | null;

export function useWorkspaceEvents({
  openNoteFromLink,
  openChatFromLink,
  refreshChatProjects,
  refreshAfterNoteChat,
  syncNotesList,
  setWorkspaceView,
  setNotesList,
  updateProjectSurface,
  setSendError,
}: {
  openNoteFromLink: (id: string, blockId?: string) => void;
  openChatFromLink: (id: string, messageId?: string) => Promise<void>;
  refreshChatProjects: () => void;
  refreshAfterNoteChat: (sessionId?: string, done?: ChatStreamDone) => Promise<void>;
  syncNotesList: () => void;
  setWorkspaceView: Dispatch<SetStateAction<WorkspaceView>>;
  setNotesList: Dispatch<SetStateAction<boolean>>;
  updateProjectSurface: (next: ProjectSurface) => void;
  setSendError: Dispatch<SetStateAction<ErrorText>>;
}) {
  const linkOpenersRef = useRef({ note: openNoteFromLink, chat: openChatFromLink, projects: refreshChatProjects, sessions: (id?: string, done?: ChatStreamDone) => void refreshAfterNoteChat(id, done), notesList: syncNotesList });
  useEffect(() => {
    linkOpenersRef.current = { note: openNoteFromLink, chat: openChatFromLink, projects: refreshChatProjects, sessions: (id?: string, done?: ChatStreamDone) => void refreshAfterNoteChat(id, done), notesList: syncNotesList };
  });
  useEffect(() => {
    function detailOf(event: Event) {
      const detail = (event as CustomEvent<Record<string, unknown> | null>).detail;
      return typeof detail?.id === "string" && detail.id ? detail : null;
    }
    function onOpenNote(event: Event) {
      const detail = detailOf(event);
      if (detail) linkOpenersRef.current.note(detail.id as string, typeof detail.blockId === "string" ? detail.blockId : undefined);
    }
    function onOpenChat(event: Event) {
      const detail = detailOf(event);
      if (detail) void linkOpenersRef.current.chat(detail.id as string, typeof detail.messageId === "string" ? detail.messageId : undefined);
    }
    // ゴミ箱から戻したノートが参照ノートに入っていたプロジェクトの件数を合わせる。
    function onPageCreated() {
      linkOpenersRef.current.projects();
    }
    // AI の提案で作ったページを「元に戻す」でゴミ箱へ移した：参照ノートの件数を合わせ、開いていたページが消えたら一覧に戻す。
    // 一覧と URL は use-note-pages.ts が先に直す（URL はシートの目印を退けてから書き換えることがある）ので、書き終わってから一覧の表示を決め直す。
    function onPagesTrashed() {
      linkOpenersRef.current.projects();
      queueMicrotask(() => afterSheetHistory(() => linkOpenersRef.current.notesList()));
    }
    function onNoteChatSaved(event: Event) {
      const detail = detailOf(event);
      const id = detail?.id;
      const done = detail?.done ? parseChatStreamDone(detail.done) ?? undefined : undefined;
      linkOpenersRef.current.sessions(typeof id === "string" ? id : undefined, done);
    }
    window.addEventListener("notefable:open-note", onOpenNote);
    window.addEventListener("notefable:open-chat", onOpenChat);
    window.addEventListener("notefable:page-created", onPageCreated);
    window.addEventListener(PAGES_TRASHED_EVENT, onPagesTrashed);
    // ノートの AI パネルで会話が増えた・進んだら、Chats の一覧にもすぐ出す。
    window.addEventListener(NOTE_CHAT_SAVED_EVENT, onNoteChatSaved);
    return () => {
      window.removeEventListener(NOTE_CHAT_SAVED_EVENT, onNoteChatSaved);
      window.removeEventListener("notefable:open-note", onOpenNote);
      window.removeEventListener("notefable:open-chat", onOpenChat);
      window.removeEventListener("notefable:page-created", onPageCreated);
      window.removeEventListener(PAGES_TRASHED_EVENT, onPagesTrashed);
    };
  }, []);

  // 保存したノートやダウンロードしたファイルに書いた会話へのリンク（/?chat=<会話>&message=<メッセージ>）で開いたとき、その会話を開く。
  // 先にこの指定を URL から外す（再読み込みや戻る操作でもう一度開かない）。他の指定は残すが、Notes を開く指定が一緒にあれば会話を優先して外す。
  // 開発時の StrictMode が付ける「一度外して付け直す」動作で、開きかけの読み込みが中断されないよう、microtask に回して取り消せるようにする。
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      const url = new URL(window.location.href);
      const chatId = url.searchParams.get("chat");
      if (!chatId) return;
      const rawMessageId = url.searchParams.get("message") ?? "";
      url.searchParams.delete("chat");
      url.searchParams.delete("message");
      if (url.searchParams.get("view") === "pages") {
        url.searchParams.delete("view");
        url.searchParams.delete("page");
      }
      window.history.replaceState(window.history.state, "", url);
      setWorkspaceView("chat");
      setNotesList(false);
      updateProjectSurface(null);
      // ID は URL から来る値なので、API のパスに入れる前に形を確かめる。形が違えば、存在しない会話と同じ扱いにする。
      if (!LINK_ID.test(chatId)) {
        setSendError(msg("Failed to load conversation."));
        return;
      }
      void linkOpenersRef.current.chat(chatId, LINK_ID.test(rawMessageId) ? rawMessageId : undefined);
    });
    return () => {
      cancelled = true;
    };
  // 初回マウント時だけ実行する（各 setter と updateProjectSurface は ref / state setter のみ参照する）。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}
