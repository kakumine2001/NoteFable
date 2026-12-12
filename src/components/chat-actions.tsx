"use client";

import { Check, FolderInput, Pencil, Pin, PinOff, Settings2, Smile, Trash2 } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChatProjectSettings } from "@/components/chat-project-settings";
import { invalidateCachedProjectDetail, patchCachedProjectDetail } from "@/lib/dialog-cache";
import { ProjectBadge } from "@/components/project-badge";
import { ProjectEditorDialog, type ProjectEditorPayload } from "@/components/project-editor-dialog";
import { useBackToClose } from "@/lib/use-back-to-close";
import { keepsKeyboardDown } from "@/lib/use-dialog-focus-return";
import type { ChatProjectSummary, Session } from "@/types/chat";
import { useT } from "@/components/i18n-provider";
import { localizeSystemText, msg } from "@/lib/i18n/translate";

// サーバーの一覧・保存応答が返す型。{ id, name } だけの呼び出しも受け付ける。
export type ChatProject = Partial<ChatProjectSummary> & { id: string; name: string };
export type ChatAction =
  // icon はメニューの Change icon：選択画面は呼び出し側（サイドバー）が行のアイコンの横に出す。
  | { kind: "menu" | "rename" | "delete" | "move" | "icon"; session: Session; anchor?: DOMRect }
  | { kind: "createProject" }
  | { kind: "projectMenu" | "projectSettings" | "editProject" | "renameProject" | "deleteProject"; project: ChatProject; anchor?: DOMRect };

function Dialog({ title, onClose, anchor, children }: { title: string; onClose: () => void; anchor?: DOMRect; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useBackToClose(true, onClose);
  useEffect(() => { ref.current?.showModal(); ref.current?.querySelector<HTMLButtonElement>('button[role="menuitem"]')?.focus(); }, []);
  const rtl = typeof document !== "undefined" && document.documentElement.dir === "rtl";
  const position = anchor ? {
    top: Math.max(8, Math.min(anchor.bottom + 4, window.innerHeight - 250)),
    left: Math.max(8, Math.min(rtl ? anchor.left : anchor.right - 228, window.innerWidth - 236)),
  } : undefined;
  return <dialog ref={ref} aria-label={title} className={anchor ? "chat-actions-menu chat-row-menu" : "notes-dialog"} style={position}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => { if (event.target === event.currentTarget) { const r = event.currentTarget.getBoundingClientRect(); if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) onClose(); } }}>
    {children}
  </dialog>;
}

export function ChatActions({ action, projects, onClose, onAction, onUpdate, onDelete, onProject, onProjectPatch, onProjectSaved, onProjectCreated }: {
  action: ChatAction; projects: ChatProject[]; onClose: () => void; onAction: (action: ChatAction) => void;
  // 設定画面で共通指示・参照ノートを保存したあと、サーバーが返した最新のプロジェクトを渡す。
  onProjectSaved?: (project: ChatProject) => void;
  onProjectCreated?: (project: ChatProject) => void;
  onUpdate: (id: string, changes: Partial<Pick<Session, "title" | "pinned" | "projectId">>) => Promise<boolean>;
  onDelete: (id: string) => Promise<boolean>;
  onProject: (method: "POST" | "PATCH" | "DELETE", name?: string, id?: string, extra?: Partial<ProjectEditorPayload>) => Promise<ChatProject | boolean | null>;
  onProjectPatch?: (id: string, patch: Partial<ProjectEditorPayload>) => Promise<ChatProject | null>;
}) {
  const t = useT();
  const [value, setValue] = useState("session" in action ? action.session.title : "project" in action ? action.project.name : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [creating, setCreating] = useState(false);
  const locked = useRef(false);
  const mounted = useRef(true);
  // メニューを開いた時点のフォーカス先（ふつうは行の「…」ボタン。iPhone ではボタンを押してもフォーカスが移らず、入力欄のままのことがある）。
  // 読み込み中の小窓から交代するとき、その小窓が閉じてフォーカスが戻った後に記録する。
  const opener = useRef<Element | null>(null);
  useLayoutEffect(() => { opener.current = document.activeElement; }, []);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function run(work: () => Promise<unknown>) {
    if (locked.current) return;
    locked.current = true; setBusy(true); setError("");
    try { if (await work()) { if (mounted.current) onClose(); } else setError(msg("Could not save the change. Please try again.")); }
    catch (error) { setError(error instanceof Error ? error.message : msg("Could not save the change. Please try again.")); }
    finally { locked.current = false; setBusy(false); }
  }
  const cancel = <button type="button" disabled={busy} className="notion-button" onClick={onClose}>{t("Cancel")}</button>;
  const feedback = error && <p role="alert" className="mt-2 text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>;
  // メニューの行から次の画面（ダイアログ・名前の変更）を開く。メニューはこのあと消えるので、先にメニューの <dialog> を閉じて
  // ブラウザーに「…」ボタンへフォーカスを戻させてから開く（WAI-ARIA のメニューボタンの順）。次のダイアログはそこを戻り先として覚える。
  // ただし指で使う端末で開く前のフォーカスが入力欄だったときは閉じない（そこへ戻ると画面キーボードが出る。これまでどおり body に落とす）。
  const menuItem = (label: string, icon: ReactNode, next: ChatAction, danger = false) => <button type="button" role="menuitem" disabled={busy}
    className={`chat-menu-item${danger ? " is-danger" : ""}`} onClick={event => {
      if (!keepsKeyboardDown(opener.current)) event.currentTarget.closest("dialog")?.close();
      onAction(next);
    }}>{icon}{label}</button>;
  function keyboard(event: React.KeyboardEvent) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)'));
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  }
  if (action.kind === "menu" && "session" in action) {
    const session = action.session;
    return <Dialog title={t("Actions for {title}", { title: session.title })} onClose={onClose} anchor={action.anchor}>
      <div role="menu" onKeyDown={keyboard}>
        <button type="button" role="menuitem" disabled={busy} className="chat-menu-item" onClick={() => void run(() => onUpdate(session.id, { pinned: !session.pinned }))}>
          {session.pinned ? <PinOff size={16} /> : <Pin size={16} />}{session.pinned ? t("Unpin") : t("Pin")}
        </button>
        {menuItem(t("Rename"), <Pencil size={16} />, { kind: "rename", session })}
        {menuItem(t("Change chat icon"), <Smile size={16} />, { kind: "icon", session, anchor: action.anchor })}
        {menuItem(t("Move to project"), <FolderInput size={16} />, { kind: "move", session })}
        <hr className="chat-menu-divider" />
        {menuItem(t("Delete"), <Trash2 size={16} />, { kind: "delete", session }, true)}
      </div>{error && <p role="alert" className="chat-menu-error">{localizeSystemText(error, t)}</p>}
    </Dialog>;
  }
  if (action.kind === "projectMenu" && "project" in action) {
    const proj = action.project;
    const pinned = Boolean(proj.pinned);
    return <Dialog title={t("Actions for {name}", { name: proj.name })} onClose={onClose} anchor={action.anchor}>
      <div role="menu" onKeyDown={keyboard}>
        <button type="button" role="menuitem" disabled={busy} className="chat-menu-item" onClick={() => void run(() =>
          onProjectPatch ? onProjectPatch(proj.id, { pinned: !pinned }) : onProject("PATCH", undefined, proj.id, { pinned: !pinned })
        )}>
          {pinned ? <PinOff size={16} /> : <Pin size={16} />}{pinned ? t("Unpin") : t("Pin")}
        </button>
        {menuItem(t("Edit project"), <Pencil size={16} />, { kind: "editProject", project: proj })}
        {menuItem(t("Project settings"), <Settings2 size={16} />, { kind: "projectSettings", project: proj })}
        <hr className="chat-menu-divider" />
        {menuItem(t("Delete project"), <Trash2 size={16} />, { kind: "deleteProject", project: proj }, true)}
      </div>
      {error && <p role="alert" className="chat-menu-error">{localizeSystemText(error, t)}</p>}
    </Dialog>;
  }
  if (action.kind === "createProject") {
    return (
      <ProjectEditorDialog
        onClose={onClose}
        onSave={async (payload) => {
          const created = await onProject("POST", payload.name, undefined, payload);
          if (created && typeof created === "object") onProjectCreated?.(created);
          return created;
        }}
      />
    );
  }
  if (action.kind === "editProject" && "project" in action) {
    return (
      <ProjectEditorDialog
        project={action.project as ChatProjectSummary}
        onClose={onClose}
        onSave={async (payload) => {
          const ok = await (onProjectPatch
            ? onProjectPatch(action.project.id, payload)
            : onProject("PATCH", payload.name, action.project.id, payload));
          if (ok) {
            patchCachedProjectDetail(action.project.id, (current) => ({
              ...current,
              name: payload.name.trim(),
              description: payload.description?.trim() || null,
              icon: payload.icon ?? null,
              color: payload.color ?? null,
            }));
          }
          return ok;
        }}
      />
    );
  }
  if (action.kind === "projectSettings" && "project" in action) return <ChatProjectSettings project={action.project} onClose={onClose} onSaved={project => onProjectSaved?.(project)} />;
  if (action.kind === "move" && "session" in action) return <Dialog title={t("Move to project")} onClose={onClose}>
    <h2 className="text-base font-semibold">{t("Move “{title}” to", { title: action.session.title })}</h2>
    <div className="chat-project-options">
      <button type="button" key="none" disabled={busy} className="notes-dialog-option"
        onClick={() => void run(() => onUpdate(action.session.id, { projectId: null }))}>
        <span className="truncate">{t("No project")}</span>{(action.session.projectId ?? null) === null && <Check size={16} />}
      </button>
      {projects.map((project) => <button type="button" key={project.id} disabled={busy} className="notes-dialog-option"
        onClick={() => void run(() => onUpdate(action.session.id, { projectId: project.id }))}>
        <span className="flex min-w-0 items-center gap-2">
          <ProjectBadge icon={project.icon} color={project.color} size="xs" />
          <span className="truncate">{project.name}</span>
        </span>
        {(action.session.projectId ?? null) === project.id && <Check size={16} />}
      </button>)}
    </div>
    {creating ? <form onSubmit={event => { event.preventDefault(); void run(async () => {
      const project = await onProject("POST", value);
      if (!project || typeof project !== "object") return false;
      setCreating(false);
      return onUpdate(action.session.id, { projectId: project.id });
    }); }}>
      <input autoFocus value={value} maxLength={60} aria-label={t("New project name")} placeholder={t("Project name")} className="notes-dialog-input" onChange={e => setValue(e.target.value)} />
      <button disabled={busy || !value.trim()} className="notion-button notion-button-primary mt-2">{t("Create and move")}</button>
    </form> : <button disabled={busy} className="notes-dialog-option" onClick={() => { setValue(""); setCreating(true); }}>{t("＋ New project")}</button>}
    {feedback}<div className="mt-4 flex justify-end">{cancel}</div>
  </Dialog>;
  if (action.kind === "delete" || action.kind === "deleteProject") {
    const project = "project" in action ? action.project : null;
    const session = "session" in action ? action.session : null;
    return <Dialog title={project ? t("Delete project") : t("Delete chat")} onClose={onClose}>
      <h2 className="text-base font-semibold">{t("Delete “{name}”?", { name: project?.name ?? session?.title ?? "" })}</h2>
      <p className="mt-2 text-sm text-[var(--notion-muted)]">{project ? t("“{name}” will be deleted. Its chats and pages are kept and move out of the project. Its instructions and uploaded files are deleted.", { name: project.name }) : t("This will permanently delete this conversation.")}</p>
      {feedback}<div className="mt-5 flex justify-end gap-2">{cancel}<button disabled={busy} className="notion-button notes-delete" onClick={() => void run(async () => {
        if (!project) return onDelete(session!.id);
        const ok = await onProject("DELETE", undefined, project.id);
        if (ok) invalidateCachedProjectDetail(project.id);
        return ok;
      })}>{t("Delete")}</button></div>
    </Dialog>;
  }
  const title = action.kind === "rename" ? t("Rename chat") : t("Rename project");
  return <Dialog title={title} onClose={onClose}>
    <form onSubmit={event => { event.preventDefault(); void run(async () => {
      if (action.kind === "rename" && "session" in action) return onUpdate(action.session.id, { title: value.trim() });
      const projectId = "project" in action ? action.project.id : undefined;
      const ok = await onProject("PATCH", value, projectId);
      if (ok && projectId) patchCachedProjectDetail(projectId, (current) => ({ ...current, name: value.trim() }));
      return ok;
    }); }}>
      <h2 className="text-base font-semibold">{title}</h2>
      <input autoFocus value={value} maxLength={action.kind === "rename" ? 120 : 60} aria-label={action.kind === "rename" ? t("Chat name") : t("Project name")} className="notes-dialog-input" onChange={e => setValue(e.target.value)} />
      {feedback}<div className="mt-5 flex justify-end gap-2">{cancel}<button disabled={busy || !value.trim()} className="notion-button notion-button-primary">{t("Save")}</button></div>
    </form>
  </Dialog>;
}
