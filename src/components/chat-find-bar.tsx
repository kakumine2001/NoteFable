"use client";

import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FindCount } from "@/components/find-count";
import { useT } from "@/components/i18n-provider";
import { chatFindKey, createChatFind } from "@/lib/chat-find";
import { requestChatHistory } from "@/lib/chat-history-request";
import { isImeKeyEvent } from "@/lib/ime";
import { PageFindSession, registerPageFind, type PageFindState } from "@/lib/page-find";
import { useBackToClose } from "@/lib/use-back-to-close";

// 中身が変わったときに数え直すまでの待ち（回答の生成中は 1 秒に何十回も変わる。毎回は数えない。一致が 0 件のときも同じ）。
// 変わり続けている間も、REFRESH_MAX_WAIT_MS ごとには数え直す（長い回答の生成中も、数と強調が古いまま残らない）。
const REFRESH_MS = 250;
const REFRESH_MAX_WAIT_MS = 1000;

// 聊天の中の検索欄（上部バーの「Find in chat」で出る）。入力欄の場所に入れ替わりで出す（下書き・添付・引用はそのまま残り、閉じると戻る）。
// 行頭が閉じる、真ん中が検索欄（数は「いま / 全部」）、行末が前・次。Enter で次、Shift+Enter で前、Esc（欄にフォーカスがあるとき）・端末の「戻る」で閉じる。
// 探すのは開いている聊天の一覧（root）の発言と回答の本文だけ（chat-find.ts）。contentKey が変わる（回答が届く）と、位置を動かさずに数え直す。
export function ChatFindBar({ sessionId, root, contentKey, onReveal, onClose }: {
  sessionId: string;
  root: () => HTMLElement | null;
  contentKey: unknown;
  // 一致へ動かす直前に呼ぶ（会話の最下部への固定・追従を止める。止めないと動かした位置を奪い返される）。
  onReveal: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const [state, setState] = useState<PageFindState>({ query: "", count: 0, index: -1 });
  const sessionRef = useRef<PageFindSession | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef(root);
  useEffect(() => { rootRef.current = root; }, [root]);
  const scheduleRefreshRef = useRef<() => void>(() => {});
  const onRevealRef = useRef(onReveal);
  useEffect(() => { onRevealRef.current = onReveal; }, [onReveal]);
  // 探し方を登録してから検索の状態を作る（作った後に登録すると、最初の語で探し直す通知が要る）。
  useEffect(() => {
    // 長い会話の古い発言をまだ組み立て中なら、探す前に全部を組み立てさせる（workspace-message-list.tsx）。
    requestChatHistory();
    const key = chatFindKey(sessionId);
    const find = createChatFind(() => rootRef.current());
    const unregister = registerPageFind(key, { ...find, go: (index) => { onRevealRef.current(); find.go(index); } });
    const session = new PageFindSession(key, setState);
    sessionRef.current = session;
    inputRef.current?.focus({ preventScroll: true });
    // 長い会話の古い発言や遅延読み込みの Markdown が検索後に DOM へ揃ったときも数え直す（強調・移動を失わない）。
    // 1 回数えるのは会話全体を読む重い作業なので、変化が落ち着いてから 1 回にまとめる。
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingSince: number | null = null;
    const runRefresh = () => {
      refreshTimer = null;
      pendingSince = null;
      sessionRef.current?.refresh();
    };
    const scheduleRefresh = () => {
      if (!sessionRef.current?.current.query.trim()) return;
      const now = Date.now();
      pendingSince ??= now;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(runRefresh, Math.max(0, Math.min(REFRESH_MS, pendingSince + REFRESH_MAX_WAIT_MS - now)));
    };
    scheduleRefreshRef.current = scheduleRefresh;
    const element = rootRef.current();
    let observer: MutationObserver | null = null;
    if (element && typeof MutationObserver === "function") {
      observer = new MutationObserver(scheduleRefresh);
      observer.observe(element, { childList: true, subtree: true, characterData: true });
    }
    return () => {
      observer?.disconnect();
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      scheduleRefreshRef.current = () => {};
      sessionRef.current = null;
      session.close();
      unregister();
    };
  }, [sessionId]);
  // 回答が届く・版を切り替える・発言を書き直すと一覧の文字が変わる：少し待ってから数え直す（画面は動かさない）。
  // DOM の変化（上の MutationObserver）と同じ予定にまとめる（同じ変化で 2 回数えない）。
  const firstContent = useRef(true);
  useEffect(() => {
    if (firstContent.current) { firstContent.current = false; return; }
    scheduleRefreshRef.current();
  }, [contentKey]);
  // 端末の「戻る」で閉じる（履歴を 1 件積む）。Esc はこの欄にフォーカスがあるときだけ（下の onKeyDown）。
  useBackToClose(true, onClose, false);
  const step = (delta: 1 | -1) => sessionRef.current?.step(delta);
  const searched = state.query.trim().length > 0;
  const found = state.count > 0;
  return <div className="chat-find-bar notion-page-column" role="search" aria-label={t("Find in chat")}
    onKeyDown={(event) => {
      // 変換中の Esc は変換の取り消し。閉じない。
      if (event.key !== "Escape" || isImeKeyEvent(event.nativeEvent)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }}>
    <button type="button" className="chat-find-close" onClick={onClose} aria-label={t("Close")} title={t("Close")}>
      <X size={19} />
    </button>
    <label className="chat-find-field">
      <Search size={17} aria-hidden="true" className="chat-find-icon" />
      <input ref={inputRef} type="text" inputMode="search" enterKeyHint="search" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
        maxLength={200} className="chat-find-input" value={state.query} placeholder={t("Find in chat")} aria-label={t("Find in chat")}
        onChange={(event) => sessionRef.current?.setQuery(event.target.value)}
        onKeyDown={(event) => {
          // 日本語などの変換を確定する Enter では動かさない（Safari は isComposing を立てないので ime.ts で見る）。
          if (event.key === "Enter" && !isImeKeyEvent(event.nativeEvent)) { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
        }} />
      <FindCount className="chat-find-count" searched={searched} count={state.count} index={state.index} />
    </label>
    <div className="chat-find-steps">
      <button type="button" disabled={!found} onClick={() => step(-1)} aria-label={t("Previous match")} title={t("Previous match")}>
        <ChevronUp size={19} />
      </button>
      <button type="button" disabled={!found} onClick={() => step(1)} aria-label={t("Next match")} title={t("Next match")}>
        <ChevronDown size={19} />
      </button>
    </div>
  </div>;
}
