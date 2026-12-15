"use client";

import { Copy, Download, Ellipsis, FilePlus2, Flag, FolderInput, Globe, History, ImageIcon, LoaderCircle, Lock, Presentation, Smile, Star, StarOff, Trash2, Upload, Workflow } from "lucide-react";
import { useCallback, useId, useState, type ReactNode } from "react";
import { NoteDecorationPicker, type NoteDecoration } from "@/components/note-page-header";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { useNoteQueueSelector } from "@/lib/use-note-queue";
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

// 未保存の変更も含めて、まだない装飾だけを追加できる。分割表示の上部バーはページ切り替え用。
function AddDecorationItems({ queue, split, onAdd }: {
  queue: NoteQueueHandle;
  split: boolean;
  onAdd: (field: NoteDecoration) => void;
}) {
  const t = useT();
  const icon = useNoteQueueSelector(queue, (s) => s.content.icon);
  const cover = useNoteQueueSelector(queue, (s) => s.content.cover);
  return <>
    {split && !icon && <button type="button" role="menuitem" className="chat-menu-item" aria-haspopup="dialog" onClick={() => onAdd("icon")}>
      <Smile size={16} aria-hidden="true" />{t("Add icon")}
    </button>}
    {!cover && <button type="button" role="menuitem" className="chat-menu-item" aria-haspopup="dialog" onClick={() => onAdd("cover")}>
      <ImageIcon size={16} aria-hidden="true" />{t("Add cover")}
    </button>}
  </>;
}

// ノートの上部バーの「…」（Notion のページメニュー）。
// グループ順：お気に入り・ロック・装飾 → スタイル（書体・小さい文字・全幅、ノートだけ）→ 放映・公開共有 →
// 変更履歴・複製・サブページ・移動 → AI 変換（画成図・スライド生成、ノートだけ）→ 取り込み・書き出し → AI 報告・ゴミ箱。
// ページの種類で出す項目を変える（PAGE_KIND_FEATURES）。
// AI が内容を書いたページ（aiUpdatedAt あり）には「AI の内容を報告」を出す（Google Play の AI 生成コンテンツのポリシー）。
export function NotePageMenu({ page, queue, split = false, busy, error, onSettings, onPresent, onExportSlides, slidesReady = true, onShare, onHistory, onFavorite, onDuplicate, onAddSubpage, onDrawDiagram, onGenerateSlides, onImportPptx, onMove, onExport, onTrash }: {
  page: NotePageSummary;
  queue?: NoteQueueHandle;
  split?: boolean;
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
  onExport?: () => void;
  onTrash: () => void;
}) {
  const t = useT();
  const id = useId();
  const [menu, setMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [reporting, setReporting] = useState(false);
  const settings = pageSettingsOf(page);
  const kind = pageKindOf(page);
  const features = pageKindFeatures(kind);
  const [adding, setAdding] = useState<{ field: NoteDecoration; button: HTMLButtonElement; queue: NoteQueueHandle; generation: number } | null>(null);
  const editableNote = kind === "note" && !busy && !settings.locked && queue?.pageId === page.id ? queue : undefined;
  if (adding && adding.queue !== editableNote) setAdding(null);
  const canPresent = Boolean(onPresent && (kind === "note" || kind === "slides"));
  const canShare = Boolean(onShare && features.publicShare);
  const shared = canShare && isPageShared(page);
  const canDraw = Boolean(onDrawDiagram && kind === "note");
  const diagram = useDiagramJob(canDraw ? diagramKey({ type: "note", pageId: page.id }) : null);
  const canGenerate = Boolean(onGenerateSlides && kind === "note");
  const generating = useSlidesJobState(canGenerate ? `note:${page.id}` : null) === "working";
  const canImportPptx = Boolean(onImportPptx && kind === "slides");
  const canSlidesExport = Boolean(onExportSlides && kind === "slides");
  const canExport = Boolean(onExport && features.markdownExport);
  const close = useCallback(() => setMenu(null), []);
  // 操作を選んだらメニューを閉じてから実行する（ダイアログ・画面遷移と重ならないように）。
  const run = (action: () => void) => () => { close(); action(); };
  const openMenu = (anchor: DOMRect, trigger: HTMLButtonElement, focusLast: boolean) => {
    if (onHistory) void preloadNoteHistoryDialog();
    if (canDraw || canGenerate || canImportPptx) void preloadAiCreationDialogs();
    // 共有・移動・ゴミ箱へ（確認）の小窓。移動とゴミ箱へは必ずメニューにある。
    void preloadPageDialogs();
    setAdding(null);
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
      {editableNote && <AddDecorationItems queue={editableNote} split={split} onAdd={(field) => {
        close();
        setAdding({ field, button: menu.trigger, queue: editableNote, generation: editableNote.readCurrent().generation });
      }} />}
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
          {diagram?.status === "working" ? t("Drawing a diagram…") : t("Draw as diagram")}
        </button>}
        {canGenerate && onGenerateSlides && <button type="button" role="menuitem" className="chat-menu-item" aria-haspopup="dialog" aria-busy={generating} {...AI_CREATION_INTENT_HANDLERS} onClick={run(onGenerateSlides)}>
          {generating ? <LoaderCircle size={16} className="animate-spin" aria-hidden="true" /> : <Presentation size={16} aria-hidden="true" />}
          {generating ? t("Generating slides…") : t("Generate slides")}
        </button>}
      </>}
      {(canImportPptx || canSlidesExport || canExport) && <>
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
        {canExport && onExport && <button type="button" role="menuitem" className="chat-menu-item" onClick={run(onExport)}><Download size={16} aria-hidden="true" />{t("Export Markdown")}</button>}
      </>}
      <hr className="chat-menu-divider" />
      {page.aiUpdatedAt && <button type="button" role="menuitem" className="chat-menu-item" onClick={run(() => setReporting(true))}><Flag size={16} aria-hidden="true" />{t("Report AI content")}</button>}
      <button type="button" role="menuitem" className="chat-menu-item is-danger" onClick={run(onTrash)}><Trash2 size={16} aria-hidden="true" />{t("Move to Trash")}</button>
      {error && <p role="alert" className="answer-menu-error">{localizeSystemText(error, t)}</p>}
    </AnswerMenu>}
    {adding && editableNote && <NoteDecorationPicker field={adding.field} button={adding.button} current={null} onClose={() => setAdding(null)}
      onPatch={(patch) => {
        const { content, generation } = editableNote.readCurrent();
        if (generation === adding.generation && !content[adding.field]) editableNote.edit({ ...content, ...patch });
      }} />}
    {reporting && <ReportDialog target={{ pageId: page.id }} onClose={() => setReporting(false)} />}
  </>;
}
