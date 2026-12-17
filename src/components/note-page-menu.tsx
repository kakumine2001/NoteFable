"use client";

import { Check, ClipboardCopy, Copy, Download, Ellipsis, FilePlus2, Flag, FolderInput, Globe, History, LoaderCircle, Lock, Presentation, Star, StarOff, Trash2, Upload, Workflow } from "lucide-react";
import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { AnswerMenu, ReportDialog } from "@/components/answer-actions";
import { useDiagramJob } from "@/components/draw-diagram-dialog";
import { diagramKey } from "@/lib/draw-diagram-jobs";
import { useSlidesJobState } from "@/components/slides-wizard";
import { useT } from "@/components/i18n-provider";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import {
  AI_CREATION_INTENT_HANDLERS,
  NOTE_HISTORY_INTENT_HANDLERS,
  preloadAiCreationDialogs,
  preloadNoteHistoryDialog,
  preloadPageDialogs,
} from "@/lib/lazy-dialogs";
import { pageKindFeatures, pageKindOf } from "@/lib/page-kinds";
import { isPageShared, pageSettingsOf, type NotePageFont, type NotePageSettings, type NotePageSummary } from "@/types/notes";

const FONTS: { key: NotePageFont; label: string }[] = [
  { key: "default", label: msg("Default") }, { key: "serif", label: msg("Serif") }, { key: "mono", label: msg("Mono") },
];

// 切り替え（小さな文字・全幅・ロック）。Notion と同じく右端にスイッチを出す。
function ToggleItem({ icon, label, checked, onToggle }: { icon?: ReactNode; label: string; checked: boolean; onToggle: () => void }) {
  return <button type="button" role="menuitemcheckbox" aria-checked={checked} className="chat-menu-item notes-menu-toggle" onClick={onToggle}>
    {icon}<span className="flex-1">{label}</span><span className="notes-menu-switch" data-on={checked} aria-hidden="true" />
  </button>;
}

// ノートの上部バーの「…」（Notion のページメニュー）。
// グループ順：お気に入り・ロック → スタイル（書体・小さい文字・全幅、ノートだけ）→ 放映・公開共有 →
// 変更履歴・複製・サブページ・移動 → AI 変換（画成図・スライド生成、ノートだけ）→ 取り込み・書き出し → AI 報告・ゴミ箱。
// ページの種類で出す項目を変える（PAGE_KIND_FEATURES）。
// AI が内容を書いたページ（aiUpdatedAt あり）には「AI の内容を報告」を出す（Google Play の AI 生成コンテンツのポリシー）。
export function NotePageMenu({ page, busy, error, onSettings, onPresent, onExportSlides, slidesReady = true, onShare, onHistory, onFavorite, onDuplicate, onAddSubpage, onDrawDiagram, onGenerateSlides, onImportPptx, onMove, onCopyMarkdown, onExport, onTrash }: {
  page: NotePageSummary;
  busy: boolean;
  error: string;
  onSettings: (settings: Partial<NotePageSettings>) => void;
  onPresent?: () => void;
  onExportSlides?: (format: "pdf" | "pdf-notes" | "png" | "pptx") => void;
  slidesReady?: boolean;
  onShare?: () => void;
  onHistory?: () => void;
  onFavorite: (favorite: boolean) => void;
  onDuplicate: () => void;
  onAddSubpage: () => void;
  onDrawDiagram?: () => void;
  onGenerateSlides?: () => void;
  onImportPptx?: () => void;
  onMove: () => void;
  onCopyMarkdown?: () => boolean | void | Promise<boolean | void>;
  onExport?: () => void;
  onTrash: () => void;
}) {
  const t = useT();
  const id = useId();
  const [menu, setMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [reporting, setReporting] = useState(false);
  const [copiedTick, setCopiedTick] = useState(0);
  useEffect(() => {
    if (!copiedTick) return;
    const timer = window.setTimeout(() => setCopiedTick(0), 1800);
    return () => window.clearTimeout(timer);
  }, [copiedTick]);
  const settings = pageSettingsOf(page);
  const kind = pageKindOf(page);
  const features = pageKindFeatures(kind);
  const canPresent = Boolean(onPresent && (kind === "note" || kind === "slides"));
  const canShare = Boolean(onShare && features.publicShare);
  const shared = canShare && isPageShared(page);
  const canDraw = Boolean(onDrawDiagram && kind === "note");
  const diagram = useDiagramJob(canDraw ? diagramKey({ type: "note", pageId: page.id }) : null);
  const canGenerate = Boolean(onGenerateSlides && kind === "note");
  const generating = useSlidesJobState(canGenerate ? `note:${page.id}` : null) === "working";
  const canImportPptx = Boolean(onImportPptx && kind === "slides");
  const canSlidesExport = Boolean(onExportSlides && kind === "slides");
  const canCopyMarkdown = Boolean(onCopyMarkdown && features.markdownExport);
  const canExport = Boolean(onExport && features.markdownExport);
  const close = useCallback(() => setMenu(null), []);
  // 操作を選んだらメニューを閉じてから実行する（ダイアログ・画面遷移と重ならないように）。
  const run = (action: () => void) => () => { close(); action(); };
  const openMenu = (anchor: DOMRect, trigger: HTMLButtonElement, focusLast: boolean) => {
    if (onHistory) void preloadNoteHistoryDialog();
    if (canDraw || canGenerate || canImportPptx) void preloadAiCreationDialogs();
    // 共有・移動・ゴミ箱へ（確認）の小窓。移動とゴミ箱へは必ずメニューにある。
    void preloadPageDialogs();
    setMenu({ anchor, trigger, focusLast });
  };
  return <>
    <button type="button" className="notion-icon-button grid" disabled={busy} aria-label={t("Page options")} title={t("Page options")}
      aria-haspopup="menu" aria-expanded={!!menu} aria-controls={id}
      onClick={(event) => openMenu(event.currentTarget.getBoundingClientRect(), event.currentTarget, false)}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        openMenu(event.currentTarget.getBoundingClientRect(), event.currentTarget, event.key === "ArrowUp");
      }}>
      <Ellipsis size={20} />
    </button>
    {menu && <AnswerMenu id={id} label={t("Page options")} className="notes-page-menu" anchor={menu.anchor} trigger={menu.trigger} focusLast={menu.focusLast} onClose={close}>
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(() => onFavorite(!page.favoritedAt))}>
        {page.favoritedAt ? <StarOff size={16} aria-hidden="true" /> : <Star size={16} aria-hidden="true" />}
        {page.favoritedAt ? t("Remove from Favorites") : t("Add to Favorites")}
      </button>
      <ToggleItem icon={<Lock size={16} aria-hidden="true" />} label={t("Lock page")} checked={settings.locked} onToggle={() => onSettings({ locked: !settings.locked })} />
      {features.typography && <>
        <hr className="chat-menu-divider" />
        <div className="notes-menu-label">{t("Style")}</div>
        <div className="notes-menu-fonts">
          {FONTS.map((font) => <button key={font.key} type="button" role="menuitemradio" aria-checked={settings.font === font.key}
            className={`notes-menu-font notes-font-${font.key}`} onClick={() => onSettings({ font: font.key })}>
            <span className="notes-menu-font-sample" aria-hidden="true">Ag</span>{t(font.label)}
          </button>)}
        </div>
        <ToggleItem label={t("Small text")} checked={settings.smallText} onToggle={() => onSettings({ smallText: !settings.smallText })} />
        <ToggleItem label={t("Full width")} checked={settings.fullWidth} onToggle={() => onSettings({ fullWidth: !settings.fullWidth })} />
      </>}
      {(canPresent || canShare) && <>
        <hr className="chat-menu-divider" />
        {canPresent && onPresent && (
          <button type="button" role="menuitem" className="chat-menu-item" disabled={!slidesReady} onClick={run(onPresent)}>
            <Presentation size={16} aria-hidden="true" />{t("Present")}
          </button>
        )}
        {canShare && onShare && (
          <button type="button" role="menuitem" className={`chat-menu-item${shared ? " is-active" : ""}`} aria-haspopup="dialog" onClick={run(onShare)}>
            <Globe size={16} aria-hidden="true" />{t("Share")}
          </button>
        )}
      </>}
      <hr className="chat-menu-divider" />
      {onHistory && (
        <button type="button" role="menuitem" className="chat-menu-item" aria-haspopup="dialog" {...NOTE_HISTORY_INTENT_HANDLERS} onClick={run(onHistory)}>
          <History size={16} aria-hidden="true" />{t("Version history")}
        </button>
      )}
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(onDuplicate)}><Copy size={16} aria-hidden="true" />{t("Duplicate")}</button>
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(onAddSubpage)}><FilePlus2 size={16} aria-hidden="true" />{t("Add a page inside")}</button>
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(onMove)}><FolderInput size={16} aria-hidden="true" />{t("Move to")}</button>
      {(canDraw || canGenerate) && <>
        <hr className="chat-menu-divider" />
        {canDraw && onDrawDiagram && <button type="button" role="menuitem" className="chat-menu-item" aria-busy={diagram?.status === "working"} {...AI_CREATION_INTENT_HANDLERS} onClick={run(onDrawDiagram)}>
          {diagram?.status === "working" ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> : <Workflow size={16} aria-hidden="true" />}
          {diagram?.status === "working" ? t("Generating whiteboard…") : t("Generate whiteboard")}
        </button>}
        {canGenerate && onGenerateSlides && <button type="button" role="menuitem" className="chat-menu-item" aria-haspopup="dialog" aria-busy={generating} {...AI_CREATION_INTENT_HANDLERS} onClick={run(onGenerateSlides)}>
          {generating ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> : <Presentation size={16} aria-hidden="true" />}
          {generating ? t("Generating slides…") : t("Generate slides")}
        </button>}
      </>}
      {(canImportPptx || canSlidesExport || canCopyMarkdown || canExport) && <>
        <hr className="chat-menu-divider" />
        {canImportPptx && onImportPptx && <button type="button" role="menuitem" className="chat-menu-item" aria-haspopup="dialog" {...AI_CREATION_INTENT_HANDLERS} onClick={run(onImportPptx)}>
          <Upload size={16} aria-hidden="true" />{t("Import PowerPoint")}
        </button>}
        {canSlidesExport && onExportSlides && <>
          <button type="button" role="menuitem" className="chat-menu-item" disabled={!slidesReady} onClick={run(() => onExportSlides("pdf"))}><Download size={16} aria-hidden="true" />{t("Export PDF")}</button>
          <button type="button" role="menuitem" className="chat-menu-item" disabled={!slidesReady} onClick={run(() => onExportSlides("pdf-notes"))}><Download size={16} aria-hidden="true" />{t("Export PDF with speaker notes")}</button>
          <button type="button" role="menuitem" className="chat-menu-item" disabled={!slidesReady} onClick={run(() => onExportSlides("png"))}><Download size={16} aria-hidden="true" />{t("Export PNG images")}</button>
          <button type="button" role="menuitem" className="chat-menu-item" disabled={!slidesReady} onClick={run(() => onExportSlides("pptx"))}><Download size={16} aria-hidden="true" />{t("Export PowerPoint (PPTX)")}</button>
          <p className="notes-menu-note">{t("Slide transitions aren’t included in PPTX export.")}</p>
        </>}
        {canCopyMarkdown && onCopyMarkdown && <button type="button" role="menuitem" className="chat-menu-item" onClick={run(() => {
          void Promise.resolve(onCopyMarkdown()).then((ok) => {
            if (ok !== false) setCopiedTick((n) => n + 1);
          });
        })}><ClipboardCopy size={16} aria-hidden="true" />{t("Copy as Markdown")}</button>}
        {canExport && onExport && <button type="button" role="menuitem" className="chat-menu-item" onClick={run(onExport)}><Download size={16} aria-hidden="true" />{t("Export Markdown")}</button>}
      </>}
      <hr className="chat-menu-divider" />
      {page.aiUpdatedAt && <button type="button" role="menuitem" className="chat-menu-item" onClick={run(() => setReporting(true))}><Flag size={16} aria-hidden="true" />{t("Report AI content")}</button>}
      <button type="button" role="menuitem" className="chat-menu-item is-danger" onClick={run(onTrash)}><Trash2 size={16} aria-hidden="true" />{t("Move to Trash")}</button>
      {error && <p role="alert" className="answer-menu-error">{localizeSystemText(error, t)}</p>}
    </AnswerMenu>}
    <div role="status" aria-live="polite" className={copiedTick > 0 ? "notes-copy-toast" : "sr-only"}>
      {copiedTick > 0 && <><Check size={14} aria-hidden="true" /><span>{t("Copied as Markdown")}</span></>}
    </div>
    {reporting && <ReportDialog target={{ pageId: page.id }} onClose={() => setReporting(false)} />}
  </>;
}
