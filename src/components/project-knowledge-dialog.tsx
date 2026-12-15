"use client";

import { LoaderCircle, Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useI18n } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { getFileBadgeInfo } from "@/lib/file-badge";
import { getCachedWorkspacePages, getDialogCacheEpoch, setCachedWorkspacePages } from "@/lib/dialog-cache";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { pageProjectId } from "@/lib/list-order";
import { useBackToClose } from "@/lib/use-back-to-close";
import { fetchWorkspacePageList, WorkspacePageListError, workspacePageListErrorMessage } from "@/lib/workspace-page-list";
import { MAX_PROJECT_NOTES, type ChatProjectDetail, type ChatProjectFileSummary, type ChatProjectSummary } from "@/types/chat";
import "@/components/project-hub.css";

type NoteRef = ChatProjectDetail["notes"][number];
const MAX_LISTED = 100;

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data: unknown = await response.json().catch(() => null);
  return data && typeof data === "object" ? data as Record<string, unknown> : {};
}

export function projectFileTag(file: ChatProjectFileSummary) {
  return getFileBadgeInfo({ filename: file.filename, mimeType: file.mimeType, isImage: file.isImage });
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
}: {
  project: ChatProjectSummary;
  detail: ChatProjectDetail;
  detailVerified?: boolean;
  onClose: () => void;
  onDetailUpdated: (updater: (prev: ChatProjectDetail) => ChatProjectDetail, epoch: number) => void;
  onProjectSaved: (summary: ChatProjectSummary) => void;
}) {
  const { t, tag: localeTag } = useI18n();
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const syncKey = `${detail.id}:${detailVerified ? "1" : "0"}:${detail.notes.map((n) => n.id).join(",")}`;
  const [syncedKey, setSyncedKey] = useState(syncKey);
  const [selectedNotes, setSelectedNotes] = useState<NoteRef[]>(detail.notes);
  if (syncedKey !== syncKey) {
    setSyncedKey(syncKey);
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
  const [filter, setFilter] = useState("");
  const [savingNotes, setSavingNotes] = useState(false);
  const [error, setError] = useState("");
  const pagesLoading = allPages === null && !pagesFailed;

  useBackToClose(true, () => {
    if (savingNotes) return false;
    onClose();
  });
  useEffect(() => { ref.current?.showModal(); }, []);

  useEffect(() => {
    if (pagesVerified || pagesFailed) return;
    const controller = new AbortController();
    const epoch = getDialogCacheEpoch();
    void fetchWorkspacePageList({ signal: controller.signal })
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.status !== "ok") throw new WorkspacePageListError("Could not load workspace pages.");
        const rawPages = result.pages;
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
          setError(workspacePageListErrorMessage(reason, msg("Could not load your pages.")));
        }
      });
    return () => controller.abort();
  }, [pagesVerified, pagesFailed, project.id]);

  const selectedIds = useMemo(() => new Set(selectedNotes.map((n) => n.id)), [selectedNotes]);
  const inProjectIds = useMemo(() => new Set((detail.pages ?? []).map((p) => p.id)), [detail.pages]);
  const notesFull = selectedNotes.length >= MAX_PROJECT_NOTES;

  const listedPages = useMemo(() => {
    const query = filter.trim().toLowerCase();
    const list = allPages ?? [];
    return query ? list.filter((page) => displayPageTitle(page.title, t, page.kind).toLowerCase().includes(query)) : list;
  }, [allPages, filter, t]);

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

  function togglePage(page: NoteRef) {
    if (!detailVerified || !pagesVerified || savingNotes) return;
    const exists = selectedIds.has(page.id);
    if (!exists && notesFull) return;
    const normalized: NoteRef = { ...page, inProject: page.inProject || inProjectIds.has(page.id) };
    const nextNotes = exists ? selectedNotes.filter((item) => item.id !== page.id) : [...selectedNotes, normalized];
    void persistNotes(nextNotes);
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className="notes-dialog project-knowledge-dialog"
      onCancel={(event) => { event.preventDefault(); if (!savingNotes) onClose(); }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !savingNotes) {
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose();
        }
      }}
    >
      <div className="project-knowledge-shell">
        <div className="project-knowledge-header">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 id={titleId} className="truncate text-base font-semibold text-[var(--nf-ink)]">{t("Add from Workspace")}</h2>
              <span className={`project-knowledge-count tabular-nums${notesFull ? " is-full" : ""}`}>
                {selectedNotes.length}/{MAX_PROJECT_NOTES}
              </span>
            </div>
            <p className="truncate text-xs text-[var(--notion-muted)]">
              {project.name} · {t("Always included")}
            </p>
          </div>
          <button type="button" className="notion-icon-button" aria-label={t("Close")} onClick={onClose} disabled={savingNotes}>
            <X size={18} />
          </button>
        </div>

        <div className="project-knowledge-body">
          <p className="project-picker-hint !mb-0">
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

          {error && <p role="alert" className="text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}

          {pagesLoading && (
            <p className="py-3 text-xs text-[var(--notion-muted)]">
              <LoaderCircle size={13} className="mr-1.5 inline animate-spin" />{t("Loading…")}
            </p>
          )}

          {!pagesLoading && listedPages.length > 0 && (
            <ul className="project-settings-list project-picker-list" aria-label={t("Your pages")}>
              {listedPages.slice(0, MAX_LISTED).map((page) => {
                const checked = selectedIds.has(page.id);
                const blocked = !checked && notesFull;
                const isInProject = page.inProject || inProjectIds.has(page.id);
                const kindLabel = page.kind === "whiteboard" ? t("Whiteboard") : page.kind === "slides" ? t("Slides") : t("Note");
                const ago = formatShortTime(page.updatedAt, localeTag);
                return (
                  <li key={page.id}>
                    <label className={`project-settings-option${checked ? " is-selected" : ""}${blocked ? " is-disabled" : ""}`}>
                      <input type="checkbox" checked={checked} disabled={!detailVerified || !pagesVerified || savingNotes || blocked} onChange={() => togglePage(page)} />
                      <span className="project-settings-note-icon" aria-hidden="true">
                        <NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className={pageTitleClassName("block truncate text-[13.5px] font-medium text-[var(--nf-ink)]", page.title)}>{displayPageTitle(page.title, t, page.kind)}</span>
                        <span className="block truncate text-[11px] text-[var(--notion-muted)]">
                          {ago ? `${kindLabel} · ${ago}` : kindLabel}
                        </span>
                      </span>
                      {isInProject && (
                        <span className="project-knowledge-pill is-in-project">{t("In this project")}</span>
                      )}
                    </label>
                  </li>
                );
              })}
            </ul>
          )}

          {!pagesLoading && notesFull && (
            <p className="text-xs text-[var(--notion-muted)]">
              {t("You can choose up to {count} pages. Remove one to pick another.", { count: MAX_PROJECT_NOTES })}
            </p>
          )}

          {!pagesLoading && !pagesFailed && !listedPages.length && (
            <p className="py-3 text-center text-xs text-[var(--notion-muted)]">
              {allPages?.length ? t("No matching pages.") : t("You don’t have any pages yet.")}
            </p>
          )}
        </div>
      </div>
    </dialog>
  );
}
