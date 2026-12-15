"use client";

import { BlockNoteSchema, createCodeBlockSpec, createExtension, createHeadingBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs, getBlockInfoAtNearest, removeAndInsertBlocks, type BlockNoteEditor, type Dictionary, type PartialBlock } from "@blocknote/core";
import { codeBlockOptions, syntaxHighlighter } from "@blocknote/code-block";
import { BlockNoteView } from "@blocknote/ariakit";
import { SideMenuExtension, filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from "@blocknote/core/extensions";
import { BasicTextStyleButton, BlockColorsItem, ColorStyleButton, CreateLinkButton, DragHandleMenu, FileCaptionButton, FileDeleteButton, FileDownloadButton, FilePanel, FilePanelController, FilePreviewButton, FileRenameButton, FormattingToolbar, FormattingToolbarController, SideMenu, SideMenuController, SuggestionMenuController, TableCellMergeButton, TableColumnHeaderItem, TableRowHeaderItem, getDefaultReactSlashMenuItems, useBlockNoteEditor, useComponentsContext, useCreateBlockNote, useDictionary, useEditorState, useExtensionState, usePortalElement, useVirtualKeyboard, type DefaultReactSuggestionItem, type FilePanelProps, type SuggestionMenuProps } from "@blocknote/react";
import { CalendarDays, Check, CheckSquare, ChevronRight, Code2, Columns2, Columns3, Columns4, Copy, GripVertical, Heading1, ImagePlus, Lightbulb, ListTree, Loader2, Palette, Radical, Shapes, Sigma, Trash2, Heading2, Heading3, List, ListOrdered, Minus, Plus, Quote, Table, Text, Type, Upload } from "lucide-react";
import { Fragment, createContext, useCallback, useContext, useEffect, useImperativeHandle, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import "@blocknote/ariakit/style.css";
import { AppIcon } from "@/components/app-icon";
import { WorkspaceImageDialog } from "@/components/workspace-image-dialog";
import type { PageImage } from "@/lib/page-images";
import { createNotePageFind, notePageFindExtension } from "@/components/note-page-find";
import { hasPageFindSession, registerPageFind } from "@/lib/page-find";
import type { NoteEditorConnection } from "@/lib/note-position";
import { isRevealingNoteBlock } from "@/lib/search-reveal";
import { restoreNoteCaret, visibleNoteCaret } from "@/lib/note-caret";
import { MAX_NOTE_FILE_BYTES } from "@/lib/note-file-keys";
import { finishDetachedNoteImage, watchNoteImage, type UploadedNoteImage } from "@/lib/note-image-uploads";
import { trackPageUpload } from "@/lib/page-upload-tracker";
import { noteAnswerSource, useNoteAnswerEditor, type NoteAnswerEditor } from "@/components/note-answer-insertion";
import type { NoteQueueHandle } from "@/lib/note-save-queue";
import { MAX_NOTE_BLOCK_DEPTH, NOTE_MEDIA_TEXT_LIMITS } from "@/lib/note-document";
import { isColumnContainer } from "@/lib/note-columns";
import { flattenNoteLevel, normalizeNoteProps } from "@/lib/note-paste-format";
import { safeSlice } from "@/lib/page-ai/clip";
import { externalFilesGuard, imageOnlyHtml, isImageFileTransfer } from "@/components/note-external-files";
import { storageLimitFromUpload } from "@/lib/storage-limit-client";
import { StorageLimitError } from "@/lib/usage-plans";
import { isNodeSelectionLike } from "@/lib/note-media-interaction";
import { normalizeQuote } from "@/lib/chat-quote";
import { useTheme } from "@/lib/theme";
import { noteBlockCommands } from "@/components/note-block-commands";
import { createCalloutBlockSpec } from "@/components/note-callout";
import { canInsertColumns, columnListSpec, columnSpec, computeColumnDropPosition, imageDropReference, insertColumns, removeBlocksSafely } from "@/components/note-columns";
import { createTocBlockSpec } from "@/components/note-toc";
import { NoteIcon } from "@/components/note-icon";
import { NoteMentionContext, createMentionSpec, formatNoteDate, type MentionPage } from "@/components/note-mention";
import { dateMention, isNoteDate, localDate, notePageIdFromUrl, pageMention } from "@/lib/note-mention";
import { MathEditorProvider, canInsertInlineMath, createMathBlockSpec, isInlineMathOnlySelection, markNextMathBlockAutoOpen, markNextMathInlineAutoOpen, mathInlineSpec, toggleInlineMathSelection } from "@/components/note-math";
import { NoteWhiteboardProvider, createWhiteboardBlockSpec, markNextWhiteboardBlockAutoOpen } from "@/components/note-whiteboard";
import { NOTE_TEXT_BLOCKS, blockMatchesTarget, canConvertBlock, codeBlockText, selectedRootBlocks } from "@/lib/note-block-actions";
import { BLOCK_COLORS, NoteBlockSelectionOverlay, blockSelectionExtension, convertBlocks, duplicateBlocks, paintBlocksColor, useNoteBlockSelection, type NoteBlockEditorLike } from "@/components/note-block-selection-ui";
import { createSideMenuOffsetMiddleware, shouldHideSideMenu } from "@/lib/note-touch-drag";
import { PHONE_MEDIA_QUERY } from "@/lib/breakpoints";
import { buildNoteBlockSelection, normalizeBlockSelection, type SelectableBlock } from "@/lib/note-block-selection";
import { COLORS_DEFAULT } from "@blocknote/core";
import type { PageSelection } from "@/lib/page-ai/types";
import { nativeCanShowEditBar } from "@/lib/native-bridge";
import { focusNoteEnd, NoteEditorTail } from "@/components/note-editor-tail";
import { useNoteWritingViewport } from "@/components/note-writing-viewport";
import { useNativeEditBar } from "@/components/note-native-edit-bar";
import { TouchMediaToolbar, mediaSelectionDecorationExtension, nodeSelectionInputGuard, useTouchMediaSelection } from "@/components/note-media-interaction";
import type { NoteContent } from "@/types/notes";
import { useI18n, useT } from "@/components/i18n-provider";
import { cachedBlockNoteDictionary, fallbackBlockNoteDictionary, loadBlockNoteDictionary } from "@/lib/i18n/blocknote-locales";
import type { Locale, TextDirection } from "@/lib/i18n/locale";
import { msg } from "@/lib/i18n/translate";
import { fetchWorkspacePageList } from "@/lib/workspace-page-list";
import { withLivePageTitles } from "@/lib/live-page-titles";
import { displayPageTitle } from "@/lib/page-title";
import { PageKindIcon } from "@/components/page-kind-icon";

export function sideMenuPlacementFor(dir: TextDirection): "left-start" | "right-start" {
  return dir === "rtl" ? "right-start" : "left-start";
}

export function submenuPositionFor(dir: TextDirection): "left" | "right" {
  return dir === "rtl" ? "left" : "right";
}

function readHideSideMenu(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return shouldHideSideMenu({
    coarsePointer: window.matchMedia("(hover: none) and (pointer: coarse)").matches,
    narrowViewport: window.matchMedia(PHONE_MEDIA_QUERY).matches,
  });
}

function useHideSideMenu(): boolean {
  const [hidden, setHidden] = useState<boolean>(readHideSideMenu);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const coarseMq = window.matchMedia("(hover: none) and (pointer: coarse)");
    const narrowMq = window.matchMedia(PHONE_MEDIA_QUERY);
    const update = () => {
      setHidden(shouldHideSideMenu({ coarsePointer: coarseMq.matches, narrowViewport: narrowMq.matches }));
    };
    update();
    coarseMq.addEventListener("change", update);
    narrowMq.addEventListener("change", update);
    return () => {
      coarseMq.removeEventListener("change", update);
      narrowMq.removeEventListener("change", update);
    };
  }, []);
  return hidden === true;
}

const CODE_LANGUAGES: Record<string, { name: string; aliases?: string[] }> = codeBlockOptions.supportedLanguages;
// BlockNote は未知の言語 ID で描画時に例外を投げる。保存済みの "" や「```foo」でも落ちないよう、
// 存在確認だけ常に真にして、実際の値は normalizeCodeLanguages で Plain Text に直す。
const SAFE_CODE_LANGUAGES = new Proxy(CODE_LANGUAGES, { has: () => true });
const isKnownLanguage = (language: unknown) => typeof language === "string" && Object.hasOwn(CODE_LANGUAGES, language);

// 子ブロックまでたどり、未対応の言語を持つコードブロックを Plain Text にそろえる。
function normalizeCodeLanguages<T extends { type: string; props?: Record<string, unknown>; children?: T[] }>(blocks: T[]): T[] {
  return blocks.map((block) => ({
    ...block,
    ...(block.type === "codeBlock" && !isKnownLanguage(block.props?.language) ? { props: { ...block.props, language: "text" } } : {}),
    ...(block.children ? { children: normalizeCodeLanguages(block.children) } : {}),
  }));
}

// 入力ルールは Notion に合わせる: 「> 」はトグル、「" 」と「| 」が引用（BlockNote の既定は「> 」が引用）。
const toggleSpec: typeof defaultBlockSpecs.toggleListItem = { ...defaultBlockSpecs.toggleListItem, extensions: [...(defaultBlockSpecs.toggleListItem.extensions ?? []), createExtension({
  key: "notes-toggle-input-rule",
  inputRules: [{ find: /^>\s$/, replace: () => ({ type: "toggleListItem", props: {} }) }],
})] };
const quoteSpec: typeof defaultBlockSpecs.quote = { ...defaultBlockSpecs.quote, extensions: [createExtension({
  key: "notes-quote-input-rule",
  inputRules: [{ find: /^["“”|｜]\s$/, replace: () => ({ type: "quote", props: {} }) }],
})] };

const schema = BlockNoteSchema.create({
  blockSpecs: {
    paragraph: defaultBlockSpecs.paragraph,
    // 見出しは Notion と同じく折りたたみ（トグル見出し）にもできる。
    heading: createHeadingBlockSpec({ levels: [1, 2, 3], allowToggleHeadings: true }),
    bulletListItem: defaultBlockSpecs.bulletListItem,
    numberedListItem: defaultBlockSpecs.numberedListItem,
    checkListItem: defaultBlockSpecs.checkListItem,
    toggleListItem: toggleSpec,
    quote: quoteSpec,
    callout: createCalloutBlockSpec(),
    // 言語選択とシンタックスハイライト付きのコードブロック。未指定は Plain Text。
    codeBlock: createCodeBlockSpec({ defaultLanguage: "text", supportedLanguages: SAFE_CODE_LANGUAGES, indentLineWithTab: true }),
    divider: defaultBlockSpecs.divider,
    tableOfContents: createTocBlockSpec(),
    table: defaultBlockSpecs.table,
    // Notion の /image /file に相当。アップロードしたものだけを置ける（外部 URL の埋め込みは受け付けない）。
    image: defaultBlockSpecs.image,
    file: defaultBlockSpecs.file,
    mathBlock: createMathBlockSpec(),
    whiteboard: createWhiteboardBlockSpec(),
    // 段組み（ブロックを左右に並べる）。ブロックを他のブロックの左右へドラッグするか、/2 columns などで作る。
    columnList: columnListSpec,
    column: columnSpec,
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    mathInline: mathInlineSpec,
    mention: createMentionSpec,
  },
});

type Editor = BlockNoteEditor<typeof schema.blockSchema, typeof schema.inlineContentSchema, typeof schema.styleSchema>;
type NotePartialBlock = PartialBlock<typeof schema.blockSchema, typeof schema.inlineContentSchema, typeof schema.styleSchema>;
const replaceNoteBlocks = removeAndInsertBlocks<typeof schema.blockSchema, typeof schema.inlineContentSchema, typeof schema.styleSchema>;
const NoteImageGenContext = createContext<((blockId: string, fromTouch?: boolean) => void) | null>(null);

type BlockSelectionCtx = {
  selectedIds: string[];
  selectedIdSet: ReadonlySet<string>;
  clearSelection: () => void;
  selectBlocks: (ids: string[], anchor?: string | null) => void;
  startSelectedBlocksDrag: ReturnType<typeof useNoteBlockSelection>["startSelectedBlocksDrag"];
  onAskAi?: (selection: PageSelection) => void;
};
const BlockSelectionContext = createContext<BlockSelectionCtx | null>(null);

// パネル・画像挿入側で失敗の処理を引き受けているアップロード。
const managedUploads = new Map<string, AbortSignal | undefined>();
// ページを開き直した場合は新しいエディターへ渡す。ページ ID が同じでも別キューには渡さない。
const imageEditors = new WeakMap<NoteQueueHandle, Editor>();

// 画像・ファイルを自分のサービスへアップロードし、ブロックに入れる URL と表示名を返す。
async function uploadNoteFile(file: File, signal?: AbortSignal) {
  const form = new FormData();
  form.append("file", file);
  const response = await fetch("/api/pages/files", { method: "POST", body: form, signal });
  const data = await response.json().catch(() => null) as { url?: string; name?: string; error?: string } | null;
  // 容量の上限なら、ノートの画面に案内を出す（貼り付け・ドロップのときは、ここで投げた文がどこにも出ないため）。
  const storage = storageLimitFromUpload(response.status, data);
  if (storage) throw storage;
  // BlockNote の貼り付け・ドロップからも呼ばれるので、サーバーの文がないときも読める文を必ず入れる。
  if (!response.ok || !data?.url) throw new Error(data?.error || msg("Upload failed. Try again."));
  return { props: { url: data.url, name: data.name ?? file.name } };
}

const MOD = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

type SlashItem = DefaultReactSuggestionItem & { key?: string; hint?: string };

// Notion のスラッシュメニューに合わせ、アイコンとマークダウン記法のヒントを揃える。
const SLASH_LOOK: Record<string, { icon: ReactNode; hint?: string }> = {
  paragraph: { icon: <Type size={18} /> },
  heading: { icon: <Heading1 size={18} />, hint: "#" },
  heading_2: { icon: <Heading2 size={18} />, hint: "##" },
  heading_3: { icon: <Heading3 size={18} />, hint: "###" },
  toggle_heading: { icon: <Heading1 size={18} /> },
  toggle_heading_2: { icon: <Heading2 size={18} /> },
  toggle_heading_3: { icon: <Heading3 size={18} /> },
  toggle_list: { icon: <ChevronRight size={18} />, hint: ">" },
  callout: { icon: <Lightbulb size={18} /> },
  table: { icon: <Table size={18} /> },
  check_list: { icon: <CheckSquare size={18} />, hint: "[]" },
  bullet_list: { icon: <List size={18} />, hint: "-" },
  numbered_list: { icon: <ListOrdered size={18} />, hint: "1." },
  code_block: { icon: <Code2 size={18} />, hint: "```" },
  quote: { icon: <Quote size={18} />, hint: '"' },
  divider: { icon: <Minus size={18} />, hint: "---" },
  table_of_contents: { icon: <ListTree size={18} /> },
  math_block: { icon: <Sigma size={18} />, hint: "$$" },
  math_inline: { icon: <Radical size={18} />, hint: "$" },
  whiteboard: { icon: <Shapes size={18} /> },
  columns_2: { icon: <Columns2 size={18} /> },
  columns_3: { icon: <Columns3 size={18} /> },
  columns_4: { icon: <Columns4 size={18} /> },
};

// スラッシュメニュー・メンションメニューの選択項目を、メニュー自身のスクロール領域の中だけで見せる。
// element.scrollIntoView() は Floating UI の配置前の位置（top: 0）に反応して .notes-workspace ごと先頭へスクロールしてしまう。
export function scrollSelectedOptionIntoView(list: HTMLElement | null) {
  if (!list) return;
  const item = list.querySelector<HTMLElement>('[aria-selected="true"]');
  if (!item) return;
  const listRect = list.getBoundingClientRect();
  const itemRect = item.getBoundingClientRect();
  if (itemRect.top < listRect.top) {
    list.scrollTop += itemRect.top - listRect.top;
  } else if (itemRect.bottom > listRect.bottom) {
    list.scrollTop += itemRect.bottom - listRect.bottom;
  }
}

function SlashMenu({ items, selectedIndex, onItemClick }: SuggestionMenuProps<SlashItem>) {
  const editor = useBlockNoteEditor(schema);
  useEffect(() => {
    const view = editor.prosemirrorView;
    const onEnter = (event: InputEvent) => {
      if (!event.cancelable || event.isComposing || view.composing || !editor.getExtension(noteBlockCommands)?.active()) return;
      if (event.inputType !== "insertParagraph" && event.inputType !== "insertLineBreak") return;
      event.preventDefault();
      event.stopPropagation();
      if (selectedIndex !== undefined && items[selectedIndex]) onItemClick?.(items[selectedIndex]);
    };
    view.dom.addEventListener("beforeinput", onEnter, true);
    return () => view.dom.removeEventListener("beforeinput", onEnter, true);
  }, [editor, items, onItemClick, selectedIndex]);
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scrollSelectedOptionIntoView(listRef.current);
  }, [selectedIndex]);
  if (!items.length) return <div className="notes-slash-menu"><div className="notes-slash-empty">{t("No results")}</div></div>;
  return <div ref={listRef} className="notes-slash-menu" role="listbox" id="bn-suggestion-menu">
    {items.map((item, index) => {
      const look = item.key ? SLASH_LOOK[item.key] : undefined;
      return <div key={`${item.group}:${item.title}`}>
        {item.group && item.group !== items[index - 1]?.group && <div className="notes-slash-group">{item.group}</div>}
        <button type="button" role="option" id={`bn-suggestion-menu-item-${index}`} aria-selected={index === selectedIndex} className="notes-slash-item"
          onMouseDown={(event) => event.preventDefault()} onClick={() => onItemClick?.(item)}>
          <span className="notes-slash-icon">{look?.icon ?? item.icon}</span>
          <span className="notes-slash-title">{item.title}</span>
          {(item.hint ?? look?.hint) && <span className="notes-slash-hint">{item.hint ?? look?.hint}</span>}
        </button>
      </div>;
    })}
  </div>;
}

// スラッシュメニューから、キャレットのあるブロックに対して行う操作。
function commandItems(editor: Editor, t: ReturnType<typeof useT>): SlashItem[] {
  const current = () => editor.getTextCursorPosition().block;
  const paint = (prop: "textColor" | "backgroundColor", color: string) => () => {
    const block = current();
    // 区切り線など、その色を持てないブロックには何もしない。
    if (prop in editor.schema.blockSchema[block.type].propSchema) editor.updateBlock(block, { props: { [prop]: color } } as NotePartialBlock);
  };
  const swatch = (prop: "textColor" | "backgroundColor", color: (typeof BLOCK_COLORS)[number]["key"]) => {
    const value = color === "default" ? undefined : COLORS_DEFAULT[color][prop === "textColor" ? "text" : "background"];
    return <span className="notes-slash-swatch" style={prop === "textColor" ? { color: value } : { background: value }}>A</span>;
  };
  return [
    ...BLOCK_COLORS.map((color) => ({ title: t(color.title), group: t("Color"), aliases: [color.key, "color"], icon: swatch("textColor", color.key), onItemClick: paint("textColor", color.key) })),
    ...BLOCK_COLORS.map((color) => ({ title: t("{color} background", { color: t(color.title) }), group: t("Background color"), aliases: [`${color.key} background`, "background"],
      icon: swatch("backgroundColor", color.key), onItemClick: paint("backgroundColor", color.key) })),
    { title: t("Duplicate"), group: t("Actions"), aliases: ["duplicate", "copy"], icon: <Copy size={18} />, onItemClick: () => duplicateBlocks(editor, [current()]) },
    { title: t("Delete"), group: t("Actions"), aliases: ["delete", "remove"], icon: <Trash2 size={18} />, onItemClick: () => editor.removeBlocks([current()]) },
  ];
}

// ハンドルのブロックが選択範囲に含まれていれば選択全体を、そうでなければそのブロックだけを対象にする。
function menuTargets(editor: Editor, block: Editor["document"][number], selectionCtx: BlockSelectionCtx | null) {
  if (selectionCtx?.selectedIdSet.has(block.id)) {
    const roots = normalizeBlockSelection(editor.document as unknown as SelectableBlock[], selectionCtx.selectedIds);
    if (roots.length) return roots as unknown as Editor["document"][number][];
  }
  const selected = editor.getSelection()?.blocks ?? [];
  return selected.some((item) => item.id === block.id) ? selected : [block];
}

function MultiBlockColorsItem({ targets }: { targets: Editor["document"][number][] }) {
  const { t, dir } = useI18n();
  const editor = useBlockNoteEditor(schema);
  const Components = useComponentsContext()!;
  const portalElement = usePortalElement();
  const hasText = targets.some((block) => "textColor" in editor.schema.blockSchema[block.type].propSchema);
  const hasBg = targets.some((block) => "backgroundColor" in editor.schema.blockSchema[block.type].propSchema);
  if (!hasText && !hasBg) return null;
  if (targets.length === 1) return <BlockColorsItem>{t("Color")}</BlockColorsItem>;
  const rootList = selectedRootBlocks(targets) as unknown as SelectableBlock[];
  return (
    <Components.Generic.Menu.Root sub position={submenuPositionFor(dir)} portalElement={portalElement}>
      <Components.Generic.Menu.Trigger sub>
        <Components.Generic.Menu.Item className="bn-menu-item" subTrigger icon={<Palette size={16} />}>{t("Color")}</Components.Generic.Menu.Item>
      </Components.Generic.Menu.Trigger>
      <Components.Generic.Menu.Dropdown sub className="bn-menu-dropdown bn-color-picker-dropdown">
        {hasText && <>
          <Components.Generic.Menu.Label className="bn-menu-label">{t("Text color")}</Components.Generic.Menu.Label>
          {BLOCK_COLORS.map((color) => (
            <Components.Generic.Menu.Item key={`text:${color.key}`} className="bn-menu-item"
              icon={<span className="notes-slash-swatch" style={color.key === "default" ? undefined : { color: COLORS_DEFAULT[color.key].text }}>A</span>}
              onClick={() => paintBlocksColor(editor as NoteBlockEditorLike, rootList, "textColor", color.key)}>
              {t(color.title)}
            </Components.Generic.Menu.Item>
          ))}
        </>}
        {hasBg && <>
          {hasText && <Components.Generic.Menu.Divider />}
          <Components.Generic.Menu.Label className="bn-menu-label">{t("Background color")}</Components.Generic.Menu.Label>
          {BLOCK_COLORS.map((color) => (
            <Components.Generic.Menu.Item key={`bg:${color.key}`} className="bn-menu-item"
              icon={<span className="notes-slash-swatch" style={color.key === "default" ? undefined : { background: COLORS_DEFAULT[color.key].background }}>A</span>}
              onClick={() => paintBlocksColor(editor as NoteBlockEditorLike, rootList, "backgroundColor", color.key)}>
              {t("{color} background", { color: t(color.title) })}
            </Components.Generic.Menu.Item>
          ))}
        </>}
      </Components.Generic.Menu.Dropdown>
    </Components.Generic.Menu.Root>
  );
}

function BlockMenu() {
  const { t, dir } = useI18n();
  const editor = useBlockNoteEditor(schema);
  const Components = useComponentsContext()!;
  const portalElement = usePortalElement();
  const selectionCtx = useContext(BlockSelectionContext);
  const hovered = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block });
  const block = hovered && editor.getBlock(hovered.id);
  if (!block) return null;
  const targets = menuTargets(editor, block, selectionCtx);
  const rootTargets = selectedRootBlocks(targets);
  const inMarqueeSelection = Boolean(selectionCtx?.selectedIdSet.has(block.id));
  const hasConvertible = rootTargets.some(canConvertBlock);
  return <DragHandleMenu>
    {selectionCtx?.onAskAi && <>
      <Components.Generic.Menu.Item className="bn-menu-item" icon={<AppIcon size={16} />} onClick={() => {
        const payload = buildNoteBlockSelection(editor.document as unknown as SelectableBlock[], rootTargets.map((item) => item.id));
        if (payload) selectionCtx.onAskAi?.(payload);
      }}>
        {t("Ask NoteFable")}
      </Components.Generic.Menu.Item>
      <Components.Generic.Menu.Divider />
    </>}
    {/* 「Turn into」は文字と数式のブロックだけ（表・画像・区切り線は変換できない）。 */}
    {hasConvertible && <Components.Generic.Menu.Root sub position={submenuPositionFor(dir)} portalElement={portalElement}>
      <Components.Generic.Menu.Trigger sub>
        <Components.Generic.Menu.Item className="bn-menu-item" subTrigger icon={<Text size={16} />}>{t("Turn into")}</Components.Generic.Menu.Item>
      </Components.Generic.Menu.Trigger>
      <Components.Generic.Menu.Dropdown sub className="bn-menu-dropdown">
        {NOTE_TEXT_BLOCKS.map((target) => <Components.Generic.Menu.Item key={target.key} className="bn-menu-item"
          checked={Boolean(rootTargets[0]) && blockMatchesTarget(rootTargets[0], target)}
          onClick={() => convertBlocks(editor as NoteBlockEditorLike, target, rootTargets, inMarqueeSelection)}>{t(target.title)}</Components.Generic.Menu.Item>)}
      </Components.Generic.Menu.Dropdown>
    </Components.Generic.Menu.Root>}
    <MultiBlockColorsItem targets={rootTargets} />
    {/* 表のときだけ出る（BlockNote 側で判定）。Notion の「Header row / Header column」。 */}
    <TableRowHeaderItem>{t("Header row")}</TableRowHeaderItem>
    <TableColumnHeaderItem>{t("Header column")}</TableColumnHeaderItem>
    <Components.Generic.Menu.Divider />
    <Components.Generic.Menu.Item className="bn-menu-item" icon={<Copy size={16} />} onClick={() => duplicateBlocks(
      editor as NoteBlockEditorLike,
      rootTargets,
      inMarqueeSelection ? (newIds) => selectionCtx?.selectBlocks(newIds, newIds[0]) : undefined,
    )}>
      {t("Duplicate")}<span className="notes-menu-shortcut">{MOD}+D</span>
    </Components.Generic.Menu.Item>
    <Components.Generic.Menu.Item className="bn-menu-item" icon={<Trash2 size={16} />} onClick={() => {
      editor.transact(() => removeBlocksSafely(editor, rootTargets.map((b) => b.id)));
      if (inMarqueeSelection) selectionCtx?.clearSelection();
    }}>
      {t("Delete")}<span className="notes-menu-shortcut">Del</span>
    </Components.Generic.Menu.Item>
  </DragHandleMenu>;
}

function NoteSideMenu() {
  const { t, dir } = useI18n();
  const editor = useBlockNoteEditor(schema);
  const Components = useComponentsContext()!;
  const dict = useDictionary();
  const portalElement = usePortalElement();
  const sideMenu = editor.getExtension(SideMenuExtension);
  const hovered = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block });
  const selectionCtx = useContext(BlockSelectionContext);
  // BlockNote の SideMenuView は document capture で任意の keydown を受けてメニューを隠す（menuFrozen も見ない）。
  // Alt+クリックで上に追加しようとして Alt キーだけ押したときに「+」が消えないようにする。
  useEffect(() => {
    const keepVisibleOnAlt = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Alt" || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (sideMenu?.store.state?.show && editor.isFocused()) {
        event.stopPropagation();
      }
    };
    window.addEventListener("keydown", keepVisibleOnAlt, true);
    return () => window.removeEventListener("keydown", keepVisibleOnAlt, true);
  }, [editor, sideMenu]);
  return <SideMenu>
    <span className="contents" onMouseDown={(event) => event.preventDefault()}>
      <Components.SideMenu.Button className="bn-button" label={t("Click to add below. Alt-click to add above.")} icon={<Plus size={18} strokeWidth={1.8} />}
        onClick={(event) => {
          const block = hovered && editor.getBlock(hovered.id);
          if (!block) return;
          selectionCtx?.clearSelection();
          editor.getExtension(noteBlockCommands)?.add(block.id, event.altKey);
        }} />
    </span>
    {hovered && (
      <Components.Generic.Menu.Root
        onOpenChange={(open) => { if (open) sideMenu?.freezeMenu(); else sideMenu?.unfreezeMenu(); }}
        position={dir === "rtl" ? "right" : "left"}
        portalElement={portalElement}
      >
        <span
          className="contents"
          onPointerDownCapture={(event) => {
            if (event.button === 0 && event.pointerType !== "touch") {
              const targets = menuTargets(editor, hovered, selectionCtx);
              selectionCtx?.startSelectedBlocksDrag(event, targets.map((block) => block.id));
            }
          }}
        >
          <Components.Generic.Menu.Trigger>
            <Components.SideMenu.Button
              label={dict.side_menu.drag_handle_label}
              draggable={false}
              className="bn-button"
              icon={<GripVertical size={24} data-test="dragHandle" />}
            />
          </Components.Generic.Menu.Trigger>
        </span>
        <BlockMenu />
      </Components.Generic.Menu.Root>
    )}
  </SideMenu>;
}

// 画像・ファイルの追加パネル。Notion の「Embed link」は出さず、アップロードだけにする。
// onUploaded: アップロードしてブロックを差し替えたあと（差し替えのポップオーバーを閉じる）。
function NoteFilePanel({ onUploaded, ...props }: FilePanelProps & { onUploaded?: () => void }) {
  const t = useT();
  return <FilePanel {...props} tabs={[{ name: t("Upload"), tabPanel: <NoteUploadTab {...props} onUploaded={onUploaded} /> }]} />;
}

// ブラウザ標準の「Choose File」ではなく、アプリの見た目のボタンで選ばせる。進行中と失敗も画面に出す。
function NoteUploadTab({ blockId, onUploaded, fromTouch = false }: FilePanelProps & { onUploaded?: () => void; fromTouch?: boolean }) {
  const t = useT();
  const editor = useBlockNoteEditor(schema);
  const openImageGenForBlock = useContext(NoteImageGenContext);
  const [state, setState] = useState<{ phase: "idle" | "uploading" | "failed"; message?: string }>({ phase: "idle" });
  const block = editor.getBlock(blockId);
  if (!block) return null;
  const isImage = block.type === "image";

  async function upload(file: File | null) {
    if (!file) return;
    // 大きすぎるファイルは送る前に断る（サーバーの上限と同じ）。
    if (file.size > MAX_NOTE_FILE_BYTES) {
      setState({ phase: "failed", message: msg("That file is larger than {size} MB.") });
      return;
    }
    setState({ phase: "uploading" });
    managedUploads.set(blockId, undefined);
    try {
      // editor.uploadFile を通すので、ブロック側の「読み込み中」表示も BlockNote に任せられる。
      const result = await editor.uploadFile?.(file, blockId);
      // 待っている間にブロックが消されたら何もしない。
      if (result && editor.getBlock(blockId)) editor.updateBlock(blockId, typeof result === "string" ? { props: { url: result, name: file.name } } : result);
      // 追加のパネルはブロックが埋まると閉じるが、差し替えのパネルは開いたままなので、元の表示に戻して閉じる。
      setState({ phase: "idle" });
      onUploaded?.();
    } catch (error) {
      setState({ phase: "failed", message: error instanceof Error && error.message ? error.message : msg("Upload failed. Try again.") });
    } finally {
      managedUploads.delete(blockId);
    }
  }

  return (
    <div className="note-upload">
      <label className={`note-upload-button ${state.phase === "uploading" ? "is-busy" : ""}`}>
        {state.phase === "uploading" ? <><Loader2 size={16} className="note-upload-spin" />{t("Uploading…")}</> : <><Upload size={16} />{isImage ? t("Choose an image") : t("Choose a file")}</>}
        <input type="file" className="sr-only" accept={isImage ? "image/png,image/jpeg,image/webp,image/gif" : undefined}
          disabled={state.phase === "uploading"} onChange={(event) => { const file = event.target.files?.[0] ?? null; event.target.value = ""; void upload(file); }} />
      </label>
      {isImage && openImageGenForBlock && (
        <button
          type="button"
          className="note-upload-generate"
          disabled={state.phase === "uploading"}
          onClick={() => {
            onUploaded?.();
            openImageGenForBlock(blockId, fromTouch);
          }}
        >
          <ImagePlus size={15} aria-hidden="true" />
          <span>{t("Generate an image")}</span>
        </button>
      )}
      <p className={`note-upload-hint ${state.phase === "failed" ? "is-error" : ""}`} role={state.phase === "failed" ? "alert" : undefined}>
        {state.phase === "failed" ? t(state.message ?? "", { size: MAX_NOTE_FILE_BYTES / 1024 / 1024 }) : t("Up to 4 MB.")}
      </p>
    </div>
  );
}

// 画像・ファイルの差し替え。BlockNote 標準の「Replace」は標準のパネル（外部リンクを入れる「Embed」付き）を開くが、
// ノートは自分のサービスのファイルしか持てず（validateNoteContent）、外部リンクを入れると保存できなくなる。
// 追加のときと同じ、アップロードだけのパネルを開く（失敗や容量の上限の理由もパネルに出る）。
export function NoteFileReplaceButton() {
  const editor = useBlockNoteEditor(schema);
  const Components = useComponentsContext()!;
  const portalElement = usePortalElement();
  const dict = useDictionary();
  const [open, setOpen] = useState(false);
  const block = useEditorState({ editor, selector: () => {
    if (!editor.isEditable) return undefined;
    const selected = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
    return selected.length === 1 && (selected[0].type === "image" || selected[0].type === "file") ? selected[0] : undefined;
  } });
  if (!block) return null;
  const label = dict.formatting_toolbar.file_replace.tooltip[block.type] || dict.formatting_toolbar.file_replace.tooltip.file;
  return (
    // 閉じたらエディターへフォーカスを戻す（スマホでキーボードとツールバーが消えないように。標準のボタンと同じ）。
    <Components.Generic.Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (!next) editor.focus(); }} portalElement={portalElement}>
      <Components.Generic.Popover.Trigger>
        <Components.FormattingToolbar.Button className="bn-button" mainTooltip={label} label={label} icon={<Upload size={16} />} />
      </Components.Generic.Popover.Trigger>
      <Components.Generic.Popover.Content className="bn-popover-content bn-panel-popover" variant="panel-popover">
        <NoteFilePanel blockId={block.id} onUploaded={() => { setOpen(false); editor.focus(); }} />
      </Components.Generic.Popover.Content>
    </Components.Generic.Popover.Root>
  );
}

const NoteAskAiContext = createContext<((selection: PageSelection) => void) | null>(null);
function InlineMathToolbarButton() {
  const editor = useBlockNoteEditor(schema);
  const Components = useComponentsContext()!;
  const t = useT();
  const { allowed, active } = useEditorState({
    editor,
    selector: () => ({ allowed: canInsertInlineMath(editor), active: isInlineMathOnlySelection(editor) }),
  });
  if (!allowed) return null;
  const label = active ? t("Convert to text") : t("Inline equation");
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label={label}
      mainTooltip={label}
      isSelected={active}
      secondaryTooltip={`${MOD}+Shift+E`}
      icon={<Radical size={16} />}
      onClick={() => toggleInlineMathSelection(editor)}
    />
  );
}

function hasNonWhitespaceInRange(doc: Editor["prosemirrorState"]["doc"], from: number, to: number) {
  if (from >= to) return false;
  let found = false;
  doc.nodesBetween(from, to, (node, pos) => {
    if (found) return false;
    if (node.text) found = /\S/.test(node.text.slice(Math.max(0, from - pos), to - pos));
    return !found;
  });
  return found;
}

type ToolbarEditor = Pick<Editor, "getSelection" | "getTextCursorPosition" | "isEditable" | "prosemirrorState">;

export function readFormattingToolbarState(editor: ToolbarEditor, hasAskAi: boolean) {
  const selected = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
  const media = selected.length === 1 && (selected[0].type === "image" || selected[0].type === "file");
  const { isEditable, prosemirrorState: { selection, doc } } = editor;
  const cellSelection = "$anchorCell" in selection;
  const hasContent = selected.some((block) => block.content !== undefined);
  const showAskAi = hasAskAi && !media && hasContent && !selection.empty && !isNodeSelectionLike(selection)
    && hasNonWhitespaceInRange(doc, selection.from, selection.to);
  const showType = isEditable && selected.length > 0 && NOTE_TEXT_BLOCKS.some((target) => blockMatchesTarget(selected[0], target));
  const showLink = isEditable && hasContent && !selection.empty && !cellSelection;
  const showStyles = isEditable && hasContent;
  const showColor = isEditable && hasContent;
  const visible = media || showAskAi || showType || showLink || showStyles || showColor;
  return { selected, media, isEditable, cellSelection, hasContent, showAskAi, showType, showLink, showStyles, showColor, visible };
}

export function NoteFormattingToolbar() {
  const editor = useBlockNoteEditor(schema);
  const Components = useComponentsContext()!;
  const portalElement = usePortalElement();
  const onAskAi = useContext(NoteAskAiContext);
  const { selected, media, cellSelection, showAskAi, showType, showLink, showStyles, showColor } = useEditorState({
    editor, selector: () => readFormattingToolbarState(editor, Boolean(onAskAi)),
  });
  const t = useT();
  if (media) return <FormattingToolbar>
    <FileCaptionButton />
    <NoteFileReplaceButton />
    <FileRenameButton />
    <FileDownloadButton />
    <FilePreviewButton />
    <FileDeleteButton />
  </FormattingToolbar>;
  const groups: ReactNode[] = [];
  if (showAskAi && onAskAi) groups.push(
    <button key="ask-ai" type="button" className="notes-toolbar-ask-ai"
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => {
        const text = normalizeQuote(editor.getSelectedText());
        if (text) onAskAi({ text });
      }}>
      <AppIcon size={15} />
      <span>{t("Ask NoteFable")}</span>
    </button>,
  );
  if (showType) {
    const typeItems = NOTE_TEXT_BLOCKS.map((target) => ({
      text: t(target.title), icon: <Text size={16} />,
      // 種類の違うブロックをまとめて選択すると一致する項目がなくなり、BlockNote の Select が落ちる。
      // Notion と同じく先頭ブロックの種類を表示する。
      isSelected: !!selected[0] && blockMatchesTarget(selected[0], target),
      onClick: () => convertBlocks(editor as NoteBlockEditorLike, target, selected),
    }));
    groups.push(<Components.FormattingToolbar.Select key="type" className="bn-select" portalElement={portalElement} items={typeItems} />);
  }
  if (showLink) groups.push(<CreateLinkButton key="link" />);
  if (showStyles) groups.push(
    <Fragment key="styles">
      <BasicTextStyleButton basicTextStyle="bold" />
      <BasicTextStyleButton basicTextStyle="italic" />
      <BasicTextStyleButton basicTextStyle="underline" />
      <BasicTextStyleButton basicTextStyle="strike" />
      <BasicTextStyleButton basicTextStyle="code" />
      <InlineMathToolbarButton />
    </Fragment>,
  );
  if (showColor) groups.push(
    <Fragment key="color">
      <ColorStyleButton />
      {cellSelection && <TableCellMergeButton />}
    </Fragment>,
  );
  if (!groups.length) return null;
  return <FormattingToolbar>{groups.flatMap((group, index) => index === 0 ? [group] : [
    <span key={`sep-${index}`} className="notes-toolbar-sep" aria-hidden="true" />, group,
  ])}</FormattingToolbar>;
}

// ネイティブの編集バーにないメディア操作とセルの結合だけを残す。
function NativeMediaToolbar() {
  const editor = useBlockNoteEditor(schema);
  const action = useEditorState({ editor, selector: () => {
    const { media, isEditable, cellSelection } = readFormattingToolbarState(editor, false);
    return media ? "media" : isEditable && cellSelection ? "merge" : null;
  } });
  if (action === "media") return <NoteFormattingToolbar />;
  return action === "merge" ? <FormattingToolbar><TableCellMergeButton /></FormattingToolbar> : null;
}

export function NoteFormattingToolbarController({ nativeEditBar, hidden = false }: { nativeEditBar: boolean; hidden?: boolean }) {
  const editor = useBlockNoteEditor(schema);
  const onAskAi = useContext(NoteAskAiContext);
  // 最後の useVirtualKeyboard が外れると BlockNote がキーボードの高さ基準を 0 に戻すため、隠している間も購読を保つ。
  useVirtualKeyboard();
  const visible = useEditorState({ editor, selector: () => {
    const state = readFormattingToolbarState(editor, !nativeEditBar && Boolean(onAskAi));
    return nativeEditBar ? state.media || (state.isEditable && state.cellSelection) : state.visible;
  } });
  // 中身だけ消すと BlockNote のポップオーバーが前の表示と Escape の処理を残す。
  if (hidden || !visible) return null;
  return <FormattingToolbarController formattingToolbar={nativeEditBar ? NativeMediaToolbar : NoteFormattingToolbar} />;
}

type NoteEditorProps = {
  uploadQueue?: NoteQueueHandle;
  onAnswerEditor?: (target: NoteAnswerEditor | null) => void;
  onOpenChat?: (id: string, messageId: string) => void;
  onUploadError?: (error: string) => void;
  blocks: NoteContent["blocks"]; onChange: (blocks: NoteContent["blocks"]) => void; editable: boolean;
  embedded?: boolean;
  generateImageSignal?: number;
  onConsumeGenerateImage?: () => void;
  editorRef: NoteEditorConnection | null; onFocusTitle: () => void; onAskAi?: (selection: PageSelection) => void;
  onSelectionChange?: (selection: PageSelection | null) => void;
  workspaceRef?: RefObject<HTMLDivElement | null>;
  // 「@」で選べる自分のページ（/note-embed では渡さず、「@」を打った時に読む）と、メンションやページのリンクを押した時に開く処理。
  // onOpenPage はその場で開けたら true。false なら（古いアプリの埋め込みなど）リンクを新しいウィンドウで開く。
  // pageMentions が偽（openPage を処理できない古いアプリの埋め込み）のときは、ページのメンションを「@」の候補に出さない。
  pages?: MentionPage[]; currentPageId?: string; onOpenPage?: (id: string, reveal?: string) => boolean; pageMentions?: boolean;
};

export default function NoteEditor(props: NoteEditorProps) {
  const { t, locale } = useI18n();
  const [loaded, setLoaded] = useState<{ locale: Locale; dictionary: Dictionary } | null>(() => {
    const hit = cachedBlockNoteDictionary(locale);
    return hit ? { locale, dictionary: hit } : null;
  });
  const dictionary = loaded?.locale === locale ? loaded.dictionary : cachedBlockNoteDictionary(locale);

  useEffect(() => {
    // 描画後から effect までの間に先読みが完了しても、その描画が待機中なら必ず再描画する。
    if (dictionary) return;
    let live = true;
    void loadBlockNoteDictionary(locale)
      .then((next) => { if (live) setLoaded({ locale, dictionary: next }); })
      .catch(() => { if (live) setLoaded({ locale, dictionary: fallbackBlockNoteDictionary() }); });
    return () => { live = false; };
  }, [locale, dictionary]);

  if (!dictionary) return <p className="notes-loading">{t("Loading editor…")}</p>;
  return <NoteEditorBody key={locale} {...props} base={dictionary} />;
}

type MentionItem = DefaultReactSuggestionItem & { key?: string };

function MentionMenu({ items, selectedIndex, onItemClick }: SuggestionMenuProps<MentionItem>) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scrollSelectedOptionIntoView(listRef.current);
  }, [selectedIndex]);
  if (!items.length) return <div className="notes-slash-menu"><div className="notes-slash-empty">{t("No results")}</div></div>;
  return <div ref={listRef} className="notes-slash-menu" role="listbox" id="bn-suggestion-menu">
    {items.map((item, index) => <div key={item.key ?? index}>
      {item.group && item.group !== items[index - 1]?.group && <div className="notes-slash-group">{item.group}</div>}
      <button type="button" role="option" id={`bn-suggestion-menu-item-${index}`} aria-selected={index === selectedIndex} className="notes-slash-item"
        onMouseDown={(event) => event.preventDefault()} onClick={() => onItemClick?.(item)}>
        <span className="notes-slash-icon">{item.icon}</span>
        <span className="notes-slash-title">{item.title}</span>
        {item.subtext && <span className="notes-slash-hint">{item.subtext}</span>}
      </button>
    </div>)}
  </div>;
}

// /note-embed は一覧を持たないので、「@」やメンションのために自分で読む。
function useMentionPages(given: MentionPage[] | undefined, blocks: NoteContent["blocks"]) {
  const [fetched, setFetched] = useState<MentionPage[] | null>(null);
  const started = useRef(false);
  const loadPages = useCallback(() => {
    if (given || started.current) return;
    started.current = true;
    void fetchWorkspacePageList()
      .then((result) => {
        if (result.status === "ok") setFetched(result.pages.map(({ id, kind, title, icon }) => ({ id, kind, title, icon })));
        else started.current = false;
      })
      .catch(() => { started.current = false; });
  }, [given]);
  // ページのメンションがあるノートは、開いた時にタイトルを最新にするため読む。最初の内容だけを見る（入力のたびに全体を文字列にしない）。
  const [hasPageMention] = useState(() => !given && JSON.stringify(blocks).includes('"kind":"page"'));
  useEffect(() => { if (hasPageMention) loadPages(); }, [hasPageMention, loadPages]);
  return { pages: given ?? fetched, loadPages };
}

function NoteEditorBody({ blocks, onChange, uploadQueue, onAnswerEditor, onOpenChat, onUploadError, editable, embedded = false, generateImageSignal = 0, onConsumeGenerateImage, editorRef, onFocusTitle, onAskAi, onSelectionChange, workspaceRef, base, pages: givenPages, currentPageId, onOpenPage, pageMentions = true }: NoteEditorProps & { base: Dictionary }) {
  const { t, dir, locale } = useI18n();
  const { resolved: resolvedTheme } = useTheme();
  const { pages, loadPages } = useMentionPages(givenPages, blocks);
  const openPage = useCallback((id: string, reveal?: string) => {
    if (onOpenPage?.(id, reveal)) return;
    const params = new URLSearchParams({ view: "pages", page: id });
    if (reveal) params.set("reveal", reveal);
    window.open(`/app?${params.toString()}`, "_blank", "noopener,noreferrer");
  }, [onOpenPage]);
  // エディターの設定は最初の 1 回だけ作られるので、リンクのクリックからは最新の onOpenPage を参照で読む。
  const openPageRef = useRef(onOpenPage);
  useEffect(() => { openPageRef.current = onOpenPage; }, [onOpenPage]);
  const mentionContext = useMemo(() => ({ pages, loadPages, openPage }), [pages, loadPages, openPage]);
  const hideSideMenu = useHideSideMenu();
  const sideMenuFloatingOptions = useMemo(
    () => ({
      useFloatingOptions: {
        placement: sideMenuPlacementFor(dir),
        middleware: [createSideMenuOffsetMiddleware()],
      },
    }),
    [dir],
  );
  // 下の uploadFile から、作ったエディターを参照する（設定は作る前に渡すため）。
  const uploadEditorRef = useRef<Editor | null>(null);
  const editor = useCreateBlockNote({
    schema,
    extensions: [syntaxHighlighter, externalFilesGuard, noteBlockCommands(), blockSelectionExtension(), nodeSelectionInputGuard(), mediaSelectionDecorationExtension(), notePageFindExtension()],
    tabBehavior: "prefer-indent",
    // 表: 見出しの行・列、セルの結合と分割、セルごとの文字色・背景色（いずれも BlockNote の既定では無効）。
    tables: { headers: true, splitCells: true, cellBackgroundColor: true, cellTextColor: true },
    uploadFile: async (file: File, blockId?: string) => {
      try {
        return await uploadNoteFile(file, blockId ? managedUploads.get(blockId) : undefined);
      } catch (error) {
        // 容量の上限で断られたとき、貼り付け・ドロップで作られた空のブロック（「Loading...」のまま）は残さない。理由はノートの上の案内に出る。
        // BlockNote は貼り付け・ドロップのアップロードで投げた例外を受け止めないので、何も変えない結果を返してから、そのブロックを消す。
        // 中身のあるブロックの差し替え（Replace）は投げ直して、開いているパネルに理由を出す。
        const current = blockId ? uploadEditorRef.current?.getBlock(blockId)?.props as { url?: unknown } | undefined : undefined;
        const placeholder = current !== undefined && !current.url;
        if (error instanceof StorageLimitError && blockId && !managedUploads.has(blockId) && placeholder) {
          setTimeout(() => {
            const target = uploadEditorRef.current;
            const block = target?.getBlock(blockId);
            if (!target || !block || (block.type !== "file" && block.type !== "image") || block.props.url) return;
            if (block.children.length) target.updateBlock(blockId, { type: "paragraph", content: [] });
            else target.removeBlocks([blockId]);
          }, 0);
          return { props: {} };
        }
        throw error;
      }
    },
    // ブロックを他のブロックの左右へドラッグすると縦線を出し、離すと段組みにする（note-columns.ts）。
    dropCursor: { hooks: { computeDropPosition: computeColumnDropPosition } },
    // 編集中にリンクを押すと BlockNote は新しいウィンドウで開く。アプリ内のページへのリンクは、その場でページを切り替える。
    links: { onClick: (event) => {
      const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]");
      const href = anchor?.getAttribute("href") ?? "";
      // ProseMirror runs handleClick on mouseup. Leave this link for the following
      // DOM click so mouse, keyboard and locked notes all follow it exactly once.
      if (onOpenChat && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
        && noteAnswerSource(href, window.location.origin)) return true;
      const id = notePageIdFromUrl(href, window.location.origin);
      if (id && openPageRef.current && !event.metaKey && !event.ctrlKey && !event.shiftKey && openPageRef.current(id)) return true;
      if (href) window.open((anchor as HTMLAnchorElement).href, "_blank", "noopener,noreferrer");
      return true;
    } },
    // ウェブページからコピーした画像は外部 URL の画像ブロックになり、保存が拒否される。画像だけ含む HTML は文字だけ貼り付ける（スクリーンショットなどのファイルは uploadFile に回る）。
    pasteHandler: ({ event, editor: target, defaultPasteHandler }) => {
      const data = event.clipboardData;
      const html = data?.getData("text/html");
      if (data && html && /<img[\s>]/i.test(html) && !data.types.includes("blocknote/html") && !data.types.includes("text/markdown")) {
        const text = data.getData("text/plain");
        if (!data.files.length) {
          if (text) target.pasteText(text);
          return true;
        }
        // HTML が画像だけでも、別形式に本文がある場合はそちらを残す。画像単体は capture で処理済み。
        if (text && imageOnlyHtml(html)) {
          if (target.prosemirrorState.selection.$from.parent.type.spec.code) target.pasteText(text);
          else target.pasteMarkdown(text);
          return true;
        }
      }
      return defaultPasteHandler();
    },
    domAttributes: { editor: { "aria-label": t("Note content") } },
    dictionary: { ...base, placeholders: { ...base.placeholders, emptyDocument: t("Press '/' for commands…"), default: t("Press '/' for commands…"), heading: t("Heading") } },
    initialContent: blocks.length ? normalizeCodeLanguages(blocks) as NotePartialBlock[] : undefined,
  });
  useEffect(() => {
    uploadEditorRef.current = editor;
    if (uploadQueue) imageEditors.set(uploadQueue, editor);
    return () => {
      uploadEditorRef.current = null;
      if (uploadQueue && imageEditors.get(uploadQueue) === editor) imageEditors.delete(uploadQueue);
    };
  }, [editor, uploadQueue]);

  // HTML が同時に来るスクリーンショットも、実体のある画像だけを通常どおりアップロードする。
  // 子のある空段落や折りたたみ・見出しは置換しない。失敗しても元のブロックを巻き込まない。
  function insertImages(event: ClipboardEvent | DragEvent) {
    const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    if (!editable || !editor.isEditable || !data || !isImageFileTransfer(data)) return;
    const view = editor.prosemirrorView;
    if (!(event.target instanceof Node) || !view.dom.contains(event.target)) return;
    let reference: Editor["document"][number];
    let placement: "before" | "after" = "after";
    if ("dataTransfer" in event) {
      const pos = view.posAtCoords({ left: event.clientX, top: event.clientY });
      if (!pos) return;
      const { bnBlock } = getBlockInfoAtNearest(view.state, pos.pos);
      const element = view.nodeDOM(bnBlock.beforePos);
      if (element instanceof HTMLElement) {
        const rect = element.getBoundingClientRect();
        if (event.clientY < (rect.top + rect.bottom) / 2) placement = "before";
      }
      const id = imageDropReference(bnBlock.node, placement);
      const block = id && editor.getBlock(id);
      if (!block) return;
      reference = block;
    } else {
      reference = editor.getTextCursorPosition().block;
    }
    event.preventDefault();
    event.stopPropagation();
    const files = Array.from(data.files);
    // 空段落に戻して同じ位置に再度貼り付けても、先の応答が次の画像を置換しないよう毎回新しい ID にする。
    const images = files.map((file) => ({
      id: crypto.randomUUID(), type: "image" as const, props: { name: safeSlice(file.name, NOTE_MEDIA_TEXT_LIMITS.name) },
    }));
    const replace = reference.type === "paragraph" && !reference.content.length && !reference.children.length ? reference : null;
    const generation = uploadQueue?.readCurrent().generation ?? 0;
    const canFinish = () => !uploadQueue || uploadQueue.canFinishUpload(generation);
    if (!canFinish()) {
      onUploadError?.(msg("Upload failed. Try again."));
      return;
    }
    editor.transact((tr) => {
      if (replace) replaceNoteBlocks(tr, [replace.id], images, { fixColumns: false });
      else editor.insertBlocks(images, reference, placement);
    });

    const currentEditor = () => uploadQueue ? imageEditors.get(uploadQueue) : uploadEditorRef.current;
    const task = (async () => {
      for (const [index, { id }] of images.entries()) {
        if (!canFinish()) return;
        const source = currentEditor();
        const watch = uploadQueue && watchNoteImage(uploadQueue, generation, id);
        if (uploadQueue && !watch) continue;
        managedUploads.set(id, watch?.signal);
        let image: UploadedNoteImage | null = null;
        let failure: string | undefined;
        try {
          const result = source?.uploadFile ? await source.uploadFile(files[index], id) : await uploadNoteFile(files[index], watch?.signal);
          image = typeof result === "string" ? { url: result, name: images[index].props.name } : result.props as UploadedNoteImage;
        } catch (error) {
          if (!(error instanceof StorageLimitError)) failure = error instanceof Error ? error.message : msg("Upload failed. Try again.");
        } finally {
          watch?.stop();
          managedUploads.delete(id);
        }
        if (watch?.signal.aborted) continue;
        if (!canFinish()) return;
        const target = currentEditor();
        const original = index === 0 ? replace : null;
        if (!target) {
          if (uploadQueue) finishDetachedNoteImage(uploadQueue, generation, id, image, (original ?? undefined) as NoteContent["blocks"][number] | undefined);
          continue;
        }
        const block = target.getBlock(id);
        if (block?.type !== "image" || block.props.url) continue;
        if (failure) onUploadError?.(failure);
        if (image) target.updateBlock(id, { props: image });
        else if (block.children.length) target.updateBlock(id, { type: "paragraph", content: [] });
        else target.transact((tr) => {
          // ロールバックで隣の空欄を畳まない。
          replaceNoteBlocks(tr, [id], original ? [original] : [], { fixColumns: false });
        });
      }
    })();
    if (uploadQueue) void trackPageUpload(uploadQueue.pageId, task);
  }
  const editorWrapRef = useRef<HTMLDivElement>(null);
  // ページ内検索（page-find.ts）：このエディターの中の文字を探す。
  useEffect(() => {
    if (!currentPageId) return;
    let unregister: (() => void) | undefined;
    const register = () => {
      unregister?.();
      unregister = registerPageFind(currentPageId, createNotePageFind(editor.prosemirrorView));
    };
    if (editorWrapRef.current?.querySelector(".bn-editor")) register();
    const off = editor.onMount(register);
    return () => { off(); unregister?.(); };
  }, [currentPageId, editor]);
  const clearMediaSelectionRef = useRef<(() => void) | null>(null);
  const blockSelection = useNoteBlockSelection({
    editor: editor as NoteBlockEditorLike,
    editable,
    editorWrapRef,
    workspaceRef,
    onAskAi,
    onSelectionChange,
    onTouchDragStart: () => clearMediaSelectionRef.current?.(),
  });
  const {
    selectedIds: selectedBlockIds,
    selectedIdSet: selectedBlockIdSet,
    clearSelection: clearBlockSelection,
    selectBlocks: selectNoteBlocks,
    startSelectedBlocksDrag,
  } = blockSelection;
  const {
    selectedMediaId,
    selectedMediaSeq,
    clearMediaSelection,
  } = useTouchMediaSelection({
    editor: editor as NoteBlockEditorLike,
    editable,
    editorWrapRef,
    selectedBlockIds,
    clearBlockSelection,
  });
  const hadCursorRef = useNoteAnswerEditor(editor, uploadQueue, editable ? onAnswerEditor : undefined, normalizeCodeLanguages,
    clearBlockSelection, clearMediaSelection);
  useEffect(() => { clearMediaSelectionRef.current = clearMediaSelection; }, [clearMediaSelection]);
  const blockSelectionCtx = useMemo<BlockSelectionCtx>(() => ({
    selectedIds: selectedBlockIds,
    selectedIdSet: selectedBlockIdSet,
    clearSelection: clearBlockSelection,
    selectBlocks: (ids, anchor) => selectNoteBlocks(ids, anchor),
    startSelectedBlocksDrag,
    onAskAi,
  }), [selectedBlockIds, selectedBlockIdSet, clearBlockSelection, selectNoteBlocks, startSelectedBlocksDrag, onAskAi]);
  function focusStart() {
    const first = editor.document[0];
    editor.focus();
    editor.setTextCursorPosition(first, "start");
  }
  function focusEnd() {
    if (editable) focusNoteEnd(editor);
  }
  const [imageGenTarget, setImageGenTarget] = useState<{ kind: "new"; anchorBlockId: string | null } | { kind: "block"; blockId: string; fromTouch?: boolean } | null>(null);
  // 初期値を 0 にすることで、動的読み込み中に AI パネルから送られた要求もマウント直後に開ける。
  const [dismissedGenerateSignal, setDismissedGenerateSignal] = useState(0);
  const activeImageGenTarget = useMemo<{ kind: "new"; anchorBlockId: string | null } | { kind: "block"; blockId: string; fromTouch?: boolean } | null>(() => {
    if (imageGenTarget && (imageGenTarget.kind === "new" || imageGenTarget.kind === "block")) return imageGenTarget;
    if (editable && generateImageSignal > dismissedGenerateSignal) return { kind: "new", anchorBlockId: null };
    return null;
  }, [imageGenTarget, editable, generateImageSignal, dismissedGenerateSignal]);

  const openImageGenerator = useCallback((anchorBlockId?: string | null) => {
    if (!editable) return;
    let anchor = anchorBlockId ?? null;
    if (!anchor) {
      try { anchor = editor.getTextCursorPosition().block.id; }
      catch { anchor = editor.document.at(-1)?.id ?? null; }
    }
    setImageGenTarget({ kind: "new", anchorBlockId: anchor });
  }, [editable, editor]);

  const openImageGenForBlock = useCallback((blockId: string, fromTouch = false) => {
    if (!editable) return;
    setImageGenTarget({ kind: "block", blockId, fromTouch });
  }, [editable]);

  const insertGeneratedImage = useCallback((image: PageImage) => {
    if (!editable || !activeImageGenTarget) return;
    const imageProps = { url: image.url, name: image.name };
    if (activeImageGenTarget.kind === "block") {
      const target = editor.getBlock(activeImageGenTarget.blockId);
      if (target && target.type === "image") {
        editor.updateBlock(target, { props: imageProps });
        // タッチ選択からの差し替えではフォーカスを戻さない（ソフトキーボードを出さない）。
        if (!activeImageGenTarget.fromTouch && selectedMediaId !== target.id) editor.focus();
        return;
      }
    }
    const anchor = activeImageGenTarget.kind === "new" && activeImageGenTarget.anchorBlockId ? editor.getBlock(activeImageGenTarget.anchorBlockId) : undefined;
    const emptyParagraph = anchor && anchor.type === "paragraph" && anchor.content.length === 0 && anchor.children.length === 0;
    let placedId: string;
    if (emptyParagraph) {
      editor.updateBlock(anchor, { type: "image", props: imageProps });
      placedId = anchor.id;
    } else {
      const reference = anchor ?? editor.document.at(-1);
      if (!reference) return;
      const inserted = editor.insertBlocks([{ type: "image", props: imageProps }], reference, "after")[0];
      placedId = inserted.id;
    }
    // 末尾に画像を挿入したら、続けて文字を書けるように空の段落を 1 つ下に置く。
    if (editor.document.at(-1)?.id === placedId) {
      const next = editor.insertBlocks([{ type: "paragraph" }], placedId, "after")[0];
      editor.focus();
      editor.setTextCursorPosition(next, "end");
    } else {
      editor.focus();
    }
  }, [editable, editor, activeImageGenTarget, selectedMediaId]);

  useImperativeHandle(editorRef, () => ({
    focusStart,
    readCaret: (viewport) => visibleNoteCaret(editor.prosemirrorView, viewport),
    restoreCaret: (caret, root) => restoreNoteCaret(editor.prosemirrorView, caret, root),
    locating: () => isRevealingNoteBlock() || Boolean(currentPageId && hasPageFindSession(currentPageId)),
  }));

  // 本体・辞書・リンク先の予約が揃い、同じ描画での付け直しも済んでから一度だけ実行する。
  useEffect(() => {
    if (!editorRef?.ready) return;
    const ready = editorRef.ready;
    queueMicrotask(() => {
      if (!editorRef.current || editorRef.ready !== ready) return;
      editorRef.ready = undefined;
      ready(editorRef.current);
    });
  }, [editorRef]);

  // コードブロックにホバーした時だけ、右上に Notion と同じ「Copy」ボタンを重ねる。
  const [codeHover, setCodeHover] = useState<{ id: string; top: number; right: number } | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  // マウスの移動だけでなく、キーボードでコードブロックにキャレットが入った時にも出す。
  function trackCodeHover(event: Pick<MouseEvent<HTMLDivElement>, "target" | "currentTarget">) {
    const target = event.target as HTMLElement;
    if (target.closest(".notes-code-copy")) return;
    const code = target.closest<HTMLElement>('.bn-block-content[data-content-type="codeBlock"]');
    const id = code?.closest(".bn-block-outer")?.getAttribute("data-id");
    if (!code || !id) { if (codeHover) setCodeHover(null); return; }
    const wrap = event.currentTarget.getBoundingClientRect();
    const rect = code.getBoundingClientRect();
    const next = { id, top: Math.round(rect.top - wrap.top + 6), right: Math.round(wrap.right - rect.right + 6) };
    if (next.id !== codeHover?.id || next.top !== codeHover.top || next.right !== codeHover.right) setCodeHover(next);
  }
  async function copyCode(id: string) {
    const block = editor.getBlock(id);
    if (!block) return;
    try {
      await navigator.clipboard.writeText(codeBlockText(block));
      setCopiedId(id);
      setTimeout(() => setCopiedId((current) => current === id ? null : current), 1500);
    } catch { /* クリップボード権限がない環境では何もしない。 */ }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!editable || !(event.target instanceof HTMLElement) || !event.target.closest(".bn-editor")) return;
    if (commands().active()) {
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || editor.prosemirrorView.composing) {
        event.stopPropagation();
        return;
      }
      if (event.key === "Escape" || (event.key === "Backspace" && commands().empty()) || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z")) {
        if (commands().cancel()) { event.preventDefault(); event.stopPropagation(); }
        return;
      }
      if (event.key === "ArrowUp") return;
    }
    if (event.nativeEvent.isComposing) return;
    if (event.key === "ArrowUp" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const selection = window.getSelection();
      // 先頭が段組みなら、左の段の最初のブロックが「最初のブロック」。
      let first = editor.document[0];
      while ((first.type === "columnList" || first.type === "column") && first.children.length) first = first.children[0];
      if (selection?.isCollapsed && editor.getTextCursorPosition().block.id === first.id) {
        const content = event.currentTarget.querySelector(".bn-inline-content");
        if (content && selection.anchorNode && content.contains(selection.anchorNode)) {
          const range = document.createRange();
          range.selectNodeContents(content);
          range.setEnd(selection.anchorNode, selection.anchorOffset);
          if (!range.toString().length) { event.preventDefault(); event.stopPropagation(); onFocusTitle(); }
        }
      }
    }
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "d") {
      event.preventDefault(); event.stopPropagation(); duplicateBlocks(editor as NoteBlockEditorLike);
    } else if (mod && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "e") {
      event.preventDefault(); event.stopPropagation(); editor.toggleStyles({ code: true });
    } else if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === "e") {
      event.preventDefault(); event.stopPropagation(); toggleInlineMathSelection(editor);
    } else if (mod && event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") {
      event.preventDefault(); event.stopPropagation(); editor.toggleStyles({ strike: true });
    } else if ((event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey) || (event.metaKey && event.altKey && !event.ctrlKey && !event.shiftKey)) {
      const digit = event.code.replace(/^Digit/, "");
      const target = NOTE_TEXT_BLOCKS.find((item) => item.digit === digit);
      if (target) { event.preventDefault(); event.stopPropagation(); convertBlocks(editor as NoteBlockEditorLike, target); }
    }
  }

  // 「@」の候補: 自分のページと日付（今日・明日・昨日、YYYY-MM-DD を打てばその日）。
  function mentionItems(query: string): MentionItem[] {
    loadPages();
    const typed = query.trim();
    const q = typed.toLowerCase();
    const insert = (content: ReturnType<typeof pageMention> | ReturnType<typeof dateMention>) => () => {
      editor.insertInlineContent([content as never, " "]);
    };
    // 打ちかけの日付（2026-1 など）の間も候補を残す。候補が空になると BlockNote がメニューを閉じ、日付を打ち終えられない。
    const partialDate = /^\d{1,4}(?:-\d{0,2}(?:-\d{0,2})?)?$/.test(typed) && !isNoteDate(typed);
    const dates = [
      { key: "today", title: t("Today"), date: localDate(0) }, { key: "tomorrow", title: t("Tomorrow"), date: localDate(1) }, { key: "yesterday", title: t("Yesterday"), date: localDate(-1) },
      ...(isNoteDate(typed) ? [{ key: "typed", title: formatNoteDate(typed, locale), date: typed }] : []),
    ].filter((item) => !q || partialDate || item.key === "typed" || item.title.toLowerCase().includes(q) || item.key.includes(q))
      .map((item) => ({ key: `date:${item.key}`, title: item.title, subtext: formatNoteDate(item.date, locale), group: t("Date"), icon: <CalendarDays size={18} />, onItemClick: insert(dateMention(item.date)) }));
    const pageItems = (pageMentions ? withLivePageTitles(pages ?? []) : [])
      .filter((page) => page.id !== currentPageId && (!q || displayPageTitle(page.title, t, page.kind).toLowerCase().includes(q)))
      .slice(0, 8).map((page) => ({ key: `page:${page.id}`, title: displayPageTitle(page.title, t, page.kind), group: t("Link to page"),
        icon: page.icon ? <span className="notes-mention-menu-emoji"><NoteIcon icon={page.icon} /></span> : <PageKindIcon kind={page.kind} size={18} />, onItemClick: insert(pageMention(page.id, page.title)) }));
    return [...pageItems, ...dates];
  }

  // アプリ内のページへのリンク（?view=pages&page=ID）は新しいタブではなく、その場でページを切り替える。
  function onClickCapture(event: MouseEvent<HTMLDivElement>) {
    const anchor = (event.target as HTMLElement).closest?.("a[href]");
    if (anchor && onOpenChat && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      const source = noteAnswerSource(anchor.getAttribute("href") ?? "", window.location.origin);
      if (source) {
        event.preventDefault();
        event.stopPropagation();
        onOpenChat(source.id, source.messageId);
        return;
      }
    }
    // 編集できるときは BlockNote の links.onClick（上）が処理する。ここはロック中など読み取り専用のときだけ。
    if (editable || !anchor || anchor.classList.contains("note-mention") || !onOpenPage || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const id = notePageIdFromUrl(anchor.getAttribute("href") ?? "", window.location.origin);
    if (!id) return;
    // 開けないとき（古いアプリの埋め込み）は何もしない：ブラウザ・BlockNote の元の動きに任せる。
    if (!onOpenPage(id)) return;
    event.preventDefault();
    event.stopPropagation();
  }

  const commands = () => editor.getExtension(noteBlockCommands)!;

  // スラッシュメニューの項目（ネイティブアプリの編集バーの「＋」も同じ一覧を使う）。
  const slashItems = (query: string): SlashItem[] => {
        // BlockNote 既定の「Others > Emoji」（絵文字ピッカーの呼び出し）は使わないので外す。
        const defaults = (getDefaultReactSlashMenuItems(editor) as (DefaultReactSuggestionItem & { key: string })[]).filter((item) => item.key !== "emoji");
        const turning = /^turn(?:\s|$)/i.test(query);
        const textItems = NOTE_TEXT_BLOCKS.map((target) => {
          // コールアウトは BlockNote の既定の項目にないので、ここで作る。
          const item = defaults.find((item) => item.key === target.key);
          return { ...item, key: target.key, title: t(target.title), group: t("Basic blocks"), aliases: [...(item?.aliases ?? []), ...target.aliases, target.title.toLowerCase()],
            badge: undefined, subtext: undefined,
            onItemClick: turning ? () => convertBlocks(editor as NoteBlockEditorLike, target)
              // 空の段落を置き換える時は元の背景色（default）が残るので、コールアウトの既定の灰色を明示する。
              : item?.onItemClick ?? (() => { insertOrUpdateBlockForSlashMenu(editor, { type: "callout", props: { backgroundColor: "gray" } }); }) };
        });
        if (turning) return filterSuggestionItems(textItems, query.replace(/^turn\s*/i, ""));
        const mathItems: SlashItem[] = [
          {
            key: "math_block", title: t("Block equation"), group: t("Basic blocks"),
            aliases: ["equation", "math", "block equation", "latex", "tex", "katex", "formula", "$$", "公式", "数学", "块级公式", "数式", "ブロック数式"],
            onItemClick: () => {
              markNextMathBlockAutoOpen();
              insertOrUpdateBlockForSlashMenu(editor, { type: "mathBlock", props: { latex: "" } });
            },
          },
          {
            key: "math_inline", title: t("Inline equation"), group: t("Basic blocks"),
            aliases: ["inline equation", "inline math", "math", "latex", "tex", "katex", "formula", "$", "行内公式", "インライン数式"],
            onItemClick: () => {
              markNextMathInlineAutoOpen();
              editor.insertInlineContent([{ type: "mathInline", props: { latex: "" } }, " "]);
            },
          },
        ];
        const tocItem: SlashItem = {
          key: "table_of_contents", title: t("Table of contents"), group: t("Basic blocks"),
          aliases: ["toc", "table of contents", "outline", "contents", "headings", "目录", "大纲", "目次", "목차"],
          onItemClick: () => { insertOrUpdateBlockForSlashMenu(editor, { type: "tableOfContents" }); },
        };
        // 段組み（Notion の 2 columns など）。段の中ではさらに段を作れないので出さない。
        const columnItems: SlashItem[] = canInsertColumns(editor) ? [2, 3, 4].map((count) => ({
          key: `columns_${count}`, title: t("{count} columns", { count }), group: t("Basic blocks"),
          aliases: ["columns", "column", "layout", `${count} columns`, `${count}col`, "分栏", "分列", "段組み", "カラム", "列"],
          onItemClick: () => insertColumns(editor, count),
        })) : [];
        const imageGroup = defaults.find((item) => item.key === "image")?.group ?? t("Image");
        const aiImageItem: SlashItem = {
          key: "generate_image",
          title: t("Generate an image"),
          group: imageGroup,
          icon: <ImagePlus size={18} />,
          aliases: ["generate image", "ai image", "create image", "image generation", "draw", "picture", "生成图片", "ai图片", "ai生图", "画像生成", "ai画像", "이미지 생성"],
          onItemClick: () => {
            openImageGenerator(editor.getTextCursorPosition().block.id);
          },
        };
        const whiteboardItem: SlashItem = {
          key: "whiteboard",
          title: t("Whiteboard"),
          group: imageGroup,
          aliases: ["whiteboard", "board", "canvas", "frame", "diagram", "sketch", "白板", "画板", "白板框", "ホワイトボード", "화이트보드"],
          onItemClick: () => {
            markNextWhiteboardBlockAutoOpen();
            insertOrUpdateBlockForSlashMenu(editor, { type: "whiteboard", props: { pageId: "", frameId: "" } });
          },
        };
        const restDefaults = defaults.filter((item) => !NOTE_TEXT_BLOCKS.some((target) => target.key === item.key))
          // 区切り線は「Basic blocks」の最後に並ぶ。BlockNote 側の訳（ドイツ語の「Grundlegende Blöcke」など）がこちらの訳と違う言語では
          // 1 項目だけの別グループになってしまうので、こちらのグループ名に揃える。
          .map((item) => item.key === "divider" ? { ...item, group: t("Basic blocks") } : item);
        const imageIndex = restDefaults.findIndex((item) => item.key === "image");
        const mediaAndRest = imageIndex >= 0
          ? [...restDefaults.slice(0, imageIndex + 1), aiImageItem, ...restDefaults.slice(imageIndex + 1), whiteboardItem]
          : [...restDefaults, aiImageItem, whiteboardItem];
        const blockItems = [...textItems, tocItem, ...mathItems, ...columnItems, ...mediaAndRest];
        // 一覧が長くなるので、色と操作のコマンド（Notion の /red、/blue background、/duplicate、/delete）は文字を打った時だけ候補に出す。
        return filterSuggestionItems(query.trim() ? [...blockItems, ...commandItems(editor, t)] : blockItems, query);
  };
  const nativeEditBar = embedded && nativeCanShowEditBar();
  useNoteWritingViewport(editor, workspaceRef, editable && !nativeEditBar);
  useNativeEditBar({
    enabled: nativeEditBar, editor: editor as NoteBlockEditorLike, editable,
    selectedBlockIds, selectBlocks: selectNoteBlocks, clearBlockSelection, clearMediaSelection, onAskAi,
    insertItems: () => slashItems("").flatMap((item) => item.key ? [{ key: item.key, title: item.title, group: item.group ?? "", aliases: item.aliases ?? [], run: () => commands().run(item.onItemClick) }] : []),
    insertMath: () => {
      // コードブロックの中など、インライン数式を置けない場所では何もしない。
      if (!editor.prosemirrorState.selection.empty) { toggleInlineMathSelection(editor); return; }
      if (!canInsertInlineMath(editor)) return;
      markNextMathInlineAutoOpen();
      editor.insertInlineContent([{ type: "mathInline", props: { latex: "" } }, " "]);
    },
  });

  const imageGenBlock = activeImageGenTarget?.kind === "block" ? editor.getBlock(activeImageGenTarget.blockId) : undefined;
  const imageGenMode: "insert" | "replace" = imageGenBlock?.type === "image" && Boolean(imageGenBlock.props.url) ? "replace" : "insert";

  return <NoteMentionContext.Provider value={mentionContext}><NoteAskAiContext.Provider value={onAskAi ?? null}><NoteImageGenContext.Provider value={editable ? openImageGenForBlock : null}><BlockSelectionContext.Provider value={blockSelectionCtx}><div ref={editorWrapRef} className="notes-block-editor"
    onFocusCapture={(event) => {
      // BlockNote の標準ポップオーバーには maxLength 用の props がないので、入力開始時に揃える。
      const input = event.target;
      if (input instanceof HTMLElement && input.closest(".bn-editor")) hadCursorRef.current = true;
      if (!(input instanceof HTMLInputElement)) return;
      if (input.name === "file-caption") input.maxLength = NOTE_MEDIA_TEXT_LIMITS.caption;
      if (input.name === "file-name") input.maxLength = NOTE_MEDIA_TEXT_LIMITS.name;
    }}
    onPasteCapture={(event) => insertImages(event.nativeEvent)}
    onDropCapture={(event) => insertImages(event.nativeEvent)}
    onClickCapture={onClickCapture} onKeyDownCapture={onKeyDown} onMouseMove={trackCodeHover} onFocus={trackCodeHover} onMouseLeave={() => setCodeHover(null)}>
    <MathEditorProvider editor={editor} editable={editable}>
    <NoteWhiteboardProvider editor={editor} editable={editable} pages={pages} openPage={openPage}>
    <BlockNoteView editor={editor} theme={resolvedTheme} editable={editable} slashMenu={false} sideMenu={false} formattingToolbar={false} filePanel={false} onChange={() => {
      // 入力ルールで未知の言語が入った場合も、保存前に Plain Text へ直す。
      const corrections: Array<() => void> = [];
      const overflow: typeof editor.document = [];
      const visit = (list: typeof editor.document, depth: number) => list.forEach((block) => {
        if (block.type === "codeBlock" && !isKnownLanguage(block.props.language)) {
          corrections.push(() => editor.updateBlock(block.id, { props: { language: "text" } }));
        } else if (block.type === "numberedListItem" || block.type === "image" || block.type === "file") {
          // 「0. 」の自動変換やプレビューのリサイズは貼り付け時の検査を通らない。
          const props = normalizeNoteProps(block.type, block.props);
          if (props !== block.props) corrections.push(() => editor.updateBlock(block.id, { props }));
        }
        if (!block.children.length) return;
        const next = isColumnContainer(block) ? depth : depth + 1;
        if (next > MAX_NOTE_BLOCK_DEPTH) overflow.push(block);
        else visit(block.children, next);
      });
      const savedBlocks = commands().documentForSave() as typeof editor.document;
      visit(savedBlocks, 0);
      if (overflow.length || corrections.length) {
        editor.transact(() => {
          for (const block of overflow) editor.replaceBlocks([block.id], flattenNoteLevel(block));
          for (const correct of corrections) correct();
        });
        return;
      }
      // 型の上の Block は BlockNote 既定のスキーマ。コールアウトを含むこのエディターの文書も、保存する JSON としては同じ形。
      onChange(savedBlocks as unknown as NoteContent["blocks"]);
    }}>
      <NoteFormattingToolbarController nativeEditBar={nativeEditBar} hidden={Boolean(selectedMediaId)} />
      <FilePanelController filePanel={NoteFilePanel} />
      {!hideSideMenu && <SideMenuController sideMenu={NoteSideMenu} floatingUIOptions={sideMenuFloatingOptions} />}
      <SuggestionMenuController triggerCharacter="/" suggestionMenuComponent={SlashMenu}
        shouldOpen={(tr) => commands().shouldOpen(tr)}
        onItemClick={(item) => commands().accept(item.onItemClick)}
        getItems={async (query): Promise<SlashItem[]> => {
          const items = slashItems(query);
          // Don't auto-close on a long, unfinished pinyin / kana composition.
          return !items.length && editor.prosemirrorView.composing ? slashItems("") : items;
        }} />
      <SuggestionMenuController triggerCharacter="@" suggestionMenuComponent={MentionMenu} getItems={async (query) => mentionItems(query)} />
      <TouchMediaToolbar
        editor={editor as NoteBlockEditorLike}
        editable={editable}
        blockId={selectedMediaId}
        selectionSeq={selectedMediaSeq}
        editorWrapRef={editorWrapRef}
        workspaceRef={workspaceRef}
        onClear={clearMediaSelection}
        renderFilePanel={(blockId, onUploaded) => <NoteUploadTab blockId={blockId} onUploaded={onUploaded} fromTouch />}
      />
    </BlockNoteView>
    </NoteWhiteboardProvider>
    </MathEditorProvider>
    {codeHover && <button type="button" className={`notes-code-copy ${copiedId === codeHover.id ? "is-copied" : ""}`} style={{ top: codeHover.top, right: codeHover.right }}
      aria-label={copiedId === codeHover.id ? t("Copied") : t("Copy code")} title={copiedId === codeHover.id ? t("Copied") : t("Copy code")}
      onMouseDown={(event) => event.preventDefault()} onClick={() => void copyCode(codeHover.id)}>
      {copiedId === codeHover.id ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={1.8} />}
    </button>}
    <NoteEditorTail editor={editor} editable={editable} selection={Boolean(selectedBlockIds.length || selectedMediaId)} dragged={blockSelection.didMarqueeDragRef} />
    <NoteBlockSelectionOverlay {...blockSelection.overlayProps} nativeBar={nativeEditBar && editable} />
    {activeImageGenTarget && editable && (
      <WorkspaceImageDialog
        pageId={currentPageId ?? "note"}
        pageKind="note"
        embedded={embedded}
        mode={imageGenMode}
        onInsert={insertGeneratedImage}
        onClose={() => { setImageGenTarget(null); setDismissedGenerateSignal(generateImageSignal); onConsumeGenerateImage?.(); }}
      />
    )}
  </div></BlockSelectionContext.Provider></NoteImageGenContext.Provider></NoteAskAiContext.Provider></NoteMentionContext.Provider>;
}
