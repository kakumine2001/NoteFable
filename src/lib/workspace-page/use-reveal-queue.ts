import { useEffect, useRef, useState, type RefObject } from "react";
import type { WorkspaceView } from "@/components/workspace-nav";
import { pageKindOf } from "@/lib/page-kinds";
import { cancelCanvasReveal, revealChatMessage, revealNoteBlock } from "@/lib/search-reveal";
import { cancelWhiteboardReveal, requestWhiteboardReveal } from "@/lib/whiteboard/reveal";
import type { NotePageSummary } from "@/types/notes";

// 検索結果などから開いたあと、その場所まで動かすための予約。開き終わる前に別の操作をされたら捨てる。
const REVEAL_TTL_MS = 10000;
type RevealTarget =
  | { kind: "chat"; sessionId: string; messageId: string }
  | { kind: "note"; noteId: string; blockId: string };
type RevealRequest = RevealTarget & { expires: number };

export function useRevealQueue({
  workspaceView,
  splitActive,
  activeSessionId,
  notesList,
  notes,
  chatScrollRef,
}: {
  workspaceView: WorkspaceView;
  splitActive: boolean;
  activeSessionId: string | null;
  notesList: boolean;
  notes: {
    loading: boolean;
    active: { page: Pick<NotePageSummary, "kind"> } | undefined;
    activeId: string | null;
  };
  chatScrollRef: RefObject<HTMLDivElement | null>;
}) {
  // 検索結果から開いたブロック・メッセージまで動かす予約と、待っている動かす処理の中止用。
  const revealRef = useRef<RevealRequest | null>(null);
  const revealAbortRef = useRef<AbortController | null>(null);
  const [revealTick, setRevealTick] = useState(0);

  // 動かす予約を取り消す。別の会話・ノートを開いたときに、前の予約が後から効かないようにする。
  function cancelReveal() {
    revealRef.current = null;
    revealAbortRef.current?.abort();
    revealAbortRef.current = null;
    // ホワイトボード・スライドがまだ受け取っていない予約（エディターの読み込み待ち）も消す。
    cancelWhiteboardReveal();
    cancelCanvasReveal();
  }

  function queueReveal(target: RevealTarget) {
    revealRef.current = { ...target, expires: Date.now() + REVEAL_TTL_MS };
    setRevealTick((value) => value + 1);
  }

  // 検索結果から開いた会話・ノートが画面に出そろったら、一致した場所まで動かして目立たせる（予約は 1 回だけ使う）。
  useEffect(() => {
    const request = revealRef.current;
    if (!request) return;
    if (Date.now() > request.expires) {
      revealRef.current = null;
      return;
    }
    if (request.kind === "chat") {
      if (workspaceView !== "chat" || activeSessionId !== request.sessionId) return;
    } else if ((!splitActive && (workspaceView !== "pages" || notesList)) || notes.loading || !notes.active || notes.activeId !== request.noteId) return;
    revealRef.current = null;
    revealAbortRef.current?.abort();
    const controller = new AbortController();
    revealAbortRef.current = controller;
    if (request.kind === "note") {
      // ホワイトボードは一致した要素まで動かす（エディターは動的に読み込むので、用意できた時に受け取る）。
      if (pageKindOf(notes.active?.page) === "whiteboard") requestWhiteboardReveal(request.noteId, request.blockId);
      else void revealNoteBlock(request.blockId, { signal: controller.signal });
      return;
    }
    void revealChatMessage(request.messageId, { signal: controller.signal }).then((found) => {
      // 一致したメッセージが見つからなければ（削除済みなど）、会話をいつもどおり最下部から見せる。
      const scroller = chatScrollRef.current;
      if (!found && !controller.signal.aborted && scroller) scroller.scrollTop = scroller.scrollHeight;
    });
  // chatScrollRef は呼び出し元の useRef で固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealTick, workspaceView, splitActive, activeSessionId, notesList, notes.loading, notes.active, notes.activeId]);

  useEffect(() => () => {
    revealAbortRef.current?.abort();
  }, []);

  return { cancelReveal, queueReveal };
}
