"use client";

import { ArrowUpRight, ChevronDown, ChevronRight, Ellipsis, FolderInput, PanelLeftClose, Pencil, Pin, PinOff, Plus, Search, Smile, Star, StarOff, Trash2, Upload } from "lucide-react";
import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { AnswerMenu } from "@/components/answer-actions";
import { AppIcon, NoteFableLogo } from "@/components/app-icon";
import { FloatingEmojiPopover, floatingPositionFor, usePickerBackToClose, type FloatingPosition } from "@/components/emoji-picker";
import { displayPageTitle, editablePageTitle, pageTitleClassName, untitledPageLabelKey } from "@/lib/page-title";
import { useRowIconPress } from "@/lib/row-icon-press";
import { ReorderRowButton } from "@/components/reorder-row-button";
import { pageProjectId, type ReorderRequest } from "@/lib/list-order";
import { SidebarFooter } from "@/components/sidebar-footer";
import { SidebarInlineRename } from "@/components/sidebar-inline-rename";
import { ProjectBadge } from "@/components/project-badge";
import type { ProjectEditorPayload } from "@/components/project-editor-dialog";
import { WorkspaceNav, type WorkspaceView } from "@/components/workspace-nav";
import { MAX_NOTE_TITLE } from "@/lib/note-document";
import { ancestorsOf, childrenByParent, rootPages } from "@/lib/note-tree";
import { creatablePageKinds, PAGE_KIND_NEW_LABELS, PAGE_KIND_SECTION_LABELS, type PageKind } from "@/lib/page-kinds";
import { resolveWorkspaceLoadPhase, sectionKindOf, workspaceSections, type NewPageRequest } from "@/lib/workspace-sections";
import { NewPageButton } from "@/components/new-page-button";
import { revealAncestorsOnce, useExpandedPages } from "@/lib/use-expanded-pages";
import { rowName } from "@/lib/view-transition";
import type { ChatProjectSummary } from "@/types/chat";
import { TRASH_RETENTION_DAYS, type NotePageSummary } from "@/types/notes";
import { useT } from "@/components/i18n-provider";
import {
  AI_CREATION_INTENT_HANDLERS, LazyConfirmDialog, LazyMoveNoteDialog, LazyNoteTrashDialog, LazyProjectEditorDialog, PAGE_DIALOGS_INTENT_HANDLERS,
  PROJECT_EDITOR_INTENT_HANDLERS, SEARCH_INTENT_HANDLERS, preloadAiCreationDialogs, preloadPageDialogs, preloadProjectEditorDialog, preloadProjectViews,
} from "@/lib/lazy-dialogs";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { useLivePage, useLivePageList } from "@/lib/live-page-titles";
import "@/components/project-hub.css";

const COLLAPSED_KEY = "notefable:note-groups-collapsed:v1";
// 分区（ノート・ホワイトボード・スライド）の折りたたみ。種類 → true。プロジェクトと同じく端末に覚えておく。
const SECTIONS_COLLAPSED_KEY = "notefable:workspace-sections-collapsed:v1";

function readCollapsed(key: string): Record<string, boolean> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, boolean> : {};
  } catch { return {}; }
}

type ProjectActions = {
  projects: ChatProjectSummary[];
  projectsLoaded?: boolean;
  projectsLoading?: boolean;
  projectError: string;
  listLoaded?: boolean;
  listLoading?: boolean;
  listError?: string;
  onRetryWorkspace?: () => void;
  groupError: string;
  onReorder: (move: ReorderRequest) => Promise<unknown>;
  onReorderProject: (move: ReorderRequest) => Promise<unknown>;
  onMoveNote: (pageId: string, groupId: string | null) => Promise<unknown>;
  // 行のアイコンから変える。失敗したら null。
  onChangeIcon: (pageId: string, icon: string | null) => Promise<unknown>;
  onRenamePage: (pageId: string, title: string) => Promise<unknown>;
  onCreateProject: (payload: ProjectEditorPayload) => Promise<ChatProjectSummary | null>;
  onUpdateProject: (id: string, patch: Partial<ProjectEditorPayload>) => Promise<ChatProjectSummary | null>;
  onDeleteProject: (id: string) => Promise<boolean>;
  onOpenProject: (id: string) => void;
  onMoveToPage: (pageId: string, parentId: string) => Promise<unknown>;
  onFavorite: (pageId: string, favorite: boolean) => Promise<unknown>;
};

// 一覧の 1 行を、題名の入力中に先に進んでいる題名を重ねて描く。題名が変わるとこの行だけが描き直される（サイドバー全体は描き直さない）。
function LiveTitleRow({ page, render }: { page: NotePageSummary; render: (page: NotePageSummary) => ReactNode }) {
  const live = useLivePage(page);
  return render(live);
}

export function NotesSidebar({
  pages: listPages,
  activeId,
  busy,
  onCreate,
  onGenerate,
  onImportPptx,
  onSearch,
  onSelect,
  onPrefetch,
  onCancelPrefetch,
  onDelete,
  deleteError,
  onClose,
  onWorkspaceChange,
  projects,
  projectsLoaded = true,
  projectsLoading = false,
  projectError,
  listLoaded = true,
  listLoading = false,
  listError = "",
  onRetryWorkspace,
  groupError,
  onMoveNote,
  onChangeIcon,
  onRenamePage,
  onCreateProject,
  onUpdateProject,
  onDeleteProject,
  onOpenProject,
  onReorder,
  onReorderProject,
  onMoveToPage,
  onFavorite,
}: {
  pages: NotePageSummary[];
  activeId: string | null;
  busy: boolean;
  // 作り先（種類・親ページ・プロジェクト）を渡して新しいページを作る。省略はプロジェクトなしのノート。
  onWorkspaceChange: (view: WorkspaceView) => void;
  onCreate: (request?: NewPageRequest) => void;
  // 統合「AI で生成」とスライド専用の PowerPoint 取り込みを開く。作り先（種類・プロジェクト・親ページ）はそのまま渡す。
  onGenerate?: (opts?: { kind?: PageKind; groupId?: string; parentId?: string }) => void;
  onImportPptx?: (placement?: { groupId?: string; parentId?: string }) => void;
  onSearch: () => void;
  onSelect: (id: string) => void;
  onPrefetch?: (id: string, immediate?: boolean) => void;
  onCancelPrefetch?: (id?: string) => void;
  onDelete: (id: string) => Promise<boolean>;
  onClose: () => void;
  // ゴミ箱へ移せなかった理由（確認の小窓の中に出す）。
  deleteError: string;
} & ProjectActions) {
  const t = useT();
  // 題名の入力中に一覧より先に進んでいる題名を重ねる（メニュー・確認の小窓・名前の変更もこの描画の時点の題名を使う）。
  const pages = useLivePageList(listPages);
  const rowMenuId = useId();
  const projectMenuId = useId();
  const [deleting, setDeleting] = useState<NotePageSummary | null>(null);
  // ゴミ箱の小窓。復元したノートは "notefable:page-created" で一覧に戻るので、開閉の状態だけここで持つ。
  const [trashOpen, setTrashOpen] = useState(false);
  const [moving, setMoving] = useState<NotePageSummary | null>(null);
  const [inlineRename, setInlineRename] = useState<{ scope: "tree" | "favorite"; id: string } | null>(null);
  const [rowMenu, setRowMenu] = useState<{ page: NotePageSummary; anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [projectMenu, setProjectMenu] = useState<{ project: ChatProjectSummary; anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [projectMenuBusy, setProjectMenuBusy] = useState(false);
  const [projectMenuError, setProjectMenuError] = useState("");
  const [addMenuTarget, setAddMenuTarget] = useState<string | null>(null);
  const setAddMenuOpen = (key: string) => (open: boolean) => setAddMenuTarget((current) => (open ? key : current === key ? null : current));
  const [creatingProject, setCreatingProject] = useState(false);
  const [editingProject, setEditingProject] = useState<ChatProjectSummary | null>(null);
  const [deletingProject, setDeletingProject] = useState<ChatProjectSummary | null>(null);
  const [deleteProjectError, setDeleteProjectError] = useState("");
  // 行・プロジェクトの「…」メニューを開いたら、そこから進む小窓（移動・ゴミ箱へ・削除の確認）を先読みしておく。
  const pageMenuOpen = rowMenu !== null || projectMenu !== null;
  useEffect(() => {
    if (pageMenuOpen) void preloadPageDialogs();
  }, [pageMenuOpen]);
  // プロジェクトの「…」なら、Open project で開くプロジェクトの画面と Edit project の小窓も。
  const projectMenuOpen = projectMenu !== null;
  useEffect(() => {
    if (!projectMenuOpen) return;
    void preloadProjectViews();
    void preloadProjectEditorDialog();
  }, [projectMenuOpen]);
  function startInlineRename(target: { scope: "tree" | "favorite"; id: string }) {
    setPicker(null);
    setRowMenu(null);
    setProjectMenu(null);
    setAddMenuTarget(null);
    setInlineRename(target);
  }
  // 折りたたみの状態は端末に覚えておく。この側のパネルは Notes に切り替えた後にだけ作られるので、初期値で読んでもサーバー描画とずれない。
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => readCollapsed(COLLAPSED_KEY));
  const [sectionsCollapsed, setSectionsCollapsed] = useState<Record<string, boolean>>(() => readCollapsed(SECTIONS_COLLAPSED_KEY));
  // アイコン選択を開いているノートと、その位置（スクロールしても固定位置で出すため開いた時点で決める）。チャットの行と同じ作り。
  const [picker, setPicker] = useState<{ id: string; position: FloatingPosition } | null>(null);
  const [iconError, setIconError] = useState("");
  const triggerRef = useRef<HTMLElement | null>(null);
  const iconPress = useRowIconPress();
  const [expanded, toggleExpanded, expand] = useExpandedPages();
  const closePicker = () => setPicker(null);
  usePickerBackToClose(picker !== null, closePicker);
  // 「…」の Change icon（指で使うときの入口）：同じ行のアイコンの横に選択画面を出し、閉じたら「…」へフォーカスを戻す。
  // スマホ幅ではサイドバーが 2 つあるので、文書全体からではなく「…」のある行から探す。
  function openPickerFromMenu(event: MouseEvent<HTMLButtonElement>) {
    const id = event.currentTarget.dataset.pageId;
    const menuTrigger = rowMenu?.trigger;
    if (!id || !menuTrigger) return;
    const icon = menuTrigger.closest(".notion-session-row")?.querySelector<HTMLElement>(".chat-row-icon-button");
    triggerRef.current = menuTrigger;
    setRowMenu(null);
    setPicker({ id, position: floatingPositionFor((icon ?? menuTrigger).getBoundingClientRect()) });
  }
  const pickerPage = picker ? pages.find((page) => page.id === picker.id) : undefined;
  function toggle(id: string) {
    setCollapsed((current) => {
      const next = { ...current, [id]: !current[id] };
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next)); } catch { /* 保存できなくても動作は変えない。 */ }
      return next;
    });
  }
  // プロジェクトに入れた・作ったページが見えるよう、閉じていたら開く。
  function openGroup(id: string) {
    setSectionOpen("projects", true);
    setCollapsed((current) => {
      if (!current[id]) return current;
      const next = { ...current, [id]: false };
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify(next)); } catch { /* Keep the current view usable without storage. */ }
      return next;
    });
  }
  function setSectionOpen(key: PageKind | "favorites" | "projects", open: boolean) {
    setSectionsCollapsed((current) => {
      if (!current[key] === open) return current;
      const next = { ...current, [key]: !open };
      try { localStorage.setItem(SECTIONS_COLLAPSED_KEY, JSON.stringify(next)); } catch { /* 保存できなくても動作は変えない。 */ }
      return next;
    });
  }

  // サブページの木。最上位のページをプロジェクトごと（種類は混ぜる）と、プロジェクトなしは種類ごとの分区に並べ、子は開いた親の下に字下げして出す。
  // 分区とメニューに出る種類は、作れる種類（エディターがある種類）だけ（#168）。
  const kinds = creatablePageKinds();
  const children = childrenByParent(pages);
  const roots = rootPages(pages);
  const sections = workspaceSections(pages, projects, kinds);
  const sectionOf = new Map(sections.flatMap((section) => section.roots.map((page) => [page.id, section] as const)));
  const favorites = pages.filter((page) => page.favoritedAt).sort((a, b) => (a.favoritedAt ?? "").localeCompare(b.favoritedAt ?? ""));
  const projectIds = projects.map((project) => project.id);
  // 開いているページへ移動したときだけ祖先を自動展開する（その後ユーザーが矢印で折りたたむ操作は妨げない）。
  useEffect(() => {
    const activeLoaded = Boolean(activeId && pages.some((page) => page.id === activeId));
    const ancestorIds = activeLoaded && activeId ? ancestorsOf(pages, activeId).map((page) => page.id) : [];
    revealAncestorsOnce(activeId, ancestorIds, activeLoaded);
  }, [activeId, pages]);
  // キーボードでの並べ替えは、同じ親・同じプロジェクトの兄弟の中で動かす。
  const known = new Set(pages.map((page) => page.id));
  // プロジェクトなしの最上位は、同じ分区の中だけで動かす。
  const siblingIds = (page: NotePageSummary) => sectionOf.get(page.id)?.roots.map((item) => item.id) ?? (children.get(page.parentId && known.has(page.parentId) ? page.parentId : null) ?? [])
    .filter((item) => pageProjectId(item) === pageProjectId(page)).map((item) => item.id);
  const create = (request: NewPageRequest) => {
    if (request.parentId) expand(request.parentId);
    if (request.groupId) openGroup(request.groupId);
    if (!request.parentId && !request.groupId) setSectionOpen(request.kind ?? "note", true);
    onCreate(request);
  };
  const generate = (opts?: { kind?: PageKind; groupId?: string; parentId?: string }) => (onGenerate ? () => onGenerate(opts) : undefined);
  const importPptx = (placement?: { groupId?: string; parentId?: string }) => (onImportPptx ? () => onImportPptx(placement) : undefined);
  const tree = (page: NotePageSummary): ReactNode => {
    const kids = children.get(page.id) ?? [];
    // Notion と同じく、どのページにも開閉の矢印を出す（サブページがなければ「No pages inside」）。
    const open = !!expanded[page.id];
    return <div key={page.id}>
      <LiveTitleRow page={page} render={(live) => row(live, open)} />
      {open && <div className="notes-group-members notes-subpages">
        {kids.length ? kids.map(tree) : <p className="notes-subpages-empty">{t("No pages inside")}</p>}
      </div>}
    </div>;
  };
  const row = (page: NotePageSummary, open = false) => {
    const title = displayPageTitle(page.title, t, page.kind);
    // 「…」メニューと「+」メニューのどちらかが開いている間は、行の操作ボタンを出したままにする。aria は「…」自身の開閉だけを示す。
    const rowMenuOpen = rowMenu?.page.id === page.id;
    const menuOpen = rowMenuOpen || addMenuTarget === `page:${page.id}`;
    const isRenaming = inlineRename?.scope === "tree" && inlineRename.id === page.id && page.locked !== true;
    return (
    // data-page-kind はこのページが並ぶ分区（拖動したときに放せる分区）、data-drop-kind は分区の最上位の行（同じ分区のページだけを前後に放せる）。
    <div key={page.id} className={`notion-session-row vt-row group${activeId === page.id ? " is-active" : ""}${menuOpen ? " is-menu-open" : ""}${isRenaming ? " is-renaming" : ""}`} style={rowName(`nrow-${page.id}`)} data-order-id={page.id} data-order-scope="note"
      data-page-kind={sectionKindOf(page, kinds)} data-drop-kind={sectionOf.get(page.id)?.kind}>
      <button type="button" className="notes-row-toggle" aria-expanded={open} onClick={() => toggleExpanded(page.id, !open)}
        aria-label={open ? t("Collapse {title}", { title }) : t("Expand {title}", { title })}>
        <ChevronRight size={12.5} strokeWidth={1.9} className={`sidebar-chevron rtl-mirror${open ? " is-open" : ""}`} />
      </button>
      <button type="button" disabled={busy} aria-disabled={page.locked === true || undefined} className="chat-row-icon-button" aria-label={t("Change icon of {title}", { title })} title={t("Change icon")}
        aria-haspopup="dialog" aria-expanded={picker?.id === page.id}
        onPointerDown={iconPress.onPointerDown}
        onPointerCancel={iconPress.onPointerCancel}
        onClick={(event) => {
          // 指で触れたときは題名と同じく開く（誤って選択画面を開かない、ロック中のページも同じ）。マウス・キーボード・読み上げは選択画面。
          if (iconPress.resolve(event) === "open") { setPicker(null); onSelect(page.id); return; }
          if (page.locked === true) return;
          triggerRef.current = event.currentTarget;
          const position = floatingPositionFor(event.currentTarget.getBoundingClientRect());
          setPicker(picker?.id === page.id ? null : { id: page.id, position });
        }}>
        <span className="notes-row-icon" aria-hidden="true"><NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={15} strokeWidth={1.75} />} /></span>
      </button>
      {isRenaming ? (
        <SidebarInlineRename
          key={`tree:${page.id}`}
          initialValue={editablePageTitle(page.title)}
          placeholder={t(untitledPageLabelKey(page.kind))}
          label={t("Page title")}
          maxLength={MAX_NOTE_TITLE}
          error={groupError}
          onCommit={(title) => onRenamePage(page.id, title)}
          onClose={() => setInlineRename(null)}
        />
      ) : (
        <ReorderRowButton id={page.id} title={title} scope="note" ids={siblingIds(page)} disabled={busy} onMove={onReorder} onOpen={() => onSelect(page.id)}
          onDoubleClick={!busy && page.locked !== true ? () => startInlineRename({ scope: "tree", id: page.id }) : undefined}
          onPrefetch={onPrefetch ? (immediate) => onPrefetch(page.id, immediate) : undefined}
          onCancelPrefetch={onCancelPrefetch ? () => onCancelPrefetch(page.id) : undefined}
          className="flex min-w-0 flex-1 items-center py-2 ps-1 pe-2 text-start" onMoveGroup={async groupId=>{
          const ok=await onMoveNote(page.id,groupId);
          if(ok && groupId)openGroup(groupId);
          else if(ok)setSectionOpen(sectionKindOf(page,kinds),true);
          return ok;
        }}>
          <span className={pageTitleClassName("truncate text-[14px] leading-5", page.title)}>{title}</span>
        </ReorderRowButton>
      )}
      {!isRenaming && (
        <span className="sidebar-row-actions">
          <button type="button" disabled={busy} className="notion-row-action"
            aria-label={t("Actions for {title}", { title })} title={t("Page options")}
            aria-haspopup="menu" aria-expanded={rowMenuOpen} aria-controls={rowMenuOpen ? rowMenuId : undefined}
            onClick={(event) => setRowMenu({ page, anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: false })}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              setRowMenu({ page, anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: event.key === "ArrowUp" });
            }}>
            <Ellipsis size={14} />
          </button>
          <NewPageButton kinds={kinds} busy={busy} onCreate={(kind) => create({ kind, parentId: page.id })} onGenerate={generate({ parentId: page.id })} onImportPptx={importPptx({ parentId: page.id })} onOpenChange={setAddMenuOpen(`page:${page.id}`)} className="notion-row-action"
            label={t("Add a page inside {title}", { title })} title={t("Add a page inside")} menuLabel={t("Add a page inside {title}", { title })}><Plus size={14} /></NewPageButton>
        </span>
      )}
    </div>
    );
  };

  const favoritesOpen = !sectionsCollapsed.favorites;
  const projectsOpen = !sectionsCollapsed.projects;
  const favoritesLabel = t("Favorites");
  const projectsLabel = t("Projects");
  const drawerPhase = resolveWorkspaceLoadPhase({
    pagesLoaded: listLoaded,
    pagesLoading: listLoading,
    pagesError: listError,
    pagesCount: pages.length,
    projectsLoaded,
    projectsLoading,
    projectsError: projectError,
    projectsCount: projects.length,
  });

  return (
    <aside className="notion-sidebar" data-reorder-list>
      <div className="sidebar-header flex h-14 items-center justify-between px-4">
        <NoteFableLogo />
        <div className="flex items-center gap-1.5">
          <button type="button" className="sidebar-header-pill-btn" {...SEARCH_INTENT_HANDLERS} onClick={onSearch} aria-label={t("Search")} title={`${t("Search")} (${t("Ctrl K")})`} aria-keyshortcuts="Control+K Meta+K">
            <Search size={15.5} strokeWidth={1.9} />
          </button>
          <button type="button" className="sidebar-header-pill-btn" onClick={onClose} aria-label={t("Close sidebar")} title={t("Toggle sidebar (Ctrl+B)")}>
            <PanelLeftClose size={16} strokeWidth={1.85} className="rtl-mirror" />
          </button>
        </div>
      </div>
      <WorkspaceNav view="pages" onChange={onWorkspaceChange} />
      <div className="sidebar-scroll min-h-0 flex-1 overflow-y-auto px-2.5 pt-2 pb-4">
        {drawerPhase === "loading" ? (
          <p className="px-2.5 py-2.5 text-xs leading-5 text-[var(--notion-faint)]">{t("Loading pages…")}</p>
        ) : drawerPhase === "error" ? (
          <div className="px-2.5 py-2.5">
            <p role="alert" className="text-xs leading-5 text-[#b91c1c]">{localizeSystemText(listError || projectError, t)}</p>
            {onRetryWorkspace && (
              <button type="button" className="notion-button mt-2" onClick={onRetryWorkspace}>{t("Retry")}</button>
            )}
          </div>
        ) : <>
        {favorites.length > 0 && <div className="sidebar-group">
          <div className="chat-project-heading">
            <button type="button" className="sidebar-section-toggle" aria-expanded={favoritesOpen}
              aria-label={favoritesOpen ? t("Collapse {title}", { title: favoritesLabel }) : t("Expand {title}", { title: favoritesLabel })}
              onClick={() => setSectionOpen("favorites", !favoritesOpen)}>
              <span className="truncate">{favoritesLabel}</span>
              <ChevronRight size={12} strokeWidth={2} className={`sidebar-chevron rtl-mirror${favoritesOpen ? " is-open" : ""}`} aria-hidden="true" />
            </button>
          </div>
          {favoritesOpen && favorites.map((favorite) => <LiveTitleRow key={favorite.id} page={favorite} render={(page) => {
            const title = displayPageTitle(page.title, t, page.kind);
            const isRenaming = inlineRename?.scope === "favorite" && inlineRename.id === page.id && page.locked !== true;
            return (
            <div key={page.id} className={`notion-session-row group${activeId === page.id ? " is-active" : ""}${isRenaming ? " is-renaming" : ""}`} data-page-kind={page.kind}>
              <button type="button" disabled={busy} aria-disabled={page.locked === true || undefined} className="chat-row-icon-button" aria-label={t("Change icon of {title}", { title })} title={t("Change icon")}
                aria-haspopup="dialog" aria-expanded={picker?.id === page.id}
                onPointerDown={iconPress.onPointerDown}
                onPointerCancel={iconPress.onPointerCancel}
                onClick={(event) => {
                  if (iconPress.resolve(event) === "open") { setPicker(null); onSelect(page.id); return; }
                  if (page.locked === true) return;
                  triggerRef.current = event.currentTarget;
                  const position = floatingPositionFor(event.currentTarget.getBoundingClientRect());
                  setPicker(picker?.id === page.id ? null : { id: page.id, position });
                }}>
                <span className="notes-row-icon" aria-hidden="true"><NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={15} strokeWidth={1.75} />} /></span>
              </button>
              {isRenaming ? (
                <SidebarInlineRename
                  key={`fav:${page.id}`}
                  initialValue={editablePageTitle(page.title)}
                  placeholder={t(untitledPageLabelKey(page.kind))}
                  label={t("Page title")}
                  maxLength={MAX_NOTE_TITLE}
                  error={groupError}
                  onCommit={(title) => onRenamePage(page.id, title)}
                  onClose={() => setInlineRename(null)}
                />
              ) : (
                <button type="button" data-inline-rename-trigger="" disabled={busy}
                  onClick={(event) => {
                    if (!busy && page.locked !== true && event.detail >= 2) return;
                    onSelect(page.id);
                  }}
                  onDoubleClick={!busy && page.locked !== true ? (event) => { event.preventDefault(); startInlineRename({ scope: "favorite", id: page.id }); } : undefined}
                  onPointerEnter={(event) => { if (event.pointerType !== "touch") onPrefetch?.(page.id, false); }}
                  onPointerLeave={() => onCancelPrefetch?.(page.id)}
                  onPointerDown={(event) => { if (event.pointerType !== "touch" && event.button === 0) onPrefetch?.(page.id, true); }}
                  onFocus={() => onPrefetch?.(page.id, true)}
                  className="flex min-w-0 flex-1 items-center py-2 ps-1 pe-2 text-start" title={title}>
                  <span className={pageTitleClassName("truncate text-[14px] leading-5", page.title)}>{title}</span>
                </button>
              )}
              {!isRenaming && (
                <span className="sidebar-row-actions">
                  {page.locked !== true && (
                    <button type="button" disabled={busy} onClick={() => startInlineRename({ scope: "favorite", id: page.id })} className="notion-row-action" aria-label={t("Rename {name}", { name: title })} title={t("Rename")}><Pencil size={13} /></button>
                  )}
                  <button type="button" disabled={busy} onClick={() => void onFavorite(page.id, false)} className="notion-row-action" aria-label={t("Remove {title} from Favorites", { title })} title={t("Remove from Favorites")}><StarOff size={13.5} /></button>
                </span>
              )}
            </div>
            );
          }} />)}
        </div>}
        <div className="sidebar-group">
          <div className="chat-project-heading">
            <button type="button" className="sidebar-section-toggle" aria-expanded={projectsOpen}
              aria-label={projectsOpen ? t("Collapse {title}", { title: projectsLabel }) : t("Expand {title}", { title: projectsLabel })}
              onClick={() => setSectionOpen("projects", !projectsOpen)}>
              <span className="truncate">{projectsLabel}</span>
              <ChevronRight size={12} strokeWidth={2} className={`sidebar-chevron rtl-mirror${projectsOpen ? " is-open" : ""}`} aria-hidden="true" />
            </button>
            <button type="button" className="notion-icon-button sidebar-heading-add" {...PROJECT_EDITOR_INTENT_HANDLERS} onClick={() => { setSectionOpen("projects", true); setCreatingProject(true); }} aria-label={t("New project")} title={t("New project")}><Plus size={14.5} strokeWidth={1.9} /></button>
          </div>
          {projectError && <p role="alert" className="px-2.5 text-xs text-[#b91c1c]">{localizeSystemText(projectError, t)}</p>}
          {projectsOpen && projects.map((project) => {
            const members = roots.filter((page) => pageProjectId(page) === project.id);
            const open = !collapsed[project.id];
            const menuOpen = projectMenu?.project.id === project.id;
            return (
              <div key={project.id}>
                <div
                  className={`notion-session-row sidebar-project-row vt-row group${menuOpen ? " is-menu-open" : ""}`}
                  style={rowName(`wproj-${project.id}`)}
                  data-order-id={project.id}
                  data-order-scope="project"
                  data-note-group-drop={project.id}
                >
                  <button
                    type="button"
                    className="notes-row-toggle"
                    aria-expanded={open}
                    onClick={() => toggle(project.id)}
                    aria-label={open ? t("Collapse {title}", { title: project.name }) : t("Expand {title}", { title: project.name })}
                  >
                    <ChevronRight size={12.5} strokeWidth={1.9} className={`sidebar-chevron rtl-mirror${open ? " is-open" : ""}`} />
                  </button>
                  <ReorderRowButton
                    id={project.id}
                    title={project.description ? `${project.name} — ${project.description}` : project.name}
                    scope="project"
                    ids={projectIds}
                    disabled={busy}
                    onMove={onReorderProject}
                    onOpen={() => toggle(project.id)}
                    className="chat-project-toggle !ps-0.5"
                  >
                    <ProjectBadge icon={project.icon} color={project.color} size="sm" />
                    <span className="sidebar-project-name truncate">{project.name}</span>
                    {project.pinned && <Pin size={11.5} className="shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />}
                  </ReorderRowButton>
                  <span className="sidebar-row-actions">
                    <button
                      type="button"
                      disabled={busy}
                      className="notion-row-action chat-more-button"
                      aria-label={t("Actions for project {name}", { name: project.name })}
                      aria-haspopup="menu"
                      aria-expanded={menuOpen}
                      aria-controls={menuOpen ? projectMenuId : undefined}
                      onClick={(event) => {
                        if (onGenerate || (onImportPptx && kinds.includes("slides"))) void preloadAiCreationDialogs();
                        setProjectMenuError("");
                        setProjectMenu({ project, anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: false });
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                        event.preventDefault();
                        if (onGenerate || (onImportPptx && kinds.includes("slides"))) void preloadAiCreationDialogs();
                        setProjectMenuError("");
                        setProjectMenu({ project, anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: event.key === "ArrowUp" });
                      }}
                    >
                      <Ellipsis size={15} strokeWidth={1.8} />
                    </button>
                  </span>
                </div>
                {open && <div className="notes-group-members">
                  {members.length ? members.map(tree) : <p className="px-2.5 py-1.5 text-xs text-[var(--notion-faint)]">{t("No pages in this project.")}</p>}
                </div>}
              </div>
            );
          })}
        </div>
        {iconError && <p role="alert" className="px-2.5 text-xs text-[#b91c1c]">{t(iconError)}</p>}
        {/* 分区（ノート・ホワイトボード・スライド）：プロジェクトに入っていない最上位のページを種類ごとに。見出しは押すと折りたたみ、
            「+」はその種類を作る。見出しはプロジェクトから外す放し先で、同じ分区に並ぶページだけを受ける。 */}
        {sections.map((section) => {
          const label = t(PAGE_KIND_SECTION_LABELS[section.kind]);
          const open = !sectionsCollapsed[section.kind];
          return <div key={section.kind} className="notes-section sidebar-group">
            <div className="chat-project-heading notes-section-heading" data-note-group-drop="" data-drop-kind={section.kind}>
              <button type="button" className="sidebar-section-toggle notes-section-toggle" aria-expanded={open} onClick={() => setSectionOpen(section.kind, !open)}
                aria-label={open ? t("Collapse {title}", { title: label }) : t("Expand {title}", { title: label })}>
                <span className="truncate">{label}</span>
                <ChevronRight size={12} strokeWidth={2} className={`sidebar-chevron rtl-mirror${open ? " is-open" : ""}`} aria-hidden="true" />
              </button>
              {/* 各分区（ノート・ホワイトボード・スライド）の「+」は、新規作成とその種類を初期選択した「Generate with AI」を出す（スライドは PowerPoint 取り込みも）。 */}
              <NewPageButton kinds={[section.kind]} busy={busy} onCreate={(kind) => create({ kind })} onGenerate={generate({ kind: section.kind })} onImportPptx={importPptx()} className="notion-icon-button sidebar-heading-add"
                label={t(PAGE_KIND_NEW_LABELS[section.kind])} menuLabel={t(PAGE_KIND_NEW_LABELS[section.kind])}><Plus size={14.5} strokeWidth={1.9} /></NewPageButton>
            </div>
            {open && section.roots.map(tree)}
            {open && section.kind === "note" && !pages.length && <p className="px-2.5 py-2.5 text-xs leading-5 text-[var(--notion-faint)]">{t("Your notes will appear here.")}</p>}
          </div>;
        })}
        </>}
      </div>
      <div className="sidebar-utility-footer shrink-0 px-2.5 py-1.5">
        <button type="button" className="notion-sidebar-action is-subtle" aria-haspopup="dialog" {...PAGE_DIALOGS_INTENT_HANDLERS} onClick={() => setTrashOpen(true)}><Trash2 size={15} strokeWidth={1.75} /><span>{t("Trash")}</span></button>
      </div>
      {/* 上部バーの「ゴミ箱へ」と同じ確認の小窓。移せなかったら閉じずに理由を出す。送っている間は Esc・「戻る」でも閉じない。 */}
      {deleting && <LazyConfirmDialog title={t("Move page to Trash?")} confirmLabel={t("Move to Trash")} error={deleteError} onClose={() => setDeleting(null)} onLazyDismiss={() => setDeleting(null)}
        body={`${t("“{title}” will be moved to Trash. You can restore it for {count} days.", { title: displayPageTitle(deleting.title, t, deleting.kind), count: TRASH_RETENTION_DAYS })}${children.has(deleting.id) ? ` ${t("Its sub-pages move to Trash with it.")}` : ""}`}
        onConfirm={async () => (await onDelete(deleting.id)) === true} />}
      {trashOpen && <LazyNoteTrashDialog onClose={() => setTrashOpen(false)} onLazyDismiss={() => setTrashOpen(false)} />}
      {moving && <LazyMoveNoteDialog page={pages.find((page) => page.id === moving.id) ?? moving} projects={projects} error={groupError}
        onMove={onMoveNote} onCreateProject={(name) => onCreateProject({ name, description: null, icon: "folder", color: "blue" })} onClose={() => setMoving(null)} onLazyDismiss={() => setMoving(null)} pages={pages}
        onMoveToPage={async (pageId, parentId) => { const ok = await onMoveToPage(pageId, parentId); if (ok) expand(parentId); return ok; }} />}
      {rowMenu && (() => {
        const target = pages.find((page) => page.id === rowMenu.page.id) ?? rowMenu.page;
        const closeMenu = () => setRowMenu(null);
        return (
          <AnswerMenu id={rowMenuId} label={t("Actions for {title}", { title: displayPageTitle(target.title, t, target.kind) })} className="chat-row-menu"
            anchor={rowMenu.anchor} trigger={rowMenu.trigger} focusLast={rowMenu.focusLast} onClose={closeMenu}>
            {target.locked !== true && (
              <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { startInlineRename({ scope: "tree", id: target.id }); }}>
                <Pencil size={15} aria-hidden="true" />{t("Rename")}
              </button>
            )}
            {target.locked !== true && (
              <button type="button" role="menuitem" className="chat-menu-item" aria-haspopup="dialog" data-page-id={target.id} onClick={openPickerFromMenu}>
                <Smile size={15} aria-hidden="true" />{t("Change icon")}
              </button>
            )}
            <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { closeMenu(); void onFavorite(target.id, !target.favoritedAt); }}>
              {target.favoritedAt ? <StarOff size={15} aria-hidden="true" /> : <Star size={15} aria-hidden="true" />}
              {target.favoritedAt ? t("Remove from Favorites") : t("Add to Favorites")}
            </button>
            <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { closeMenu(); setMoving(target); }}>
              <FolderInput size={15} aria-hidden="true" />{t("Move to")}
            </button>
            <hr className="chat-menu-divider" />
            <button type="button" role="menuitem" className="chat-menu-item is-danger" onClick={() => { closeMenu(); setDeleting(target); }}>
              <Trash2 size={15} aria-hidden="true" />{t("Move to Trash")}
            </button>
          </AnswerMenu>
        );
      })()}
      {projectMenu && (() => {
        const target = projects.find((entry) => entry.id === projectMenu.project.id) ?? projectMenu.project;
        const closeMenu = () => {
          setProjectMenuError("");
          setProjectMenuBusy(false);
          setProjectMenu(null);
        };
        const pinned = Boolean(target.pinned);
        const canImportPptx = Boolean(onImportPptx && kinds.includes("slides"));
        return (
          <AnswerMenu id={projectMenuId} label={t("Actions for project {name}", { name: target.name })} className="chat-row-menu"
            anchor={projectMenu.anchor} trigger={projectMenu.trigger} focusLast={projectMenu.focusLast} onClose={() => { if (!projectMenuBusy) closeMenu(); }}>
            {kinds.map((kind) => (
              <button key={kind} type="button" role="menuitem" disabled={busy || projectMenuBusy} className="chat-menu-item" onClick={() => { closeMenu(); create({ kind, groupId: target.id }); }}>
                <PageKindIcon kind={kind} size={15} aria-hidden="true" />{t(PAGE_KIND_NEW_LABELS[kind])}
              </button>
            ))}
            {onGenerate && (
              <button type="button" role="menuitem" disabled={busy || projectMenuBusy} className="chat-menu-item" aria-haspopup="dialog" {...AI_CREATION_INTENT_HANDLERS} onClick={() => { closeMenu(); onGenerate({ groupId: target.id }); }}>
                <AppIcon size={15} />{t("Generate with AI")}
              </button>
            )}
            {canImportPptx && onImportPptx && (
              <button type="button" role="menuitem" disabled={busy || projectMenuBusy} className="chat-menu-item" aria-haspopup="dialog" {...AI_CREATION_INTENT_HANDLERS} onClick={() => { closeMenu(); onImportPptx({ groupId: target.id }); }}>
                <Upload size={15} aria-hidden="true" />{t("Import PowerPoint")}
              </button>
            )}
            <hr className="chat-menu-divider" />
            <button type="button" role="menuitem" disabled={projectMenuBusy} className="chat-menu-item" onClick={() => { closeMenu(); onOpenProject(target.id); }}>
              <ArrowUpRight size={15} aria-hidden="true" />{t("Open project")}
            </button>
            <button type="button" role="menuitem" disabled={projectMenuBusy} className="chat-menu-item" onClick={() => { closeMenu(); setEditingProject(target); }}>
              <Pencil size={15} aria-hidden="true" />{t("Edit project")}
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={busy || projectMenuBusy}
              className="chat-menu-item"
              onClick={() => {
                if (projectMenuBusy) return;
                setProjectMenuBusy(true);
                setProjectMenuError("");
                void onUpdateProject(target.id, { pinned: !pinned })
                  .then((saved) => {
                    if (saved) closeMenu();
                    else setProjectMenuError(msg("Could not save the change. Please try again."));
                  })
                  .catch((caught: unknown) => {
                    setProjectMenuError(caught instanceof Error && caught.message ? caught.message : msg("Could not save the change. Please try again."));
                  })
                  .finally(() => {
                    setProjectMenuBusy(false);
                  });
              }}
            >
              {pinned ? <PinOff size={15} aria-hidden="true" /> : <Pin size={15} aria-hidden="true" />}
              {pinned ? t("Unpin") : t("Pin")}
            </button>
            <hr className="chat-menu-divider" />
            <button type="button" role="menuitem" disabled={projectMenuBusy} className="chat-menu-item is-danger" onClick={() => { closeMenu(); setDeleteProjectError(""); setDeletingProject(target); }}>
              <Trash2 size={15} aria-hidden="true" />{t("Delete project")}
            </button>
            {projectMenuError && <p role="alert" className="chat-menu-error">{localizeSystemText(projectMenuError, t)}</p>}
          </AnswerMenu>
        );
      })()}
      {creatingProject && (
        <LazyProjectEditorDialog
          onClose={() => setCreatingProject(false)}
          onLazyDismiss={() => setCreatingProject(false)}
          onSave={async (payload) => Boolean(await onCreateProject(payload))}
        />
      )}
      {editingProject && (
        <LazyProjectEditorDialog
          project={editingProject}
          onClose={() => setEditingProject(null)}
          onLazyDismiss={() => setEditingProject(null)}
          onSave={async (payload) => Boolean(await onUpdateProject(editingProject.id, payload))}
        />
      )}
      {deletingProject && <LazyConfirmDialog title={t("Delete project?")} confirmLabel={t("Delete project")} error={deleteProjectError} onClose={() => setDeletingProject(null)} onLazyDismiss={() => setDeletingProject(null)}
        body={t("“{name}” will be deleted. Its chats and pages are kept and move out of the project. Its instructions and uploaded files are deleted.", { name: deletingProject.name })}
        onConfirm={async () => {
          setDeleteProjectError("");
          try {
            return await onDeleteProject(deletingProject.id);
          } catch (caught) {
            setDeleteProjectError(caught instanceof Error && caught.message ? caught.message : msg("Could not save the project. Please try again."));
            return false;
          }
        }} />}
      <SidebarFooter
        primaryAction={(
          <NewPageButton kinds={kinds} busy={busy} onCreate={(kind) => create({ kind })} onGenerate={generate()} onImportPptx={importPptx()} className="sidebar-footer-cta" menuLabel={t("New page")}>
            <Plus size={15.5} strokeWidth={2.2} aria-hidden="true" />
            <span>{kinds.length > 1 ? t("New") : t("New note")}</span>
            {kinds.length > 1 && <ChevronDown size={13.5} aria-hidden="true" />}
          </NewPageButton>
        )}
      />
      {picker && pickerPage && (
        <FloatingEmojiPopover position={picker.position} trigger={triggerRef} current={pickerPage.icon} allowUpload
          onChange={async (icon) => { setIconError(""); if (!(await onChangeIcon(pickerPage.id, icon))) setIconError(msg("Could not change the icon. Try again.")); }} onClose={closePicker} />
      )}
    </aside>
  );
}
