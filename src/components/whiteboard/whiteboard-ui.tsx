"use client";

import {
  Circle, Diamond, Ellipsis, Eraser, FileDown, FileUp, Frame, Grid3x3, Hand, Highlighter, ImagePlus, Lasso, LocateFixed, Magnet, Map as MapIcon,
  Maximize, Minus, MousePointer2, MoveUpRight, Pen, Redo2, Sigma, Square, StickyNote, Type, Undo2, Upload, Wand2, ZoomIn, ZoomOut, Link2, PenTool, Palette, LockOpen,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { AnswerMenu } from "@/components/answer-actions";
import { useT } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { FloatingEmojiPopover, floatingPositionFor, usePickerBackToClose, type FloatingPosition } from "@/components/emoji-picker";
import { msg } from "@/lib/i18n/translate";
import { AI_PANEL_EVENT, isAiPanelCoveringEnd } from "@/lib/note-edit-bridge";
import type { WhiteboardActions } from "@/lib/whiteboard/excalidraw-bridge";
import type { ToolbarItemId, ToolbarLayout } from "@/lib/whiteboard/toolbar-fit";
import type { PageCardPreview } from "@/lib/whiteboard/links";
import { WhiteboardStylePanel, type WhiteboardMindmapPanel, type WhiteboardStyle } from "@/components/whiteboard/whiteboard-style-panel";
import { TEMPLATE_ICONS, TEMPLATE_NAMES } from "@/components/whiteboard/whiteboard-mindmap";
import { WHITEBOARD_TEMPLATES, type WhiteboardTemplate } from "@/lib/whiteboard/templates";
import type { MentionPage } from "@/components/note-mention";

// ホワイトボードの自前の画面（ツールバー・見た目のパネル・拡大縮小・メニュー・題名）。Excalidraw の既定の画面（ui={false} で消している）の代わり。
// 文言は useT()（17 言語）。Excalidraw の操作は橋渡し（excalidraw-bridge.ts）から名前で実行する。

export type WhiteboardTool =
  | "select" | "lasso" | "hand" | "pen" | "highlighter" | "eraser" | "laser"
  | "rectangle" | "diamond" | "ellipse" | "line" | "arrow" | "text" | "sticky" | "image" | "frame";

// 自前の道具 → Excalidraw の道具。ペンと蛍光ペンはどちらも freedraw（見た目の既定値だけが違う）。
const TOOL_TYPES: Record<WhiteboardTool, string> = {
  select: "selection", lasso: "lasso", hand: "hand", pen: "freedraw", highlighter: "freedraw", eraser: "eraser", laser: "laser",
  rectangle: "rectangle", diamond: "diamond", ellipse: "ellipse", line: "line", arrow: "arrow", text: "text", sticky: "stickynote",
  image: "image", frame: "frame",
};
export const toolType = (tool: WhiteboardTool) => TOOL_TYPES[tool];

export type WhiteboardUiState = {
  tool: string;
  toolLocked: boolean;
  selectedCount: number;
  // 白板に何も無い。
  selectedTypes: string[];
  groupSelected: boolean;
  allLocked: boolean;
  editingText: boolean;
  zoom: number;
  grid: boolean;
  snap: boolean;
  penMode: boolean;
  penDetected: boolean;
  viewBackgroundColor: string;
  link: string | null;
  // 押したロック中の要素（またはグループ）の ID。
  lockedTarget: string | null;
  // 単一選択中またはクリックしたロック中の AI 生成画像要素の ID。
  reportableImageId: string | null;
  // 単一選択中で未ロックの数式ラベル要素の ID。
  editableFormulaId: string | null;
  // 単一選択中のページカードが指すページ ID。
  selectedPageCardId: string | null;
  style: WhiteboardStyle;
};

const TOOL_LABELS: Record<WhiteboardTool, string> = {
  select: msg("Select"), lasso: msg("Lasso select"), hand: msg("Hand (pan)"), pen: msg("Pen"), highlighter: msg("Highlighter"), eraser: msg("Eraser"),
  laser: msg("Laser pointer"), rectangle: msg("Rectangle"), diamond: msg("Diamond"), ellipse: msg("Ellipse"), line: msg("Line"), arrow: msg("Arrow"),
  text: msg("Text"), sticky: msg("Sticky note"), image: msg("Image"), frame: msg("Frame"),
};
// Excalidraw と同じ 1 文字のショートカット（キーは Excalidraw が処理する。ここは表示だけ）。
const TOOL_KEYS: Partial<Record<WhiteboardTool, string>> = {
  select: "V", hand: "H", pen: "P", eraser: "E", laser: "K", rectangle: "R", diamond: "D", ellipse: "O", line: "L", arrow: "A", text: "T", sticky: "N", image: "9", frame: "F",
};
const TOOL_ICONS: Record<WhiteboardTool, ReactNode> = {
  select: <MousePointer2 size={18} />, lasso: <Lasso size={18} />, hand: <Hand size={18} />, pen: <Pen size={18} />, highlighter: <Highlighter size={18} />,
  eraser: <Eraser size={18} />, laser: <Wand2 size={18} />, rectangle: <Square size={18} />, diamond: <Diamond size={18} />, ellipse: <Circle size={18} />,
  line: <Minus size={18} />, arrow: <MoveUpRight size={18} />, text: <Type size={18} />, sticky: <StickyNote size={18} />, image: <ImagePlus size={18} />,
  frame: <Frame size={18} />,
};
const SHAPES: WhiteboardTool[] = ["rectangle", "diamond", "ellipse"];

export type WhiteboardChromeProps = {
  ui: WhiteboardUiState;
  // ペンと蛍光ペンのどちらで描いているか（どちらも Excalidraw では freedraw）。
  drawMode: "pen" | "highlighter" | null;
  editable: boolean;
  embedded: boolean;
  compact: boolean;
  // 下の道具のツールバーに並べる道具と「その他」へ移した道具（キャンバスの幅で決まる。toolbar-fit.ts）。
  toolbar: ToolbarLayout;
  showTitle: boolean;
  theme: "light" | "dark";
  actions: WhiteboardActions | null;
  title: string;
  icon: string | null;
  onTitleChange: (title: string) => void;
  onIconChange: (icon: string | null) => void;
  onSelectTool: (tool: WhiteboardTool) => void;
  onLink: () => void;
  onOpenLink: (link: string) => void;
  // ロック中の要素（またはグループ）を解除して選ぶ。
  onUnlock: (target: string) => void;
  onInsertPageCard: () => void;
  onInsertFormula: () => void;
  onEditFormula?: (elementId: string) => void;
  selectedPageCard?: PageCardPreview | "missing" | null;
  onGenerateImage: () => void;
  onExport: (format: "png" | "svg" | "pdf") => void;
  onImportPdf: () => void;
  onFitToContent: () => void;
  onCanvasBackground: (color: string) => void;
  onPenMode: (penMode: boolean) => void;
  onAskAi?: () => void;
  onTurnIntoImage?: () => void;
  onReportImage?: (elementId: string) => void;
  readonlyReportImageId?: string | null;
  onInsertTemplate: (template: WhiteboardTemplate) => void;
  // 思考マップの節を 1 つ選んでいるときの操作（見た目のパネルに出す）。
  mindmap: WhiteboardMindmapPanel | null;
  minimapOpen: boolean;
  onToggleMinimap: () => void;
  // 表示中の範囲に図形が 1 つも無いとき「内容に戻る」を出す。
  contentHidden: boolean;
  busy: string | null;
  pages?: MentionPage[];
  aiSlot?: ReactNode;
  minimap?: ReactNode;
};

function subscribeAiPanel(onStoreChange: () => void) {
  window.addEventListener(AI_PANEL_EVENT, onStoreChange);
  return () => window.removeEventListener(AI_PANEL_EVENT, onStoreChange);
}

export function WhiteboardChrome(props: WhiteboardChromeProps) {
  const { ui, editable, compact } = props;
  const t = useT();
  const aiPanelCoversEnd = useSyncExternalStore(subscribeAiPanel, isAiPanelCoveringEnd, () => false);
  // 描く道具を選んだまま同じボタンをもう一度押すと、見た目のパネルを畳む（もう一度で戻す）。道具を替えたら元に戻す。
  const activeTool = activeToolOf(ui, props.drawMode);
  const [panelHiddenFor, setPanelHiddenFor] = useState<WhiteboardTool | null>(null);
  if (panelHiddenFor && panelHiddenFor !== activeTool) setPanelHiddenFor(null);
  const onToolButton = (tool: WhiteboardTool) => {
    if (tool === activeTool && isDrawingTool(ui.tool) && ui.selectedCount === 0 && !ui.editingText) {
      setPanelHiddenFor((current) => (current === tool ? null : tool));
      return;
    }
    props.onSelectTool(tool);
  };
  // 広い画面では終了側（LTR は右・RTL は左）に AI パネルが重なる位置で開いている間だけスタイルパネルを一時的に隠す。
  const hideSidePanel = !compact && aiPanelCoversEnd;
  const toolPanel = isDrawingTool(ui.tool) && !(panelHiddenFor && panelHiddenFor === activeTool);
  const showEditablePanel = !hideSidePanel && editable && (ui.selectedCount > 0 || toolPanel) && !ui.editingText;
  const reportOnlyImageId = !hideSidePanel && !showEditablePanel && !ui.editingText
    ? (ui.reportableImageId ?? (!editable ? props.readonlyReportImageId ?? null : null))
    : null;
  return <>
    {props.showTitle && <WhiteboardTitle {...props} />}
    <WhiteboardMenu {...props} />
    {editable && <WhiteboardToolbar {...props} onToolButton={onToolButton} />}
    {showEditablePanel && <WhiteboardStylePanel ui={ui} drawMode={props.drawMode} compact={compact} theme={props.theme}
      // AI の入口は 1 つ：右下の AI ボタン（aiSlot、選んだ要素を自動で添付）がある画面では出さず、ボタンのない分割表示だけパネルに出す。
      actions={props.actions} onLink={props.onLink} onOpenLink={props.onOpenLink} onAskAi={props.aiSlot ? undefined : props.onAskAi}
      onTurnIntoImage={props.onTurnIntoImage} reportImageId={ui.reportableImageId} onReportImage={props.onReportImage}
      editableFormulaId={ui.editableFormulaId} onEditFormula={props.onEditFormula}
      selectedPageCard={props.selectedPageCard}
      mindmap={props.mindmap} />}
    {reportOnlyImageId && props.onReportImage && <WhiteboardStylePanel ui={ui} drawMode={props.drawMode} compact={compact} theme={props.theme}
      actions={props.actions} onLink={props.onLink} onOpenLink={props.onOpenLink}
      reportImageId={reportOnlyImageId} onReportImage={props.onReportImage} reportOnly />}
    {!hideSidePanel && editable && ui.editingText && <WhiteboardStylePanel ui={ui} drawMode={props.drawMode} compact={compact} theme={props.theme} actions={props.actions} onLink={props.onLink} onOpenLink={props.onOpenLink} textOnly />}
    <WhiteboardZoomBar {...props} />
    {props.minimapOpen && props.minimap}
    {editable && ui.lockedTarget && <button type="button" className="whiteboard-unlock" onClick={() => props.onUnlock(ui.lockedTarget!)}>
      <LockOpen size={15} aria-hidden="true" /><span>{t("Unlock")}</span>
    </button>}
    {props.contentHidden && <button type="button" className="whiteboard-back-to-content" onClick={props.onFitToContent}>
      <LocateFixed size={15} aria-hidden="true" /><WhiteboardText text={msg("Back to content")} />
    </button>}
    {props.busy && <div className="whiteboard-busy" role="status"><span className="whiteboard-spinner" aria-hidden="true" />{props.busy}</div>}
    {props.aiSlot && <div className="whiteboard-ai-slot">{props.aiSlot}</div>}
  </>;
}

function WhiteboardText({ text }: { text: string }) {
  const t = useT();
  return <span>{t(text)}</span>;
}

// 描く道具（見た目のパネルを出す）。選択・手のひら・消しゴム・レーザーは出さない。
export function isDrawingTool(tool: string) {
  return !["selection", "lasso", "hand", "eraser", "laser", "image"].includes(tool);
}

function activeToolOf(ui: WhiteboardUiState, drawMode: WhiteboardChromeProps["drawMode"]): WhiteboardTool | null {
  if (ui.tool === "freedraw") return drawMode === "highlighter" ? "highlighter" : "pen";
  const found = (Object.keys(TOOL_TYPES) as WhiteboardTool[]).find((tool) => TOOL_TYPES[tool] === ui.tool && tool !== "pen" && tool !== "highlighter");
  return found ?? null;
}

function ToolButton({ tool, active, onSelect, label }: { tool: WhiteboardTool; active: boolean; onSelect: (tool: WhiteboardTool) => void; label?: string }) {
  const t = useT();
  const key = TOOL_KEYS[tool];
  const name = label ?? t(TOOL_LABELS[tool]);
  return <button type="button" className={`whiteboard-tool${active ? " is-active" : ""}`} aria-pressed={active} aria-label={name}
    title={key ? `${name} — ${key}` : name} onClick={() => onSelect(tool)} data-tool={tool}>
    {TOOL_ICONS[tool]}
  </button>;
}

function WhiteboardToolbar({ ui, drawMode, toolbar, onSelectTool, onToolButton, onLink, onInsertPageCard, onInsertFormula, onGenerateImage, onInsertTemplate }: WhiteboardChromeProps & {
  // ツールバーの道具のボタンを押したとき（選択中の描く道具をもう一度押すと、見た目のパネルを畳む）。メニューから選ぶときは onSelectTool。
  onToolButton: (tool: WhiteboardTool) => void;
}) {
  const t = useT();
  const active = activeToolOf(ui, drawMode);
  const [shape, setShape] = useState<WhiteboardTool>("rectangle");
  const shown = active && SHAPES.includes(active) ? active : shape;
  const menuId = useId();
  const [menu, setMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement; kind: "shapes" | "image" | "more" } | null>(null);
  // AnswerMenu は onClose が変わると開き直す（フォーカスが先頭へ飛ぶ）ので、作り直さない。
  const close = useCallback(() => setMenu(null), []);
  const pick = (tool: WhiteboardTool) => { close(); if (SHAPES.includes(tool)) setShape(tool); onSelectTool(tool); };
  const open = (kind: "shapes" | "image" | "more") => (event: React.MouseEvent<HTMLButtonElement>) =>
    setMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, kind });
  // 幅に入り切らない道具は「その他」へ（toolbar-fit.ts）。「その他」のボタンはいつも見える。
  const folded = new Set(toolbar.folded);
  // 「その他」の中の道具：投げ縄（いつも）と、入り切らなかった道具（図形は 3 種、画像はアップロード）。
  const moreTools: WhiteboardTool[] = ["lasso", ...toolbar.folded.flatMap((id): WhiteboardTool[] => id === "shapes" ? SHAPES : id === "equation" ? [] : [id])];
  // 選んでいる道具が「その他」の中にあるときは「その他」のボタンを選択中の見た目にする。
  const moreActive = active !== null && moreTools.includes(active);
  const item = (id: ToolbarItemId) => {
    if (id === "shapes") return <button key={id} type="button" className={`whiteboard-tool has-caret${active && SHAPES.includes(active) ? " is-active" : ""}`} aria-haspopup="menu" aria-expanded={menu?.kind === "shapes"}
      aria-label={t("Shapes")} title={t("Shapes")} onClick={(event) => { if (active && SHAPES.includes(active)) open("shapes")(event); else onSelectTool(shown); }}
      onContextMenu={(event) => { event.preventDefault(); open("shapes")(event as unknown as React.MouseEvent<HTMLButtonElement>); }}>
      {TOOL_ICONS[shown]}<span className="whiteboard-caret" aria-hidden="true" onClick={(event) => { event.stopPropagation(); open("shapes")(event as unknown as React.MouseEvent<HTMLButtonElement>); }} />
    </button>;
    if (id === "image") return <button key={id} type="button" className={`whiteboard-tool has-caret${active === "image" || menu?.kind === "image" ? " is-active" : ""}`}
      aria-haspopup="menu" aria-expanded={menu?.kind === "image"} aria-label={t("Image")} title={`${t("Image")} — 9`} data-tool="image"
      onClick={open("image")}>
      {TOOL_ICONS.image}<span className="whiteboard-caret" aria-hidden="true" />
    </button>;
    if (id === "equation") return <button key={id} type="button" className="whiteboard-tool" aria-label={t("Equation")} title={t("Equation")} data-tool="formula" onClick={onInsertFormula}>
      <Sigma size={18} />
    </button>;
    return <ToolButton key={id} tool={id} active={active === id} onSelect={onToolButton} />;
  };
  return <div className="whiteboard-toolbar" role="toolbar" aria-label={t("Whiteboard tools")} data-viewport-ui="bottom">
    {toolbar.visible.map((id, index) => index === toolbar.dividerBefore
      ? [<span key="divider" className="whiteboard-toolbar-divider" aria-hidden="true" />, item(id)]
      : item(id))}
    <button type="button" className={`whiteboard-tool${moreActive ? " is-active" : ""}`} aria-haspopup="menu" aria-expanded={menu?.kind === "more"} aria-label={t("More tools")} title={t("More tools")} data-tool="more" onClick={open("more")}>
      <Ellipsis size={18} />
    </button>
    {menu && <AnswerMenu id={menuId} label={menu.kind === "shapes" ? t("Shapes") : menu.kind === "image" ? t("Image") : t("More tools")} className="whiteboard-menu" anchor={menu.anchor} trigger={menu.trigger} focusLast={false} onClose={close}>
      {menu.kind === "shapes" ? SHAPES.map((tool) => <button key={tool} type="button" role="menuitemradio" aria-checked={active === tool} className="chat-menu-item" onClick={() => pick(tool)}>
        {TOOL_ICONS[tool]}<span className="flex-1">{t(TOOL_LABELS[tool])}</span>{TOOL_KEYS[tool] && <kbd className="whiteboard-kbd">{TOOL_KEYS[tool]}</kbd>}
      </button>) : menu.kind === "image" ? <>
        <button type="button" role="menuitem" className="chat-menu-item" onClick={() => pick("image")}>
          <Upload size={16} aria-hidden="true" /><span className="flex-1">{t("Upload image")}</span><kbd className="whiteboard-kbd">9</kbd>
        </button>
        <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { close(); onGenerateImage(); }}>
          <ImagePlus size={16} aria-hidden="true" /><span className="flex-1">{t("Generate an image")}</span>
        </button>
      </> : <>
        {moreTools.map((tool) => <button key={tool} type="button" role="menuitemradio" aria-checked={active === tool} className="chat-menu-item" onClick={() => pick(tool)}>
          {TOOL_ICONS[tool]}<span className="flex-1">{t(TOOL_LABELS[tool])}</span>{TOOL_KEYS[tool] && <kbd className="whiteboard-kbd">{TOOL_KEYS[tool]}</kbd>}
        </button>)}
        <hr className="chat-menu-divider" />
        {/* ツールバーに出ている画像（アップロード・生成）・数式のボタンと同じ操作は、ここに重ねて出さない。 */}
        {folded.has("image") && <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { close(); onGenerateImage(); }}><ImagePlus size={18} aria-hidden="true" /><span className="flex-1">{t("Generate an image")}</span></button>}
        {folded.has("equation") && <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { close(); onInsertFormula(); }}><Sigma size={18} aria-hidden="true" /><span className="flex-1">{t("Equation")}</span></button>}
        <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { close(); onInsertPageCard(); }}><PageKindIcon kind="note" size={18} /><span className="flex-1">{t("Link to a page")}</span></button>
        {ui.selectedCount > 0 && <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { close(); onLink(); }}><Link2 size={18} /><span className="flex-1">{t("Add link")}</span></button>}
        <hr className="chat-menu-divider" />
        <div className="notes-menu-label">{t("Templates")}</div>
        {WHITEBOARD_TEMPLATES.map((template) => <button key={template} type="button" role="menuitem" className="chat-menu-item" onClick={() => { close(); onInsertTemplate(template); }}>
          {TEMPLATE_ICONS[template]}<span className="flex-1">{t(TEMPLATE_NAMES[template])}</span>
        </button>)}
      </>}
    </AnswerMenu>}
  </div>;
}

function WhiteboardZoomBar({ ui, editable, compact, actions, onFitToContent, minimapOpen, onToggleMinimap }: WhiteboardChromeProps) {
  const t = useT();
  const run = (name: string) => () => { actions?.run(name); };
  return <div className="whiteboard-zoombar" data-viewport-ui="bottom">
    {editable && <div className="whiteboard-group">
      <button type="button" className="whiteboard-tool" aria-label={t("Undo")} title={`${t("Undo")} — Ctrl+Z`} onClick={run("undo")}><Undo2 size={17} className="rtl-mirror" /></button>
      <button type="button" className="whiteboard-tool" aria-label={t("Redo")} title={`${t("Redo")} — Ctrl+Y`} onClick={run("redo")}><Redo2 size={17} className="rtl-mirror" /></button>
    </div>}
    <div className="whiteboard-group">
      <button type="button" className="whiteboard-tool" aria-label={t("Zoom out")} title={t("Zoom out")} onClick={run("zoomOut")}><ZoomOut size={17} /></button>
      <button type="button" className="whiteboard-zoom-value" aria-label={t("Reset zoom")} title={t("Reset zoom")} onClick={run("resetZoom")}>{Math.round(ui.zoom * 100)}%</button>
      <button type="button" className="whiteboard-tool" aria-label={t("Zoom in")} title={t("Zoom in")} onClick={run("zoomIn")}><ZoomIn size={17} /></button>
      {!compact && <button type="button" className="whiteboard-tool" aria-label={t("Fit to screen")} title={`${t("Fit to screen")} — Shift+1`} onClick={onFitToContent}><Maximize size={16} /></button>}
      <button type="button" className={`whiteboard-tool${minimapOpen ? " is-active" : ""}`} aria-pressed={minimapOpen} aria-label={t("Minimap")} title={t("Minimap")} onClick={onToggleMinimap}><MapIcon size={16} /></button>
    </div>
  </div>;
}

function WhiteboardMenu({ ui, editable, embedded, onExport, onImportPdf, onFitToContent, actions, onCanvasBackground, onPenMode }: WhiteboardChromeProps) {
  const t = useT();
  const id = useId();
  const [menu, setMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement } | null>(null);
  // AnswerMenu は onClose が変わると開き直す（グリッドの切り替えなどでフォーカスが先頭へ飛ぶ）ので、作り直さない。
  const close = useCallback(() => setMenu(null), []);
  const run = (action: () => void) => () => { close(); action(); };
  return <div className="whiteboard-topbar-end" data-viewport-ui="top">
    <button type="button" className="whiteboard-tool" aria-label={t("Whiteboard options")} title={t("Whiteboard options")} aria-haspopup="menu" aria-expanded={!!menu}
      onClick={(event) => setMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget })}>
      <Ellipsis size={18} />
    </button>
    {menu && <AnswerMenu id={id} label={t("Whiteboard options")} className="whiteboard-menu" anchor={menu.anchor} trigger={menu.trigger} focusLast={false} onClose={close}>
      <div className="notes-menu-label">{t("Export")}</div>
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(() => onExport("png"))}><FileDown size={16} aria-hidden="true" />{t("Export as PNG")}</button>
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(() => onExport("svg"))}><FileDown size={16} aria-hidden="true" />{t("Export as SVG")}</button>
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(() => onExport("pdf"))}><FileDown size={16} aria-hidden="true" />{t("Export as PDF")}</button>
      {editable && <>
        <hr className="chat-menu-divider" />
        <button type="button" role="menuitem" className="chat-menu-item" onClick={run(onImportPdf)}><FileUp size={16} aria-hidden="true" />{t("Import PDF")}</button>
        <hr className="chat-menu-divider" />
        <MenuToggle icon={<Grid3x3 size={16} aria-hidden="true" />} label={t("Show grid")} checked={ui.grid} onToggle={() => actions?.run("gridMode")} />
        <MenuToggle icon={<Magnet size={16} aria-hidden="true" />} label={t("Snap to objects")} checked={ui.snap} onToggle={() => actions?.run("objectsSnapMode")} />
        {(ui.penDetected || embedded) && <MenuToggle icon={<PenTool size={16} aria-hidden="true" />} label={t("Draw with stylus only")} checked={ui.penMode} onToggle={() => onPenMode(!ui.penMode)} />}
        <div className="notes-menu-label"><Palette size={13} aria-hidden="true" className="inline-block me-1" />{t("Canvas color")}</div>
        <CanvasColors current={ui.viewBackgroundColor} onPick={(color) => onCanvasBackground(color)} />
      </>}
      <hr className="chat-menu-divider" />
      <button type="button" role="menuitem" className="chat-menu-item" onClick={run(onFitToContent)}><LocateFixed size={16} aria-hidden="true" />{t("Back to content")}</button>
    </AnswerMenu>}
  </div>;
}

const CANVAS_COLORS = ["#ffffff", "#f8f9fa", "#f5faff", "#fffce8", "#fdf8f6"];
function CanvasColors({ current, onPick }: { current: string; onPick: (color: string) => void }) {
  const t = useT();
  return <div className="whiteboard-swatches whiteboard-menu-swatches" role="radiogroup" aria-label={t("Canvas color")}>
    {CANVAS_COLORS.map((color) => <button key={color} type="button" role="menuitemradio" aria-checked={current.toLowerCase() === color} className="whiteboard-swatch"
      style={{ background: color }} aria-label={color} title={color} onClick={() => onPick(color)} />)}
  </div>;
}

function MenuToggle({ icon, label, checked, onToggle }: { icon: ReactNode; label: string; checked: boolean; onToggle: () => void }) {
  return <button type="button" role="menuitemcheckbox" aria-checked={checked} className="chat-menu-item notes-menu-toggle" onClick={onToggle}>
    {icon}<span className="flex-1">{label}</span><span className="notes-menu-switch" data-on={checked} aria-hidden="true" />
  </button>;
}

// 左上の題名とアイコン（ノートの題名と同じく、ここで変える）。
function WhiteboardTitle({ title, icon, editable, onTitleChange, onIconChange }: WhiteboardChromeProps) {
  const t = useT();
  const [draft, setDraft] = useState(title === "Untitled" ? "" : title);
  // アイコンの選択は、ほかのパネルの下に隠れないよう画面の一番上に浮かべる（document.body に出す）。
  const [picker, setPicker] = useState<FloatingPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const editing = useRef(false);
  usePickerBackToClose(picker !== null, () => setPicker(null));
  useEffect(() => { if (!editing.current) setDraft(title === "Untitled" ? "" : title); }, [title]);
  return <div className="whiteboard-title" data-viewport-ui="top">
    <button ref={triggerRef} type="button" className="whiteboard-title-icon" disabled={!editable} aria-label={t("Change icon")} title={t("Change icon")}
      aria-haspopup="dialog" aria-expanded={picker !== null} onClick={(event) => setPicker(picker ? null : floatingPositionFor(event.currentTarget.getBoundingClientRect()))}>
      <NoteIcon icon={icon} fallback={<PageKindIcon kind="whiteboard" size={16} />} />
    </button>
    <input className="whiteboard-title-input" value={draft} readOnly={!editable} placeholder={t("Untitled")} aria-label={t("Whiteboard title")} maxLength={200}
      onFocus={() => { editing.current = true; }}
      onBlur={() => { editing.current = false; }}
      onChange={(event) => { setDraft(event.target.value); onTitleChange(event.target.value); }}
      // 日本語・中国語の変換中の Enter / Esc は確定・取り消しなので、入力欄を離れない。
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        if (event.key === "Enter" || event.key === "Escape") { event.preventDefault(); event.currentTarget.blur(); }
      }} />
    {picker && <FloatingEmojiPopover position={picker} trigger={triggerRef} current={icon} allowUpload onChange={(next) => { onIconChange(next); setPicker(null); }} onClose={() => setPicker(null)} />}
  </div>;
}

