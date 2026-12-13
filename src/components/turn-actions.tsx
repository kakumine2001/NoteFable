"use client";

import { Check, ChevronLeft, ChevronRight, Copy, Pencil } from "lucide-react";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import "@/components/answer-actions.css";
import { useT } from "@/components/i18n-provider";
import type { MessageVersions } from "@/lib/chat-branches";
import { writeClipboardText } from "@/lib/clipboard";
import { isImeKeyEvent } from "@/lib/ime";

// この会話が返答中、または送信の途中か。その間は編集・再生成・版の切り替えを押せない。
// 値そのものではなく、画面の寿命のあいだ変わらない入れ物を渡す。返答の開始・終了で描き直すのは、押せなくなるボタン
// （編集・版の切り替え・開いているメニューの再生成と分岐）だけで、メッセージや操作の行は描き直さない。
export type TurnBusyStore = {
  get: () => boolean;
  subscribe: (listener: () => void) => () => void;
};

const neverBusy: TurnBusyStore = { get: () => false, subscribe: () => () => {} };
export const TurnBusyContext = createContext<TurnBusyStore>(neverBusy);

// 会話の一覧（workspace-message-list.tsx）が 1 つ持ち、返答の開始・終了で set する。
export function createTurnBusyStore(initial: boolean): TurnBusyStore & { set: (busy: boolean) => void } {
  let busy = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => busy,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    set(next) {
      if (next === busy) return;
      busy = next;
      listeners.forEach((listener) => listener());
    },
  };
}

export function useTurnBusy() {
  const store = useContext(TurnBusyContext);
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

// 返答中に押せなくなるボタンの絵。毎回同じものを渡し、押せる・押せないが変わってもアイコンは描き直さない。
const PREVIOUS_ICON = <ChevronLeft size={16} strokeWidth={1.9} />;
const NEXT_ICON = <ChevronRight size={16} strokeWidth={1.9} />;
const EDIT_ICON = <Pencil size={16} strokeWidth={1.9} />;

// 発言ごとの操作。画面（page.tsx）が同じオブジェクトを渡し続けるので、メッセージの再描画を起こさない。
export type TurnActions = {
  // 回答を、いま選んでいるモデルで作り直す。
  regenerate: (messageId: string) => void;
  // 自分の発言を書き直して送り直す。
  edit: (messageId: string, text: string) => void;
  // 断られて戻ってきた書き直し（editDraft）を、取り消しで捨てる。
  dismissEditDraft: () => void;
  // 別の版（編集前の発言・前の回答）を表示する。
  showVersion: (messageId: string) => void;
  // ここまでの会話を新しいチャットに複製する。
  branch: (messageId: string) => void;
  // 保存済みの回答を、いま選んでいるモデルで図にして新しいホワイトボードに置く（「画成図」）。
  drawDiagram: (sessionId: string, messageId: string) => void;
};

// 「‹ 2/3 ›」。編集した発言・再生成した回答の版を行き来する。
export function VersionNav({ versions, onShow }: { versions: MessageVersions; onShow: (messageId: string) => void }) {
  const t = useT();
  const busy = useTurnBusy();
  return (
    <span className="version-nav" role="group" aria-label={t("Versions")}>
      <button type="button" className="answer-action" disabled={busy || !versions.prevId} aria-label={t("Previous version")} title={t("Previous version")}
        onClick={() => { if (versions.prevId) onShow(versions.prevId); }}>
        {PREVIOUS_ICON}
      </button>
      <span className="version-nav-count">{versions.index}/{versions.total}</span>
      <button type="button" className="answer-action" disabled={busy || !versions.nextId} aria-label={t("Next version")} title={t("Next version")}
        onClick={() => { if (versions.nextId) onShow(versions.nextId); }}>
        {NEXT_ICON}
      </button>
    </span>
  );
}

// 自分の発言の下の操作：コピー、編集、版の切り替え。コピーと編集は、マウスのある端末では発言に乗せたときだけ見せる。
export function UserTurnActions({ content, versions, canEdit, onEdit, onShowVersion }: {
  content: string; versions?: MessageVersions; canEdit: boolean; onEdit: () => void; onShowVersion: (messageId: string) => void;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    if (!await writeClipboardText(content)) return;
    setCopied(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="answer-actions user-turn-actions" role="group" aria-label={t("Message actions")}>
      {versions && <VersionNav versions={versions} onShow={onShowVersion} />}
      {!!content && (
        <button type="button" className="answer-action is-on-hover" onClick={() => void copy()} aria-label={t("Copy message")} title={t("Copy message")}>
          {copied ? <Check size={16} strokeWidth={2} /> : <Copy size={16} strokeWidth={1.9} />}
        </button>
      )}
      {canEdit && <EditMessageButton label={t("Edit message")} onEdit={onEdit} />}
      <span role="status" aria-live="polite" className="sr-only">{copied ? t("Copied") : ""}</span>
    </div>
  );
}

// 自分の発言の「編集」。返答中は押せない。返答の開始・終了で描き直すのはこのボタンだけ（発言と操作の行はそのまま）。
function EditMessageButton({ label, onEdit }: { label: string; onEdit: () => void }) {
  const busy = useTurnBusy();
  return (
    <button type="button" className="answer-action is-on-hover" disabled={busy} onClick={onEdit} aria-label={label} title={label}>
      {EDIT_ICON}
    </button>
  );
}

// 発言をその場で書き直す欄。送ると、元の発言は版として残り、ここから先の会話が作り直される。
export function UserMessageEditor({ initial, onCancel, onSubmit }: { initial: string; onCancel: () => void; onSubmit: (text: string) => void }) {
  const t = useT();
  // 返答中は送れない（押しても何も起きず、書いた文が消えるのを防ぐ）。書き続けることはできる。
  const busy = useTurnBusy();
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);

  // 行数に合わせて高さを伸ばす（上限を超えたら欄の中でスクロールする）。
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.focus({ preventScroll: true });
    element.setSelectionRange(element.value.length, element.value.length);
  }, []);

  const trimmed = text.trim();
  return (
    <form className="user-message-editor" onSubmit={(event) => { event.preventDefault(); if (trimmed && !busy) onSubmit(trimmed); }}>
      <textarea ref={ref} value={text} rows={1} aria-label={t("Edit message")} onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          // 変換中の Esc は変換の取り消しなので、編集はやめない。
          if (event.key === "Escape") { if (isImeKeyEvent(event.nativeEvent)) return; event.preventDefault(); onCancel(); return; }
          // 入力欄と同じ：IME の確定は送らず、画面キーボードの端末では Enter を改行にして Ctrl/Cmd+Enter かボタンで送る。
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229
            && (event.ctrlKey || event.metaKey || !window.matchMedia("(hover: none) and (pointer: coarse)").matches)) {
            event.preventDefault();
            if (trimmed && !busy) onSubmit(trimmed);
          }
        }} />
      <div className="user-message-editor-buttons">
        <button type="button" className="notion-button" onClick={onCancel}>{t("Cancel")}</button>
        <button type="submit" className="notion-button notion-button-primary" disabled={!trimmed || busy}>{t("Send")}</button>
      </div>
    </form>
  );
}
