"use client";

import { PenLine, Pin, Plus, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { ProjectBadge } from "@/components/project-badge";
import { ProjectEditorDialog, type ProjectEditorPayload } from "@/components/project-editor-dialog";
import { takeProjectsOverviewFocus } from "@/lib/projects-overview-focus";
import { projectKnowledgeCount, sortProjects } from "@/lib/session-organization-sync";
import type { ChatProjectSummary, Session } from "@/types/chat";
import "@/components/project-hub.css";

export function ProjectsOverview({
  projects,
  sessions,
  onOpenProject,
  onQuickChatInProject,
  onCreateProject,
}: {
  projects: ChatProjectSummary[];
  sessions: Session[];
  onOpenProject: (projectId: string) => void;
  onQuickChatInProject: (projectId: string) => void;
  onCreateProject: (payload: ProjectEditorPayload) => Promise<ChatProjectSummary | null>;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const newProjectRef = useRef<HTMLButtonElement>(null);

  // 開いていたプロジェクトを消してここへ来たとき（projects-overview-focus）、行き場を失ったフォーカスを最初のプロジェクト（無ければ「新しいプロジェクト」）へ。
  // 検索欄には入れない（指で使う端末でキーボードが出る）。その間にフォーカスが別の場所（サイドバーなど）へ移っていれば動かさない。
  useEffect(() => {
    if (!takeProjectsOverviewFocus()) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    const target = rootRef.current?.querySelector<HTMLElement>(".project-overview-card") ?? newProjectRef.current;
    target?.focus({ preventScroll: true });
  }, []);

  const chatCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const session of sessions) {
      if (session.projectId) counts.set(session.projectId, (counts.get(session.projectId) ?? 0) + 1);
    }
    return counts;
  }, [sessions]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const sorted = sortProjects(projects);
    if (!q) return sorted;
    return sorted.filter((p) => p.name.toLowerCase().includes(q) || (p.description ?? "").toLowerCase().includes(q));
  }, [projects, query]);

  return (
    <div ref={rootRef} className="projects-overview">
      <div className="projects-overview-header">
        <div>
          <h1 className="projects-overview-title">{t("Projects")}</h1>
          <p className="mt-1 text-sm text-[var(--notion-muted)]">
            {t("Group chats, standing instructions, files, and Workspace pages into dedicated hubs.")}
          </p>
        </div>
        <button ref={newProjectRef} type="button" className="notion-button notion-button-primary projects-new-btn" onClick={() => setCreating(true)}>
          <Plus size={15} strokeWidth={2.2} />
          <span>{t("New project")}</span>
        </button>
      </div>

      <label className="projects-overview-search">
        <Search size={15} aria-hidden="true" />
        <input
          type="search"
          value={query}
          placeholder={t("Search projects…")}
          aria-label={t("Search projects…")}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      {filtered.length > 0 ? (
        <div className="projects-overview-grid">
          {filtered.map((project) => {
            const chatsCount = chatCounts.get(project.id) ?? 0;
            const knowledgeCount = projectKnowledgeCount(project);
            return (
              <div
                key={project.id}
                role="button"
                tabIndex={0}
                className="project-overview-card"
                onClick={() => onOpenProject(project.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    onOpenProject(project.id);
                  }
                }}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <ProjectBadge icon={project.icon} color={project.color} size="md" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[15.5px] font-semibold text-[var(--nf-ink)]">{project.name}</span>
                      {project.pinned && <Pin size={12} className="shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />}
                    </div>
                    {project.description && (
                      <p className="mt-0.5 truncate text-xs text-[var(--notion-muted)]">{project.description}</p>
                    )}
                    <p className="mt-1 text-xs text-[var(--notion-faint)]">
                      {t("{chats} chats · {knowledge} knowledge", { chats: chatsCount, knowledge: knowledgeCount })}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="project-overview-quick-btn"
                    aria-label={t("New chat in {name}", { name: project.name })}
                    title={t("New chat in this project")}
                    onClick={(event) => {
                      event.stopPropagation();
                      onQuickChatInProject(project.id);
                    }}
                  >
                    <PenLine size={15} strokeWidth={2} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="project-hub-empty mt-6">
          <p>{projects.length ? t("No matching projects.") : t("Create a project to organize chats, instructions, and files.")}</p>
          {!projects.length && (
            <button type="button" className="notion-button notion-button-primary mt-3" onClick={() => setCreating(true)}>
              <Plus size={14} className="mr-1 inline" />{t("New project")}
            </button>
          )}
        </div>
      )}

      {creating && (
        <ProjectEditorDialog
          onClose={() => setCreating(false)}
          onSave={async (payload) => {
            const created = await onCreateProject(payload);
            if (created) onOpenProject(created.id);
            return Boolean(created);
          }}
        />
      )}
    </div>
  );
}
