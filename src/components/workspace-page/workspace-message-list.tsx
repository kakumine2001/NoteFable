"use client";

import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { ANSWER_RESIZED_EVENT, useAssistantMarkdownStatus } from "@/components/assistant-markdown";
import { ChatMessage } from "@/components/chat-message";
import { loadAssistantMarkdown } from "@/lib/assistant-markdown-loader";
import { ChatStreamContext, type ChatStreamContextValue } from "@/components/chat-stream-context";
import { TurnBusyContext, createTurnBusyStore, type TurnActions } from "@/components/turn-actions";
import type { CharacterState } from "@/lib/characters";
import { pendingChatHistoryTarget, settleChatHistoryTarget, subscribeChatHistoryRequest } from "@/lib/chat-history-request";
import {
  alignToTurnStart,
  firstMountedIndex,
  messageRenderKey,
  nextChunkWeight,
  nextMountedIndex,
} from "@/lib/workspace-page/progressive-history";
import type { Message } from "@/types/chat";

// 長い会話を開いたとき（切り替え・再読み込み）は、画面を埋める新しい発言だけをすぐ組み立て、古い発言は描画の合間に少しずつ上へ足す。
// 全部をいっぺんに組み立てると、数十往復の会話で 1 回の作業が数百 ms になり、押してから画面が変わるまで止まって見えるため。
// 足し終わると全部の発言が DOM にある（聊天の中の検索・ブラウザーのページ内検索・読み上げ・印刷はそのまま使える）。
// 足している途中で古い発言が要るとき（聊天の中の検索、検索結果・リンクからの移動、Ctrl/Cmd+F、印刷）は、そこで残りを組み立てる。
// 上へ足すときは、見ている発言の位置が動かないようスクロール位置を合わせる（KeepViewOnPrepend）。

// 組み立てた発言のうちいちばん古いもの（startKey）。null は「最初の発言から全部」。会話ごとに決め直す（別の会話の位置を持ち越さない）。
type MountState = { session: string | null; startKey: string | null; empty: boolean };

// 利用者のスクロール・タッチ（自分でスクロール位置を合わせるブラウザーで、慣性スクロールの最中に位置を動かさないため）。
type ScrollActivity = { touching: boolean; lastUserScroll: number; ownScrollTop: number | null };

// 学んだ組み立ての速さ（重み 1 あたりの ms）。端末の速さなので、会話を替えても使い回す。
let learnedMsPerWeight: number | null = null;

function startFor(session: string | null, messages: Message[]): MountState {
  const index = firstMountedIndex(messages);
  return { session, startKey: index > 0 ? messageRenderKey(messages[index]) : null, empty: messages.length === 0 };
}

function indexOfStart(state: MountState, messages: Message[]) {
  if (state.startKey === null) return 0;
  // 目印の発言が無くなった（版の切り替え・書き直しで消えた）ときは、全部を出す（古い発言を出し損ねない側に倒す）。
  return Math.max(0, messages.findIndex((message) => messageRenderKey(message) === state.startKey));
}

function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

// 発言の上端の、スクロール領域の見えている範囲での位置。
// 出てくるときの動き（motion-page-enter の translateY）に左右されないよう、一覧の位置に一覧の中での位置を足して測る。
function viewportTop(list: HTMLElement, element: HTMLElement) {
  if (element.offsetParent && element.offsetParent === list.offsetParent) {
    return list.getBoundingClientRect().top + element.offsetTop - list.offsetTop;
  }
  return element.getBoundingClientRect().top;
}

// ブラウザーが自分でスクロール位置を保つ（CSS Scroll Anchoring）か。保たないブラウザーでは、こちらで位置を合わせる。
function hasNativeScrollAnchoring() {
  return typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("overflow-anchor", "auto");
}

// 次の描画が終わった直後に動かす（その前の画面をまず出す）。タブが裏にあって描画が来ないときは時間で動かす。
function afterNextPaint(callback: () => void) {
  let done = false;
  let frame = 0;
  let port: MessagePort | null = null;
  const run = () => {
    if (done) return;
    done = true;
    cancel();
    callback();
  };
  const timer = setTimeout(run, 100);
  if (typeof requestAnimationFrame === "function") {
    frame = requestAnimationFrame(() => {
      if (typeof MessageChannel !== "function") {
        setTimeout(run, 0);
        return;
      }
      const channel = new MessageChannel();
      port = channel.port1;
      port.onmessage = run;
      channel.port2.postMessage(null);
    });
  }
  function cancel() {
    clearTimeout(timer);
    if (frame && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frame);
    if (port) port.onmessage = null;
  }
  return () => {
    done = true;
    cancel();
  };
}

type KeepViewProps = {
  start: number;
  listRef: RefObject<HTMLDivElement | null>;
  scrollerRef: RefObject<HTMLElement | null>;
  activityRef: RefObject<ScrollActivity>;
  children: ReactNode;
};
type ViewAnchor = { list: HTMLElement; element: HTMLElement; top: number } | null;

// 古い発言を上へ足すとき、それまでいちばん上にあった発言を同じ位置に見せ続ける（足す直前に測り、足した直後・描画の前に合わせる）。
// 何がきっかけで足しても（少しずつ足す・検索・リンク・Ctrl/Cmd+F・印刷）同じように効くよう、DOM を変える直前に測れる
// getSnapshotBeforeUpdate を使う。ブラウザーが自分で合わせた（Scroll Anchoring）ときは差が 0 なので何もしない。
class KeepViewOnPrepend extends Component<KeepViewProps> {
  getSnapshotBeforeUpdate(previous: KeepViewProps): ViewAnchor {
    if (this.props.start >= previous.start) return null;
    const list = this.props.listRef.current;
    const element = list?.firstElementChild;
    if (!list || !(element instanceof HTMLElement)) return null;
    return { list, element, top: viewportTop(list, element) };
  }

  componentDidUpdate(_previous: KeepViewProps, _state: unknown, anchor: ViewAnchor) {
    if (!anchor || !anchor.element.isConnected || anchor.list.firstElementChild === anchor.element) return;
    const scrollerRef = this.props.scrollerRef;
    scrollerRef.current ??= scrollParent(anchor.list);
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const delta = viewportTop(anchor.list, anchor.element) - anchor.top;
    if (Math.abs(delta) < 1) return;
    scroller.scrollTop += delta;
    this.props.activityRef.current.ownScrollTop = scroller.scrollTop;
  }

  render() {
    return this.props.children;
  }
}

export function WorkspaceMessageList({
  messages,
  isActiveSessionStreaming,
  activeStreamStartedAt,
  liveReplyId,
  activeSessionId,
  activeTitle,
  turnActions,
  rejectedEdit,
  activeReplyCharacterState,
  isActiveSessionBusy,
  chatStream,
}: {
  messages: Message[];
  isActiveSessionStreaming: boolean;
  activeStreamStartedAt: number | undefined;
  liveReplyId: string | null;
  activeSessionId: string | null;
  activeTitle: string;
  turnActions: TurnActions;
  rejectedEdit: { messageId: string; text: string } | null;
  activeReplyCharacterState: CharacterState;
  isActiveSessionBusy: boolean;
  chatStream: ChatStreamContextValue;
}) {
  // 会話を出すので、回答の Markdown の描き手を読み始める（空のチャットで最初の発言を送ったときなど、空き時間の先読みがまだのとき）。
  useEffect(() => { loadAssistantMarkdown(); }, []);
  // 開いた会話に本文のある回答があり、描き手がまだ届いていなければ、届くまで一覧ごと描くのを待つ（端末に残した会話が、断片より先に出たとき）。
  // 一部だけ先に出したり記号のまま出したりすると、届いたときに高さが変わって跳ぶ。待つのは会話を開いた直後だけで、一度出した会話は
  // 隠さない（生成が終わったときなど）。待てる時間を過ぎたら、記号を外した文字で出す（assistant-markdown-loader.ts）。
  const hasAnswerText = messages.some((message) => message.role === "ASSISTANT" && message.content.length > 0);
  const markdown = useAssistantMarkdownStatus(hasAnswerText);
  const [shownSessionId, setShownSessionId] = useState<string | null | undefined>(undefined);
  // 新しいチャット（ID なし）で出した会話に ID が付いたときは同じ会話なので待たない（回答の文字が ID より先に届いても隠さない）。
  const holding = markdown === "loading" && hasAnswerText && shownSessionId !== activeSessionId && shownSessionId !== null;
  if (!holding && shownSessionId !== activeSessionId) setShownSessionId(activeSessionId);
  // 待っていた一覧を出したとき・記号を外した文字から描き直したときは高さが変わる。最下部を見ていたなら、描いた直後（画面に出る前）に最下部へ寄せる。
  const display = holding ? "holding" : markdown;
  const displayRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const previous = displayRef.current;
    displayRef.current = display;
    if (previous !== null && previous !== display && display !== "holding") window.dispatchEvent(new Event(ANSWER_RESIZED_EVENT));
  }, [display]);

  // 返答中かどうかの入れ物。値が変わっても Provider の値（入れ物）は変えず、押せなくなるボタンだけが描き直す。
  const [busyStore] = useState(() => createTurnBusyStore(isActiveSessionBusy));
  useLayoutEffect(() => {
    busyStore.set(isActiveSessionBusy);
  }, [busyStore, isActiveSessionBusy]);

  const listRef = useRef<HTMLDivElement>(null);
  const scrollerRef = useRef<HTMLElement | null>(null);
  const activityRef = useRef<ScrollActivity>({ touching: false, lastUserScroll: 0, ownScrollTop: null });
  const [mount, setMount] = useState<MountState>(() => startFor(activeSessionId, messages));
  let current = mount;
  // 別の会話に替わった（または空から履歴が届いた）：その会話の新しい発言から組み立て直す。
  if (current.session !== activeSessionId || (current.empty && messages.length > 0)) current = startFor(activeSessionId, messages);
  let start = indexOfStart(current, messages);
  // 検索結果・リンクから動かす先の発言がまだ組み立てていない古い発言なら、そこまで今すぐ組み立てる。
  const target = start > 0 ? pendingChatHistoryTarget() : null;
  if (target) {
    const targetIndex = messages.findIndex((message) => message.id === target);
    if (targetIndex >= 0 && targetIndex < start) {
      start = alignToTurnStart(messages, targetIndex);
      current = { ...current, startKey: start > 0 ? messageRenderKey(messages[start]) : null };
    }
  }
  if (current !== mount) setMount(current);
  const session = current.session;
  const complete = start === 0;

  // 頼み（聊天の中の検索・検索結果からの移動）から、いまの発言と組み立て位置を読む。
  const latestRef = useRef({ messages, start });
  useLayoutEffect(() => {
    latestRef.current = { messages, start };
  });

  // 済んだ移動先の頼みは捨てる（あとで同じ会話を開き直したときに、また古い発言まで組み立てない）。
  useEffect(() => {
    if (!holding && target && start <= messages.findIndex((message) => message.id === target)) settleChatHistoryTarget(target);
  }, [holding, target, start, messages]);

  // 自分でスクロール位置を合わせるブラウザーでは、利用者がスクロール・タッチしている間は足さない（慣性スクロールを止めないため）。
  // 位置合わせ（KeepViewOnPrepend）が起こしたスクロールは、利用者のものと数えない。
  const watchUserScroll = !complete && !holding && !hasNativeScrollAnchoring();
  useEffect(() => {
    if (!watchUserScroll || !listRef.current) return;
    scrollerRef.current ??= scrollParent(listRef.current);
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const activity = activityRef.current;
    const onTouchStart = () => { activity.touching = true; };
    const onTouchEnd = () => { activity.touching = false; activity.lastUserScroll = performance.now(); };
    const onScroll = () => {
      const own = activity.ownScrollTop;
      activity.ownScrollTop = null;
      if (own !== null && Math.abs(scroller.scrollTop - own) < 1) return;
      activity.lastUserScroll = performance.now();
    };
    const onWheel = () => { activity.lastUserScroll = performance.now(); };
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchend", onTouchEnd, { passive: true });
    scroller.addEventListener("touchcancel", onTouchEnd, { passive: true });
    scroller.addEventListener("scroll", onScroll, { passive: true });
    scroller.addEventListener("wheel", onWheel, { passive: true });
    return () => {
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchend", onTouchEnd);
      scroller.removeEventListener("touchcancel", onTouchEnd);
      scroller.removeEventListener("scroll", onScroll);
      scroller.removeEventListener("wheel", onWheel);
    };
  }, [watchUserScroll]);

  // 古い発言を、描画の合間に少しずつ上へ足す。1 回の量は、この端末で決めた時間（progressive-history.ts）ほどで終わる重さにする。
  // 一覧を待っている間（holding）はまだ何も描いていないので、描き始めてから足す。
  useEffect(() => {
    if (complete || holding) return;
    let cancelled = false;
    let cancelTask = () => {};
    const step = () => {
      if (cancelled) return;
      const activity = activityRef.current;
      if (watchUserScroll && (activity.touching || performance.now() - activity.lastUserScroll < 150)) {
        cancelTask = afterNextPaint(step);
        return;
      }
      const next = nextMountedIndex(messages, start, nextChunkWeight(learnedMsPerWeight));
      const startedAt = performance.now();
      let updated = false;
      flushSync(() => {
        setMount((previous) => {
          if (previous.session !== session) return previous;
          // 検索などで先に広く（または全部を）組み立てていたら、古い step で狭い範囲へ戻さない。
          if (indexOfStart(previous, messages) <= next.index) return previous;
          updated = true;
          return { session, startKey: next.index > 0 ? messageRenderKey(messages[next.index]) : null, empty: false };
        });
      });
      if (updated) {
        const msPerWeight = (performance.now() - startedAt) / Math.max(1, next.weight);
        learnedMsPerWeight = learnedMsPerWeight === null ? msPerWeight : (learnedMsPerWeight + msPerWeight) / 2;
      }
    };
    cancelTask = afterNextPaint(step);
    return () => {
      cancelled = true;
      cancelTask();
    };
  }, [complete, holding, messages, start, session, watchUserScroll]);

  // 足し終わる前に古い発言が要るとき：聊天の中の検索（全部）、検索結果・リンクからの移動（その発言まで）。
  useEffect(() => subscribeChatHistoryRequest((messageId) => {
    const { messages: latest, start: from } = latestRef.current;
    if (from === 0) return;
    let index = 0;
    if (messageId) {
      const found = latest.findIndex((message) => message.id === messageId);
      if (found < 0 || found >= from) return;
      index = alignToTurnStart(latest, found);
    }
    setMount((previous) => {
      if (indexOfStart(previous, latest) <= index) return previous;
      return { ...previous, startKey: index > 0 ? messageRenderKey(latest[index]) : null };
    });
  }), []);

  // ブラウザーのページ内検索（Ctrl/Cmd+F）と印刷は、全部の発言を見る。押した時点で残りを組み立てる（検索欄が開く・印刷が始まる前に）。
  useEffect(() => {
    if (complete) return;
    const mountAll = () => flushSync(() => setMount((previous) => ({ ...previous, startKey: null })));
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === "KeyF" || event.key?.toLowerCase() === "f")) mountAll();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("beforeprint", mountAll);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("beforeprint", mountAll);
    };
  }, [complete]);

  return (
    <TurnBusyContext.Provider value={busyStore}>
    <ChatStreamContext.Provider value={chatStream}>
    <KeepViewOnPrepend start={start} listRef={listRef} scrollerRef={scrollerRef} activityRef={activityRef}>
    <div ref={listRef} className="chat-message-list space-y-9" aria-busy={holding || undefined}>
      {!holding && messages.map((message, index) => {
        if (index < start) return null;
        const isWaitingAssistant =
          message.role === "ASSISTANT" &&
          !message.content &&
          !message.generatedImages?.length &&
          index === messages.length - 1;
        // 画像を作った発言は書き直させない（書き直すと、文章の回答として作り直されるため）。
        const reply = messages[index + 1];
        const canEdit = message.role === "USER"
          && !(reply?.role === "ASSISTANT" && (!!reply.generatedImages?.length || !!reply.isGeneratingImage || !!reply.isImageTurn));

        return (
          <ChatMessage
            key={messageRenderKey(message)}
            message={message}
            isStreaming={isActiveSessionStreaming && isWaitingAssistant}
            thinkingSeconds={0}
            thinkingStartedAt={isActiveSessionStreaming && isWaitingAssistant ? activeStreamStartedAt : undefined}
            live={message.id === liveReplyId}
            isGenerating={isActiveSessionStreaming && index === messages.length - 1}
            sessionId={activeSessionId}
            conversationTitle={activeTitle}
            actions={turnActions}
            canEdit={canEdit}
            editDraft={rejectedEdit?.messageId === message.id ? rejectedEdit.text : undefined}
            characterState={index === messages.length - 1 && message.role === "ASSISTANT" ? activeReplyCharacterState : undefined}
          />
        );
      })}
    </div>
    </KeepViewOnPrepend>
    </ChatStreamContext.Provider>
    </TurnBusyContext.Provider>
  );
}
