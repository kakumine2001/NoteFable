import { ChevronLeft, ChevronRight, Clock3, Ellipsis, FolderInput, FolderPlus, LayoutGrid, Pin, Plus, Star, Upload } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AnswerMenu } from "@/components/answer-actions";
import { ReorderRowButton } from "@/components/reorder-row-button";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { pageProjectId, type ReorderRequest } from "@/lib/list-order";
import { ProjectBadge } from "@/components/project-badge";
import type { ProjectEditorPayload } from "@/components/project-editor-dialog";
import { WorkspaceSwitch, type WorkspaceView } from "@/components/workspace-nav";
import { childrenByParent, rootPages } from "@/lib/note-tree";
import { useExpandedPages } from "@/lib/use-expanded-pages";
import { rowName } from "@/lib/view-transition";
import type { ChatProjectSummary } from "@/types/chat";
import type { NotePageSummary } from "@/types/notes";
import "@/components/project-hub.css";
import { useI18n } from "@/components/i18n-provider";
import { isDataSaverConnection, isTouchPrimaryDevice, scheduleIdleTask, scheduleStaggeredIdleTasks } from "@/lib/idle-preload";
import { AI_CREATION_INTENT_HANDLERS, LazyMoveNoteDialog, LazyProjectEditorDialog, PAGE_DIALOGS_INTENT_HANDLERS, PROJECT_EDITOR_INTENT_HANDLERS, PROJECT_VIEWS_INTENT_HANDLERS, preloadAiCreationDialogs } from "@/lib/lazy-dialogs";
import { preloadPageEditor } from "@/lib/preload-editor";
import { greetingFor, recentPages, relativeTime } from "@/lib/notes-home-text";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { WorkspaceAiEntry } from "@/components/ai-generate-panel";
import type { AiGenerateKind } from "@/lib/ai-generate";
import { NOTE_COVERS, coverImageUrl, isPresetCover } from "@/lib/note-document";
import { creatablePageKinds, PAGE_KIND_LABELS, PAGE_KIND_NEW_LABELS, PAGE_KIND_SECTION_LABELS, pageKindOf, type PageKind } from "@/lib/page-kinds";
import {
  sectionKindOf,
  showsImportMarkdownForFilter,
  showsImportPowerPointForFilter,
  workspaceCreateKinds,
  workspaceQuickCreateKind,
  workspaceSections,
  type NewPageRequest,
} from "@/lib/workspace-sections";

// Notes のホーム: 作成済みのページをプロジェクトごと（種類は混ぜる）と、プロジェクトなしは種類ごとの分区（サイドバーと同じ、#168）に並べて、
// 押したものを開く。ページが 0 件のときは呼び出し側が空状態を出す。
// パソコン幅（40rem 以上）では、上にあいさつ・クイック作成デッキ・「最近編集したページ」のカード（すべての種類、種類のアイコン付き）を出す。
export function NotesHome({ pages, projects, groupError, busy, onOpen, onPrefetch, onCancelPrefetch, onCreate, onGenerate, onImportPptx, onImport, onWorkspaceChange, onMoveNote, onCreateProject, onOpenProject, onReorder, onMoveToPage }: {
  onMoveToPage: (pageId: string, parentId: string) => Promise<unknown>;
  pages: NotePageSummary[];
  onReorder:(move:ReorderRequest)=>Promise<unknown>;
  projects: ChatProjectSummary[];
  groupError: string;
  busy: boolean;
  onOpen: (id: string) => void;
  onPrefetch?: (id: string, immediate?: boolean) => void;
  onCancelPrefetch?: (id?: string) => void;
  // 種類を指定して作る（省略はノート）。作成カードは作れる種類ごとに 1 つ。
  onCreate: (request?: NewPageRequest) => void;
  // 統合「AI で生成」パネルを開く（ホームのスタジオ入力欄から。現在の種別フィルターを引き継ぐ）。
  onGenerate?: (opts: { kind: AiGenerateKind; prompt?: string; autoStart?: boolean }) => void;
  // スライド専用の PowerPoint 取り込み。
  onImportPptx?: () => void;
  onImport?: (files: File[]) => void;
  onWorkspaceChange: (view: WorkspaceView) => void;
  onMoveNote: (pageId: string, groupId: string | null) => Promise<unknown>;
  onCreateProject: (payload: ProjectEditorPayload) => Promise<ChatProjectSummary | null>;
  onOpenProject?: (projectId: string) => void;
}) {
  const { t, tag, locale } = useI18n();
  const plusMenuId = useId();
  const moreMenuId = useId();
  const importInputRef = useRef<HTMLInputElement>(null);
  const recentListRef = useRef<HTMLUListElement>(null);
  const filterBarRef = useRef<HTMLDivElement>(null);
  const [recentScroll, setRecentScroll] = useState({ prev: false, next: false });
  const [filterFade, setFilterFade] = useState(false);
  const [moving, setMoving] = useState<NotePageSummary | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [plusMenu, setPlusMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [moreMenu, setMoreMenu] = useState<{ anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [kindFilter, setKindFilter] = useState<PageKind | null>(null);
  // ホームを開いた時刻。あいさつと相対時刻の基準にする。
  const [openedAt] = useState(() => Date.now());
  const closePlusMenu = useCallback(() => setPlusMenu(null), []);
  const closeMoreMenu = useCallback(() => setMoreMenu(null), []);
  // サブページの木。最上位のページをプロジェクトごとと種類ごとの分区に並べ、子は開いた親の下に字下げして出す（開閉はサイドバーと共有）。
  const kinds = creatablePageKinds();
  const multiKind = kinds.length > 1;
  const activeFilter = multiKind && kindFilter && kinds.includes(kindFilter) ? kindFilter : null;
  const matchesFilter = (page: NotePageSummary) => !activeFilter || sectionKindOf(page, kinds) === activeFilter;
  const recent = recentPages(activeFilter ? pages.filter(matchesFilter) : pages);
  const createKinds = workspaceCreateKinds(kinds, activeFilter);
  const quickCreateKind = workspaceQuickCreateKind(kinds, activeFilter);
  const plusOpensMenu = activeFilter === null && multiKind;
  const showImportMarkdown = Boolean(onImport) && showsImportMarkdownForFilter(activeFilter);
  const showImportPptx = Boolean(onImportPptx) && showsImportPowerPointForFilter(kinds, activeFilter);
  const creatableKindsKey = kinds.join(",");
  // タッチ端末で「Whiteboards / Slides / Notes」タブを切り替えたとき、その種類のエディターを空き時間に軽く温める。
  useEffect(() => {
    if (!activeFilter || !isTouchPrimaryDevice()) return;
    return scheduleIdleTask(() => {
      preloadPageEditor(activeFilter, locale);
    }, { delayMs: 150, timeoutMs: 3000, fallbackDelayMs: 600 });
  }, [activeFilter, locale]);
  // モバイルの「+」作成メニューが開いたとき、一覧に出ている種類のエディターを空き時間に時間差で温める。
  useEffect(() => {
    if (!plusMenu || !plusOpensMenu || !isTouchPrimaryDevice()) return;
    const targets = creatableKindsKey ? creatableKindsKey.split(",") as PageKind[] : [];
    return scheduleStaggeredIdleTasks(
      targets.map((kind) => () => preloadPageEditor(kind, locale)),
      { delayMs: 150, staggerMs: 1000, timeoutMs: 3000, fallbackDelayMs: 600 },
    );
  }, [plusMenu, plusOpensMenu, creatableKindsKey, locale]);
  const updateRecentScroll = useCallback(() => {
    const el = recentListRef.current;
    if (!el) { setRecentScroll({ prev: false, next: false }); return; }
    const max = Math.max(0, el.scrollWidth - el.clientWidth);
    const pos = Math.abs(el.scrollLeft);
    const prev = pos > 2;
    const next = max - pos > 2;
    setRecentScroll((cur) => (cur.prev === prev && cur.next === next ? cur : { prev, next }));
  }, []);
  const updateFilterFade = useCallback(() => {
    const el = filterBarRef.current;
    if (!el) { setFilterFade(false); return; }
    const remaining = el.scrollWidth - el.clientWidth - Math.abs(el.scrollLeft);
    setFilterFade((cur) => (cur === (remaining > 2) ? cur : remaining > 2));
  }, []);
  useEffect(() => {
    const el = recentListRef.current;
    if (!el) return;
    el.scrollLeft = 0;
    const raf = requestAnimationFrame(updateRecentScroll);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateRecentScroll) : null;
    observer?.observe(el);
    return () => { cancelAnimationFrame(raf); observer?.disconnect(); };
  }, [recent.length, activeFilter, updateRecentScroll]);
  useEffect(() => {
    const el = filterBarRef.current;
    if (!el) return;
    const raf = requestAnimationFrame(updateFilterFade);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(updateFilterFade) : null;
    observer?.observe(el);
    return () => { cancelAnimationFrame(raf); observer?.disconnect(); };
  }, [kinds.length, tag, updateFilterFade]);
  function scrollRecent(direction: -1 | 1) {
    const el = recentListRef.current;
    if (!el) return;
    const rtl = getComputedStyle(el).direction === "rtl";
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    el.scrollBy({ left: (rtl ? -1 : 1) * direction * 420, behavior: reduced ? "auto" : "smooth" });
  }
  const relative = new Intl.RelativeTimeFormat(tag, { numeric: "auto" });
  const children = childrenByParent(pages);
  const roots = rootPages(pages);
  const sections = workspaceSections(pages, projects, kinds);
  const sectionOf = new Map(sections.flatMap((section) => section.roots.map((page) => [page.id, section] as const)));
  const projectIds = new Set(projects.map((project) => project.id));
  const favorites = pages.filter((page) => page.favoritedAt).sort((a, b) => (a.favoritedAt ?? "").localeCompare(b.favoritedAt ?? ""));
  const [expanded, toggleExpanded] = useExpandedPages();
  const ids = new Set(pages.map((page) => page.id));
  const visibleFavorites = favorites.filter(matchesFilter);
  // プロジェクトなしの最上位は、同じ分区の中だけで動かす。
  const siblingIds = (page: NotePageSummary) => sectionOf.get(page.id)?.roots.map((item) => item.id) ?? (children.get(page.parentId && ids.has(page.parentId) ? page.parentId : null) ?? [])
    .filter((item) => pageProjectId(item) === pageProjectId(page)).map((item) => item.id);

  const item = (page: NotePageSummary, { showKindTag = false, flat = false }: { showKindTag?: boolean; flat?: boolean } = {}) => {
    const title = displayPageTitle(page.title, t, page.kind);
    const kids = children.get(page.id) ?? [];
    const kind = pageKindOf(page);
    // サイドバーと同じく、どのページにも開閉の矢印を出す（サブページがなければ「No pages inside」）。絞り込み中はフラットに表示する。
    const open = !flat && !!expanded[page.id];
    const rowInner = <>
      <span className={`notes-home-icon${page.icon ? " has-custom" : ` is-${kind}`}`} aria-hidden="true"><NoteIcon icon={page.icon} fallback={<PageKindIcon kind={kind} size={16} />} /></span>
      <span className={pageTitleClassName("notes-home-name", page.title)}>{title}</span>
      {showKindTag && multiKind && <span className={`ws-kind-badge is-${kind}`}>{t(PAGE_KIND_LABELS[kind])}</span>}
      <time className="notes-home-date" dateTime={page.updatedAt}>
        {new Date(page.updatedAt).toLocaleDateString(tag, { month: "short", day: "numeric" })}
      </time>
    </>;
    return <li key={page.id} className="notes-home-node">
      <div className="notes-home-item vt-row" style={rowName(`hrow-${page.id}`)}
        data-order-id={flat ? undefined : page.id} data-order-scope={flat ? undefined : "note"}
        data-page-kind={flat ? undefined : sectionKindOf(page, kinds)} data-drop-kind={flat ? undefined : sectionOf.get(page.id)?.kind}>
        {!flat && <button type="button" className="notes-home-toggle" aria-expanded={open} onClick={() => toggleExpanded(page.id, !open)}
          aria-label={open ? t("Collapse {title}", { title }) : t("Expand {title}", { title })}>
          <ChevronRight size={15} className={`sidebar-chevron rtl-mirror${open ? " is-open" : ""}`} />
        </button>}
        {flat ? (
          <button type="button" className="notes-home-row" disabled={busy} onClick={() => onOpen(page.id)}
            onPointerEnter={(event) => { if (event.pointerType !== "touch") onPrefetch?.(page.id, false); }}
            onPointerLeave={() => onCancelPrefetch?.(page.id)}
            onPointerDown={(event) => { if (event.pointerType !== "touch" && event.button === 0) onPrefetch?.(page.id, true); }}
            onFocus={() => onPrefetch?.(page.id, true)}>
            {rowInner}
          </button>
        ) : (
          <ReorderRowButton id={page.id} title={title} scope="note" ids={siblingIds(page)} disabled={busy} onMove={onReorder} onMoveGroup={groupId=>onMoveNote(page.id,groupId)} onOpen={() => onOpen(page.id)}
            onPrefetch={onPrefetch ? (immediate) => onPrefetch(page.id, immediate) : undefined}
            onCancelPrefetch={onCancelPrefetch ? () => onCancelPrefetch(page.id) : undefined}
            className="notes-home-row">
            {rowInner}
          </ReorderRowButton>
        )}
        <button type="button" className="notes-home-move" disabled={busy} {...PAGE_DIALOGS_INTENT_HANDLERS} onClick={() => setMoving(page)} aria-label={t("Move {title} to a project", { title })} title={t("Move to project")}><FolderInput size={16} /></button>
      </div>
      {open && (kids.length ? <ul className="notes-home-sub">{kids.map((child) => item(child, { showKindTag }))}</ul> : <p className="notes-home-empty notes-home-sub">{t("No pages inside")}</p>)}
    </li>;
  };

  const visibleProjects = activeFilter
    ? projects
        .map((project) => {
          const members = pages.filter((page) => pageProjectId(page) === project.id && matchesFilter(page));
          return { project, members, total: members.length };
        })
        .filter(({ members }) => members.length > 0)
    : projects.map((project) => ({
        project,
        members: roots.filter((page) => pageProjectId(page) === project.id),
        total: pages.filter((page) => pageProjectId(page) === project.id).length,
      }));

  const ungroupedFiltered = activeFilter
    ? pages.filter((page) => (!pageProjectId(page) || !projectIds.has(pageProjectId(page)!)) && matchesFilter(page))
    : [];
  const visibleSections = activeFilter
    ? (ungroupedFiltered.length > 0 ? [{ kind: activeFilter, roots: ungroupedFiltered, count: ungroupedFiltered.length }] : [])
    : sections.filter((section) => section.roots.length > 0);

  const filterEmpty = activeFilter !== null && visibleFavorites.length === 0 && visibleProjects.length === 0 && visibleSections.length === 0;

  return (
    <div className="notes-column notes-home" data-reorder-list>
      <div className="notion-home-switch"><WorkspaceSwitch view="pages" onChange={onWorkspaceChange} /></div>

      {onImport && (
        <input ref={importInputRef} type="file" multiple accept=".md,.markdown,.txt,text/markdown,text/plain" className="sr-only"
          onChange={(event) => {
            const picked = Array.from(event.target.files ?? []);
            event.target.value = "";
            if (picked.length) onImport(picked);
          }} />
      )}

      <header className="ws-home-header">
        <div className="ws-home-title-wrap">
          <h1 className="notes-home-greeting">{t(greetingFor(new Date(openedAt).getHours()))}</h1>
          <h1 className="notes-home-title" data-note-group-drop="">{t("Workspace")}</h1>
        </div>
        <div className="ws-home-mobile-actions">
          <button
            type="button"
            className="ws-circle-btn"
            disabled={busy}
            aria-label={plusOpensMenu ? t("New page") : t(PAGE_KIND_NEW_LABELS[quickCreateKind])}
            title={plusOpensMenu ? t("New page") : t(PAGE_KIND_NEW_LABELS[quickCreateKind])}
            aria-haspopup={plusOpensMenu ? "menu" : undefined}
            aria-expanded={plusOpensMenu ? Boolean(plusMenu) : undefined}
            aria-controls={plusOpensMenu && plusMenu ? plusMenuId : undefined}
            onClick={(event) => {
              if (plusOpensMenu) {
                setPlusMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: false });
              } else {
                onCreate({ kind: quickCreateKind });
              }
            }}
            onKeyDown={(event) => {
              if (!plusOpensMenu || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
              event.preventDefault();
              setPlusMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: event.key === "ArrowUp" });
            }}
          >
            <Plus size={19} strokeWidth={2} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="ws-circle-btn"
            disabled={busy}
            aria-label={t("More options")}
            title={t("More options")}
            aria-haspopup="menu"
            aria-expanded={Boolean(moreMenu)}
            aria-controls={moreMenu ? moreMenuId : undefined}
            onClick={(event) => {
              if (showImportPptx) void preloadAiCreationDialogs();
              setMoreMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: false });
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              if (showImportPptx) void preloadAiCreationDialogs();
              setMoreMenu({ anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: event.key === "ArrowUp" });
            }}
          >
            <Ellipsis size={19} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div className="ws-home-utils">
          <button type="button" className="ws-util-pill" disabled={busy} {...PROJECT_EDITOR_INTENT_HANDLERS} onClick={() => setCreatingProject(true)}>
            <FolderPlus size={14} aria-hidden="true" /><span>{t("New project")}</span>
          </button>
          {showImportMarkdown && (
            <button type="button" className="ws-util-pill" disabled={busy} onClick={() => importInputRef.current?.click()}>
              <Upload size={14} aria-hidden="true" /><span>{t("Import Markdown")}</span>
            </button>
          )}
          {showImportPptx && (
            <button type="button" className="ws-util-pill" disabled={busy} aria-haspopup="dialog" {...AI_CREATION_INTENT_HANDLERS} onClick={onImportPptx}>
              <Upload size={14} aria-hidden="true" /><span>{t("Import PowerPoint")}</span>
            </button>
          )}
        </div>
      </header>

      {plusMenu && plusOpensMenu && (
        <AnswerMenu
          id={plusMenuId}
          label={t("New page")}
          className="ws-home-menu"
          anchor={plusMenu.anchor}
          trigger={plusMenu.trigger}
          focusLast={plusMenu.focusLast}
          onClose={closePlusMenu}
        >
          {kinds.map((kind) => (
            <button
              key={kind}
              type="button"
              role="menuitem"
              className="chat-menu-item ws-menu-item"
              onClick={() => {
                closePlusMenu();
                onCreate({ kind });
              }}
            >
              <PageKindIcon kind={kind} size={16} aria-hidden="true" />
              <span className="ws-menu-item-label">{t(PAGE_KIND_NEW_LABELS[kind])}</span>
            </button>
          ))}
        </AnswerMenu>
      )}

      {moreMenu && (
        <AnswerMenu
          id={moreMenuId}
          label={t("More options")}
          className="ws-home-menu"
          anchor={moreMenu.anchor}
          trigger={moreMenu.trigger}
          focusLast={moreMenu.focusLast}
          onClose={closeMoreMenu}
        >
          <button
            type="button"
            role="menuitem"
            className="chat-menu-item ws-menu-item"
            aria-haspopup="dialog"
            {...PROJECT_EDITOR_INTENT_HANDLERS}
            onClick={() => {
              closeMoreMenu();
              setCreatingProject(true);
            }}
          >
            <FolderPlus size={16} aria-hidden="true" />
            <span className="ws-menu-item-label">{t("New project")}</span>
          </button>
          {(showImportMarkdown || showImportPptx) && (
            <>
              <hr className="chat-menu-divider" />
              {showImportMarkdown && (
                <button
                  type="button"
                  role="menuitem"
                  className="chat-menu-item ws-menu-item"
                  onClick={() => {
                    closeMoreMenu();
                    importInputRef.current?.click();
                  }}
                >
                  <Upload size={16} aria-hidden="true" />
                  <span className="ws-menu-item-label">{t("Import Markdown")}</span>
                </button>
              )}
              {showImportPptx && (
                <button
                  type="button"
                  role="menuitem"
                  className="chat-menu-item ws-menu-item"
                  aria-haspopup="dialog"
                  {...AI_CREATION_INTENT_HANDLERS}
                  onClick={() => {
                    closeMoreMenu();
                    onImportPptx?.();
                  }}
                >
                  <Upload size={16} aria-hidden="true" />
                  <span className="ws-menu-item-label">{t("Import PowerPoint")}</span>
                </button>
              )}
            </>
          )}
        </AnswerMenu>
      )}

      {multiKind && (
        <div className="ws-home-filter">
          <div
            ref={filterBarRef}
            className={`ws-filter-bar${filterFade ? " has-end-fade" : ""}`}
            role="group"
            aria-label={t("Page type")}
            onScroll={updateFilterFade}
          >
            <button type="button" aria-pressed={activeFilter === null}
              className={`ws-filter-pill${activeFilter === null ? " is-active" : ""}`}
              onClick={() => setKindFilter(null)}>
              {t("All")}
            </button>
            {kinds.map((kind) => (
              <button key={kind} type="button" aria-pressed={activeFilter === kind}
                className={`ws-filter-pill is-${kind}${activeFilter === kind ? " is-active" : ""}`}
                onClick={() => setKindFilter(kind)}>
                <PageKindIcon kind={kind} size={13} aria-hidden="true" />
                <span>{t(PAGE_KIND_SECTION_LABELS[kind])}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {onGenerate && (
        <WorkspaceAiEntry kinds={kinds} activeFilter={activeFilter} busy={busy} onOpen={onGenerate} />
      )}

      <div className="ws-home-create">
        <NewPageButtons kinds={createKinds} deck={multiKind} busy={busy} onCreate={(kind) => onCreate({ kind })} />
      </div>

      {recent.length > 0 && (
        <div className="notes-home-hero">
          <section aria-labelledby="notes-home-recent">
            <div className="ws-recent-head">
              <h2 id="notes-home-recent" className="notes-home-section"><Clock3 size={14} aria-hidden="true" /><span>{t("Recently edited")}</span></h2>
              {(recentScroll.prev || recentScroll.next) && (
                <div className="ws-recent-nav">
                  <button type="button" className="ws-recent-nav-btn" disabled={!recentScroll.prev} aria-label={t("Previous")} onClick={() => scrollRecent(-1)}>
                    <ChevronLeft size={14} className="rtl-mirror" aria-hidden="true" />
                  </button>
                  <button type="button" className="ws-recent-nav-btn" disabled={!recentScroll.next} aria-label={t("Next")} onClick={() => scrollRecent(1)}>
                    <ChevronRight size={14} className="rtl-mirror" aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>
            <ul ref={recentListRef} className="notes-recent-list" onScroll={updateRecentScroll}>
              {recent.map((page) => {
                const kind = pageKindOf(page);
                const preset = isPresetCover(page.cover) ? NOTE_COVERS[page.cover] : null;
                const imageUrl = coverImageUrl(page.cover);
                const hasCover = Boolean(preset || imageUrl);
                return <li key={page.id}>
                  <button type="button" className={`notes-recent-card is-${kind}`} disabled={busy} onClick={() => onOpen(page.id)}
                    onPointerEnter={(event) => { if (event.pointerType !== "touch") onPrefetch?.(page.id, false); }}
                    onPointerLeave={() => onCancelPrefetch?.(page.id)}
                    onPointerDown={(event) => { if (event.pointerType !== "touch" && event.button === 0) onPrefetch?.(page.id, true); }}
                    onFocus={() => onPrefetch?.(page.id, true)}>
                    <span className={`notes-recent-cover is-${kind}${hasCover ? " has-cover" : ""}`} style={preset ? { background: preset } : undefined} aria-hidden="true">
                      {/* eslint-disable-next-line @next/next/no-img-element -- 所有者確認付き API から返す private 画像のため next/image の最適化は使わない */}
                      {imageUrl ? <img src={imageUrl} alt="" draggable={false} loading="lazy" className="notes-recent-cover-image" style={{ objectPosition: `center ${page.coverPosition ?? 50}%` }} /> : null}
                      {!hasCover && <span className="notes-recent-motif" />}
                      {multiKind && <span className={`notes-recent-kind-pill is-${kind}`}>{t(PAGE_KIND_LABELS[kind])}</span>}
                    </span>
                    <span className={`notes-recent-icon${page.icon ? " has-custom" : ` is-${kind}`}`} aria-hidden="true">
                      <NoteIcon icon={page.icon} fallback={<PageKindIcon kind={kind} size={17} strokeWidth={1.85} />} />
                    </span>
                    <span className={pageTitleClassName("notes-recent-name", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                    <time className="notes-recent-date" dateTime={page.updatedAt}>{relativeTime(page.updatedAt, openedAt, relative)}</time>
                  </button>
                </li>;
              })}
            </ul>
          </section>
        </div>
      )}

      {!activeFilter && (
        <div className="ws-library-bar">
          {/* プロジェクトから外すドロップ先（スマホ幅では上の見出しが同じ役目）。外したページは自分の種類の分区に戻る。 */}
          <h2 className="notes-home-section ws-library-heading" data-note-group-drop="">
            <LayoutGrid size={14} aria-hidden="true" />
            <span>{multiKind ? t("All pages") : t("All notes")}</span>
          </h2>
        </div>
      )}

      {visibleFavorites.length > 0 && <section className="ws-home-section-block">
        <h2 className="notes-home-group"><Star size={13.5} className="sidebar-fav-star" aria-hidden="true" /><span>{t("Favorites")}</span><span className="ws-count-pill">{visibleFavorites.length}</span></h2>
        <ul className="notes-home-list">{visibleFavorites.map((page) => {
          const kind = pageKindOf(page);
          return <li key={page.id} className="notes-home-node"><div className="notes-home-item">
            <button type="button" className="notes-home-row" disabled={busy} onClick={() => onOpen(page.id)}
              onPointerEnter={(event) => { if (event.pointerType !== "touch") onPrefetch?.(page.id, false); }}
              onPointerLeave={() => onCancelPrefetch?.(page.id)}
              onPointerDown={(event) => { if (event.pointerType !== "touch" && event.button === 0) onPrefetch?.(page.id, true); }}
              onFocus={() => onPrefetch?.(page.id, true)}>
              <span className={`notes-home-icon${page.icon ? " has-custom" : ` is-${kind}`}`} aria-hidden="true"><NoteIcon icon={page.icon} fallback={<PageKindIcon kind={kind} size={16} />} /></span>
              <span className={pageTitleClassName("notes-home-name", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
              {multiKind && <span className={`ws-kind-badge is-${kind}`}>{t(PAGE_KIND_LABELS[kind])}</span>}
            </button>
          </div></li>;
        })}</ul>
      </section>}

      {visibleProjects.map((entry) => (
          <section key={entry.project.id} className="ws-home-section-block">
            <h2 className="notes-home-group" data-note-group-drop={entry.project.id}>
              {onOpenProject ? (
                <button
                  type="button"
                  className="inline-flex min-w-0 items-center gap-1.5 hover:text-[var(--nf-ink)]"
                  {...PROJECT_VIEWS_INTENT_HANDLERS}
                  onClick={() => onOpenProject(entry.project.id)}
                >
                  <ProjectBadge icon={entry.project.icon} color={entry.project.color} size="xs" />
                  <span className="truncate">{entry.project.name}</span>
                </button>
              ) : (
                <>
                  <ProjectBadge icon={entry.project.icon} color={entry.project.color} size="xs" />
                  <span className="truncate">{entry.project.name}</span>
                </>
              )}
              {entry.project.pinned && <Pin size={11.5} className="shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />}
              <span className="ws-count-pill">{entry.total}</span>
            </h2>
            {entry.members.length
              ? <ul className="notes-home-list">{entry.members.map((page) => item(page, { showKindTag: true, flat: activeFilter !== null }))}</ul>
              : <p className="notes-home-empty ws-home-empty-card">{t("No pages in this project.")}</p>}
          </section>
        ))}

      {/* プロジェクトなしのページ。作れる種類がノートだけなら今までどおり「No project」（プロジェクトがあるときだけ見出しを出す）、
          2 つ以上なら種類ごとの分区の見出し。見出しは同じ分区に並ぶページだけを受けるプロジェクトから外す放し先。 */}
      {visibleSections.map((section) => (
        <section key={section.kind} className="ws-home-section-block">
          {multiKind
            ? <h2 className="notes-home-group" data-note-group-drop="" data-drop-kind={section.kind}>
                <PageKindIcon kind={section.kind} size={13.5} aria-hidden="true" />
                <span>{t(PAGE_KIND_SECTION_LABELS[section.kind])}</span>
                <span className="ws-count-pill">{section.count}</span>
              </h2>
            : projects.length > 0 && <h2 className="notes-home-group" data-note-group-drop="" data-drop-kind={section.kind}>
                <span>{t("No project")}</span>
                <span className="ws-count-pill">{section.count}</span>
              </h2>}
          <ul className="notes-home-list">{section.roots.map((page) => item(page, { flat: activeFilter !== null }))}</ul>
        </section>
      ))}

      {filterEmpty && (
        <p className="notes-home-empty ws-home-empty-card">{t("No matching pages.")}</p>
      )}

      {moving && <LazyMoveNoteDialog page={pages.find((page) => page.id === moving.id) ?? moving} projects={projects} error={groupError}
        onMove={onMoveNote} onCreateProject={(name) => onCreateProject({ name, description: null, icon: "folder", color: "blue" })} onClose={() => setMoving(null)} onLazyDismiss={() => setMoving(null)} pages={pages} onMoveToPage={onMoveToPage} />}
      {creatingProject && (
        <LazyProjectEditorDialog
          onClose={() => setCreatingProject(false)}
          onLazyDismiss={() => setCreatingProject(false)}
          onSave={async (payload) => Boolean(await onCreateProject(payload))}
        />
      )}
    </div>
  );
}

// ホームと空状態の作成ボタン（#168）。作れる種類がノートだけなら「New note」1 つ。
// 2 つ以上（deck = true）ならノート・ホワイトボード・スライドの作成カード（.ws-create-deck）を並べる（絞り込み時は選択中の 1 枚）。
// AI 生成は上の統合エントリー（WorkspaceAiEntry）に集約済み。
export function NewPageButtons({ kinds, deck, busy, onCreate, className = "" }: { kinds: readonly PageKind[]; deck?: boolean; busy: boolean; onCreate: (kind: PageKind) => void; className?: string }) {
  const { t, locale } = useI18n();
  const useDeck = deck ?? kinds.length >= 2;
  if (!useDeck) {
    const only = kinds[0] ?? "note";
    return (
      <button type="button" className={`notes-empty-new ${className}`} disabled={busy}
        onPointerEnter={(event) => { if (event.pointerType !== "touch" && !isDataSaverConnection()) preloadPageEditor(only, locale); }}
        onFocus={() => { if (!isDataSaverConnection() && !isTouchPrimaryDevice()) preloadPageEditor(only, locale); }}
        onClick={() => onCreate(only)}>
        <Plus size={16} />{t(PAGE_KIND_NEW_LABELS[only])}
      </button>
    );
  }
  return (
    <div className={`ws-create-deck ${className}`}>
      {kinds.map((kind) => (
        <button key={kind} type="button" className={`ws-create-card is-${kind}`} disabled={busy}
          onPointerEnter={(event) => { if (event.pointerType !== "touch" && !isDataSaverConnection()) preloadPageEditor(kind, locale); }}
          onFocus={() => { if (!isDataSaverConnection() && !isTouchPrimaryDevice()) preloadPageEditor(kind, locale); }}
          onClick={() => onCreate(kind)}>
          <span className={`ws-create-icon is-${kind}`} aria-hidden="true">
            <PageKindIcon kind={kind} size={18} strokeWidth={1.85} />
          </span>
          <span className="ws-create-label">{t(PAGE_KIND_NEW_LABELS[kind])}</span>
          <span className="ws-create-plus" aria-hidden="true"><Plus size={15} /></span>
          <span className="ws-create-motif" aria-hidden="true" />
        </button>
      ))}
    </div>
  );
}
