"use client";

import {
  BookOpen,
  ChevronRight,
  Download,
  FilePlus2,
  Image as ImageIcon,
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
import { NewPageButton } from "@/components/new-page-button";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { ProjectBadge } from "@/components/project-badge";
import { ProjectEditorDialog, type ProjectEditorPayload } from "@/components/project-editor-dialog";
import { projectFileTag, ProjectKnowledgeDialog } from "@/components/project-knowledge-dialog";
import { formatUploadSize } from "@/lib/client-files";
import {
  getCachedProjectDetail,
  getDialogCacheEpoch,
  invalidateCachedProjectDetail,
  PROJECTS_CHANGED_EVENT,
  setCachedProjectDetail,
  type ProjectsChangedDetail,
} from "@/lib/dialog-cache";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { creatablePageKinds } from "@/lib/page-kinds";
import { PAGES_TRASHED_EVENT } from "@/lib/proposal-sync";
import { projectDetailKnowledge, projectKnowledgeCount } from "@/lib/session-organization-sync";
import { useBackToClose } from "@/lib/use-back-to-close";
import type { NewPageRequest } from "@/lib/workspace-sections";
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
      <p className="mt-2 text-sm text-[var(--notion-muted)]">{t("“{name}” will be deleted. Its chats and pages are kept and move out of the project. Its instructions and uploaded files are deleted.", { name: projectName })}</p>
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="notion-button" disabled={busy} onClick={onClose}>{t("Cancel")}</button>
        <button type="button" className="notion-button notes-delete" disabled={busy} onClick={() => void onConfirm()}>{t("Delete")}</button>
      </div>
    </dialog>
  );
}

export function applyProjectDetailUpdate(
  prev: ChatProjectDetail | null,
  projectId: string,
  updater: ChatProjectDetail | ((current: ChatProjectDetail) => ChatProjectDetail),
  epoch: number,
): ChatProjectDetail | null {
  const base = prev?.id === projectId ? prev : getCachedProjectDetail(projectId);
  if (!base && typeof updater === "function") return prev;
  const next = typeof updater === "function" ? updater(base!) : updater;
  setCachedProjectDetail(next, epoch);
  return next;
}

function InstructionsDialog({
  project,
  initial,
  detailVerified = true,
  onClose,
  onSaved,
}: {
  project: ChatProjectSummary;
  initial: string;
  detailVerified?: boolean;
  onClose: () => void;
  onSaved: (instructions: string | null, summary: ChatProjectSummary, epoch: number) => void;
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
    if (busy || !detailVerified) return;
    const epoch = getDialogCacheEpoch();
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
      onSaved(text.trim() || null, summary, epoch);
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
          disabled={busy || !detailVerified}
          className="project-settings-textarea !mt-0"
          placeholder={t("Example: Help me write Japanese business emails. Keep a polite tone and answer with a short draft first.")}
          onChange={(event) => setText(event.target.value)}
        />
        {error && <p role="alert" className="text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}
        <div className="mt-1 flex justify-end gap-2">
          <button type="button" disabled={busy} className="notion-button" onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" disabled={busy || !detailVerified} className="notion-button notion-button-primary">{busy ? t("Saving…") : t("Save")}</button>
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
  onCreatePage,
  onGeneratePage,
  onImportPptx,
  onProjectSaved,
  onUpdateProject,
  onDeleteProject,
  onOpenOverview,
}: {
  project: ChatProjectSummary;
  sessions: Session[];
  onOpenChat: (sessionId: string) => void;
  onOpenNote: (noteId: string) => void;
  onCreatePage?: (request: NewPageRequest) => void;
  onGeneratePage?: (opts: { groupId: string }) => void;
  onImportPptx?: (placement: { groupId: string }) => void;
  onProjectSaved: (project: ChatProjectSummary) => void;
  onUpdateProject: (id: string, patch: Partial<ProjectEditorPayload>) => Promise<ChatProjectSummary | null>;
  onDeleteProject: (id: string) => Promise<boolean>;
  onOpenOverview: () => void;
}) {
  const { t, tag } = useI18n();
  const [loadedDetail, setLoadedDetail] = useState<ChatProjectDetail | null>(() => getCachedProjectDetail(project.id));
  const [verifiedProjectId, setVerifiedProjectId] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ projectId: string; message: string } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [tab, setTab] = useState<"chats" | "knowledge">("chats");
  const [sheet, setSheet] = useState<null | "instructions" | "knowledge" | "edit" | "delete">(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [pinBusy, setPinBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const loadedDetailRef = useRef<ChatProjectDetail | null>(loadedDetail);
  const verifiedProjectIdRef = useRef<string | null>(verifiedProjectId);
  const detailMutationSeqRef = useRef(0);
  useEffect(() => {
    loadedDetailRef.current = loadedDetail;
    verifiedProjectIdRef.current = verifiedProjectId;
  }, [loadedDetail, verifiedProjectId]);
  const kinds = creatablePageKinds();

  const loadError = loadFailure?.projectId === project.id ? loadFailure.message : "";
  const detail = loadError ? null : (loadedDetail?.id === project.id ? loadedDetail : getCachedProjectDetail(project.id));
  const detailVerified = verifiedProjectId === project.id;
  const loading = !detail && !loadError;
  const updateDetail = (
    updater: ChatProjectDetail | ((prev: ChatProjectDetail) => ChatProjectDetail),
    epoch: number,
  ) => {
    detailMutationSeqRef.current += 1;
    setLoadedDetail((prev) => applyProjectDetailUpdate(prev, project.id, updater, epoch));
  };

  useEffect(() => {
    const controller = new AbortController();
    const epoch = getDialogCacheEpoch();
    const startMutationSeq = detailMutationSeqRef.current;
    const isBackgroundRefresh = verifiedProjectIdRef.current === project.id && loadedDetailRef.current?.id === project.id;
    void fetch(`/api/chat-projects/${project.id}`, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (controller.signal.aborted) return;
        if (!res.ok || !data.project) throw new Error(typeof data.error === "string" ? data.error : msg("Could not load the project settings."));
        // ローカルの知識 / 共通指示保存が進行中の再取得より後に完了した場合、古い応答で上書きせず最新を再取得する。
        if (detailMutationSeqRef.current !== startMutationSeq) {
          setRefreshTick((tick) => tick + 1);
          return;
        }
        const fresh = data.project as ChatProjectDetail;
        setCachedProjectDetail(fresh, epoch);
        setLoadFailure(null);
        setLoadedDetail(fresh);
        setVerifiedProjectId(project.id);
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        // 既に検証済みの詳細を持っている背景再取得の失敗では、表示中の詳細と開いている知識・指示ダイアログを維持する。
        if (isBackgroundRefresh || (verifiedProjectIdRef.current === project.id && loadedDetailRef.current?.id === project.id)) return;
        setLoadedDetail(null);
        setVerifiedProjectId(null);
        setSheet((current) => (current === "instructions" || current === "knowledge" ? null : current));
        setLoadFailure({
          projectId: project.id,
          message: reason instanceof Error && reason.message ? reason.message : msg("Could not load the project settings."),
        });
      });
    return () => controller.abort();
  }, [project.id, refreshTick]);

  useEffect(() => {
    const triggerRefresh = () => setRefreshTick((tick) => tick + 1);
    const onProjectsChanged = (event: Event) => {
      const detailEvent = (event as CustomEvent<ProjectsChangedDetail | undefined>).detail;
      if (!detailEvent) return;
      if (detailEvent.action === "pages-moved" && (!detailEvent.projectId || detailEvent.projectId === project.id)) {
        triggerRefresh();
      }
    };
    window.addEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
    window.addEventListener("notefable:page-created", triggerRefresh);
    window.addEventListener("notefable:page-updated", triggerRefresh);
    window.addEventListener(PAGES_TRASHED_EVENT, triggerRefresh);
    return () => {
      window.removeEventListener(PROJECTS_CHANGED_EVENT, onProjectsChanged);
      window.removeEventListener("notefable:page-created", triggerRefresh);
      window.removeEventListener("notefable:page-updated", triggerRefresh);
      window.removeEventListener(PAGES_TRASHED_EVENT, triggerRefresh);
    };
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

  const knowledge = detail ? projectDetailKnowledge(detail) : null;
  const files = knowledge?.files ?? [];
  const inProjectPages = knowledge?.inProjectPages ?? [];
  const linkedPageIds = knowledge?.linkedPageIds ?? new Set<string>();
  const externalLinkedPages = knowledge?.externalLinkedPages ?? [];
  const knowledgeCount = knowledge ? knowledge.knowledgeCount : projectKnowledgeCount(project);
  const hasAnyKnowledge = files.length > 0 || inProjectPages.length > 0 || externalLinkedPages.length > 0;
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
        invalidateCachedProjectDetail(project.id);
        setSheet(null);
        onOpenOverview();
      }
    } finally {
      setDeleteBusy(false);
    }
  }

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
                <button type="button" role="menuitem" className="chat-menu-item" disabled={!detail} onClick={() => { if (detail) { setMenuOpen(false); setSheet("instructions"); } }}>
                  <SlidersHorizontal size={15} />{t("Instructions")}
                </button>
                <button type="button" role="menuitem" className="chat-menu-item" disabled={!detail} onClick={() => { if (detail) { setMenuOpen(false); setSheet("knowledge"); } }}>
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

      <button type="button" className="project-ctx-card" disabled={!detail} onClick={() => { if (detail) setSheet("instructions"); }}>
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
          aria-selected={tab === "knowledge"}
          className={`project-hub-tab${tab === "knowledge" ? " is-active" : ""}`}
          onClick={() => setTab("knowledge")}
        >
          <span>{t("Knowledge")}</span>
          <span className="project-hub-tab-count">{knowledgeCount}</span>
        </button>
        {tab === "knowledge" && (
          <div className="project-hub-tab-actions">
            {onCreatePage && (
              <NewPageButton
                kinds={kinds}
                busy={false}
                onCreate={(kind) => onCreatePage({ kind, groupId: project.id })}
                onGenerate={onGeneratePage ? () => onGeneratePage({ groupId: project.id }) : undefined}
                onImportPptx={onImportPptx ? () => onImportPptx({ groupId: project.id }) : undefined}
                className="project-hub-tab-add"
                menuLabel={t("New page in {name}", { name: project.name })}
              >
                <FilePlus2 size={14} aria-hidden="true" />
                <span>{t("New page")}</span>
              </NewPageButton>
            )}
            {detail && (
              <button
                type="button"
                className="project-hub-tab-add"
                onClick={() => setSheet("knowledge")}
              >
                <Plus size={14} aria-hidden="true" />
                <span>{t("Add")}</span>
              </button>
            )}
          </div>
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
      ) : !detail ? null : hasAnyKnowledge ? (
        <div className="project-hub-knowledge-sections">
          {files.length > 0 && (
            <section>
              <div className="project-hub-section-head">
                <h3 className="project-hub-section-title">{t("Uploaded files")}</h3>
              </div>
              <ul className="project-hub-list">
                {files.map((file) => {
                  const fileTagInfo = projectFileTag(file);
                  return (
                    <li key={`file-${file.id}`}>
                      <a
                        href={`/api/chat-projects/${project.id}/files/${file.id}`}
                        download={file.isImage ? undefined : file.filename}
                        target={file.isImage ? "_blank" : undefined}
                        rel="noopener noreferrer"
                        className="project-hub-item"
                        aria-label={t("Download {name}", { name: file.filename })}
                      >
                        <span className={`project-source-tag is-${fileTagInfo.kind}`}>
                          {fileTagInfo.kind === "image" ? <ImageIcon size={14} /> : fileTagInfo.label}
                        </span>
                        <span className="min-w-0 flex-1 text-start">
                          <span className="block truncate text-[15px] font-medium text-[var(--nf-ink)]">{file.filename}</span>
                          <span className="block truncate text-xs text-[var(--notion-muted)]">
                            {formatUploadSize(file.size)}{file.isImage ? ` · ${t("Image")}` : ""}
                          </span>
                        </span>
                        <Download size={14} className="shrink-0 text-[var(--notion-faint)]" aria-hidden="true" />
                      </a>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {inProjectPages.length > 0 && (
            <section>
              <div className="project-hub-section-head">
                <h3 className="project-hub-section-title">{t("Pages in this project")}</h3>
                <span className="project-hub-section-note">{t("Included automatically")}</span>
              </div>
              <ul className="project-hub-list">
                {inProjectPages.map((page) => {
                  const kindLabel = page.kind === "whiteboard" ? t("Whiteboard") : page.kind === "slides" ? t("Slides") : t("Note");
                  const alwaysIncluded = linkedPageIds.has(page.id);
                  return (
                    <li key={`page-${page.id}`}>
                      <button type="button" className="project-hub-item" onClick={() => onOpenNote(page.id)}>
                        <span className={`project-source-tag is-page-${page.kind ?? "note"}`}>
                          <NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} />
                        </span>
                        <span className="min-w-0 flex-1 text-start">
                          <span className="block truncate text-[15px] font-medium text-[var(--nf-ink)]">{page.title || t("Untitled")}</span>
                          <span className="block truncate text-xs text-[var(--notion-muted)]">
                            {relativeTime(page.updatedAt, tag) ? `${kindLabel} · ${relativeTime(page.updatedAt, tag)}` : kindLabel}
                          </span>
                        </span>
                        {alwaysIncluded && (
                          <span className="project-knowledge-pill is-priority">{t("Always included")}</span>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {externalLinkedPages.length > 0 && (
            <section>
              <div className="project-hub-section-head">
                <h3 className="project-hub-section-title">{t("Linked from Workspace")}</h3>
                <span className="project-hub-section-note">{t("Always included")}</span>
              </div>
              <ul className="project-hub-list">
                {externalLinkedPages.map((note) => {
                  const kindLabel = note.kind === "whiteboard" ? t("Whiteboard") : note.kind === "slides" ? t("Slides") : t("Note");
                  return (
                    <li key={`linked-${note.id}`}>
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
                        <span className="project-knowledge-pill is-priority">{t("Always included")}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
        </div>
      ) : (
        <div className="project-hub-empty">
          <p>{t("Upload files, create pages in this project, or link Workspace pages so every chat here can reference them.")}</p>
          <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2">
            <button type="button" className="notion-button" onClick={() => setSheet("knowledge")}>
              <Plus size={14} className="mr-1 inline" />{t("Add")}
            </button>
            {onCreatePage && (
              <NewPageButton
                kinds={kinds}
                busy={false}
                onCreate={(kind) => onCreatePage({ kind, groupId: project.id })}
                onGenerate={onGeneratePage ? () => onGeneratePage({ groupId: project.id }) : undefined}
                onImportPptx={onImportPptx ? () => onImportPptx({ groupId: project.id }) : undefined}
                className="notion-button inline-flex items-center gap-1"
                menuLabel={t("New page in {name}", { name: project.name })}
              >
                <FilePlus2 size={14} aria-hidden="true" />
                <span>{t("New page")}</span>
              </NewPageButton>
            )}
          </div>
        </div>
      )}

      {sheet === "instructions" && detail && (
        <InstructionsDialog
          key={detailVerified ? "verified" : "cached"}
          project={project}
          initial={detail.instructions ?? ""}
          detailVerified={detailVerified}
          onClose={() => setSheet(null)}
          onSaved={(nextInstructions, summary, epoch) => {
            updateDetail((prev) => ({ ...prev, instructions: nextInstructions }), epoch);
            onProjectSaved(summary);
          }}
        />
      )}

      {sheet === "knowledge" && detail && (
        <ProjectKnowledgeDialog
          project={project}
          detail={detail}
          detailVerified={detailVerified}
          onClose={() => setSheet(null)}
          onDetailUpdated={(updater, epoch) => updateDetail(updater, epoch)}
          onProjectSaved={onProjectSaved}
          onOpenNote={onOpenNote}
        />
      )}

      {sheet === "edit" && (
        <ProjectEditorDialog
          project={project}
          onClose={() => setSheet(null)}
          onSave={async (payload) => {
            const epoch = getDialogCacheEpoch();
            const saved = await onUpdateProject(project.id, payload);
            if (saved) {
              updateDetail(
                (prev) => ({ ...prev, name: saved.name, description: saved.description ?? null, icon: saved.icon ?? null, color: saved.color ?? null }),
                epoch,
              );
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
