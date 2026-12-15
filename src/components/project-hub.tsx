"use client";

import {
  ChevronRight,
  Download,
  Image as ImageIcon,
  Link,
  LoaderCircle,
  MessageSquareText,
  MoreHorizontal,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Plus,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AnswerMenu } from "@/components/answer-actions";
import { AppIcon } from "@/components/app-icon";
import { useI18n, useT } from "@/components/i18n-provider";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { ProjectBadge } from "@/components/project-badge";
import { ProjectEditorDialog, type ProjectEditorPayload } from "@/components/project-editor-dialog";
import { projectFileTag, ProjectKnowledgeDialog } from "@/components/project-knowledge-dialog";
import { displayPageTitle, pageTitleClassName } from "@/lib/page-title";
import { MAX_PROJECT_FILES, MAX_PROJECT_FILE_BYTES, PROJECT_FILE_ACCEPT } from "@/lib/chat-project-meta";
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
import { isDataSaverConnection, isTouchPrimaryDevice, scheduleStaggeredIdleTasks } from "@/lib/idle-preload";
import { AI_CREATION_INTENT_HANDLERS, preloadAiCreationDialogs } from "@/lib/lazy-dialogs";
import { creatablePageKinds, PAGE_KIND_LABELS, PAGE_KIND_NEW_LABELS, type PageKind } from "@/lib/page-kinds";
import { preloadPageEditor } from "@/lib/preload-editor";
import { PAGES_TRASHED_EVENT } from "@/lib/proposal-sync";
import { cancelProjectsOverviewFocus, requestProjectsOverviewFocus } from "@/lib/projects-overview-focus";
import { projectDetailKnowledge, projectKnowledgeCount } from "@/lib/session-organization-sync";
import { useBackToClose } from "@/lib/use-back-to-close";
import type { NewPageRequest } from "@/lib/workspace-sections";
import { MAX_PROJECT_INSTRUCTIONS, type ChatProjectDetail, type ChatProjectFileSummary, type ChatProjectSummary, type Session } from "@/types/chat";
import "@/components/project-hub.css";

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data: unknown = await response.json().catch(() => null);
  return data && typeof data === "object" ? data as Record<string, unknown> : {};
}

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
  const addMenuId = useId();
  const [loadedDetail, setLoadedDetail] = useState<ChatProjectDetail | null>(() => getCachedProjectDetail(project.id));
  const [verifiedProjectId, setVerifiedProjectId] = useState<string | null>(null);
  const [loadFailure, setLoadFailure] = useState<{ projectId: string; message: string } | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [tab, setTab] = useState<"chats" | "knowledge">("chats");
  // describe は「説明を追加…」から開いた編集画面（説明の欄から書き始める）。
  const [sheet, setSheet] = useState<null | "instructions" | "knowledge" | "edit" | "describe" | "delete">(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [addMenu, setAddMenu] = useState<{ projectId: string; anchor: DOMRect; trigger: HTMLButtonElement; focusLast: boolean } | null>(null);
  const [pinBusy, setPinBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [uploadingProjectId, setUploadingProjectId] = useState<string | null>(null);
  const [deletingFile, setDeletingFile] = useState<{ projectId: string; fileId: string } | null>(null);
  const [savingNotesProjectId, setSavingNotesProjectId] = useState<string | null>(null);
  const [knowledgeError, setKnowledgeError] = useState<{ projectId: string; message: string } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // 「…」ボタン。メニューの行で編集・削除の画面を開くときは、行が消える前にここへフォーカスを戻す（開いた画面はここを戻り先として覚える）。
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const projectIdRef = useRef(project.id);
  const loadedDetailRef = useRef<ChatProjectDetail | null>(loadedDetail);
  const verifiedProjectIdRef = useRef<string | null>(verifiedProjectId);
  const detailMutationSeqRef = useRef(0);
  useEffect(() => {
    projectIdRef.current = project.id;
    loadedDetailRef.current = loadedDetail;
    verifiedProjectIdRef.current = verifiedProjectId;
  }, [project.id, loadedDetail, verifiedProjectId]);
  const kinds = creatablePageKinds();
  const kindsKey = kinds.join(",");
  const activeAddMenu = addMenu?.projectId === project.id ? addMenu : null;
  const uploading = uploadingProjectId === project.id;
  const deletingFileId = deletingFile?.projectId === project.id ? deletingFile.fileId : null;
  const savingNotes = savingNotesProjectId === project.id;
  const closeAddMenu = useCallback(() => setAddMenu(null), []);
  useEffect(() => {
    if (!activeAddMenu || !onCreatePage || !isTouchPrimaryDevice()) return;
    const targets = kindsKey ? kindsKey.split(",") as PageKind[] : [];
    return scheduleStaggeredIdleTasks(
      targets.map((kind) => () => preloadPageEditor(kind)),
      { delayMs: 150, staggerMs: 1000, timeoutMs: 3000, fallbackDelayMs: 600 },
    );
  }, [activeAddMenu, onCreatePage, kindsKey]);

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

  // 「説明を追加…」のボタンは、説明を保存すると説明の文に替わって消える。開いた画面を閉じたとき（ダイアログが開いた要素へ戻せずに）
  // フォーカスが body に落ちていたら、同じ見出しの「…」（編集の入口）へ移す。キャンセルで閉じたときはダイアログがボタンへ戻している。
  const previousSheetRef = useRef(sheet);
  useEffect(() => {
    const previous = previousSheetRef.current;
    previousSheetRef.current = sheet;
    if (previous !== "describe" || sheet !== null) return;
    const active = document.activeElement;
    if (!active || active === document.body) menuButtonRef.current?.focus({ preventScroll: true });
  }, [sheet]);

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
  const filesFull = files.length >= MAX_PROJECT_FILES;
  const activeKnowledgeError = knowledgeError?.projectId === project.id ? knowledgeError.message : "";
  const pageKindLabels = kinds.length > 1 ? PAGE_KIND_LABELS : PAGE_KIND_NEW_LABELS;
  const showImportPptx = Boolean(onImportPptx && kinds.includes("slides"));
  const canAddKnowledge = Boolean(onCreatePage || detail);

  async function handleFileUpload(fileList: FileList | null) {
    if (!detailVerified) return;
    const file = fileList?.[0];
    if (!file) return;
    if (fileInputRef.current) fileInputRef.current.value = "";
    const targetProjectId = project.id;
    if (file.size > MAX_PROJECT_FILE_BYTES) {
      setKnowledgeError({ projectId: targetProjectId, message: msg("Files must be 4 MB or smaller.") });
      return;
    }
    if (filesFull) {
      setKnowledgeError({ projectId: targetProjectId, message: t("Projects can have at most {max} files.", { max: MAX_PROJECT_FILES }) });
      return;
    }
    const epoch = getDialogCacheEpoch();
    setUploadingProjectId(targetProjectId);
    setKnowledgeError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch(`/api/chat-projects/${targetProjectId}/files`, { method: "POST", body: form });
      const data = await readJson(res);
      if (projectIdRef.current !== targetProjectId) return;
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not upload the file. Please try again."));
      const created = data.file as ChatProjectFileSummary;
      updateDetail((prev) => ({ ...prev, files: [...(prev.files ?? []).filter((item) => item.id !== created.id), created] }), epoch);
      if (data.project && typeof data.project === "object") onProjectSaved(data.project as ChatProjectSummary);
    } catch (reason) {
      if (projectIdRef.current === targetProjectId) {
        setKnowledgeError({
          projectId: targetProjectId,
          message: reason instanceof Error && reason.message ? reason.message : msg("Could not upload the file. Please try again."),
        });
      }
    } finally {
      setUploadingProjectId((cur) => (cur === targetProjectId ? null : cur));
    }
  }

  async function handleRemoveFile(fileId: string) {
    if (!detailVerified || deletingFileId) return;
    const targetProjectId = project.id;
    const epoch = getDialogCacheEpoch();
    setDeletingFile({ projectId: targetProjectId, fileId });
    setKnowledgeError(null);
    try {
      const res = await fetch(`/api/chat-projects/${targetProjectId}/files/${fileId}`, { method: "DELETE" });
      const data = await readJson(res);
      if (projectIdRef.current !== targetProjectId) return;
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not remove the file."));
      updateDetail((prev) => ({ ...prev, files: (prev.files ?? []).filter((item) => item.id !== fileId) }), epoch);
      if (data.project && typeof data.project === "object") onProjectSaved(data.project as ChatProjectSummary);
    } catch (reason) {
      if (projectIdRef.current === targetProjectId) {
        setKnowledgeError({
          projectId: targetProjectId,
          message: reason instanceof Error && reason.message ? reason.message : msg("Could not remove the file."),
        });
      }
    } finally {
      setDeletingFile((cur) => (cur?.projectId === targetProjectId && cur.fileId === fileId ? null : cur));
    }
  }

  async function handleRemoveLinkedNote(noteId: string) {
    if (!detail || !detailVerified || savingNotes) return;
    const targetProjectId = project.id;
    const nextNotes = detail.notes.filter((item) => item.id !== noteId);
    const epoch = getDialogCacheEpoch();
    setSavingNotesProjectId(targetProjectId);
    setKnowledgeError(null);
    try {
      const res = await fetch(`/api/chat-projects/${targetProjectId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ noteIds: nextNotes.map((n) => n.id) }),
      });
      const data = await readJson(res);
      if (projectIdRef.current !== targetProjectId) return;
      if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : msg("Could not save the project settings. Please try again."));
      updateDetail((prev) => ({ ...prev, notes: nextNotes }), epoch);
      if (data.project && typeof data.project === "object") onProjectSaved(data.project as ChatProjectSummary);
    } catch (reason) {
      if (projectIdRef.current === targetProjectId) {
        setKnowledgeError({
          projectId: targetProjectId,
          message: reason instanceof Error && reason.message ? reason.message : msg("Could not save the project settings. Please try again."),
        });
      }
    } finally {
      setSavingNotesProjectId((cur) => (cur === targetProjectId ? null : cur));
    }
  }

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
    // 消せるとこの画面ごと確認のダイアログが消えるので、移った先の一覧の入口へフォーカスを渡す（ProjectsOverview が受け取る）。
    // 消えた時点で一覧へ切り替わることがある（開いているプロジェクトが消えたら一覧へ）ので、待つ前に頼み、消せなければ取り下げる。
    requestProjectsOverviewFocus();
    let ok = false;
    try {
      ok = await onDeleteProject(project.id);
      if (ok) {
        invalidateCachedProjectDetail(project.id);
        setSheet(null);
        onOpenOverview();
      }
    } finally {
      if (!ok) cancelProjectsOverviewFocus();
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
              <button type="button" className="project-hub-add-desc" onClick={() => setSheet("describe")}>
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
              ref={menuButtonRef}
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
                <button type="button" role="menuitem" className="chat-menu-item" onClick={() => { menuButtonRef.current?.focus(); setMenuOpen(false); setSheet("edit"); }}>
                  <Pencil size={15} />{t("Edit project")}
                </button>
                <hr className="chat-menu-divider" />
                <button type="button" role="menuitem" className="chat-menu-item is-danger" onClick={() => { menuButtonRef.current?.focus(); setMenuOpen(false); setSheet("delete"); }}>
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
        {tab === "knowledge" && canAddKnowledge && (
          <div className="project-hub-tab-actions">
            <input
              ref={fileInputRef}
              type="file"
              accept={PROJECT_FILE_ACCEPT}
              className="hidden"
              onChange={(event) => void handleFileUpload(event.target.files)}
            />
            <button
              type="button"
              className="project-hub-tab-add"
              disabled={uploading}
              aria-haspopup="menu"
              aria-expanded={Boolean(activeAddMenu)}
              aria-controls={activeAddMenu ? addMenuId : undefined}
              onClick={(event) => {
                if (onCreatePage && (onGeneratePage || showImportPptx)) void preloadAiCreationDialogs();
                setAddMenu({ projectId: project.id, anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: false });
              }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                if (onCreatePage && (onGeneratePage || showImportPptx)) void preloadAiCreationDialogs();
                setAddMenu({ projectId: project.id, anchor: event.currentTarget.getBoundingClientRect(), trigger: event.currentTarget, focusLast: event.key === "ArrowUp" });
              }}
            >
              {uploading ? <LoaderCircle size={14} className="animate-spin" aria-hidden="true" /> : <Plus size={14} strokeWidth={2.1} aria-hidden="true" />}
              <span>{uploading ? t("Uploading…") : t("Add")}</span>
            </button>
            {activeAddMenu && (
              <AnswerMenu
                id={addMenuId}
                label={t("Add")}
                className="new-page-menu"
                anchor={activeAddMenu.anchor}
                trigger={activeAddMenu.trigger}
                focusLast={activeAddMenu.focusLast}
                onClose={closeAddMenu}
              >
                {onCreatePage && kinds.map((kind) => (
                  <button
                    key={kind}
                    type="button"
                    role="menuitem"
                    className="chat-menu-item"
                    onPointerEnter={(event) => { if (event.pointerType !== "touch" && !isDataSaverConnection()) preloadPageEditor(kind); }}
                    onFocus={() => { if (!isDataSaverConnection() && !isTouchPrimaryDevice()) preloadPageEditor(kind); }}
                    onClick={() => { closeAddMenu(); onCreatePage({ kind, groupId: project.id }); }}
                  >
                    <PageKindIcon kind={kind} size={16} aria-hidden="true" />
                    {t(pageKindLabels[kind])}
                  </button>
                ))}
                {onCreatePage && (onGeneratePage || showImportPptx) && (
                  <>
                    <hr className="chat-menu-divider" />
                    {onGeneratePage && (
                      <button
                        type="button"
                        role="menuitem"
                        className="chat-menu-item"
                        aria-haspopup="dialog"
                        {...AI_CREATION_INTENT_HANDLERS}
                        onClick={() => { closeAddMenu(); onGeneratePage({ groupId: project.id }); }}
                      >
                        <AppIcon size={16} />
                        {t("Generate with AI")}
                      </button>
                    )}
                    {showImportPptx && (
                      <button
                        type="button"
                        role="menuitem"
                        className="chat-menu-item"
                        aria-haspopup="dialog"
                        {...AI_CREATION_INTENT_HANDLERS}
                        onClick={() => { closeAddMenu(); onImportPptx!({ groupId: project.id }); }}
                      >
                        <Upload size={16} aria-hidden="true" />
                        {t("Import PowerPoint")}
                      </button>
                    )}
                  </>
                )}
                {onCreatePage && detail && <hr className="chat-menu-divider" />}
                {detail && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="chat-menu-item"
                      disabled={!detailVerified || uploading || filesFull}
                      onClick={() => { closeAddMenu(); fileInputRef.current?.click(); }}
                    >
                      <Paperclip size={16} aria-hidden="true" />
                      {t("Upload file")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="chat-menu-item"
                      aria-haspopup="dialog"
                      onClick={() => { closeAddMenu(); setSheet("knowledge"); }}
                    >
                      <Link size={16} aria-hidden="true" />
                      {t("Add from Workspace")}
                    </button>
                  </>
                )}
              </AnswerMenu>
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
      ) : !detail ? null : (
        <>
          {activeKnowledgeError && <p role="alert" className="mb-3 text-sm text-[#b91c1c]">{localizeSystemText(activeKnowledgeError, t)}</p>}
          {hasAnyKnowledge ? (
            <div className="project-hub-knowledge-sections">
              {files.length > 0 && (
                <section>
                  <div className="project-hub-section-head">
                    <h3 className="project-hub-section-title">{t("Uploaded files")}</h3>
                    <span className="project-hub-section-note tabular-nums">{files.length}/{MAX_PROJECT_FILES}</span>
                  </div>
                  <ul className="project-hub-list">
                    {files.map((file) => {
                      const fileTagInfo = projectFileTag(file);
                      return (
                        <li key={`file-${file.id}`} className="project-hub-row">
                          <a
                            href={`/api/chat-projects/${project.id}/files/${file.id}`}
                            download={file.isImage ? undefined : file.filename}
                            target={file.isImage ? "_blank" : undefined}
                            rel="noopener noreferrer"
                            className="project-hub-row-main"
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
                          <button
                            type="button"
                            className="project-hub-row-action is-danger"
                            disabled={!detailVerified || deletingFileId !== null}
                            aria-label={t("Remove {title}", { title: file.filename })}
                            title={t("Remove {title}", { title: file.filename })}
                            onClick={() => void handleRemoveFile(file.id)}
                          >
                            {deletingFileId === file.id ? <LoaderCircle size={14} className="animate-spin" /> : <Trash2 size={14} />}
                          </button>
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
                      const pageTitle = displayPageTitle(page.title, t, page.kind);
                      return (
                        <li key={`page-${page.id}`} className="project-hub-row">
                          <button type="button" className="project-hub-row-main" onClick={() => onOpenNote(page.id)}>
                            <span className={`project-source-tag is-page-${page.kind ?? "note"}`}>
                              <NoteIcon icon={page.icon} fallback={<PageKindIcon kind={page.kind} size={14} />} />
                            </span>
                            <span className="min-w-0 flex-1 text-start">
                              <span className={pageTitleClassName("block truncate text-[15px] font-medium text-[var(--nf-ink)]", page.title)}>{pageTitle}</span>
                              <span className="block truncate text-xs text-[var(--notion-muted)]">
                                {relativeTime(page.updatedAt, tag) ? `${kindLabel} · ${relativeTime(page.updatedAt, tag)}` : kindLabel}
                              </span>
                            </span>
                          </button>
                          {alwaysIncluded && (
                            <button
                              type="button"
                              className="project-knowledge-pill is-priority is-removable"
                              disabled={!detailVerified || savingNotes}
                              aria-label={t("Remove {title}", { title: t("Always included") })}
                              title={t("Remove {title}", { title: t("Always included") })}
                              onClick={() => void handleRemoveLinkedNote(page.id)}
                            >
                              <span>{t("Always included")}</span>
                              <X size={11} strokeWidth={2.4} aria-hidden="true" />
                            </button>
                          )}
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
                      const noteTitle = displayPageTitle(note.title, t, note.kind);
                      return (
                        <li key={`linked-${note.id}`} className="project-hub-row">
                          <button type="button" className="project-hub-row-main" onClick={() => onOpenNote(note.id)}>
                            <span className={`project-source-tag is-page-${note.kind ?? "note"}`}>
                              <NoteIcon icon={note.icon} fallback={<PageKindIcon kind={note.kind} size={14} />} />
                            </span>
                            <span className="min-w-0 flex-1 text-start">
                              <span className={pageTitleClassName("block truncate text-[15px] font-medium text-[var(--nf-ink)]", note.title)}>{noteTitle}</span>
                              <span className="block truncate text-xs text-[var(--notion-muted)]">
                                {relativeTime(note.updatedAt, tag) ? `${kindLabel} · ${relativeTime(note.updatedAt, tag)}` : kindLabel}
                              </span>
                            </span>
                          </button>
                          <button
                            type="button"
                            className="project-hub-row-action is-danger"
                            disabled={!detailVerified || savingNotes}
                            aria-label={t("Remove {title}", { title: noteTitle })}
                            title={t("Remove {title}", { title: noteTitle })}
                            onClick={() => void handleRemoveLinkedNote(note.id)}
                          >
                            <X size={14} />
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
            </div>
          )}
        </>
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
        />
      )}

      {(sheet === "edit" || sheet === "describe") && (
        <ProjectEditorDialog
          project={project}
          focusField={sheet === "describe" ? "description" : "name"}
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
