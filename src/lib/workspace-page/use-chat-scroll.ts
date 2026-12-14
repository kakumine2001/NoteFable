import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { ANSWER_RESIZED_EVENT } from "@/components/assistant-markdown";
import type { WorkspaceView } from "@/components/workspace-nav";
import type { Message } from "@/types/chat";

export type PinToBottomState = { key: string; until: number } | null;

export function useChatScrollState() {
  // 最下部にいる時は手動スクロールボタンを隠す。
  const [isAtChatBottom, setIsAtChatBottom] = useState(true);
  // 会話本文のスクロール領域。手動で最下部へ移動するボタンだけで使う。
  const chatScrollRef = useRef<HTMLDivElement | null>(null);
  // 会話を開いた直後は、履歴の高さが落ち着くまで最下部に固定する（読み込み・画像・Markdown の描画で高さが変わるため）。
  const pinToBottomRef = useRef<PinToBottomState>(null);
  // 最下部を見ている間は、届いた回答に合わせて最下部へ付いていく。上へ読み戻したら（スクロールしたら）付いていくのをやめる。
  const followBottomRef = useRef(true);
  // 聊天の中の検索を開いている間は true：一致へ動かした位置を、最下部まで来たスクロールで「付いていく」に戻さない（回答の生成中も一致に留まる）。
  const followHoldRef = useRef(false);

  const [onLiveRender] = useState(() => {
    let bottomCheckFrame: number | null = null;
    return () => {
      // 回答が届いている間、最下部を見ているなら最下部に付いていく。描画の前に寄せるので、伸びた分が一瞬はみ出して見えることもない。
      const scroller = chatScrollRef.current;
      if (scroller && followBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
      // 「最下部へ」ボタンの出し入れは、次のフレームでまとめて測り直す。
      if (bottomCheckFrame !== null) return;
      bottomCheckFrame = window.requestAnimationFrame(() => {
        bottomCheckFrame = null;
        updateChatBottomState();
      });
    };
  });

  function updateChatBottomState() {
    const scroller = chatScrollRef.current;
    if (!scroller) return;

    const distanceToBottom = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    setIsAtChatBottom(distanceToBottom <= 8);
  }

  return {
    isAtChatBottom,
    setIsAtChatBottom,
    chatScrollRef,
    pinToBottomRef,
    followBottomRef,
    followHoldRef,
    updateChatBottomState,
    onLiveRender,
  };
}

export function useChatScrollEffects({
  chatScrollRef,
  pinToBottomRef,
  followBottomRef,
  followHoldRef,
  setIsAtChatBottom,
  updateChatBottomState,
  messages,
  activeSessionKey,
  isActiveSessionStreaming,
  isNarrowScreen,
  workspaceView,
  inputRef,
}: {
  chatScrollRef: RefObject<HTMLDivElement | null>;
  pinToBottomRef: RefObject<PinToBottomState>;
  followBottomRef: RefObject<boolean>;
  followHoldRef: RefObject<boolean>;
  setIsAtChatBottom: Dispatch<SetStateAction<boolean>>;
  updateChatBottomState: () => void;
  messages: Message[];
  activeSessionKey: string;
  isActiveSessionStreaming: boolean;
  isNarrowScreen: boolean;
  workspaceView: WorkspaceView;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}) {
  function scrollChatToBottom() {
    const scroller = chatScrollRef.current;
    if (!scroller) return;

    // 回答が届いている途中は、動きをつけると伸びていく末尾に追いつけないので、すぐ最下部へ移して付いていく。
    followBottomRef.current = true;
    const scrollBehavior = isActiveSessionStreaming || window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "auto"
      : "smooth";
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: scrollBehavior,
    });
    setIsAtChatBottom(true);
    window.requestAnimationFrame(() => {
      scroller.scrollTo({
        top: scroller.scrollHeight,
        behavior: scrollBehavior,
      });
      setIsAtChatBottom(true);
    });
  }

  useEffect(() => {
    const scroller = chatScrollRef.current;
    if (!scroller) return;

    updateChatBottomState();
    // 利用者のスクロールで、回答に付いていくかどうかを決め直す（内容が伸びただけではスクロールは起きないので変わらない）。
    // 上へ動かそうとした時点（ホイール・指のドラッグ）で付いていくのをやめる。少しずつ動かしても、届いた回答に引き戻されないように。
    // 最下部まで戻ったら、また付いていく。
    // 会話を開いた直後の最下部への固定（下の pinToBottomRef）も、利用者が上へ読み戻し始めたら（上へのホイール、指を下へ 8px 以上）やめる
    // （長い会話は古い発言を足している間もスクロールできるので、開いて 1 秒以内に読み始めた位置を、固定の残りのタイマーで最下部へ奪い返さない）。
    // 触れただけ・下へ送る動きでは固定を続ける（読み込みや画像で高さが変わっても最下部に留まる）。
    const distance = () => scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
    const onChatScroll = () => {
      const current = distance();
      if (current <= 2) followBottomRef.current = !followHoldRef.current;
      else if (current > 48) followBottomRef.current = false;
      updateChatBottomState();
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY >= 0) return;
      followBottomRef.current = false;
      pinToBottomRef.current = null;
    };
    let touchStartY: number | null = null;
    const onTouchStart = (event: TouchEvent) => {
      touchStartY = event.touches[0]?.clientY ?? null;
    };
    const onTouchMove = (event: TouchEvent) => {
      followBottomRef.current = false;
      const y = event.touches[0]?.clientY;
      if (touchStartY !== null && y !== undefined && y - touchStartY > 8) pinToBottomRef.current = null;
    };
    const onTouchEnd = () => {
      if (distance() <= 2 && !followHoldRef.current) followBottomRef.current = true;
    };
    scroller.addEventListener("scroll", onChatScroll, { passive: true });
    scroller.addEventListener("wheel", onWheel, { passive: true });
    scroller.addEventListener("touchstart", onTouchStart, { passive: true });
    scroller.addEventListener("touchmove", onTouchMove, { passive: true });
    scroller.addEventListener("touchend", onTouchEnd, { passive: true });

    return () => {
      scroller.removeEventListener("scroll", onChatScroll);
      scroller.removeEventListener("wheel", onWheel);
      scroller.removeEventListener("touchstart", onTouchStart);
      scroller.removeEventListener("touchmove", onTouchMove);
      scroller.removeEventListener("touchend", onTouchEnd);
    };
  // 呼び出し元の useRef と ref/setter のみを参照する関数は固定のため依存配列に含めない。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length]);

  useEffect(() => {
    window.requestAnimationFrame(updateChatBottomState);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  // 既存の会話を開いた時は、いちばん新しいやり取りが見える最下部から始める。
  // 履歴は先にキャッシュ、続けて取得結果で置き換わり、画像などで高さも後から変わるので、短時間は何度か最下部へ寄せる。
  useLayoutEffect(() => {
    const pin = pinToBottomRef.current;
    const scroller = chatScrollRef.current;
    if (!pin || !scroller || pin.key !== activeSessionKey || Date.now() > pin.until || !messages.length) return;
    const jump = () => {
      const current = pinToBottomRef.current;
      if (!current || current.key !== activeSessionKey || Date.now() > current.until) return;
      scroller.scrollTop = scroller.scrollHeight;
      updateChatBottomState();
    };
    jump();
    const frame = window.requestAnimationFrame(jump);
    const timers = [120, 400, 1000].map((delay) => window.setTimeout(jump, delay));
    return () => {
      window.cancelAnimationFrame(frame);
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, activeSessionKey]);

  // 回答が届いている間、最下部を見ているなら最下部に付いていく。描画の前に寄せるので、伸びた分が一瞬はみ出して見えることもない。
  // 生成が終わった直後の描画（回答の操作の行が足される）までを含める。
  const wasStreamingRef = useRef(false);
  useLayoutEffect(() => {
    const scroller = chatScrollRef.current;
    const streaming = isActiveSessionStreaming || wasStreamingRef.current;
    wasStreamingRef.current = isActiveSessionStreaming;
    if (!scroller || !streaming || !followBottomRef.current) return;
    scroller.scrollTop = scroller.scrollHeight;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages, isActiveSessionStreaming]);

  // 空の会話（メッセージ 0 件）は上に見出しや切り替えがあるので、大文字サイズでスクロールが生まれても最下部へ飛ばさない。
  const hasMessagesRef = useRef(messages.length > 0);
  useLayoutEffect(() => {
    // 長い会話から新規作成に移ったときは、前のスクロール位置を引き継がない。
    if (hasMessagesRef.current && !messages.length && chatScrollRef.current) chatScrollRef.current.scrollTop = 0;
    hasMessagesRef.current = messages.length > 0;
  }, [chatScrollRef, messages.length]);

  // 回答の高さが後から変わったとき（数式の表示が読み込まれて描き直されたとき）も、最下部を見ているなら最下部に付いていく。
  useEffect(() => {
    const onResized = () => {
      const scroller = chatScrollRef.current;
      if (scroller && hasMessagesRef.current && followBottomRef.current) scroller.scrollTop = scroller.scrollHeight;
    };
    window.addEventListener(ANSWER_RESIZED_EVENT, onResized);
    return () => window.removeEventListener(ANSWER_RESIZED_EVENT, onResized);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 入力欄は本文の行数に合わせて伸ばす（上限は CSS の max-height。超えたら欄の中でスクロールする）。
  // 測るために一度縮めると会話の表示域が広がってスクロール位置がずれるので、測ったあとで元の位置（最下部を見ていたなら最下部）へ戻す。
  function fitComposerHeight() {
    const element = inputRef.current;
    if (!element) return;
    // 隠れている入力欄（聊天の中の検索を開いている間）は測れない（幅 0 で測ると高さが伸び、戻したときに測り直しが連鎖する）。
    // 隠れている間に本文が変わったら（断られた送信の下書きが戻るなど）、見えるようになったときに測り直す。
    if (element.clientWidth === 0) {
      composerStaleRef.current = true;
      return;
    }
    composerStaleRef.current = false;
    const scroller = chatScrollRef.current;
    const top = scroller?.scrollTop ?? 0;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
    if (scroller) scroller.scrollTop = followBottomRef.current && hasMessagesRef.current ? scroller.scrollHeight : top;
  }
  const fitComposerHeightRef = useRef(fitComposerHeight);
  // 隠れている間に測れなかった（見えるようになったら測り直す）。
  const composerStaleRef = useRef(false);
  // 本文が変わったときは入力欄（ComposerTextarea）が呼ぶ。ここでは幅や画面が変わったときに合わせ直す。
  const fitComposer = useCallback(() => fitComposerHeightRef.current(), []);
  useLayoutEffect(() => {
    fitComposerHeightRef.current = fitComposerHeight;
    fitComposerHeight();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isNarrowScreen, workspaceView]);

  useEffect(() => {
    const element = inputRef.current;
    const scroller = chatScrollRef.current;
    if (!element || !scroller) return;
    // 幅が変わると（サイドバーの開閉・画面の回転）折り返しが変わるので、入力欄の高さを合わせ直す。
    let width = element.clientWidth;
    let staleFrame: number | null = null;
    const composerObserver = new ResizeObserver(() => {
      // 隠したとき（幅 0）は覚えている幅のまま：同じ幅で戻れば高さもそのままでよく、測り直さない。
      if (element.clientWidth === 0) return;
      if (element.clientWidth === width) {
        // 隠れている間に本文が変わっていた：次のフレームで測る（この通知の中で高さを変えると ResizeObserver の連鎖になる）。
        if (composerStaleRef.current && staleFrame === null) {
          staleFrame = requestAnimationFrame(() => {
            staleFrame = null;
            if (composerStaleRef.current) fitComposerHeightRef.current();
          });
        }
        return;
      }
      width = element.clientWidth;
      fitComposerHeightRef.current();
    });
    composerObserver.observe(element);
    // 入力欄が伸びて会話の表示域が縮んだとき、最下部を見ていたなら最後の行が隠れないよう最下部を保つ。
    const scrollerObserver = new ResizeObserver(() => {
      if (followBottomRef.current && hasMessagesRef.current) scroller.scrollTop = scroller.scrollHeight;
      updateChatBottomState();
    });
    scrollerObserver.observe(scroller);
    return () => {
      if (staleFrame !== null) cancelAnimationFrame(staleFrame);
      composerObserver.disconnect();
      scrollerObserver.disconnect();
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { scrollChatToBottom, fitComposer };
}
