"use client";

import { ChevronRight, MessageSquareText, MoreHorizontal, PanelLeftClose, PenLine, Plus, Search } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { EmojiGlyph } from "@/components/emoji-glyph";
import { FloatingEmojiPopover, floatingPositionFor, usePickerBackToClose, type FloatingPosition } from "@/components/emoji-picker";
import { useRowIconPress } from "@/lib/row-icon-press";
import { ReorderRowButton } from "@/components/reorder-row-button";
import type { ReorderRequest } from "@/lib/list-order";
import type { ChatAction, ChatProject } from "@/components/chat-actions";
import { CHAT_ACTIONS_INTENT_HANDLERS, LazyChatActions, PROJECT_VIEWS_INTENT_HANDLERS, SEARCH_INTENT_HANDLERS, preloadProjectViews } from "@/lib/lazy-dialogs";
import type { ProjectEditorPayload } from "@/components/project-editor-dialog";
import { ProjectBadge } from "@/components/project-badge";
import { SidebarFooter } from "@/components/sidebar-footer";
import { SidebarInlineRename } from "@/components/sidebar-inline-rename";
import { NoteFableLogo } from "@/components/app-icon";
import { WorkspaceNav, type WorkspaceView } from "@/components/workspace-nav";
import { rowName } from "@/lib/view-transition";
import type { Session } from "@/types/chat";
import { useT } from "@/components/i18n-provider";
import "@/components/project-hub.css";

const CHAT_SECTIONS_COLLAPSED_KEY = "notefable:chat-sections-collapsed:v1";
const MAX_SIDEBAR_PROJECTS = 4;
type ChatSectionKey = "pinned" | "projects" | "chats";
type ChatCollapsedMap = Partial<Record<ChatSectionKey, boolean>>;

const EMPTY_SECTIONS: ChatCollapsedMap = {};
const sectionListeners = new Set<() => void>();
let cachedSectionsRaw: string | null = null;
let cachedSectionsValue: ChatCollapsedMap = EMPTY_SECTIONS;
let storageWriteFailed = false;

function readCollapsedSectionsSnapshot(): ChatCollapsedMap {
  if (storageWriteFailed) return cachedSectionsValue;
  try {
    const raw = localStorage.getItem(CHAT_SECTIONS_COLLAPSED_KEY);
    if (raw === cachedSectionsRaw) return cachedSectionsValue;
    cachedSectionsRaw = raw;
    if (!raw) {
      cachedSectionsValue = EMPTY_SECTIONS;
      return cachedSectionsValue;
    }
    const parsed: unknown = JSON.parse(raw);
    cachedSectionsValue = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as ChatCollapsedMap
      : EMPTY_SECTIONS;
    return cachedSectionsValue;
  } catch {
    return cachedSectionsValue;
  }
}

function subscribeCollapsedSections(listener: () => void) {
  sectionListeners.add(listener);
  return () => {
    sectionListeners.delete(listener);
  };
}

function writeCollapsedSection(key: ChatSectionKey, open: boolean) {
  const current = readCollapsedSectionsSnapshot();
  if (!current[key] === open) return;
  const next: ChatCollapsedMap = { ...current, [key]: !open };
  const raw = JSON.stringify(next);
  cachedSectionsRaw = raw;
  cachedSectionsValue = next;
  try {
    localStorage.setItem(CHAT_SECTIONS_COLLAPSED_KEY, raw);
    storageWriteFailed = false;
  } catch {
    storageWriteFailed = true;
  }
  sectionListeners.forEach((listener) => listener());
}

type ChatSidebarProps = {
  onWorkspaceChange: (view: WorkspaceView) => void;
  sessions: Session[];
  activeSessionId: string | null;
  activeProjectId?: string | null;
  projectsOverviewActive?: boolean;
  onClose: () => void;
  onCreate: () => void;
  onSearch: () => void;
  onOpenProject: (projectId: string) => void;
  onOpenProjectsOverview: () => void;
  onCreateInProject: (projectId: string) => void;
  onLoad: (sessionId: string) => void;
  onPrefetch?: (sessionId: string, immediate?: boolean) => void;
  onCancelPrefetch?: (sessionId?: string) => void;
  onDelete: (sessionId: string) => Promise<boolean>;
  projects: ChatProject[];
  projectError: string;
  onProject: (method: "POST" | "PATCH" | "DELETE", name?: string, id?: string, extra?: Partial<ProjectEditorPayload>) => Promise<ChatProject | boolean | null>;
  onProjectPatch?: (id: string, patch: Partial<ProjectEditorPayload>) => Promise<ChatProject | null>;
  onProjectSaved: (project: ChatProject) => void;
  onReorderProject: (move: ReorderRequest) => Promise<unknown>;
  onReorder: (move: ReorderRequest) => Promise<unknown>;
  onUpdate: (id: string, changes: Partial<Pick<Session, "title" | "pinned" | "projectId">>) => Promise<boolean>;
  onChangeIcon: (sessionId: string, icon: string | null) => void;
};

export function ChatSidebar({
  sessions,
  activeSessionId,
  activeProjectId = null,
  projectsOverviewActive = false,
  onClose,
  onCreate,
  onSearch,
  onOpenProject,
  onOpenProjectsOverview,
  onCreateInProject,
  onLoad,
  onPrefetch,
  onCancelPrefetch,
  onDelete,
  onUpdate,
  onReorder,
  onReorderProject,
  projects,
  projectError,
  onProject,
  onProjectPatch,
  onProjectSaved,
  onChangeIcon,
  onWorkspaceChange,
}: ChatSidebarProps) {
  const t = useT();
  const [picker, setPicker] = useState<{ id: string; position: FloatingPosition } | null>(null);
  const closePicker = () => setPicker(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  // 「…」を押したボタン（Change icon の選択画面を閉じたら、ここへフォーカスを戻す）。
  const menuTriggerRef = useRef<HTMLElement | null>(null);
  const iconPress = useRowIconPress();
  usePickerBackToClose(picker !== null, closePicker);
  const pickerSession = picker ? sessions.find((session) => session.id === picker.id) : undefined;
  const [action, setAction] = useState<ChatAction | null>(null);
  const [inlineRename, setInlineRename] = useState<{ scope: "session" | "project"; id: string } | null>(null);

  function startInlineRename(target: { scope: "session" | "project"; id: string }) {
    setPicker(null);
    setAction(null);
    setInlineRename(target);
  }

  const sectionsCollapsed = useSyncExternalStore(
    subscribeCollapsedSections,
    readCollapsedSectionsSnapshot,
    () => EMPTY_SECTIONS,
  );

  function setSectionOpen(key: ChatSectionKey, open: boolean) {
    writeCollapsedSection(key, open);
  }

  const ordered = [...sessions].sort(
    (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (a.position ?? 0) - (b.position ?? 0) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
  );
  const known = new Set(projects.map((project) => project.id));
  const pinnedProjects = projects.filter((project) => Boolean(project.pinned));
  const regularProjects = projects.filter((project) => !project.pinned);
  const visibleRegularProjects = regularProjects.slice(0, MAX_SIDEBAR_PROJECTS);
  const hasMoreProjects = regularProjects.length > MAX_SIDEBAR_PROJECTS;
  const pinnedSessions = ordered.filter((session) => session.pinned);
  // Chats section lists recent non-pinned conversations not inside a project (project chats live inside their Project Hub).
  const looseSessions = ordered.filter((session) => !session.pinned && (!session.projectId || !known.has(session.projectId)));

  const projectIds = projects.map((project) => project.id);

  function renderProjectRow(project: ChatProject) {
    const active = activeProjectId === project.id;
    const projectMenuOpen = action?.kind === "projectMenu" && action.project.id === project.id;
    const isRenaming = inlineRename?.scope === "project" && inlineRename.id === project.id;
    return (
      <div
        key={project.id}
        className={`notion-session-row chat-project-row sidebar-project-row vt-row group${active ? " is-active" : ""}${projectMenuOpen ? " is-menu-open" : ""}${isRenaming ? " is-renaming" : ""}`}
        style={rowName(`cproj-${project.id}`)}
        data-order-id={project.id}
        data-order-scope="project"
        data-chat-project-drop={project.id}
      >
        {isRenaming ? (
          <div className="chat-project-toggle is-renaming-project">
            <ProjectBadge icon={project.icon} color={project.color} size="sm" />
            <SidebarInlineRename
              key={`project:${project.id}`}
              initialValue={project.name}
              label={t("Project name")}
              maxLength={60}
              normalize="group"
              onCommit={(name) => onProject("PATCH", name, project.id)}
              onClose={() => setInlineRename(null)}
            />
          </div>
        ) : (
          <ReorderRowButton
            id={project.id}
            title={project.description ? `${project.name} — ${project.description}` : project.name}
            scope="project"
            ids={projectIds}
            ariaCurrent={active ? "page" : undefined}
            onMove={onReorderProject}
            onOpen={() => onOpenProject(project.id)}
            // マウスを載せる・フォーカス・押し始めで、プロジェクトのページ（遅延読み込み）を先読みする。
            onPrefetch={() => void preloadProjectViews()}
            onDoubleClick={() => startInlineRename({ scope: "project", id: project.id })}
            className="chat-project-toggle"
          >
            <ProjectBadge icon={project.icon} color={project.color} size="sm" />
            <span className="sidebar-project-name truncate">{project.name}</span>
          </ReorderRowButton>
        )}
        {!isRenaming && (
          <span className="sidebar-row-actions sidebar-project-actions">
            <button
              type="button"
              className="notion-row-action chat-more-button sidebar-project-quick"
              aria-label={t("New chat in {name}", { name: project.name })}
              title={t("New chat in this project")}
              {...PROJECT_VIEWS_INTENT_HANDLERS}
              onClick={() => onCreateInProject(project.id)}
            >
              <PenLine size={14.5} strokeWidth={1.9} />
            </button>
            <button
              type="button"
              className="notion-row-action chat-more-button"
              aria-label={t("Actions for project {name}", { name: project.name })}
              {...CHAT_ACTIONS_INTENT_HANDLERS}
              onClick={(event) => setAction({ kind: "projectMenu", project, anchor: event.currentTarget.getBoundingClientRect() })}
            >
              <MoreHorizontal size={15} strokeWidth={1.8} />
            </button>
          </span>
        )}
      </div>
    );
  }

  function renderRow(session: Session) {
    const active = !activeProjectId && !projectsOverviewActive && activeSessionId === session.id;
    const menuOpen = action?.kind === "menu" && action.session.id === session.id;
    const isRenaming = inlineRename?.scope === "session" && inlineRename.id === session.id;
    return (
      <div
        key={session.id}
        className={`notion-session-row chat-session-row vt-row group${active ? " is-active" : ""}${menuOpen ? " is-menu-open" : ""}${isRenaming ? " is-renaming" : ""}`}
        style={rowName(`crow-${session.id}`)}
        data-order-id={session.id}
        data-order-scope="chat"
      >
        <button
          type="button"
          className="chat-row-icon-button"
          aria-label={t("Change icon of {title}", { title: session.title })}
          title={t("Change icon")}
          aria-haspopup="dialog"
          aria-expanded={picker?.id === session.id}
          onPointerDown={iconPress.onPointerDown}
          onPointerCancel={iconPress.onPointerCancel}
          onClick={(event) => {
            // 指で触れたときは題名と同じく開く（誤って選択画面を開かない）。マウス・キーボード・読み上げは選択画面。
            if (iconPress.resolve(event) === "open") {
              setPicker(null);
              onLoad(session.id);
              return;
            }
            triggerRef.current = event.currentTarget;
            const position = floatingPositionFor(event.currentTarget.getBoundingClientRect());
            setPicker(picker?.id === session.id ? null : { id: session.id, position });
          }}
        >
          {session.icon
            ? <span className="notes-row-icon" aria-hidden="true"><EmojiGlyph emoji={session.icon} /></span>
            : <MessageSquareText size={15.5} strokeWidth={1.75} className="chat-row-default-icon" aria-hidden="true" />}
        </button>
        {isRenaming ? (
          <SidebarInlineRename
            key={`session:${session.id}`}
            initialValue={session.title}
            label={t("Chat name")}
            maxLength={120}
            onCommit={(title) => onUpdate(session.id, { title })}
            onClose={() => setInlineRename(null)}
          />
        ) : (
          <ReorderRowButton
            id={session.id}
            title={session.title}
            scope="chat"
            ids={ordered.filter((item) => (session.pinned ? item.pinned : !item.pinned && item.projectId === session.projectId)).map((item) => item.id)}
            onMove={onReorder}
            onOpen={() => onLoad(session.id)}
            onPrefetch={onPrefetch ? (immediate) => onPrefetch(session.id, immediate) : undefined}
            onCancelPrefetch={onCancelPrefetch ? () => onCancelPrefetch(session.id) : undefined}
            onDoubleClick={() => startInlineRename({ scope: "session", id: session.id })}
            className="flex min-w-0 flex-1 items-center py-2 ps-1 pe-2.5 text-start"
            onMoveProject={async (projectId) => {
              const ok = await onUpdate(session.id, { projectId, pinned: false });
              if (ok && projectId) setSectionOpen("projects", true);
              else if (ok) setSectionOpen("chats", true);
              return ok;
            }}
          >
            <span className="sidebar-chat-title truncate">{session.title}</span>
          </ReorderRowButton>
        )}
        {!isRenaming && (
          <span className="sidebar-row-actions">
            <button
              type="button"
              className="notion-row-action chat-more-button"
              aria-label={t("Actions for {title}", { title: session.title })}
              aria-haspopup="dialog"
              {...CHAT_ACTIONS_INTENT_HANDLERS}
              onClick={(event) => {
                setPicker(null);
                menuTriggerRef.current = event.currentTarget;
                setAction({ kind: "menu", session, anchor: event.currentTarget.getBoundingClientRect() });
              }}
            >
              <MoreHorizontal size={15} strokeWidth={1.8} />
            </button>
          </span>
        )}
      </div>
    );
  }

  const pinnedOpen = !sectionsCollapsed.pinned;
  const chatsOpen = !sectionsCollapsed.chats;
  const pinnedLabel = t("Pinned");
  const projectsLabel = t("Projects");
  const chatsLabel = t("Chats");
  const hasPinned = pinnedProjects.length > 0 || pinnedSessions.length > 0;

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

      <WorkspaceNav view="chat" onChange={onWorkspaceChange} />

      <div className="sidebar-scroll min-h-0 flex-1 overflow-y-auto px-2.5 pt-1.5 pb-16">
        {hasPinned && (
          <div className="sidebar-group">
            <div className="chat-project-heading">
              <button
                type="button"
                className="sidebar-section-toggle"
                aria-expanded={pinnedOpen}
                aria-label={pinnedOpen ? t("Collapse {title}", { title: pinnedLabel }) : t("Expand {title}", { title: pinnedLabel })}
                onClick={() => setSectionOpen("pinned", !pinnedOpen)}
              >
                <span className="truncate">{pinnedLabel}</span>
                <ChevronRight size={13} strokeWidth={2.2} className={`sidebar-chevron rtl-mirror${pinnedOpen ? " is-open" : ""}`} aria-hidden="true" />
              </button>
            </div>
            {pinnedOpen && pinnedProjects.map(renderProjectRow)}
            {pinnedOpen && pinnedSessions.map(renderRow)}
          </div>
        )}

        <div className="sidebar-group">
          <div className="chat-project-heading">
            <button
              type="button"
              className={`sidebar-section-toggle${projectsOverviewActive ? " is-active-heading" : ""}`}
              aria-current={projectsOverviewActive ? "page" : undefined}
              {...PROJECT_VIEWS_INTENT_HANDLERS}
              onClick={onOpenProjectsOverview}
            >
              <span className="truncate">{projectsLabel}</span>
              <ChevronRight size={13} strokeWidth={2.2} className="sidebar-chevron rtl-mirror" aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={t("New project")}
              title={t("New project")}
              className="notion-icon-button sidebar-heading-add"
              {...CHAT_ACTIONS_INTENT_HANDLERS}
              onClick={() => {
                setSectionOpen("projects", true);
                setAction({ kind: "createProject" });
              }}
            >
              <Plus size={15.5} strokeWidth={2} />
            </button>
          </div>
          {projectError && <p role="alert" className="px-2.5 text-xs text-[#b91c1c]">{projectError}</p>}
          {visibleRegularProjects.map(renderProjectRow)}
          {hasMoreProjects && (
            <button type="button" className="sidebar-show-all-btn" {...PROJECT_VIEWS_INTENT_HANDLERS} onClick={onOpenProjectsOverview}>
              <span>{t("Show all ({count})", { count: projects.length })}</span>
            </button>
          )}
        </div>

        <div className="sidebar-group">
          <div className="chat-project-heading" data-chat-project-drop="">
            <button
              type="button"
              className="sidebar-section-toggle"
              aria-expanded={chatsOpen}
              aria-label={chatsOpen ? t("Collapse {title}", { title: chatsLabel }) : t("Expand {title}", { title: chatsLabel })}
              onClick={() => setSectionOpen("chats", !chatsOpen)}
            >
              <span className="truncate">{chatsLabel}</span>
              <ChevronRight size={13} strokeWidth={2.2} className={`sidebar-chevron rtl-mirror${chatsOpen ? " is-open" : ""}`} aria-hidden="true" />
            </button>
          </div>
          {chatsOpen && looseSessions.map(renderRow)}
          {chatsOpen && sessions.length === 0 && (
            <div className="px-2.5 py-2.5 text-xs leading-5 text-[var(--notion-faint)]">{t("Your recent conversations will appear here.")}</div>
          )}
        </div>
      </div>

      <SidebarFooter
        primaryAction={(
          <button type="button" onClick={onCreate} className="sidebar-footer-cta">
            <PenLine size={15} strokeWidth={2.1} aria-hidden="true" />
            <span>{t("New chat")}</span>
          </button>
        )}
      />
      {action && (
        <LazyChatActions
          key={action.kind + ("session" in action ? action.session.id : "project" in action ? action.project.id : "")}
          action={action}
          projects={projects}
          onClose={() => setAction(null)}
          onLazyDismiss={() => setAction(null)}
          onAction={(next) => {
            if (next.kind === "rename") {
              startInlineRename({ scope: "session", id: next.session.id });
              return;
            }
            if (next.kind === "icon") {
              // 「…」の Change icon（指で使うときの入口）：同じ行のアイコンの横に選択画面を出し、閉じたら「…」へフォーカスを戻す。
              // スマホ幅ではサイドバーが 2 つあるので、文書全体からではなく「…」のある行から探す。
              const trigger = menuTriggerRef.current;
              const icon = trigger?.closest(".notion-session-row")?.querySelector<HTMLElement>(".chat-row-icon-button");
              triggerRef.current = trigger;
              setAction(null);
              setPicker({ id: next.session.id, position: floatingPositionFor((icon ?? trigger)?.getBoundingClientRect() ?? next.anchor ?? new DOMRect()) });
              return;
            }
            if (next.kind === "renameProject") {
              startInlineRename({ scope: "project", id: next.project.id });
              return;
            }
            setAction(next);
          }}
          onUpdate={onUpdate}
          onDelete={onDelete}
          onProject={onProject}
          onProjectPatch={onProjectPatch}
          onProjectSaved={onProjectSaved}
          onProjectCreated={(created) => onOpenProject(created.id)}
        />
      )}
      {picker && pickerSession && (
        <FloatingEmojiPopover
          position={picker.position}
          trigger={triggerRef}
          current={pickerSession.icon ?? null}
          onChange={(icon) => onChangeIcon(pickerSession.id, icon)}
          onClose={closePicker}
        />
      )}
    </aside>
  );
}
