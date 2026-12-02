"use client";

import { ChevronRight, Folder, MessageSquareText, MoreHorizontal, PanelLeftClose, Plus, ScrollText, Search } from "lucide-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { FloatingEmojiPopover, floatingPositionFor, usePickerBackToClose, type FloatingPosition } from "@/components/emoji-picker";
import { ReorderRowButton } from "@/components/reorder-row-button";
import type { ReorderRequest } from "@/lib/list-order";
import { ChatActions, type ChatAction, type ChatProject } from "@/components/chat-actions";
import { SidebarFooter } from "@/components/sidebar-footer";
import { SidebarInlineRename } from "@/components/sidebar-inline-rename";
import { NoteFableLogo } from "@/components/app-icon";
import { WorkspaceNav, type WorkspaceView } from "@/components/workspace-nav";
import { rowName } from "@/lib/view-transition";
import type { Session } from "@/types/chat";
import { useT } from "@/components/i18n-provider";
import type { Translate } from "@/lib/i18n/translate";

const CHAT_SECTIONS_COLLAPSED_KEY = "notefable:chat-sections-collapsed:v1";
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
    // Keep working in memory when storage quota is full or blocked.
    storageWriteFailed = true;
  }
  sectionListeners.forEach((listener) => listener());
}

type ChatSidebarProps = {
  onWorkspaceChange: (view: WorkspaceView) => void;
  sessions: Session[];
  activeSessionId: string | null;
  onClose: () => void;
  onCreate: () => void;
  // 検索の小窓を開く。
  onSearch: () => void;
  // プロジェクトの「＋」: そのプロジェクトの中に新しいチャットを作る。
  onCreateInProject: (projectId: string) => void;
  onLoad: (sessionId: string) => void;
  onDelete: (sessionId: string) => Promise<boolean>;
  projects: ChatProject[];
  projectError: string;
  onProject: (method: "POST" | "PATCH" | "DELETE", name?: string, id?: string) => Promise<ChatProject | boolean | null>;
  // 設定画面で保存したプロジェクト（件数と指示の有無を含む）を一覧へ反映する。
  onProjectSaved: (project: ChatProject) => void;
  onReorder: (move: ReorderRequest) => Promise<unknown>;
  onUpdate: (id: string, changes: Partial<Pick<Session, "title" | "pinned" | "projectId">>) => Promise<boolean>;
  onChangeIcon: (sessionId: string, icon: string | null) => void;
};

export function ChatSidebar({
  sessions,
  activeSessionId,
  onClose,
  onCreate,
  onSearch,
  onCreateInProject,
  onLoad,
  onDelete,
  onUpdate,
  onReorder,
  projects,
  projectError,
  onProject,
  onProjectSaved,
  onChangeIcon,
  onWorkspaceChange,
}: ChatSidebarProps) {
  const t = useT();
  const [picker, setPicker] = useState<{ id: string; position: FloatingPosition } | null>(null);
  const closePicker = () => setPicker(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  usePickerBackToClose(picker !== null, closePicker);
  const pickerSession = picker ? sessions.find((session) => session.id === picker.id) : undefined;
  const [action, setAction] = useState<ChatAction | null>(null);
  const [inlineRename, setInlineRename] = useState<{ scope: "session" | "project"; id: string } | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  function startInlineRename(target: { scope: "session" | "project"; id: string }) {
    setPicker(null);
    setAction(null);
    setInlineRename(target);
  }
  // SSR（静的出力）と初期描画を一致させつつ、端末に保存したセクション折りたたみを購読する。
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
  const pinnedSessions = ordered.filter((session) => session.pinned);
  const looseSessions = ordered.filter((session) => !session.pinned && (!session.projectId || !known.has(session.projectId)));

  function renderRow(session: Session) {
    const active = activeSessionId === session.id;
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
          onClick={(event) => {
            triggerRef.current = event.currentTarget;
            const position = floatingPositionFor(event.currentTarget.getBoundingClientRect());
            setPicker(picker?.id === session.id ? null : { id: session.id, position });
          }}
        >
          {session.icon
            ? <span className="notes-row-icon" aria-hidden="true">{session.icon}</span>
            : <MessageSquareText size={15} strokeWidth={1.75} className="chat-row-default-icon" aria-hidden="true" />}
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
            onDoubleClick={() => startInlineRename({ scope: "session", id: session.id })}
            className="flex min-w-0 flex-1 items-center py-2 ps-1 pe-2.5 text-start"
            onMoveProject={async (projectId) => {
              const ok = await onUpdate(session.id, { projectId, pinned: false });
              if (ok && projectId) {
                setSectionOpen("projects", true);
                setCollapsed((state) => ({ ...state, [projectId]: false }));
              } else if (ok) {
                setSectionOpen("chats", true);
              }
              return ok;
            }}
          >
            <span className="truncate text-[14px] leading-5">{session.title}</span>
          </ReorderRowButton>
        )}
        {!isRenaming && (
          <span className="sidebar-row-actions">
            <button
              type="button"
              className="notion-row-action chat-more-button"
              aria-label={t("Actions for {title}", { title: session.title })}
              aria-haspopup="dialog"
              onClick={(event) => {
                setPicker(null);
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
  const projectsOpen = !sectionsCollapsed.projects;
  const chatsOpen = !sectionsCollapsed.chats;
  const pinnedLabel = t("Pinned");
  const projectsLabel = t("Projects");
  const chatsLabel = t("Chats");

  return (
    <aside className="notion-sidebar" data-reorder-list>
      <div className="sidebar-header flex h-14 items-center justify-between px-4">
        <NoteFableLogo />
        <div className="flex items-center gap-1.5">
          <button type="button" className="sidebar-header-pill-btn" onClick={onSearch} aria-label={t("Search")} title={`${t("Search")} (${t("Ctrl K")})`} aria-keyshortcuts="Control+K Meta+K">
            <Search size={15.5} strokeWidth={1.9} />
          </button>
          <button type="button" className="sidebar-header-pill-btn" onClick={onClose} aria-label={t("Close sidebar")} title={t("Toggle sidebar (Ctrl+B)")}>
            <PanelLeftClose size={16} strokeWidth={1.85} className="rtl-mirror" />
          </button>
        </div>
      </div>

      <WorkspaceNav view="chat" onChange={onWorkspaceChange} />

      <div className="sidebar-scroll min-h-0 flex-1 overflow-y-auto px-2.5 pt-2 pb-16">
        {pinnedSessions.length > 0 && (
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
                <ChevronRight size={12} strokeWidth={2} className={`sidebar-chevron rtl-mirror${pinnedOpen ? " is-open" : ""}`} aria-hidden="true" />
              </button>
            </div>
            {pinnedOpen && pinnedSessions.map(renderRow)}
          </div>
        )}

        <div className="sidebar-group">
          <div className="chat-project-heading">
            <button
              type="button"
              className="sidebar-section-toggle"
              aria-expanded={projectsOpen}
              aria-label={projectsOpen ? t("Collapse {title}", { title: projectsLabel }) : t("Expand {title}", { title: projectsLabel })}
              onClick={() => setSectionOpen("projects", !projectsOpen)}
            >
              <span className="truncate">{projectsLabel}</span>
              <ChevronRight size={12} strokeWidth={2} className={`sidebar-chevron rtl-mirror${projectsOpen ? " is-open" : ""}`} aria-hidden="true" />
            </button>
            <button
              type="button"
              aria-label={t("New project")}
              title={t("New project")}
              className="notion-icon-button sidebar-heading-add"
              onClick={() => {
                setSectionOpen("projects", true);
                setAction({ kind: "createProject" });
              }}
            >
              <Plus size={14.5} strokeWidth={1.9} />
            </button>
          </div>
          {projectsOpen && projectError && <p role="alert" className="px-2.5 text-xs text-[#b91c1c]">{projectError}</p>}
          {projectsOpen && projects.map((project) => {
            const projectMenuOpen = action?.kind === "projectMenu" && action.project.id === project.id;
            const isRenaming = inlineRename?.scope === "project" && inlineRename.id === project.id;
            return (
              <div key={project.id}>
                <div className={`notion-session-row chat-project-row sidebar-project-row group${projectMenuOpen ? " is-menu-open" : ""}${isRenaming ? " is-renaming" : ""}`} data-chat-project-drop={project.id}>
                  {isRenaming ? (
                    <div className="chat-project-toggle is-renaming-project">
                      <ChevronRight size={12.5} strokeWidth={1.9} className={`sidebar-chevron rtl-mirror${!collapsed[project.id] ? " is-open" : ""}`} />
                      <Folder size={15} strokeWidth={1.75} className="shrink-0 text-[var(--notion-muted)]" />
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
                    <button
                      type="button"
                      className="chat-project-toggle"
                      aria-expanded={!collapsed[project.id]}
                      title={projectHint(project, t) ? `${project.name} · ${projectHint(project, t)}` : project.name}
                      onClick={() => setCollapsed((state) => ({ ...state, [project.id]: !state[project.id] }))}
                      onDoubleClick={(event) => {
                        event.preventDefault();
                        startInlineRename({ scope: "project", id: project.id });
                      }}
                    >
                      <ChevronRight size={12.5} strokeWidth={1.9} className={`sidebar-chevron rtl-mirror${!collapsed[project.id] ? " is-open" : ""}`} />
                      <Folder size={15} strokeWidth={1.75} className="shrink-0 text-[var(--notion-muted)]" />
                      <span className="truncate text-[14px] font-medium">{project.name}</span>
                      {projectHint(project, t) && (
                        <>
                          <ScrollText size={12} className="chat-project-hint" aria-hidden="true" />
                          <span className="sr-only">({projectHint(project, t)})</span>
                        </>
                      )}
                    </button>
                  )}
                  {!isRenaming && (
                    <span className="sidebar-row-actions">
                      <button
                        type="button"
                        className="notion-row-action chat-more-button"
                        aria-label={t("New chat in {name}", { name: project.name })}
                        title={t("New chat in this project")}
                        onClick={() => {
                          setCollapsed((state) => ({ ...state, [project.id]: false }));
                          onCreateInProject(project.id);
                        }}
                      >
                        <Plus size={14.5} strokeWidth={1.9} />
                      </button>
                      <button
                        type="button"
                        className="notion-row-action chat-more-button"
                        aria-label={t("Actions for project {name}", { name: project.name })}
                        onClick={(event) => setAction({ kind: "projectMenu", project, anchor: event.currentTarget.getBoundingClientRect() })}
                      >
                        <MoreHorizontal size={15} strokeWidth={1.8} />
                      </button>
                    </span>
                  )}
                </div>
                {!collapsed[project.id] && (
                  <div className="notes-group-members">
                    {ordered.filter((session) => session.projectId === project.id && !session.pinned).map(renderRow)}
                    {!ordered.some((session) => session.projectId === project.id && !session.pinned) && (
                      <p className="px-2.5 py-1.5 text-xs text-[var(--notion-faint)]">
                        {ordered.some((session) => session.projectId === project.id) ? t("All chats pinned") : t("No chats")}
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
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
              <ChevronRight size={12} strokeWidth={2} className={`sidebar-chevron rtl-mirror${chatsOpen ? " is-open" : ""}`} aria-hidden="true" />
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
            <Plus size={15.5} strokeWidth={2.2} aria-hidden="true" />
            <span>{t("New chat")}</span>
          </button>
        )}
      />
      {action && (
        <ChatActions
          key={action.kind + ("session" in action ? action.session.id : "project" in action ? action.project.id : "")}
          action={action}
          projects={projects}
          onClose={() => setAction(null)}
          onAction={(next) => {
            if (next.kind === "rename") {
              startInlineRename({ scope: "session", id: next.session.id });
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
          onProjectSaved={onProjectSaved}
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

// プロジェクトの行に添える短い説明（共通指示と参照ノートがあるときだけ）。
function projectHint(project: ChatProject, t: Translate) {
  const parts = [];
  if (project.hasInstructions) parts.push(t("instructions"));
  if (project.noteCount) parts.push(project.noteCount === 1 ? t("1 reference page") : t("{count} reference pages", { count: project.noteCount }));
  return parts.join(" + ");
}
