"use client";

import { Download, FileText, Image as ImageIcon, LoaderCircle, Search, Trash2, Upload, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { MAX_PROJECT_FILES, MAX_PROJECT_FILE_BYTES, PROJECT_FILE_ACCEPT } from "@/lib/chat-project-meta";
import { formatUploadSize } from "@/lib/client-files";
import { getCachedWorkspacePages, getDialogCacheEpoch, setCachedWorkspacePages } from "@/lib/dialog-cache";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { pageProjectId } from "@/lib/list-order";
import { useBackToClose } from "@/lib/use-back-to-close";
import { MAX_PROJECT_NOTES, type ChatProjectDetail, type ChatProjectFileSummary, type ChatProjectSummary } from "@/types/chat";
import type { NotePageSummary } from "@/types/notes";
import "@/components/project-hub.css";

type NoteRef = ChatProjectDetail["notes"][number];
const MAX_LISTED = 100;

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data: unknown = await response.json().catch(() => null);
  return data && typeof data === "object" ? data as Record<string, unknown> : {};
}

export function projectFileTag(file: ChatProjectFileSummary) {
  if (file.isImage) return { label: "IMG", kind: "image" as const };
  if (file.mimeType === "application/pdf" || file.filename.toLowerCase().endsWith(".pdf")) return { label: "PDF", kind: "pdf" as const };
  return { label: "TXT", kind: "text" as const };
}

function formatShortTime(iso: string | undefined, localeTag: string) {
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
    // Fallback below.
  }
  return new Date(ms).toLocaleDateString(localeTag);
}

export function ProjectKnowledgeDialog({
  project,
  detail,
  detailVerified = true,
  onClose,
  onDetailUpdated,
  onProjectSaved,
  onOpenNote,
}: {
  project: ChatProjectSummary;
  detail: ChatProjectDetail;
  detailVerified?: boolean;
  onClose: () => void;
  onDetailUpdated: (updater: (prev: ChatProjectDetail) => ChatProjectDetail, epoch: number) => void;
  onProjectSaved: (summary: ChatProjectSummary) => void;
  onOpenNote?: (noteId: string) => void;
}) {
  const { t, tag: localeTag } = useI18n();
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const syncKey = `${detail.id}:${detailVerified ? "1" : "0"}`;
  const [syncedKey, setSyncedKey] = useState(syncKey);
  const [files, setFiles] = useState<ChatProjectFileSummary[]>(detail.files ?? []);
  const [selectedNotes, setSelectedNotes] = useState<NoteRef[]>(detail.notes);
  if (syncedKey !== syncKey) {
    setSyncedKey(syncKey);
    setFiles(detail.files ?? []);
    setSelectedNotes(detail.notes);
  }
  const [allPages, setAllPages] = useState<NoteRef[] | null>(() => {
    const cached = getCachedWorkspacePages();
    return cached
      ? cached.map((page) => ({
          id: page.id,
          kind: page.kind,
          title: page.title,
          icon: page.icon,
          inProject: pageProjectId(page) === project.id,
          updatedAt: page.updatedAt,
        }))
      : null;
  });
  const [pagesVerified, setPagesVerified] = useState(false);
  const [pagesFailed, setPagesFailed] = useState(false);
  const [showPagePicker, setShowPagePicker] = useState(false);
  const [filter, setFilter] = useState("");
  const [uploading, setUploading] = useState(false);
  const [deletingFileId, setDeletingFileId] = useState<string | null>(null);
  const [savingNotes, setSavingNotes] = useState(false);
  const [error, setError] = useState("");
  const pagesLoading = showPagePicker && allPages === null && !pagesFailed;

  useBackToClose(true, () => {
    if (uploading || savingNotes) return false;
    onClose();
  });
  useEffect(() => { ref.current?.showModal(); }, []);

  useEffect(() => {
    if (!showPagePicker || pagesVerified || pagesFailed) return;
    const controller = new AbortController();
    const epoch = getDialogCacheEpoch();
    void fetch("/api/pages", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        const data = await readJson(res);
        if (controller.signal.aborted) return;
        if (!res.ok || !Array.isArray(data.pages)) throw new Error(typeof data.error === "string" ? data.error : msg("Could not load your pages."));
        const rawPages = data.pages as NotePageSummary[];
        const live: NoteRef[] = rawPages.map(({ id, kind, title, icon, groupId, projectId, updatedAt }) => ({
          id,
          kind,
          title,
          icon,
          inProject: pageProjectId({ groupId, projectId }) === project.id,
          updatedAt,
        }));
        setCachedWorkspacePages(rawPages, epoch);
        setAllPages(live);
        setPagesVerified(true);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setAllPages(null);
          setPagesVerified(false);
          setPagesFailed(true);
          setError(reason instanceof Error && reason.message ? reason.message : msg("Could not load your pages."));
        }
      });
    return () => controller.abort();
  }, [showPagePicker, pagesVerified, pagesFailed, project.id]);

  const selectedIds = useMemo(() => new Set(selectedNotes.map((n) => n.id)), [selectedNotes]);
  const inProjectOnlyPages = useMemo(
    () => (detail.pages ?? []).filter((page) => !selectedIds.has(page.id)),
    [detail.pages, selectedIds],
  );
  const notesFull = selectedNotes.length >= MAX_PROJECT_NOTES;
  const filesFull = files.length >= MAX_PROJECT_FILES;

  const listedPages = useMemo(() => {
    const query = filter.trim().toLowerCase();
    const list = allPages ?? [];
    return query ? list.filter((page) => (page.title || t("Untitled")).toLowerCase().includes(query)) : list;
  }, [allPages, filter, t]);

  async function handleFileUpload(fileList: FileList | null) {
    if (!detailVerified) return;
    const file = fileList?.[0];
    if (!file) return;
    if (fileInputRef.current) fileInputRef.current.value = "";
    if (file.size > MAX_PROJECT_FILE_BYTES) {
      setError(msg("Files must be 4 MB or smaller."));
      return;
    }
    if (filesFull) {
      setError(t("Projects can have at most {max} files.", { max: MAX_PROJECT_FILES }));
      return;
    }
    const epoch = getDialogCacheEpoch();
    setUploading(true);
    setError("");
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/chat-projects/${project.id}/files`, { method: "POST", body: form });
      const data = await readJson(res);
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not upload the file. Please try again."));
      const created = data.file as ChatProjectFileSummary;
      setFiles((prev) => [...prev, created]);
      onDetailUpdated((prev) => ({ ...prev, files: [...(prev.files ?? []), created] }), epoch);
      if (data.project && typeof data.project === "object") onProjectSaved(data.project as ChatProjectSummary);
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : msg("Could not upload the file. Please try again."));
    } finally {
      setUploading(false);
    }
  }

  async function handleRemoveFile(fileId: string) {
    if (!detailVerified || deletingFileId) return;
    const epoch = getDialogCacheEpoch();
    setDeletingFileId(fileId);
    setError("");
    try {
      const res = await fetch(`/api/chat-projects/${project.id}/files/${fileId}`, { method: "DELETE" });
      const data = await readJson(res);
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not remove the file."));
      setFiles((prev) => prev.filter((item) => item.id !== fileId));
      onDetailUpdated((prev) => ({ ...prev, files: (prev.files ?? []).filter((item) => item.id !== fileId) }), epoch);
      if (data.project && typeof data.project === "object") onProjectSaved(data.project as ChatProjectSummary);
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : msg("Could not remove the file."));
    } finally {
      setDeletingFileId(null);
    }
  }

  async function persistNotes(nextNotes: NoteRef[]) {
    if (!detailVerified) return;
    const epoch = getDialogCacheEpoch();
    setSavingNotes(true);
    setError("");
    try {
      const res = await fetch(`/api/chat-projects/${project.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ noteIds: nextNotes.map((n) => n.id) }),
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not save the project settings. Please try again."));
      setSelectedNotes(nextNotes);
      onDetailUpdated((prev) => ({ ...prev, notes: nextNotes }), epoch);
      if (data.project && typeof data.project === "object") onProjectSaved(data.project as ChatProjectSummary);
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : msg("Could not save the project settings. Please try again."));
    } finally {
      setSavingNotes(false);
    }
  }

  function togglePage(page: NoteRef, requirePagesVerified = false) {
    if (!detailVerified || savingNotes || (requirePagesVerified && !pagesVerified)) return;
    const exists = selectedIds.has(page.id);
    if (!exists && notesFull) return;
    const nextNotes = exists ? selectedNotes.filter((item) => item.id !== page.id) : [...selectedNotes, page];
    void persistNotes(nextNotes);
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className="notes-dialog project-knowledge-dialog"
      onCancel={(event) => { event.preventDefault(); if (!uploading && !savingNotes) onClose(); }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !uploading && !savingNotes) {
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose();
        }
      }}
    >
      <div className="project-knowledge-shell">
        <div className="project-knowledge-header">
          <div className="min-w-0">
            <h2 id={titleId} className="text-base font-semibold text-[var(--nf-ink)]">{t("Project knowledge")}</h2>
            <p className="truncate text-xs text-[var(--notion-muted)]">
              {project.name} · {files.length}/{MAX_PROJECT_FILES} {t("Files")} · {selectedNotes.length}/{MAX_PROJECT_NOTES} {t("Always included")}
            </p>
          </div>
          <button type="button" className="notion-icon-button" aria-label={t("Close")} onClick={onClose} disabled={uploading || savingNotes}>
            <X size={18} />
          </button>
        </div>

        <div className="project-knowledge-body">
          <div className="project-add-source-grid">
            <input
              ref={fileInputRef}
              type="file"
              accept={PROJECT_FILE_ACCEPT}
              className="hidden"
              onChange={(event) => void handleFileUpload(event.target.files)}
            />
            <button
              type="button"
              className="project-add-source-card"
              disabled={!detailVerified || uploading || filesFull}
              onClick={() => fileInputRef.current?.click()}
            >
              <span className="project-add-source-icon is-upload">
                {uploading ? <LoaderCircle size={17} className="animate-spin" /> : <Upload size={17} />}
              </span>
              <span className="project-add-source-title">{uploading ? t("Uploading…") : t("Upload file")}</span>
              <span className="project-add-source-sub">{t("PDF, text, code, or image")}</span>
            </button>

            <button
              type="button"
              className={`project-add-source-card${showPagePicker ? " is-active" : ""}`}
              disabled={savingNotes}
              onClick={() => setShowPagePicker((v) => !v)}
            >
              <span className="project-add-source-icon is-pages">
                <FileText size={17} />
              </span>
              <span className="project-add-source-title">{t("Add from Workspace")}</span>
              <span className="project-add-source-sub">{t("Notes, whiteboards, or slides")}</span>
            </button>
          </div>

          {error && <p role="alert" className="text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}

          {showPagePicker && (
            <div className="project-page-picker">
              <p className="project-picker-hint">
                {t("Pages in this project are already included automatically. Select up to {max} pages to always include first.", { max: MAX_PROJECT_NOTES })}
              </p>
              <label className="project-settings-search !mt-0">
                <Search size={14} aria-hidden="true" />
                <input
                  type="search"
                  value={filter}
                  placeholder={t("Filter your pages")}
                  aria-label={t("Filter your pages")}
                  onChange={(event) => setFilter(event.target.value)}
                />
              </label>
              {pagesLoading && (
                <p className="py-3 text-xs text-[var(--notion-muted)]">
                  <LoaderCircle size={13} className="mr-1.5 inline animate-spin" />{t("Loading…")}
                </p>
              )}
              {!pagesLoading && listedPages.length > 0 && (
                <ul className="project-settings-list" aria-label={t("Your pages")}>
                  {listedPages.slice(0, MAX_LISTED).map((page) => {
                    const checked = selectedIds.has(page.id);
                    const blocked = !checked && notesFull;
                    const kindLabel = page.kind === "whiteboard" ? t("Whiteboard") : page.kind === "slides" ? t("Slides") : t("Note");
                    const ago = formatShortTime(page.updatedAt, localeTag);
                    return (
                      <li key={page.id}>
                        <label className={`project-settings-option${checked ? " is-selected" : ""}${blocked ? " is-disabled" : ""}`}>
                          <input type="checkbox" checked={checked} disabled={!detailVerified || !pagesVerified || savingNotes || blocked} onChange={() => togglePage(page, true)} />
                          <span className="project-settings-note-icon" aria-hidden="true">
                            <NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} />
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13.5px] font-medium text-[var(--nf-ink)]">{page.title || t("Untitled")}</span>
                            <span className="block truncate text-[11px] text-[var(--notion-muted)]">
                              {ago ? `${kindLabel} · ${ago}` : kindLabel}
                            </span>
                          </span>
                          {page.inProject && (
                            <span className="project-knowledge-pill is-in-project">{t("In this project")}</span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
              {!pagesLoading && notesFull && (
                <p className="mt-2 text-xs text-[var(--notion-muted)]">
                  {t("You can choose up to {count} pages. Remove one to pick another.", { count: MAX_PROJECT_NOTES })}
                </p>
              )}
              {!pagesLoading && !listedPages.length && (
                <p className="py-2 text-xs text-[var(--notion-muted)]">
                  {allPages?.length ? t("No matching pages.") : t("You don’t have any pages yet.")}
                </p>
              )}
            </div>
          )}

          {(files.length > 0 || selectedNotes.length > 0 || inProjectOnlyPages.length > 0) ? (
            <div className="project-source-list">
              {files.map((file) => {
                const tag = projectFileTag(file);
                return (
                  <div key={file.id} className="project-source-row">
                    <span className={`project-source-tag is-${tag.kind}`}>
                      {tag.kind === "image" ? <ImageIcon size={14} /> : tag.label}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13.5px] font-medium text-[var(--nf-ink)]">{file.filename}</div>
                      <div className="truncate text-[11.5px] text-[var(--notion-muted)]">
                        {formatUploadSize(file.size)}{file.hasText ? "" : file.isImage ? ` · ${t("Image")}` : ""}
                      </div>
                    </div>
                    <a
                      href={`/api/chat-projects/${project.id}/files/${file.id}`}
                      target={file.isImage ? "_blank" : undefined}
                      rel="noopener noreferrer"
                      className="notion-row-action"
                      aria-label={t("Download {name}", { name: file.filename })}
                      title={t("Download")}
                    >
                      <Download size={14} />
                    </a>
                    <button
                      type="button"
                      className="notion-row-action hover:text-[#b91c1c]"
                      disabled={!detailVerified || deletingFileId === file.id}
                      aria-label={t("Remove {title}", { title: file.filename })}
                      onClick={() => void handleRemoveFile(file.id)}
                    >
                      {deletingFileId === file.id ? <LoaderCircle size={14} className="animate-spin" /> : <Trash2 size={14} />}
                    </button>
                  </div>
                );
              })}

              {selectedNotes.map((note) => {
                const kindLabel = note.kind === "whiteboard" ? t("Whiteboard") : note.kind === "slides" ? t("Slides") : t("Note");
                const ago = formatShortTime(note.updatedAt, localeTag);
                return (
                  <div key={note.id} className="project-source-row">
                    <span className={`project-source-tag is-page-${note.kind ?? "note"}`}>
                      <NoteIcon icon={note.icon} fallback={<PageKindIcon kind={note.kind} size={14} />} />
                    </span>
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-start"
                      onClick={() => {
                        if (onOpenNote) {
                          onClose();
                          onOpenNote(note.id);
                        }
                      }}
                    >
                      <div className="truncate text-[13.5px] font-medium text-[var(--nf-ink)]">{note.title || t("Untitled")}</div>
                      <div className="truncate text-[11.5px] text-[var(--notion-muted)]">
                        {ago ? `${kindLabel} · ${ago}` : kindLabel}
                      </div>
                    </button>
                    <span className="project-knowledge-pill is-priority">{t("Always included")}</span>
                    <button
                      type="button"
                      className="notion-row-action hover:text-[#b91c1c]"
                      disabled={!detailVerified || savingNotes}
                      aria-label={t("Remove {title}", { title: note.title || t("Untitled") })}
                      onClick={() => togglePage(note)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                );
              })}

              {inProjectOnlyPages.map((page) => {
                const kindLabel = page.kind === "whiteboard" ? t("Whiteboard") : page.kind === "slides" ? t("Slides") : t("Note");
                const ago = formatShortTime(page.updatedAt, localeTag);
                return (
                  <div key={page.id} className="project-source-row">
                    <span className={`project-source-tag is-page-${page.kind ?? "note"}`}>
                      <NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} />
                    </span>
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-start"
                      onClick={() => {
                        if (onOpenNote) {
                          onClose();
                          onOpenNote(page.id);
                        }
                      }}
                    >
                      <div className="truncate text-[13.5px] font-medium text-[var(--nf-ink)]">{page.title || t("Untitled")}</div>
                      <div className="truncate text-[11.5px] text-[var(--notion-muted)]">
                        {ago ? `${kindLabel} · ${ago}` : kindLabel}
                      </div>
                    </button>
                    <span className="project-knowledge-pill is-in-project">{t("In this project")}</span>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="py-4 text-center text-xs text-[var(--notion-muted)]">
              {t("Upload files, create pages in this project, or link Workspace pages so every chat here can reference them.")}
            </p>
          )}
        </div>
      </div>
    </dialog>
  );
}
