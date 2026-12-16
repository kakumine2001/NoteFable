"use client";

import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { FindCount } from "@/components/find-count";
import { useT } from "@/components/i18n-provider";
import { CHAT_FIND_GROUP, chatFindKey, createChatFind } from "@/lib/chat-find";
import { isImeKeyEvent } from "@/lib/ime";
import { PageFindSession, registerPageFind, type PageFindState } from "@/lib/page-find";

// 上部バーの虫眼鏡から開く検索欄の中身（遅延読み込みの 1 チャンク。lazy-dialogs.ts の findBars）。
// 欄の外枠（role="search"・Esc・端末の「戻る」）は page-find-bar.tsx / chat-find-bar.tsx に常駐し、ここは枠の中だけを描く。

// 聊天の中身が変わったら、変化がこれだけ止まってから 1 回数え直す（回答の生成中は 1 秒に何十回も変わる。毎回は数えない。
// 一致が 0 件のときも同じ。iOS・Android と同じ間隔）。
const CHAT_FIND_REFRESH_MS = 250;

// ページ内検索の欄の中身（「…」メニューの横の Find in page で出る）。開いているページの中だけを探す。
// Enter で次、Shift+Enter で前。数は「いま / 全部」（3/12）。探し方は各エディターが登録している（page-find.ts）。
export function PageFindBarBody({ pageId, onClose, canTakeFocus }: { pageId: string; onClose: () => void; canTakeFocus: () => boolean }) {
  const t = useT();
  const [state, setState] = useState<PageFindState>({ query: "", count: 0, index: -1 });
  const sessionRef = useRef<PageFindSession | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const canTakeFocusRef = useRef(canTakeFocus);
  useEffect(() => { canTakeFocusRef.current = canTakeFocus; }, [canTakeFocus]);
  useEffect(() => {
    const session = new PageFindSession(pageId, setState);
    sessionRef.current = session;
    // 届くまでの間にエディターなどへ移っていたら奪わない（page-find-bar.tsx の useFindBarFocusGate）。
    if (canTakeFocusRef.current()) inputRef.current?.focus({ preventScroll: true });
    return () => { sessionRef.current = null; session.close(); };
  }, [pageId]);
  const step = (delta: 1 | -1) => sessionRef.current?.step(delta);
  const searched = state.query.trim().length > 0;
  return <>
    <Search size={16} aria-hidden="true" className="page-find-icon" />
    <input ref={inputRef} type="text" inputMode="search" enterKeyHint="search" autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false}
      className="page-find-input" value={state.query} placeholder={t("Find in page")} aria-label={t("Find in page")}
      onChange={(event) => sessionRef.current?.setQuery(event.target.value)}
      onKeyDown={(event) => {
        // 日本語などの変換を確定する Enter では動かさない（Safari は isComposing を立てないので ime.ts で見る）。
        if (event.key === "Enter" && !isImeKeyEvent(event.nativeEvent)) { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
      }} />
    <FindCount className="page-find-count" searched={searched} count={state.count} index={state.index} />
    <button type="button" className="notion-icon-button grid" disabled={!state.count} onClick={() => step(-1)} aria-label={t("Previous match")} title={t("Previous match")}>
      <ChevronUp size={18} />
    </button>
    <button type="button" className="notion-icon-button grid" disabled={!state.count} onClick={() => step(1)} aria-label={t("Next match")} title={t("Next match")}>
      <ChevronDown size={18} />
    </button>
    <button type="button" className="notion-icon-button grid" onClick={onClose} aria-label={t("Close")} title={t("Close")}>
      <X size={18} />
    </button>
  </>;
}

// 聊天の一覧の変化が、探す本文（発言・回答の本文）に触れたか。外された要素はもう一覧の外なので、中に本文を持つかで見る。
const CHAT_FIND_TEXT_AREA = ".markdown-body, .notion-user-block";
function touchesChatFindText(record: MutationRecord) {
  const target = record.target.nodeType === 1 ? record.target as Element : record.target.parentElement;
  if (target?.closest(`${CHAT_FIND_TEXT_AREA}, ${CHAT_FIND_GROUP}`)) return true;
  if (record.type !== "childList") return false;
  const hasText = (node: Node) => node.nodeType === 1
    && ((node as Element).matches(CHAT_FIND_TEXT_AREA) || (node as Element).querySelector(CHAT_FIND_TEXT_AREA) !== null);
  return Array.from(record.addedNodes).some(hasText) || Array.from(record.removedNodes).some(hasText);
}

// 聊天の中の検索欄の中身（上部バーの「Find in chat」で出る）。入力欄の場所に入れ替わりで出す（下書き・添付・引用はそのまま残り、閉じると戻る）。
// 行頭が閉じる、真ん中が検索欄（数は「いま / 全部」）、行末が前・次。Enter で次、Shift+Enter で前。
// 探すのは開いている聊天の一覧（root）の発言と回答の本文だけ（chat-find.ts）。一覧の DOM や contentKey が変わる（回答が届く・古い発言が揃う）と数え直す。
// すでに一致が見えていれば位置は動かさない。0 件から見つかったときは、語を打ってすぐなら最初の一致へ動かす（page-find.ts の refresh）。
export function ChatFindBarBody({ sessionId, root, contentKey, onReveal, onClose, canTakeFocus }: {
  sessionId: string;
  root: () => HTMLElement | null;
  contentKey: unknown;
  // 一致へ動かす直前に呼ぶ（会話の最下部への固定・追従を止める。止めないと動かした位置を奪い返される）。
  onReveal: () => void;
  onClose: () => void;
  // 届いたときに入力欄へフォーカスしてよいか（page-find-bar.tsx の useFindBarFocusGate）。
  canTakeFocus: () => boolean;
}) {
  const t = useT();
  const [state, setState] = useState<PageFindState>({ query: "", count: 0, index: -1 });
  const sessionRef = useRef<PageFindSession | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef(root);
  useEffect(() => { rootRef.current = root; }, [root]);
  const onRevealRef = useRef(onReveal);
  useEffect(() => { onRevealRef.current = onReveal; }, [onReveal]);
  const canTakeFocusRef = useRef(canTakeFocus);
  useEffect(() => { canTakeFocusRef.current = canTakeFocus; }, [canTakeFocus]);
  const scheduleRefreshRef = useRef<() => void>(() => {});
  // 探し方を登録してから検索の状態を作る（作った後に登録すると、最初の語で探し直す通知が要る）。
  useEffect(() => {
    const key = chatFindKey(sessionId);
    const find = createChatFind(() => rootRef.current());
    const unregister = registerPageFind(key, { ...find, go: (index) => { onRevealRef.current(); find.go(index); } });
    const session = new PageFindSession(key, setState);
    sessionRef.current = session;
    if (canTakeFocusRef.current()) inputRef.current?.focus({ preventScroll: true });
    // 長い会話の古い発言や遅延読み込みの Markdown が検索後に DOM へ揃ったときも数え直す（強調・移動を失わない）。
    // 1 回数えるのは会話全体を読む重い作業なので、変化が CHAT_FIND_REFRESH_MS 止まってから 1 回にまとめる（回答の生成中は数えない）。
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const runRefresh = () => {
      refreshTimer = null;
      sessionRef.current?.refresh();
    };
    const scheduleRefresh = () => {
      if (!sessionRef.current?.current.query.trim()) return;
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(runRefresh, CHAT_FIND_REFRESH_MS);
    };
    scheduleRefreshRef.current = scheduleRefresh;
    const element = rootRef.current();
    let observer: MutationObserver | null = null;
    if (element && typeof MutationObserver === "function") {
      // 探す本文（CHAT_FIND_GROUP）に触れた変化だけを見る。考え中の秒数・ボタンの表示などは数え直さない。
      observer = new MutationObserver((records) => { if (records.some(touchesChatFindText)) scheduleRefresh(); });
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
  // 回答が届く・版を切り替える・発言を書き直すと一覧の文字が変わる：少し待ってから数え直す。
  // DOM の変化（上の MutationObserver）と同じ予定にまとめる（同じ変化で 2 回数えない）。
  const firstContent = useRef(true);
  useEffect(() => {
    if (firstContent.current) { firstContent.current = false; return; }
    scheduleRefreshRef.current();
  }, [contentKey]);
  const step = (delta: 1 | -1) => sessionRef.current?.step(delta);
  const searched = state.query.trim().length > 0;
  const found = state.count > 0;
  return <>
    {/* These native highlight selectors are only needed during Find. Pass them directly to the browser
        because the stylesheet optimizer treats ::highlight() as an unknown pseudo-element. */}
    <style>{`
      ::highlight(chat-find) { background-color: rgba(255, 207, 0, 0.4); color: inherit; }
      ::highlight(chat-find-current) { background-color: rgba(255, 138, 0, 0.75); color: inherit; }
    `}</style>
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
  </>;
}
