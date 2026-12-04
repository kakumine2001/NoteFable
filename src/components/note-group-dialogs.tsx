"use client";

import { Check, FolderPlus } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { ChatProjectSummary } from "@/types/chat";
import type { NotePageSummary } from "@/types/notes";
import { MAX_NOTE_TITLE } from "@/lib/note-document";
import { pageProjectId } from "@/lib/list-order";
import { useT } from "@/components/i18n-provider";
import { localizeSystemText } from "@/lib/i18n/translate";
import { childrenByParent, descendantIdsOf } from "@/lib/note-tree";
import { NoteIcon } from "@/components/note-icon";
import { PageKindIcon } from "@/components/page-kind-icon";
import { ProjectBadge } from "@/components/project-badge";
import { useBackToClose } from "@/lib/use-back-to-close";
import "@/components/project-hub.css";

export type ProjectOption = Pick<ChatProjectSummary, "id" | "name" | "icon" | "color" | "pinned">;

// 開いた瞬間にモーダルとして表示する <dialog>。Esc と端末の「戻る」で閉じる。
// 「戻る」のシートとして登録するので、ドロワーの上で開いたときも閉じるのはこの小窓だけ（ドロワーは開いたまま）。
// busy（送っている途中）の間は閉じない。
export function Modal({ label, busy = false, onClose, children }: { label: string; busy?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const close = () => {
    if (busy) return false;
    onClose();
  };
  useBackToClose(true, close);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} onCancel={(event) => { event.preventDefault(); close(); }} aria-label={label} className="notes-dialog">{children}</dialog>;
}

export function RenamePageDialog({ page, error, onSubmit, onClose }: {
  page: NotePageSummary; error: string;
  onSubmit: (title: string) => Promise<boolean>; onClose: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(page.title);
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.select();
  }, []);
  async function submit() {
    setBusy(true);
    setTried(true);
    const ok = await onSubmit(name);
    setBusy(false);
    if (ok) onClose();
  }
  const heading = t("Rename page");
  return <Modal label={heading} busy={busy} onClose={onClose}>
    <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <h2 className="text-base font-semibold">{heading}</h2>
      <input ref={inputRef} autoFocus value={name} maxLength={MAX_NOTE_TITLE} onChange={(event) => setName(event.target.value)}
        placeholder={t("Page title")} className="notes-dialog-input" aria-label={t("Page title")} />
      {tried && error && <p role="alert" className="mt-2 text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" disabled={busy} className="notion-button" onClick={onClose}>{t("Cancel")}</button>
        <button type="submit" disabled={busy || !name.trim()} className="notion-button notion-button-primary">{t("Save")}</button>
      </div>
    </form>
  </Modal>;
}

export function ConfirmDialog({ title, body, confirmLabel, error, onConfirm, onClose }: {
  title: string; body: string; confirmLabel: string; error: string; onConfirm: () => Promise<boolean>; onClose: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  return <Modal label={title} busy={busy} onClose={onClose}>
    <h2 className="text-base font-semibold">{title}</h2>
    <p className="mt-2 text-sm text-[var(--notion-muted)]">{body}</p>
    {tried && error && <p role="alert" className="mt-2 text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}
    <div className="mt-5 flex justify-end gap-2">
      <button autoFocus type="button" disabled={busy} className="notion-button" onClick={onClose}>{t("Cancel")}</button>
      <button type="button" disabled={busy} className="notion-button notes-delete" onClick={async () => {
        setBusy(true);
        setTried(true);
        const ok = await onConfirm();
        setBusy(false);
        if (ok) onClose();
      }}>{confirmLabel}</button>
    </div>
  </Modal>;
}

// 取り込む Markdown ファイルの入れ先を選ぶ。プロジェクトを 1 つでも作っている人にだけ出す。選んだ時点で取り込みが始まる。
export function ImportTargetDialog({ projects, onChoose, onClose }: {
  projects: readonly ProjectOption[]; onChoose: (projectId: string | null) => void; onClose: () => void;
}) {
  const t = useT();
  return <Modal label={t("Import to")} onClose={onClose}>
    <h2 className="text-base font-semibold">{t("Import to")}</h2>
    <div className="notes-import-targets mt-3 grid gap-0.5">
      <button key="none" type="button" autoFocus className="notes-dialog-option" onClick={() => onChoose(null)}>
        <span className="truncate">{t("No project")}</span>
      </button>
      {projects.map((project) => <button key={project.id} type="button" className="notes-dialog-option" onClick={() => onChoose(project.id)}>
        <span className="flex min-w-0 items-center gap-2">
          <ProjectBadge icon={project.icon} color={project.color} size="xs" />
          <span className="truncate">{project.name}</span>
        </span>
      </button>)}
    </div>
    <div className="mt-4 flex justify-end"><button type="button" className="notion-button" onClick={onClose}>{t("Cancel")}</button></div>
  </Modal>;
}

// ページの移動先を選ぶ。「プロジェクトなし」か既存のプロジェクト（その最上位へ）、その場で作った新しいプロジェクト、
// または別のページの中（Notion の「Move to」）。自分自身と自分のサブページの中へは移せないので候補に出さない。
export function MoveNoteDialog({ page, projects, error, onMove, onCreateProject, onClose, pages = [], onMoveToPage }: {
  page: NotePageSummary; projects: readonly ProjectOption[]; error: string;
  onMove: (pageId: string, projectId: string | null) => Promise<unknown>;
  onCreateProject: (name: string) => Promise<ProjectOption | null>; onClose: () => void;
  pages?: NotePageSummary[];
  onMoveToPage?: (pageId: string, parentId: string) => Promise<unknown>;
}) {
  const t = useT();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const [localError, setLocalError] = useState("");
  const [filter, setFilter] = useState("");
  const currentProjectId = pageProjectId(page);
  async function moveInto(parentId: string) {
    if (!onMoveToPage) return;
    setBusy(true);
    setTried(true);
    setLocalError("");
    const ok = await onMoveToPage(page.id, parentId);
    setBusy(false);
    if (ok) onClose();
  }
  // 木の順（親の直後に子）で、深さ付きの候補を作る。絞り込み中は一致したページだけを平らに出す。
  const children = childrenByParent(pages);
  // 自分と自分の子孫の中へは移せない。子孫は 1 回だけ数える（自分の下は辿らないので、子孫は自然に候補から外れる）。
  const blocked = new Set([page.id, ...descendantIdsOf(pages, page.id)]);
  const targets: { page: NotePageSummary; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const entry of children.get(parent) ?? []) {
      if (blocked.has(entry.id)) continue;
      targets.push({ page: entry, depth });
      walk(entry.id, depth + 1);
    }
  };
  walk(null, 0);
  const query = filter.trim().toLocaleLowerCase();
  const shown = query ? targets.filter((target) => target.page.title.toLocaleLowerCase().includes(query)).map((target) => ({ ...target, depth: 0 })) : targets;
  async function move(projectId: string | null) {
    setBusy(true);
    setTried(true);
    setLocalError("");
    const ok = await onMove(page.id, projectId);
    setBusy(false);
    if (ok) onClose();
  }
  async function createAndMove() {
    setBusy(true);
    setTried(true);
    setLocalError("");
    try {
      const project = await onCreateProject(name);
      setBusy(false);
      if (project) await move(project.id);
    } catch (caught) {
      setBusy(false);
      setLocalError(caught instanceof Error ? caught.message : "");
    }
  }
  const shownError = localError || error;
  return <Modal label={t("Move page")} busy={busy} onClose={onClose}>
    <h2 className="text-base font-semibold">{t("Move “{title}” to", { title: page.title })}</h2>
    <div className="mt-3 grid gap-0.5" role="radiogroup" aria-label={t("Project")}>
      <button key="none" type="button" role="radio" aria-checked={!page.parentId && currentProjectId === null}
        disabled={busy} className="notes-dialog-option" onClick={() => void move(null)}>
        <span className="truncate">{t("No project")}</span>{!page.parentId && currentProjectId === null && <Check size={16} />}
      </button>
      {projects.map((project) => <button key={project.id} type="button" role="radio" aria-checked={!page.parentId && currentProjectId === project.id}
        disabled={busy} className="notes-dialog-option" onClick={() => void move(project.id)}>
        <span className="flex min-w-0 items-center gap-2">
          <ProjectBadge icon={project.icon} color={project.color} size="xs" />
          <span className="truncate">{project.name}</span>
        </span>
        {!page.parentId && currentProjectId === project.id && <Check size={16} />}
      </button>)}
    </div>
    {creating ? <form className="mt-3" onSubmit={(event) => { event.preventDefault(); void createAndMove(); }}>
      <input autoFocus value={name} maxLength={60} onChange={(event) => setName(event.target.value)} placeholder={t("New project name")}
        className="notes-dialog-input" aria-label={t("New project name")} />
      <button type="submit" disabled={busy || !name.trim()} className="notion-button notion-button-primary mt-2">{t("Create and move")}</button>
    </form> : <button type="button" className="notes-dialog-option mt-1" disabled={busy} onClick={() => setCreating(true)}>
      <span className="flex items-center gap-2"><FolderPlus size={16} />{t("New project…")}</span>
    </button>}
    {onMoveToPage && targets.length > 0 && <>
      <h3 className="notes-dialog-subtitle">{t("Pages")}</h3>
      <input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder={t("Search pages")} aria-label={t("Search pages")} className="notes-dialog-input notes-move-filter" />
      <div className="notes-move-pages" role="radiogroup" aria-label={t("Pages")}>
        {shown.map(({ page: target, depth }) => <button key={target.id} type="button" role="radio" aria-checked={page.parentId === target.id}
          disabled={busy} className="notes-dialog-option" style={{ paddingLeft: `${0.75 + depth * 1}rem` }} onClick={() => void moveInto(target.id)}>
          <span className="flex min-w-0 items-center gap-2">
            <span className="notes-move-icon" aria-hidden="true"><NoteIcon icon={target.icon} fallback={<PageKindIcon kind={target.kind} size={15} />} /></span><span className="truncate">{target.title}</span>
          </span>{page.parentId === target.id && <Check size={16} />}
        </button>)}
        {!shown.length && <p className="px-3 py-2 text-sm text-[var(--notion-muted)]">{t("No matching pages.")}</p>}
      </div>
    </>}
    {tried && shownError && <p role="alert" className="mt-2 text-sm text-[#b91c1c]">{localizeSystemText(shownError, t)}</p>}
    <div className="mt-4 flex justify-end"><button type="button" disabled={busy} className="notion-button" onClick={onClose}>{t("Close")}</button></div>
  </Modal>;
}
