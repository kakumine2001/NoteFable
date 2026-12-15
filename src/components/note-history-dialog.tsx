"use client";

import { ArrowLeft, History, RotateCcw, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { AssistantMarkdown, PREVIEW_MATH_PIPE } from "@/components/assistant-markdown";
import { displayPageTitle, isUntitledPageTitle, pageTitleClassName } from "@/lib/page-title";
import { TABLE_SEPARATOR, blocksToMarkdown, inlineMathEnd, splitTableRow } from "@/lib/note-markdown";
import { extractCanvasSegments } from "@/lib/canvas-document";
import { isCanvasKind, type CanvasKind, type PageKind } from "@/lib/page-kinds";
import dynamic from "next/dynamic";

// ホワイトボードの版の絵（Excalidraw を使うので、ホワイトボードの版を開いた時だけ読む）。
const WhiteboardThumbnail = dynamic(() => import("@/components/whiteboard/whiteboard-thumbnail"), { ssr: false });
import { useBackToClose } from "@/lib/use-back-to-close";
import { getIdentityRevision, isIdentityCurrent } from "@/lib/web-identity";
import { markWorkspacePageListMutated } from "@/lib/workspace-page-list";
import {
  getCachedNoteRevisionDetail,
  getCachedNoteRevisions,
  getDialogCacheEpoch,
  getNoteRevisionsMutationSeq,
  invalidateCachedNoteRevisions,
  setCachedNoteRevisionDetail,
  setCachedNoteRevisions,
} from "@/lib/dialog-cache";
import type { NotePage, NoteRevisionDetail, NoteRevisionReason, NoteRevisionSummary } from "@/types/notes";
import "@/components/note-trash-history.css";
import { useNow } from "@/lib/use-now";
import { useI18n, useT } from "@/components/i18n-provider";
import { createTranslator, localizeSystemText, msg, type Translate } from "@/lib/i18n/translate";
import { NoteIcon } from "@/components/note-icon";
import { TABLET_UP_MEDIA_QUERY } from "@/lib/breakpoints";

const english = createTranslator({});

export const REVISION_REASON_LABELS: Record<NoteRevisionReason, string> = { AUTO: msg("Auto-saved"), AI_EDIT: msg("Before AI edit"), RESTORE: msg("Before restore") };

// 「5 min ago」「Yesterday」。1 週間を超えたら日付。経過は切り捨て、実際より新しいとは言わない。
export function relativeTime(iso: string, now = Date.now(), t: Translate = english, tag?: string) {
  const time = new Date(iso).getTime();
  if (!Number.isFinite(time)) return "";
  const seconds = Math.floor((now - time) / 1000);
  if (seconds < 45) return t("Just now");
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return t("{count} min ago", { count: Math.max(1, minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? t("1 hour ago") : t("{count} hours ago", { count: hours });
  const days = Math.floor(hours / 24);
  if (days < 7) return days === 1 ? t("Yesterday") : t("{count} days ago", { count: days });
  return new Date(time).toLocaleDateString(tag, { month: "short", day: "numeric", year: new Date(now).getFullYear() === new Date(time).getFullYear() ? undefined : "numeric" });
}

// 履歴プレビューの表セル内にある | を、GFM にセル区切りとして読まれない形へ直す。
// コードスパン内の | は通常の \| のまま保ち、数式の中の | だけを一時文字（PREVIEW_MATH_PIPE）へ退避して KaTeX 描画前に戻す。
function previewTableCell(cell: string) {
  let out = "";
  for (let index = 0; index < cell.length; index++) {
    if (cell[index] === "\\" && index + 1 < cell.length) {
      out += cell[index] + cell[++index];
      continue;
    }
    if (cell[index] === "`") {
      let open = index;
      while (cell[open] === "`") open++;
      const run = open - index;
      let close = -1;
      for (let j = open; j < cell.length; j++) {
        if (cell[j] !== "`") continue;
        let end = j;
        while (cell[end] === "`") end++;
        if (end - j === run) { close = end; break; }
        j = end - 1;
      }
      if (close > open) {
        out += cell.slice(index, close).replaceAll("|", "\\|");
        index = close - 1;
        continue;
      }
      out += cell.slice(index, open);
      index = open - 1;
      continue;
    }
    if (cell[index] === "$") {
      const end = inlineMathEnd(cell, index);
      if (end > 0) {
        out += cell.slice(index, end).replaceAll("|", PREVIEW_MATH_PIPE);
        index = end - 1;
        continue;
      }
    }
    out += cell[index] === "|" ? "\\|" : cell[index];
  }
  return out;
}

const LIST_ITEM = /^\s*(?:[-+*]|\d+[.)])\s/;

// ホワイトボード・スライドの履歴のプレビュー：その版の本体から取り出した文字（エディターができたら、各エディターの読み取り表示に替える）。
// 種類は本体の形で分かる（スライドは slides、ホワイトボードは elements を持つ）。
function CanvasRevisionPreview({ data, kind: given }: { data: Record<string, unknown>; kind?: PageKind }) {
  const t = useT();
  // 種類はページのもの（サーバーが返す）。古いサーバーの応答だけ本体の形から決める。
  const kind: CanvasKind = isCanvasKind(given) ? given : Array.isArray(data.slides) ? "slides" : "whiteboard";
  const segments = extractCanvasSegments(kind, data);
  // ホワイトボードは絵で見せ、その下に文字を並べる。
  if (kind === "whiteboard") return <>
    <WhiteboardThumbnail data={data} />
    {segments.length > 0 && <ol className="canvas-placeholder-text mt-4" data-page-kind={kind}>{segments.map((segment, index) => <li key={`${index}:${segment.id}`}><span>{segment.text}</span></li>)}</ol>}
  </>;
  if (!segments.length) return <p className="canvas-placeholder-empty">{t("This page has no text yet.")}</p>;
  return <ol className="canvas-placeholder-text" data-page-kind={kind}>{segments.map((segment, index) => <li key={`${index}:${segment.id}`}>
    {kind === "slides" && <span className="canvas-placeholder-index" aria-hidden="true">{index + 1}</span>}<span>{segment.text}</span>
  </li>)}</ol>;
}

// プレビュー用の Markdown。blocksToMarkdown は 1 行が 1 ブロックなので、そのままだと連続した段落が 1 つに繋がる。
// コードや数式（$$）の囲みの外では行の間に空行を入れて段落を分け、連続する箇条書きだけは詰めたままにする（4 つ以上の字下げがコード扱いにならないよう、箇条書き以外は字下げを外す）。
export function previewMarkdown(blocks: unknown) {
  const out: string[] = [];
  let fence: string | null = null;
  let mathIndent: number | null = null;
  let previousItem = false;
  // 表の行（| で始まる行）は詰めたままにする。空行が入ると表として描かれない。表と表の間の空行は元のまま残る。
  let previousRow = false;
  for (const line of blocksToMarkdown(blocks, 0, undefined, { forPreview: true }).split("\n")) {
    if (fence) {
      out.push(line);
      if (line.trim() === fence) fence = null;
      continue;
    }
    if (mathIndent !== null) {
      if (line.trim() === "$$") {
        out.push("$$");
        mathIndent = null;
        previousItem = previousRow = false;
      } else {
        // 入れ子のリストの下にある $$ ブロックの字下げを外し、4 スペースのコードブロックに誤認されないようにする。
        out.push(line.slice(Math.min(mathIndent, line.search(/\S|$/))));
      }
      continue;
    }
    if (!line.trim()) { previousItem = previousRow = false; continue; }
    if (line.trim() === "$$") {
      if (out.length) out.push("");
      out.push("$$");
      mathIndent = line.search(/\S|$/);
      previousItem = previousRow = false;
      continue;
    }
    const opening = /^\s*(`{3,})/.exec(line);
    const item = !opening && LIST_ITEM.test(line);
    const row = !opening && !item && line.trimStart().startsWith("|");
    if (out.length && !(item && previousItem) && !(row && previousRow)) out.push("");
    const formatted = row && !TABLE_SEPARATOR.test(line)
      ? `| ${splitTableRow(line).map(previewTableCell).join(" | ")} |`
      : item ? line : line.trimStart();
    out.push(formatted);
    previousItem = item;
    previousRow = row;
    if (opening) fence = opening[1];
  }
  return out.join("\n");
}

type ListState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; revisions: NoteRevisionSummary[] };
type DetailState = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; revision: NoteRevisionDetail };

async function jsonRequest(url: string, init?: RequestInit, isCurrent?: () => boolean) {
  let response: Response;
  try {
    response = await fetch(url, { cache: "no-store", ...init });
  } finally {
    if ((init?.method ?? "GET").toUpperCase() !== "GET" && (isCurrent?.() ?? true)) markWorkspacePageListMutated();
  }
  const data = await response.json().catch(() => ({}));
  return { response, data };
}
const failure = (data: { error?: unknown }, fallback: string) => typeof data.error === "string" && data.error ? data.error : fallback;

// ノートの編集履歴。一覧から選んで中身を確かめ、その版へ戻す。戻す前の状態は履歴に残るので、戻した操作も取り消せる。
// getVersion は呼ぶたびにエディターが持つ現在の版を返し、flush は未保存の編集を送り切る（false なら戻さない）。
export function NoteHistoryDialog({ noteId, kind, getVersion, flush, onRestored, onClose }: {
  noteId: string;
  kind?: PageKind;
  getVersion: () => number;
  flush: () => Promise<boolean>;
  onRestored: (page: NotePage) => void;
  onClose: () => void;
}) {
  const { t, tag } = useI18n();
  const now = useNow();
  const ref = useRef<HTMLDialogElement>(null);
  const locked = useRef(false);
  const details = useRef(new Map<string, NoteRevisionDetail>());
  const requested = useRef(0);
  const userSelectedRef = useRef(false);
  const isWide = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(TABLET_UP_MEDIA_QUERY).matches;
  const [initialCache] = useState(() => {
    const revisions = getCachedNoteRevisions(noteId);
    const firstId = revisions?.[0] && isWide() ? revisions[0].id : null;
    const cachedDetail = firstId ? getCachedNoteRevisionDetail(noteId, firstId) : null;
    return { revisions, firstId, cachedDetail };
  });
  const [list, setList] = useState<ListState>(() => (
    initialCache.revisions ? { status: "ready", revisions: initialCache.revisions } : { status: "loading" }
  ));
  const [verified, setVerified] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(initialCache.firstId);
  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => { selectedIdRef.current = selectedId; }, [selectedId]);
  const [detail, setDetail] = useState<DetailState | null>(() => (
    initialCache.cachedDetail
      ? { status: "ready", revision: initialCache.cachedDetail }
      : initialCache.firstId ? { status: "loading" } : null
  ));
  const [busy, setBusy] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const [outdated, setOutdated] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useBackToClose(true, onClose);

  useEffect(() => { ref.current?.showModal(); }, []);

  const select = useCallback((id: string, userTriggered = true) => {
    if (userTriggered) userSelectedRef.current = true;
    selectedIdRef.current = id;
    setSelectedId(id);
    setRestoreError("");
    const cached = details.current.get(id) ?? getCachedNoteRevisionDetail(noteId, id);
    const request = ++requested.current;
    if (cached) {
      details.current.set(id, cached);
      setDetail({ status: "ready", revision: cached });
      return;
    }
    const epoch = getDialogCacheEpoch();
    const identityRev = getIdentityRevision();
    setDetail({ status: "loading" });
    jsonRequest(`/api/pages/${noteId}/revisions/${id}`)
      .then(({ response, data }) => {
        if (request !== requested.current || !isIdentityCurrent(identityRev)) return;
        if (!response.ok) { setDetail({ status: "error", message: failure(data, msg("Could not load this version.")) }); return; }
        const loaded = data.revision as NoteRevisionDetail;
        details.current.set(id, loaded);
        setCachedNoteRevisionDetail(noteId, id, loaded, epoch);
        setDetail({ status: "ready", revision: loaded });
      })
      .catch(() => { if (request === requested.current && isIdentityCurrent(identityRev)) setDetail({ status: "error", message: msg("Could not load this version.") }); });
  }, [noteId]);

  // 宽屏下命中版本列表缓存但最新一版详情未缓存时，与列表刷新并行拉取最新一版详情（selectedId 与 detail 已初始化）。
  useEffect(() => {
    const firstId = initialCache.firstId;
    if (!firstId || initialCache.cachedDetail) return;
    const request = ++requested.current;
    const epoch = getDialogCacheEpoch();
    jsonRequest(`/api/pages/${noteId}/revisions/${firstId}`)
      .then(({ response, data }) => {
        if (request !== requested.current) return;
        if (!response.ok) { setDetail({ status: "error", message: failure(data, msg("Could not load this version.")) }); return; }
        const loaded = data.revision as NoteRevisionDetail;
        details.current.set(firstId, loaded);
        setCachedNoteRevisionDetail(noteId, firstId, loaded, epoch);
        setDetail({ status: "ready", revision: loaded });
      })
      .catch(() => { if (request === requested.current) setDetail({ status: "error", message: msg("Could not load this version.") }); });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅首次挂载预取最新一版。
  }, []);

  useEffect(() => {
    let cancelled = false;
    const epoch = getDialogCacheEpoch();
    const mutationSeq = getNoteRevisionsMutationSeq();
    jsonRequest(`/api/pages/${noteId}/revisions`)
      .then(({ response, data }) => {
        if (cancelled) return;
        if (!response.ok) {
          requested.current += 1;
          selectedIdRef.current = null;
          setSelectedId(null);
          setDetail(null);
          setVerified(false);
          setList({ status: "error", message: failure(data, msg("Could not load the history.")) });
          return;
        }
        const revisions = data.revisions as NoteRevisionSummary[];
        setCachedNoteRevisions(noteId, revisions, epoch, mutationSeq);
        setList({ status: "ready", revisions });
        setVerified(true);
        const currentSelected = selectedIdRef.current;
        const stillExists = currentSelected ? revisions.some((entry) => entry.id === currentSelected) : false;
        // 横に並べられる広さなら、いちばん新しい版を先に見せる（スマホでは一覧から選ぶ）。
        if ((!userSelectedRef.current || !stillExists) && isWide()) {
          if (revisions[0]) {
            if (currentSelected !== revisions[0].id) select(revisions[0].id, false);
          } else {
            requested.current += 1;
            selectedIdRef.current = null;
            setSelectedId(null);
            setDetail(null);
          }
        } else if (currentSelected && !stillExists) {
          requested.current += 1;
          selectedIdRef.current = null;
          setSelectedId(null);
          setDetail(null);
        }
      })
      .catch(() => {
        if (!cancelled) {
          requested.current += 1;
          selectedIdRef.current = null;
          setSelectedId(null);
          setDetail(null);
          setVerified(false);
          setList({ status: "error", message: msg("Could not load the history.") });
        }
      });
    return () => { cancelled = true; };
  }, [noteId, attempt, select]);

  async function restore() {
    if (!selectedId || !verified || locked.current) return;
    const identityRev = getIdentityRevision();
    const sameIdentity = () => isIdentityCurrent(identityRev);
    if (!sameIdentity()) return;
    locked.current = true;
    setBusy(true);
    setRestoreError("");
    try {
      // 未保存の編集を先に保存する。保存できなければ、その編集を失わないよう戻さない。
      if (!(await flush())) {
        if (sameIdentity()) setRestoreError(msg("Your latest edits could not be saved, so nothing was restored. Resolve the save problem on the page, then try again."));
        return;
      }
      if (!sameIdentity()) return;
      const { response, data } = await jsonRequest(`/api/pages/${noteId}/revisions/${selectedId}/restore`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: getVersion() }),
      }, sameIdentity);
      if (!sameIdentity()) return;
      if (response.status === 409) {
        invalidateCachedNoteRevisions(noteId);
        setOutdated(true);
        setRestoreError(msg("This page was changed in another tab, so nothing was restored. Close this window and reopen the history to see the latest versions."));
        // 開いているノートを最新の版にそろえる（そうしないと次の保存も 409 になる）。
        if (data.page) window.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: data.page }));
        return;
      }
      if (!response.ok) { setRestoreError(failure(data, msg("Could not restore this version. Please try again."))); return; }
      invalidateCachedNoteRevisions(noteId);
      const page = data.page as NotePage;
      window.dispatchEvent(new CustomEvent("notefable:page-updated", { detail: page }));
      onRestored(page);
      onClose();
    } catch { if (sameIdentity()) setRestoreError(msg("Could not restore this version. Check your connection and try again.")); }
    finally { if (sameIdentity()) { locked.current = false; setBusy(false); } }
  }

  // 一覧は上下キーで項目間を移動できる（選択は Enter / クリック）。
  function onListKeyDown(event: KeyboardEvent<HTMLUListElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button"));
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (at < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : Math.min(buttons.length - 1, Math.max(0, at + (event.key === "ArrowDown" ? 1 : -1)));
    buttons[next]?.focus();
  }

  const revision = detail?.status === "ready" ? detail.revision : null;
  return <dialog ref={ref} aria-labelledby="note-history-title" aria-busy={list.status === "loading" || busy} className="notes-dialog note-th-dialog note-history-dialog"
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => {
      if (event.target !== event.currentTarget) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) onClose();
    }}>
    <div className="note-th-header">
      <h2 id="note-history-title" className="note-th-title"><History size={16} aria-hidden="true" />{t("Version history")}</h2>
      <button type="button" className="notion-icon-button" aria-label={t("Close version history")} title={t("Close")} onClick={onClose}><X size={16} /></button>
    </div>
    <div className="note-history-layout" data-view={selectedId ? "detail" : "list"}>
      <div className="note-history-list-pane">
        {list.status === "loading" && <p role="status" className="note-th-status">{t("Loading history…")}</p>}
        {list.status === "error" && <p role="alert" className="note-th-status">{t(list.message)}<br />
          <button type="button" className="notion-button" onClick={() => { setList({ status: "loading" }); setVerified(false); setAttempt((value) => value + 1); }}>{t("Try again")}</button></p>}
        {list.status === "ready" && !list.revisions.length && <p role="status" className="note-th-status">{t("No earlier versions yet. Versions are saved automatically while you edit, and before an AI edit is applied.")}</p>}
        {list.status === "ready" && !!list.revisions.length && <ul className="note-history-list" aria-label={t("Saved versions")} onKeyDown={onListKeyDown}>
          {list.revisions.map((entry) => <li key={entry.id}>
            <button type="button" className="note-history-item" aria-current={selectedId === entry.id} onClick={() => select(entry.id)}
              title={new Date(entry.createdAt).toLocaleString(tag)}>
              <span className="note-history-when"><span>{relativeTime(entry.createdAt, now, t, tag)}</span><span className="note-history-reason" data-reason={entry.reason}>{t(REVISION_REASON_LABELS[entry.reason])}</span></span>
              <span className={pageTitleClassName("note-th-row-meta", entry.title)}>{displayPageTitle(entry.title, t, kind ?? revision?.kind)}</span>
            </button>
          </li>)}
        </ul>}
      </div>
      <section className="note-history-preview" aria-label={t("Version preview")}>
        <div className="note-history-preview-body">
          <button type="button" className="notion-button note-history-back" onClick={() => { userSelectedRef.current = true; requested.current += 1; selectedIdRef.current = null; setSelectedId(null); setDetail(null); setRestoreError(""); }}><ArrowLeft size={15} aria-hidden="true" />{t("All versions")}</button>
          {!detail && <p className="note-history-preview-empty">{t("Select a version to preview it.")}</p>}
          {detail?.status === "loading" && <p role="status" className="note-history-preview-empty">{t("Loading version…")}</p>}
          {detail?.status === "error" && <p role="alert" className="note-history-footer-error">{t(detail.message)}</p>}
          {revision && <>
            <h3 className="note-history-preview-title">{revision.icon && <span aria-hidden="true"><NoteIcon icon={revision.icon} /></span>}<span className={isUntitledPageTitle(revision.title) ? "is-untitled" : undefined}>{displayPageTitle(revision.title, t, kind ?? revision.kind)}</span></h3>
            {revision.data ? <CanvasRevisionPreview data={revision.data} kind={revision.kind} />
              : <div className="markdown-body"><AssistantMarkdown math="dollars" content={previewMarkdown(revision.blocks) || t("_This version has no text._")} /></div>}
          </>}
        </div>
        {revision && <div className="note-history-preview-footer">
          <span className="note-history-footer-text">
            {t("{reason} · {time}. Restoring keeps your current version in the history.", { reason: t(REVISION_REASON_LABELS[revision.reason]), time: new Date(revision.createdAt).toLocaleString(tag) })}
          </span>
          <button type="button" className="notion-button notion-button-primary" disabled={busy || outdated || !verified} onClick={() => void restore()}><RotateCcw size={14} aria-hidden="true" />{busy ? t("Restoring…") : t("Restore this version")}</button>
          {restoreError && <p role="alert" className="note-history-footer-error">{localizeSystemText(restoreError, t)}</p>}
        </div>}
      </section>
    </div>
  </dialog>;
}
