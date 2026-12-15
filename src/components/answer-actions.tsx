"use client";

import { Check, Copy, Download, Ellipsis, FileCheck2, FilePlus2, Flag, GitBranch, LoaderCircle, RefreshCw, RotateCw, Workflow } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "@/components/answer-actions.css";
import {
  answerSave, clearAnswerSaves, finishAnswerSave, isCurrentAnswerSave, renameAnswerSave, SAVING_ANSWER, startAnswerSave, subscribeAnswerSaves,
} from "@/lib/answer-save-state";
import type { AnswerSource, ConversationMessage } from "@/lib/answer-export";
import { chunkLoadErrorMessage, isChunkLoadFailedMessage, reloadPage } from "@/lib/chunk-load-error";
import { writeClipboardText } from "@/lib/clipboard";
import { useBackToClose } from "@/lib/use-back-to-close";
import { watchMenuDismiss } from "@/lib/menu-dismiss";
import { menuPosition } from "@/lib/menu-position";
import { useT } from "@/components/i18n-provider";
import { localizeSystemText, msg, type Translate } from "@/lib/i18n/translate";
import { VersionNav, useTurnBusy, type TurnActions } from "@/components/turn-actions";
import type { MessageVersions } from "@/lib/chat-branches";
import { isSavedMessageId } from "@/lib/chat-message-sync";
import { useDiagramJob } from "@/components/draw-diagram-dialog";
import { diagramKey } from "@/lib/draw-diagram-jobs";
import { markWorkspacePageListMutated } from "@/lib/workspace-page-list";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";
export { isSavedMessageId };
type Props = {
  sources?: ReactNode;
  messageId: string;
  renderKey?: string;
  savedPageId?: string;
  // この回答の Markdown。コピーとノート保存に使い、ダウンロードは会話全体を別途読み込む。
  content: string;
  sessionId: string;
  conversationTitle: string;
  // 再生成でできた別の版。あれば「‹ 2/3 ›」を出す。
  versions?: MessageVersions;
  // 再生成・分岐・版の切り替え。会話が返答中（useTurnBusy）の間は押せない。
  actions?: TurnActions;
};

type AnswerExportModule = Pick<
  typeof import("@/lib/answer-export"),
  "answerConversationUrl" | "answerFileName" | "answerToNoteContent" | "conversationToMarkdownFile" | "isStoredMessageId"
>;
const defaultImportAnswerExport = (): Promise<AnswerExportModule> => import("@/lib/answer-export");
let importAnswerExport: () => Promise<AnswerExportModule> = defaultImportAnswerExport;
let answerExportPromise: Promise<AnswerExportModule> | null = null;
let loadedAnswerExport: AnswerExportModule | null = null;

// ノート保存・会話ダウンロード用の変換（answer-export.ts）は初回表示では読み込まず、メニューを開いた時や操作時に動的に読み込む。
// 同時呼び出しは 1 本の Promise を共有し、読み込み失敗時はキャッシュを消す（失敗した読み込みの Promise は覚えない）。
function loadAnswerExport(): Promise<AnswerExportModule> {
  if (loadedAnswerExport) return Promise.resolve(loadedAnswerExport);
  if (!answerExportPromise) {
    const pending = importAnswerExport().then(
      (mod) => {
        loadedAnswerExport = mod;
        return mod;
      },
      (error) => {
        if (answerExportPromise === pending) answerExportPromise = null;
        throw error;
      },
    );
    answerExportPromise = pending;
  }
  return answerExportPromise;
}

function preloadAnswerExport() {
  void loadAnswerExport().catch(() => undefined);
}

// テスト用: 動的読み込みの差し替えと保存状態・キャッシュの初期化。
export function setAnswerExportLoaderForTests(loader?: () => Promise<AnswerExportModule>) {
  importAnswerExport = loader ?? defaultImportAnswerExport;
  answerExportPromise = null;
  loadedAnswerExport = null;
}

export function resetAnswerSaveStateForTests() {
  clearAnswerSaves();
}

const SAVE_FAILED = msg("Could not save to page. Try again.");

function saveErrorMessage(status: number, data: Record<string, unknown>) {
  if (status === 413) return msg("This answer is too large to save as a note.");
  if (status === 400 && typeof data.error === "string" && data.error) return data.error;
  return SAVE_FAILED;
}

type SaveAnswerMeta = {
  t: Translate;
  origin: string;
  sessionId: string;
  messageId: string;
  conversationTitle: string;
  savedAt: Date;
};

// 回答から新しいノートを 1 つ作る。サーバーが本文を検証し直す。成功したら一覧に加わるよう "notefable:page-created" を投げる。
async function saveAnswer(key: string, content: string, meta: SaveAnswerMeta): Promise<{ ok: true | "pending" } | { ok: false; message: string }> {
  const identityRev = getIdentityRevision();
  if (!isIdentityCurrent(identityRev)) return { ok: "pending" };
  // 同じ回答の保存がすでに進行中なら、何もしない（成功とは扱わない）。
  const pending = startAnswerSave(key);
  if (!pending) return { ok: "pending" };
  try {
    const { answerConversationUrl, answerToNoteContent, isStoredMessageId } = loadedAnswerExport ?? await loadAnswerExport();
    if (!isCurrentAnswerSave(pending) || !isIdentityCurrent(identityRev)) return { ok: "pending" };
    const source: AnswerSource = {
      conversationTitle: meta.conversationTitle,
      conversationUrl: answerConversationUrl(meta.origin, meta.sessionId, meta.messageId),
      savedAt: meta.savedAt,
    };
    const { title, blocks } = answerToNoteContent(content, source, meta.t);
    let response: Response;
    try {
      response = await fetch("/api/pages", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title, icon: null, cover: null, coverPosition: null, blocks,
          answerSource: isStoredMessageId(meta.messageId) ? { sessionId: meta.sessionId, messageId: meta.messageId } : undefined,
        }),
        // 応答が来ないまま「保存中」で止まらないよう、時間で打ち切って再試行できる状態に戻す。
        signal: AbortSignal.timeout(30000),
      });
    } finally {
      if (isCurrentAnswerSave(pending) && isIdentityCurrent(identityRev)) markWorkspacePageListMutated();
    }
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!isIdentityCurrent(identityRev)) return { ok: "pending" };
    const page = data.page as { id?: unknown } | undefined;
    if (!response.ok || typeof page?.id !== "string" || !page.id) {
      if (!finishAnswerSave(pending)) return { ok: "pending" };
      return { ok: false, message: saveErrorMessage(response.status, data) };
    }
    if (!finishAnswerSave(pending, page.id)) return { ok: "pending" };
    window.dispatchEvent(new CustomEvent("notefable:page-created", { detail: page }));
    return { ok: true };
  } catch (caught) {
    if (!isIdentityCurrent(identityRev) || !finishAnswerSave(pending)) return { ok: "pending" };
    // 変換のコードをダウンロードできなかったときは、同じページでやり直しても読めないので再読み込みを勧める。
    return { ok: false, message: chunkLoadErrorMessage(caught, SAVE_FAILED) };
  }
}

// Blob の object URL から .md をダウンロードさせる。ダウンロードが始まったあとで URL を解放する。
function downloadText(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
}

const STATUS_MS = 2000;

// サイドバーと同じメニューの見た目と、Android の「戻る」で閉じる挙動を使う。
// 「…」ボタンから開くメニュー。回答の操作とノートのページメニューが同じものを使う。
export function AnswerMenu({ id, anchor, trigger, focusLast, onClose, children, label, className = "" }: {
  id: string; anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean; onClose: () => void; children: ReactNode; label?: string; className?: string;
}) {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  useBackToClose(true, onClose);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    dialog.showModal();
    // キーボードが下がるなどで画面の高さが変わると、押したボタンの位置もずれる。そのずれの分だけ出す位置を動かす
    // （右クリックの位置から開くメニューもあるので、ボタンの位置そのものではなく、開いたときからの移動量を使う）。
    const triggerStart = trigger.getBoundingClientRect();
    const currentAnchor = () => {
      if (!trigger.isConnected || (!triggerStart.width && !triggerStart.height)) return anchor;
      const now = trigger.getBoundingClientRect();
      if (!now.width && !now.height) return anchor;
      return new DOMRect(anchor.x + now.left - triggerStart.left, anchor.y + now.top - triggerStart.top, anchor.width, anchor.height);
    };
    const position = () => {
      const bounds = dialog.getBoundingClientRect();
      const { left, top } = menuPosition(currentAnchor(), bounds, { width: window.innerWidth, height: window.innerHeight }, document.documentElement.dir === "rtl");
      dialog.style.left = `${left}px`;
      dialog.style.top = `${top}px`;
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(dialog);
    const items = dialog.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"]):not(:disabled)');
    items[focusLast ? items.length - 1 : 0]?.focus({ preventScroll: true });
    // 外側のスクロールと幅の変化で閉じる。高さだけの変化（キーボードが下がったときなど）では閉じずに位置を合わせ直す。
    const stopWatching = watchMenuDismiss({
      isInside: (target) => target instanceof Node && dialog.contains(target),
      onClose,
      reposition: position,
    });
    return () => {
      observer.disconnect();
      stopWatching();
      dialog.close();
      if (trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, [anchor, trigger, focusLast, onClose]);

  function keyboard(event: KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"]):not(:disabled)'));
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }

  // .sidebar-row-actions 等の hover 表示コンテナ配下で showModal() すると、親が inert になって
  // pointer-events: none / opacity: 0 を継承しメニューごと操作不能になるため、body 直下へポータルする。
  const dialog = <dialog ref={ref} id={id} aria-label={label ?? t("Answer options")} className={`chat-actions-menu answer-actions-menu ${className}`}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const bounds = event.currentTarget.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}>
    <div role="menu" aria-label={label ?? t("Answer options")} onKeyDown={keyboard}>{children}</div>
  </dialog>;
  return typeof document !== "undefined" ? createPortal(dialog, document.body) : dialog;
}

// 通報する AI の内容：チャットの回答、AI の提案カード（ページの編集・新規の案）、AI が書いたページ。
export type ReportTarget = { messageId: string } | { proposalId: string } | { pageId: string };

// AI の回答・AI が作った内容を開発者に通報する（Google Play の AI 生成コンテンツのポリシー）。理由は任意。送った内容は運営者のメールに届く。
export function ReportDialog({ target, onClose }: { target: ReportTarget; onClose: () => void }) {
  const answer = "messageId" in target;
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [sent, setSent] = useState(false);
  const close = () => { if (busy) return false; onClose(); };
  useBackToClose(true, close);
  useEffect(() => { ref.current?.showModal(); }, []);

  async function send() {
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/reports", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...target, reason: reason.trim() }),
      });
      const data = await response.json().catch(() => null) as { error?: unknown } | null;
      if (!response.ok) throw new Error(typeof data?.error === "string" && data.error ? data.error : msg("Could not send the report."));
      setSent(true); setBusy(false);
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : msg("Could not send the report."));
      setBusy(false);
    }
  }

  return <dialog ref={ref} aria-labelledby={titleId} className="notes-dialog answer-report-dialog"
    onCancel={(event) => { event.preventDefault(); close(); }}>
    {sent ? <div role="status">
      <h2 id={titleId} className="text-base font-semibold">{answer ? t("Report this answer") : t("Report AI content")}</h2>
      <p className="mt-2 text-sm text-[var(--notion-muted)]">{t("Report sent. Thank you.")}</p>
      <div className="mt-5 flex justify-end">
        <button type="button" autoFocus className="notion-button notion-button-primary" onClick={onClose}>{t("Done")}</button>
      </div>
    </div> : <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <h2 id={titleId} className="text-base font-semibold">{answer ? t("Report this answer") : t("Report AI content")}</h2>
      <p className="mt-2 text-sm text-[var(--notion-muted)]">{answer
        ? t("Tell us what’s wrong with this answer. It is sent to the NoteFable team together with your question.")
        : t("Tell us what’s wrong with this AI content. It is sent to the NoteFable team together with the content.")}</p>
      <textarea autoFocus value={reason} maxLength={1000} disabled={busy} onChange={(event) => setReason(event.target.value)}
        placeholder={t("What’s wrong? (optional)")} aria-label={t("What’s wrong? (optional)")} className="notes-dialog-input answer-report-reason" />
      {error && <p role="alert" className="mt-2 text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="notion-button" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
        <button type="submit" disabled={busy} className="notion-button notion-button-primary">{busy ? t("Sending…") : t("Send report")}</button>
      </div>
    </form>}
  </dialog>;
}

// コピーや保存の操作行が出ない AI の出力（画像だけの回答、ノートの AI アシスタントの返事）にも、報告と出典を出す。
export function ReportAnswerButton({ messageId, sources, navigation }: { messageId: string; sources?: ReactNode; navigation?: ReactNode }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!isSavedMessageId(messageId)) return sources || navigation ? <div className="answer-actions">{navigation}{sources}</div> : null;
  return (
    <div className="answer-actions" role="group" aria-label={t("Answer actions")}>
      {navigation}
      <button type="button" className="answer-action" onClick={() => setOpen(true)} aria-label={t("Report answer")} title={t("Report answer")}>
        <Flag size={16} strokeWidth={1.9} />
      </button>
      {sources}
      {open && <ReportDialog target={{ messageId }} onClose={() => setOpen(false)} />}
    </div>
  );
}

// メニューの「再生成」「新しいチャットで分岐」。会話が返答中の間は押せない。
// 返答中かどうかはメニューを開いている間だけここで読む（返答の開始・終了で、全部の回答の操作の行を描き直さない）。
function TurnBranchMenuItems({ messageId, actions, onClose }: { messageId: string; actions: TurnActions; onClose: () => void }) {
  const t = useT();
  const busy = useTurnBusy();
  return <>
    <button type="button" role="menuitem" className="chat-menu-item" aria-disabled={busy}
      onClick={() => { if (busy) return; onClose(); actions.regenerate(messageId); }}>
      <RefreshCw size={16} aria-hidden="true" />{t("Regenerate")}
    </button>
    <button type="button" role="menuitem" className="chat-menu-item" aria-disabled={busy}
      onClick={() => { if (busy) return; onClose(); actions.branch(messageId); }}>
      <GitBranch size={16} aria-hidden="true" />{t("Branch in new chat")}
    </button>
  </>;
}

// コピーの隣で保存し、同じ場所から保存したノートを開く。
export function AnswerActions({ messageId, renderKey, savedPageId, sources, content, sessionId, conversationTitle, versions, actions }: Props) {
  const t = useT();
  const key = `${sessionId}\n${messageId}`;
  const localKey = renderKey && renderKey !== messageId ? `${sessionId}\n${renderKey}` : null;
  const save = useSyncExternalStore(subscribeAnswerSaves,
    () => answerSave(key, savedPageId) ?? (localKey ? answerSave(localKey) : undefined), () => savedPageId);
  useEffect(() => {
    if (localKey) renameAnswerSave(localKey, key);
  }, [localKey, key]);
  const savedLink = useRef<HTMLAnchorElement>(null);
  const trackSaveFocus = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    // React replaces the button with a real link. Keep keyboard focus there
    // only if the user stayed on the control throughout the save.
    return () => {
      if (document.activeElement === node) queueMicrotask(() => savedLink.current?.focus({ preventScroll: true }));
    };
  }, []);
  // 「画成図」の要求（保存済みの回答で、メインのチャットのときだけ）。作成中はメニューの項目にも出す。
  const hasAnswer = !!content.trim();
  const canDraw = hasAnswer && !!actions && isSavedMessageId(messageId);
  const diagram = useDiagramJob(canDraw ? diagramKey({ type: "answer", sessionId, messageId }) : null);
  // 押した直後だけアイコンを ✓ にする操作と、スクリーンリーダー向けの通知。
  const [done, setDone] = useState<"copy" | "download" | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState<{ action: "copy" | "download" | "save"; message: string } | null>(null);
  const chunkFailed = isChunkLoadFailedMessage(error?.message);
  const [downloading, setDownloading] = useState(false);
  const downloadLock = useRef(false);
  const [menu, setMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [reporting, setReporting] = useState(false);
  const menuId = useId();
  const closeMenu = useCallback(() => setMenu(null), []);
  const alive = useRef(true);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  function announce(message: string, action: "copy" | "download" | null = null) {
    clearTimeout(timer.current);
    setStatus(message);
    setDone(action);
    timer.current = setTimeout(() => {
      setStatus("");
      setDone(null);
    }, STATUS_MS);
  }

  async function copy() {
    setError(null);
    const copied = await writeClipboardText(content);
    if (!alive.current) return;
    if (copied) announce(t("Copied"), "copy");
    else setError({ action: "copy", message: t("Could not copy. Select the text and copy it instead.") });
  }

  async function download() {
    if (downloadLock.current) return;
    downloadLock.current = true;
    setDownloading(true);
    setError(null);
    try {
      // 履歴取得と並行して変換モジュールを読み込む（メニュー開閉時の先読みが終わっていれば同期で使う）。
      const exportPromise = loadedAnswerExport ? null : loadAnswerExport();
      exportPromise?.catch(() => undefined);
      // 押した回答の位置や画面内のキャッシュによらず、この会話の保存済み履歴を全部取得する。
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages`, {
        cache: "no-store", signal: AbortSignal.timeout(30000),
      });
      const data = await response.json() as { messages?: ConversationMessage[] };
      if (!response.ok || !Array.isArray(data.messages) || !data.messages.length) throw new Error(t("Conversation unavailable"));
      if (!alive.current) return;
      const exporter = loadedAnswerExport ?? await exportPromise!;
      if (!alive.current) return;
      const exportSource = { conversationTitle, conversationUrl: exporter.answerConversationUrl(window.location.origin, sessionId), savedAt: new Date() };
      downloadText(exporter.answerFileName(conversationTitle.trim() || "conversation"), exporter.conversationToMarkdownFile(data.messages, exportSource));
      closeMenu();
      announce(t("Conversation downloaded"), "download");
    } catch (caught) {
      if (alive.current) setError({
        action: "download",
        message: chunkLoadErrorMessage(caught, msg("Could not download the conversation. Try again.")),
      });
    } finally {
      downloadLock.current = false;
      if (alive.current) setDownloading(false);
    }
  }

  async function saveToNotes() {
    // 保存中・保存済みは追加の作成を要求しない。
    if (save) return;
    setError(null);
    // ボタンを押した時点の会話のタイトルと日時で、どこから保存したかを残す。
    const result = await saveAnswer(key, content, {
      t,
      origin: window.location.origin,
      sessionId,
      messageId,
      conversationTitle,
      savedAt: new Date(),
    });
    if (!alive.current) return;
    if (result.ok === "pending") return;
    if (result.ok) announce(t("Saved to page"));
    else setError({ action: "save", message: result.message });
  }

  function openMenu(trigger: HTMLButtonElement, focusLast: boolean) {
    preloadAnswerExport();
    setMenu({ anchor: trigger.getBoundingClientRect(), trigger, focusLast });
  }

  function openNote(event: MouseEvent<HTMLAnchorElement>, pageId: string) {
    // 修飾キー付きや中ボタンは、リンクとして新しいタブで開かせる。
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    window.dispatchEvent(new CustomEvent("notefable:open-note", { detail: { id: pageId } }));
  }

  const saving = save === SAVING_ANSWER;
  const retry = !save && error?.action === "save";
  const reload = retry && chunkFailed;
  const saveLabel = saving ? t("Saving…") : reload ? t("Reload page") : retry ? t("Retry saving to page") : t("Save to page");
  const saveCaption = (full: string, short: string) => <>
    <span className="answer-save-label" data-width={t("Save to page")} aria-hidden="true">{full}</span>
    <span className="answer-save-short" data-width={t("Save")} aria-hidden="true">{short}</span>
  </>;

  return (
    <div className="answer-actions" role="group" aria-label={t("Answer actions")}>
      {versions && actions && <VersionNav versions={versions} onShow={actions.showVersion} />}
      <div className="answer-main-actions">
        {hasAnswer && <button type="button" className="answer-action" onClick={() => void copy()} aria-label={t("Copy answer")} title={t("Copy answer")}>
          {done === "copy" ? <Check size={16} strokeWidth={2} /> : <Copy size={16} strokeWidth={1.9} />}
        </button>}
        {typeof save === "string" ? (
          <a ref={savedLink} className="answer-action answer-save" title={t("Open saved page")} aria-label={t("Open saved page")}
            href={`/?view=pages&page=${encodeURIComponent(save)}`} onClick={event => openNote(event, save)}>
            <FileCheck2 size={16} strokeWidth={1.9} aria-hidden="true" />
            {saveCaption(t("Open page"), t("Open"))}
          </a>
        ) : hasAnswer && (
          <button ref={trackSaveFocus} type="button" className="answer-action answer-save" title={saveLabel} aria-label={saveLabel}
            aria-disabled={saving} aria-busy={saving} onClick={reload ? reloadPage : () => void saveToNotes()}>
            {saving ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
              : retry ? <RotateCw size={16} aria-hidden="true" /> : <FilePlus2 size={16} strokeWidth={1.9} aria-hidden="true" />}
            {saveCaption(retry && !reload ? t("Retry") : saveLabel, saving || retry ? "" : t("Save"))}
          </button>
        )}
        <button type="button" className="answer-action" aria-label={t("More answer options")} title={t("More options")}
          aria-haspopup="menu" aria-expanded={!!menu} aria-controls={menuId}
          onClick={event => openMenu(event.currentTarget, false)}
          onKeyDown={event => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            openMenu(event.currentTarget, event.key === "ArrowUp");
          }}>
          <Ellipsis size={18} strokeWidth={1.9} />
        </button>
      </div>
      {sources}
      {menu && <AnswerMenu id={menuId} anchor={menu.anchor} trigger={menu.trigger} focusLast={menu.focusLast} onClose={closeMenu}>
        {/* 作り直しと分岐は、保存済みの回答にだけ出す。会話が返答中の間は押せない。 */}
        {actions && isSavedMessageId(messageId) && <TurnBranchMenuItems messageId={messageId} actions={actions} onClose={closeMenu} />}
        {/* 押したらすぐ始め、進み具合の窓を開く。進行中なら同じ要求の窓を開き直す（二重に作らない）。 */}
        {canDraw && <button type="button" role="menuitem" className="chat-menu-item" aria-busy={diagram?.status === "working"}
          onClick={() => { closeMenu(); actions?.drawDiagram(sessionId, messageId); }}>
          {diagram?.status === "working" ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> : <Workflow size={16} aria-hidden="true" />}
          {diagram?.status === "working" ? t("Drawing a diagram…") : t("Draw as diagram")}
        </button>}
        {!downloading && error?.action === "download" && chunkFailed ? <button type="button" role="menuitem" className="chat-menu-item" onClick={reloadPage}>
          <RotateCw size={16} aria-hidden="true" />{t("Reload page")}
        </button> : <button type="button" role="menuitem" className="chat-menu-item" aria-disabled={downloading} aria-busy={downloading} onClick={() => void download()}>
          {downloading ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> : <Download size={16} aria-hidden="true" />}
          {downloading ? t("Downloading…") : t("Download conversation")}
        </button>}
        {isSavedMessageId(messageId) && <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { closeMenu(); setReporting(true); }}>
          <Flag size={16} aria-hidden="true" />{t("Report answer")}
        </button>}
        <span role="status" aria-live="polite" className="sr-only">{status}</span>
        {error && <p role="alert" className="answer-menu-error">{localizeSystemText(error.message, t)}</p>}
      </AnswerMenu>}
      {!menu && <span role="status" aria-live="polite" className="sr-only">{status}</span>}
      {!menu && error && <span role="alert" className="answer-actions-error">{localizeSystemText(error.message, t)}</span>}
      {reporting && <ReportDialog target={{ messageId }} onClose={() => setReporting(false)} />}
    </div>
  );
}
