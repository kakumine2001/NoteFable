"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ProjectBadge, PROJECT_ICON_COMPONENTS } from "@/components/project-badge";
import { useT } from "@/components/i18n-provider";
import {
  MAX_PROJECT_DESCRIPTION,
  PROJECT_COLOR_KEYS,
  PROJECT_COLOR_PALETTE,
  PROJECT_ICON_KEYS,
  resolveProjectColor,
  resolveProjectIcon,
  type ProjectColorKey,
  type ProjectIconKey,
} from "@/lib/chat-project-meta";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { MAX_GROUP_NAME } from "@/lib/note-groups";
import { useBackToClose } from "@/lib/use-back-to-close";
import type { ChatProjectSummary } from "@/types/chat";
import "@/components/project-hub.css";

export type ProjectEditorPayload = {
  name: string;
  description: string | null;
  icon: ProjectIconKey;
  color: ProjectColorKey;
  pinned?: boolean;
};

export function ProjectEditorDialog({
  project,
  focusField = "name",
  onClose,
  onSave,
}: {
  project?: ChatProjectSummary | null;
  // 開いたときに書き始める欄。プロジェクト画面の「説明を追加…」からは説明の欄。
  focusField?: "name" | "description";
  onClose: () => void;
  onSave: (payload: ProjectEditorPayload) => Promise<unknown>;
}) {
  const t = useT();
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const descriptionRef = useRef<HTMLInputElement>(null);
  const locked = useRef(false);
  const mounted = useRef(true);
  const [name, setName] = useState(project?.name ?? "");
  const [description, setDescription] = useState(project?.description ?? "");
  const [icon, setIcon] = useState<ProjectIconKey>(resolveProjectIcon(project?.icon));
  const [color, setColor] = useState<ProjectColorKey>(resolveProjectColor(project?.color));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const dismiss = () => {
    if (locked.current) return false;
    onClose();
  };
  useBackToClose(true, dismiss);
  // showModal() は最初の欄（名前）にフォーカスする。説明から書き始めるときは、開いた直後に説明の欄へ移す。
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
    if (focusField === "description") descriptionRef.current?.focus();
  }, [focusField]);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (locked.current || !name.trim()) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      const ok = await onSave({
        name: name.trim(),
        description: description.trim() || null,
        icon,
        color,
      });
      if (ok && mounted.current) onClose();
      else if (!ok && mounted.current) setError(msg("Could not save the project. Please try again."));
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error && reason.message ? reason.message : msg("Could not save the project. Please try again."));
      }
    } finally {
      locked.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      className="notes-dialog project-editor-dialog"
      onCancel={(event) => { event.preventDefault(); dismiss(); }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          const r = event.currentTarget.getBoundingClientRect();
          if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) dismiss();
        }
      }}
    >
      <form onSubmit={(event) => void submit(event)} className="project-editor-form">
        <div className="project-editor-header">
          <ProjectBadge icon={icon} color={color} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-base font-semibold text-[var(--nf-ink)]">
              {project ? t("Edit project") : t("New project")}
            </h2>
            <p className="mt-0.5 text-xs text-[var(--notion-muted)]">
              {t("Give this project a name, icon, and optional description.")}
            </p>
          </div>
        </div>

        <label className="project-editor-field">
          <span className="project-editor-label">{t("Project name")}</span>
          <input
            autoFocus={focusField === "name"}
            value={name}
            maxLength={MAX_GROUP_NAME}
            disabled={busy}
            placeholder={t("Project name")}
            className="notes-dialog-input !mt-0"
            onChange={(event) => setName(event.target.value)}
          />
        </label>

        <label className="project-editor-field">
          <span className="project-editor-label">
            <span>{t("Description")}</span>
            <span className="text-[11px] font-normal text-[var(--notion-faint)]">
              {description.length}/{MAX_PROJECT_DESCRIPTION}
            </span>
          </span>
          <input
            ref={descriptionRef}
            value={description}
            maxLength={MAX_PROJECT_DESCRIPTION}
            disabled={busy}
            placeholder={t("What is this project about? (optional)")}
            className="notes-dialog-input !mt-0"
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>

        <div className="project-editor-field">
          <span className="project-editor-label">{t("Color")}</span>
          <div className="project-color-row" role="radiogroup" aria-label={t("Color")}>
            {PROJECT_COLOR_KEYS.map((key) => {
              const p = PROJECT_COLOR_PALETTE[key];
              const selected = color === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={key}
                  disabled={busy}
                  className={`project-color-swatch${selected ? " is-selected" : ""}`}
                  style={{ "--swatch-light": p.lightFg, "--swatch-dark": p.darkFg } as React.CSSProperties}
                  onClick={() => setColor(key)}
                />
              );
            })}
          </div>
        </div>

        <div className="project-editor-field">
          <span className="project-editor-label">{t("Icon")}</span>
          <div className="project-icon-grid" role="radiogroup" aria-label={t("Icon")}>
            {PROJECT_ICON_KEYS.map((key) => {
              const Icon = PROJECT_ICON_COMPONENTS[key];
              const selected = icon === key;
              return (
                <button
                  key={key}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={key}
                  disabled={busy}
                  className={`project-icon-option${selected ? " is-selected" : ""}`}
                  onClick={() => setIcon(key)}
                >
                  <Icon size={17} strokeWidth={1.9} />
                </button>
              );
            })}
          </div>
        </div>

        {error && <p role="alert" className="text-sm text-[#b91c1c]">{localizeSystemText(error, t)}</p>}

        <div className="mt-2 flex justify-end gap-2">
          <button type="button" disabled={busy} className="notion-button" onClick={dismiss}>{t("Cancel")}</button>
          <button type="submit" disabled={busy || !name.trim()} className="notion-button notion-button-primary">
            {busy ? t("Saving…") : project ? t("Save") : t("Create")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
