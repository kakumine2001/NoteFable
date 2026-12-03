"use client";

import {
  BookOpen,
  ChevronRight,
  LoaderCircle,
  MessageSquareText,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useI18n, useT } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { ProjectBadge } from "@/components/project-badge";
import { ProjectEditorDialog, type ProjectEditorPayload } from "@/components/project-editor-dialog";
import { ProjectKnowledgeDialog } from "@/components/project-knowledge-dialog";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { useBackToClose } from "@/lib/use-back-to-close";
import { MAX_PROJECT_INSTRUCTIONS, type ChatProjectDetail, type ChatProjectSummary, type Session } from "@/types/chat";
import "@/components/project-hub.css";

function relativeTime(iso: string | undefined, localeTag: string) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "";
  const diffMin = Math.max(0, Math.floor((Date.now() - ms) / 60000));
  try {
    const rtf = new Intl.RelativeTimeFormat(localeTag, { numeric: "auto", style: "narrow" });
    if (diffMin < 1) return rtf.format(0, "minute");
    if (diffMin < 60) return rtf.format(-diffMin, "minute");
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return rtf.format(-diffHr, "hour");
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) return rtf.format(-diffDay, "day");
  } catch {
    // Fallback to locale date below.
  }
  return new Date(ms).toLocaleDateString(localeTag);
}

function DeleteProjectDialog({
  projectName,
  busy,
  onClose,
  onConfirm,
}: {
  projectName: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}) {
  const t = useT();
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useBackToClose(true, () => { if (busy) return false; onClose(); });
  useEffect(() => { ref.current?.showModal(); }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className="notes-dialog"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) {
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose();
        }
      }}
    >
      <h2 id={titleId} className="text-base font-semibold">{t("Delete “{name}”?", { name: projectName })}</h2>
      <p className="mt-2 text-sm text-[var(--notion-muted)]">{t("Your chats will be kept and moved to Chats.")}</p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="notion-button" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
        <button type="button" className="notion-button notes-delete" disabled={busy} onClick={() => void onConfirm()}>{t("Delete")}</button>
      </div>
    </dialog>
  );
}

function InstructionsDialog({
  project,
  initial,
  onClose,
  onSaved,
}: {
  project: ChatProjectSummary;
  initial: string;
  onClose: () => void;
  onSaved: (instructions: string | null, summary: ChatProjectSummary) => void;
}) {
  const t = useT();
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const [text, setText] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useBackToClose(true, () => { if (busy) return false; onClose(); });
  useEffect(() => { ref.current?.showModal(); }, []);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(`/api/chat-projects/${project.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instructions: text }),
      });
      const data: Record<string, unknown> = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not save the project settings. Please try again."));
      const summary = (data.project as ChatProjectSummary | undefined) ?? { ...project, hasInstructions: Boolean(text.trim()) };
      onSaved(text.trim() || null, summary);
      onClose();
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : msg("Could not save the project settings. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className="notes-dialog project-editor-dialog"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) {
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose();
        }
      }}
    >
      <form onSubmit={(event) => void save(event)} className="project-editor-form">
        <div className="flex items-baseline justify-between gap-2">
          <h2 id={titleId} className="text-base font-semibold text-[var(--nf-ink)]">{t("Instructions")}</h2>
          <span className="text-xs text-[var(--notion-muted)]">{text.length}/{MAX_PROJECT_INSTRUCTIONS}</span>
        </div>
        <p className="text-xs text-[var(--notion-muted)]">{project.name}</p>
        <textarea
          autoFocus
          value={text}
          maxLength={MAX_PROJECT_INSTRUCTIONS}
          disabled={busy}
          className="project-settings-textarea !mt-0"
          placeholder={t("Example: Help me write Japanese business emails. Keep a polite tone and answer with a short draft first.")}
          onChange={(event) => setText(event.target.value)}
        />
        {error && <p role="alert" className="text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}
        <div className="mt-1 flex justify-end gap-2">
          <button type="button" disabled={busy} className="notion-button" onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" disabled={busy} className="notion-button notion-button-primary">{busy ? t("Saving…") : t("Save")}</button>
        </div>
      </form>
    </dialog>
  );
}

export function ProjectHub({
  project,
  sessions,
  onOpenChat,
  onOpenNote,
  onProjectSaved,
  onUpdateProject,
  onDeleteProject,
  onOpenOverview,
}: {
  project: ChatProjectSummary;
  sessions: Session[];
  onOpenChat: (sessionId: string) => void;
  onOpenNote: (noteId: string) => void;
  onProjectSaved: (project: ChatProjectSummary) => void;
  onUpdateProject: (id: string, patch: Partial<ProjectEditorPayload>) => Promise<ChatProjectSummary | null>;
  onDeleteProject: (id: string) => Promise<boolean>;
  onOpenOverview: () => void;
}) {
  const { t, tag } = useI18n();
  const [loadedDetail, setLoadedDetail] = useState<ChatProjectDetail | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ projectId: string; message: string } | null>(null);
  const [tab, setTab] = useState<"chats" | "pages">("chats");
  const [sheet, setSheet] = useState<null | "instructions" | "knowledge" | "knowledge-picker" | "edit" | "delete">(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  const detail = loadedDetail?.id === project.id ? loadedDetail : null;
  const loadError = loadFailure?.projectId === project.id ? loadFailure.message : "";
  const loading = !detail && !loadError;
  const setDetail = setLoadedDetail;

  useEffect(() => {
    const controller = new AbortController();
    void fetch(`/api/chat-projects/${project.id}`, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        if (!res.ok || !data.project) throw new Error(typeof data.error === "string" ? data.error : msg("Could not load the project settings."));
        setLoadFailure(null);
        setLoadedDetail(data.project as ChatProjectDetail);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setLoadFailure({
            projectId: project.id,
            message: reason instanceof Error && reason.message ? reason.message : msg("Could not load the project settings."),
          });
        }
      });
    return () => controller.abort();
  }, [project.id]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [menuOpen]);

  const projectSessions = sessions
    .filter((s) => s.projectId === project.id)
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));

  const files = detail?.files ?? [];
  const notes = detail?.notes ?? [];
  const knowledgeCount = detail ? files.length + notes.length : (project.fileCount ?? 0) + project.noteCount;
  const instructionsText = detail?.instructions ?? null;

  async function togglePin() {
    if (pinBusy) return;
    setPinBusy(true);
    try {
      await onUpdateProject(project.id, { pinned: !project.pinned });
    } finally {
      setPinBusy(false);
    }
  }

  async function confirmDelete() {
    if (deleteBusy) return;
    setDeleteBusy(true);
    try {
      const ok = await onDeleteProject(project.id);
      if (ok) {
        setSheet(null);
        onOpenOverview();
      }
    } finally {
      setDeleteBusy(false);
    }
  }

  const effectiveDetail: ChatProjectDetail = detail ?? {
    id: project.id,
    name: project.name,
    description: project.description ?? null,
    icon: project.icon ?? null,
    color: project.color ?? null,
    pinned: Boolean(project.pinned),
    instructions: null,
    notes: [],
    files: [],
  };

  return (
    <div className="project-hub">
      <div className="project-hub-hero">
        <div className="flex min-w-0 flex-1 items-center gap-3.5">
          <ProjectBadge icon={project.icon} color={project.color} size="lg" />
          <div className="min-w-0 flex-1">
            <h1 className="project-hub-title truncate">{project.name}</h1>
            {project.description ? (
              <p className="project-hub-desc">{project.description}</p>
            ) : (
              <button type="button" className="project-hub-add-desc" onClick={() => setSheet("edit")}>
                {t("Add a description…")}
              </button>
            )}
          </div>
        </div>
        <div className="project-hub-actions">
          <button
            type="button"
            className={`notion-icon-button project-hub-action-btn${project.pinned ? " is-pinned" : ""}`}
            disabled={pinBusy}
            aria-label={project.pinned ? t("Unpin") : t("Pin")}
            title={project.pinned ? t("Unpin") : t("Pin")}
            onClick={() => void togglePin()}
          >
            {project.pinned ? <PinOff size={16} /> : <Pin size={16} />}
          </button>
          <div className="relative" ref={menuRef}>
            <button
              type="button"
              className="notion-icon-button project-hub-action-btn"
              aria-label={t("Actions for project {name}", { name: project.name })}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <MoreHorizontal size={17} />
            </button>
            {menuOpen && (
              <div className="project-hub-popover" role="menu">
                <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { setMenuOpen(false); setSheet("edit"); }}>
                  <Pencil size={15} />{t("Edit project")}
                </button>
                <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { setMenuOpen(false); setSheet("instructions"); }}>
                  <SlidersHorizontal size={15} />{t("Instructions")}
                </button>
                <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { setMenuOpen(false); setSheet("knowledge"); }}>
                  <BookOpen size={15} />{t("Project knowledge")}
                </button>
                <hr className="chat-menu-divider" />
                <button type="button" role="menuitem" className="chat-menu-item is-danger" onClick={() => { setMenuOpen(false); setSheet("delete"); }}>
                  <Trash2 size={15} />{t("Delete project")}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <div className="project-ctx-grid">
        <button type="button" className="project-ctx-card" onClick={() => setSheet("instructions")}>
          <div className="project-ctx-card-top">
            <span className="project-ctx-card-title">
              <SlidersHorizontal size={14} strokeWidth={2} />
              <span>{t("Instructions")}</span>
            </span>
            <ChevronRight size={14} className="rtl-mirror text-[var(--notion-faint)]" />
          </div>
          <p className="project-ctx-preview">
            {loading && !detail
              ? t("Loading…")
              : instructionsText || t("Add standing instructions for every chat in this project…")}
          </p>
        </button>

        <button type="button" className="project-ctx-card" onClick={() => setSheet("knowledge")}>
          <div className="project-ctx-card-top">
            <span className="project-ctx-card-title">
              <BookOpen size={14} strokeWidth={2} />
              <span>{t("Project knowledge")}</span>
            </span>
            <span className="project-ctx-badge">{knowledgeCount}</span>
          </div>
          <p className="project-ctx-preview">
            {knowledgeCount > 0
              ? t("{files} files · {pages} pages", { files: detail ? files.length : (project.fileCount ?? 0), pages: detail ? notes.length : project.noteCount })
              : t("Upload files or link Workspace pages…")}
          </p>
          {detail && (files.length > 0 || notes.length > 0) && (
            <div className="project-ctx-tags">
              {files.slice(0, 2).map((file) => (
                <span key={file.id} className="project-mini-tag">{file.filename}</span>
              ))}
              {notes.slice(0, Math.max(0, 2 - files.length)).map((note) => (
                <span key={note.id} className="project-mini-tag">{note.title || t("Untitled")}</span>
              ))}
            </div>
          )}
        </button>
      </div>

      {loadError && <p role="alert" className="mb-3 text-sm text-[#b91c1c]">{localizeSystemText(loadError, t)}</p>}

      <div className="project-hub-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "chats"}
          className={`project-hub-tab${tab === "chats" ? " is-active" : ""}`}
          onClick={() => setTab("chats")}
        >
          <span>{t("Chats")}</span>
          <span className="project-hub-tab-count">{projectSessions.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "pages"}
          className={`project-hub-tab${tab === "pages" ? " is-active" : ""}`}
          onClick={() => setTab("pages")}
        >
          <span>{t("Pages")}</span>
          <span className="project-hub-tab-count">{detail ? notes.length : project.noteCount}</span>
        </button>
        {tab === "pages" && (
          <button
            type="button"
            className="project-hub-tab-add"
            onClick={() => setSheet("knowledge-picker")}
          >
            <Plus size={14} />
            <span>{t("Add from Workspace")}</span>
          </button>
        )}
      </div>

      {tab === "chats" ? (
        projectSessions.length > 0 ? (
          <ul className="project-hub-list">
            {projectSessions.map((session) => (
              <li key={session.id}>
                <button type="button" className="project-hub-item" onClick={() => onOpenChat(session.id)}>
                  <span className="project-hub-item-emoji" aria-hidden="true">
                    {session.icon || <MessageSquareText size={16} className="text-[var(--notion-muted)]" />}
                  </span>
                  <span className="min-w-0 flex-1 text-start">
                    <span className="block truncate text-[15px] font-medium text-[var(--nf-ink)]">{session.title}</span>
                  </span>
                  {session.pinned && <Pin size={12.5} className="shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />}
                  <span className="shrink-0 text-xs text-[var(--notion-faint)]">{relativeTime(session.updatedAt, tag)}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <div className="project-hub-empty">
            <p>{t("No chats in this project yet. Type below to start one.")}</p>
          </div>
        )
      ) : loading && !detail ? (
        <div className="project-hub-empty">
          <LoaderCircle size={16} className="inline animate-spin" />
        </div>
      ) : notes.length > 0 ? (
        <ul className="project-hub-list">
          {notes.map((note) => {
            const kindLabel = note.kind === "whiteboard" ? t("Whiteboard") : note.kind === "slides" ? t("Slides") : t("Note");
            return (
              <li key={note.id}>
                <button type="button" className="project-hub-item" onClick={() => onOpenNote(note.id)}>
                  <span className={`project-source-tag is-page-${note.kind ?? "note"}`}>
                    <NoteIcon icon={note.icon} fallback={<PageKindIcon kind={note.kind} size={14} />} />
                  </span>
                  <span className="min-w-0 flex-1 text-start">
                    <span className="block truncate text-[15px] font-medium text-[var(--nf-ink)]">{note.title || t("Untitled")}</span>
                    <span className="block truncate text-xs text-[var(--notion-muted)]">
                      {relativeTime(note.updatedAt, tag) ? `${kindLabel} · ${relativeTime(note.updatedAt, tag)}` : kindLabel}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : (
        <div className="project-hub-empty">
          <p>{t("No linked pages yet.")}</p>
          <button type="button" className="notion-button mt-2.5" onClick={() => setSheet("knowledge-picker")}>
            <Plus size={14} className="mr-1 inline" />{t("Add from Workspace")}
          </button>
        </div>
      )}

      {sheet === "instructions" && (
        <InstructionsDialog
          project={project}
          initial={effectiveDetail.instructions ?? ""}
          onClose={() => setSheet(null)}
          onSaved={(nextInstructions, summary) => {
            setDetail({ ...effectiveDetail, instructions: nextInstructions });
            onProjectSaved(summary);
          }}
        />
      )}

      {(sheet === "knowledge" || sheet === "knowledge-picker") && (
        <ProjectKnowledgeDialog
          project={project}
          detail={effectiveDetail}
          initialShowPicker={sheet === "knowledge-picker"}
          onClose={() => setSheet(null)}
          onDetailUpdated={(next) => setDetail(next)}
          onProjectSaved={onProjectSaved}
          onOpenNote={onOpenNote}
        />
      )}

      {sheet === "edit" && (
        <ProjectEditorDialog
          project={project}
          onClose={() => setSheet(null)}
          onSave={async (payload) => {
            const saved = await onUpdateProject(project.id, payload);
            if (saved && detail) {
              setDetail({ ...detail, name: saved.name, description: saved.description ?? null, icon: saved.icon ?? null, color: saved.color ?? null });
            }
            return Boolean(saved);
          }}
        />
      )}

      {sheet === "delete" && (
        <DeleteProjectDialog
          projectName={project.name}
          busy={deleteBusy}
          onClose={() => setSheet(null)}
          onConfirm={confirmDelete}
        />
      )}
    </div>
  );
}
