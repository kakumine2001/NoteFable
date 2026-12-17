"use client";

import { Code2, Eye } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/components/i18n-provider";
import { MermaidDiagram } from "@/components/mermaid-diagram";
import { codeBlockText } from "@/lib/note-block-actions";
import type { MermaidTheme } from "@/lib/mermaid-render";

type BlockLike = {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: BlockLike[];
};

type EditorLike = {
  document: BlockLike[];
  onChange: (cb: () => void) => () => void;
  onSelectionChange: (cb: () => void) => () => void;
  getTextCursorPosition: () => { block: { id: string } };
  setTextCursorPosition: (id: string, placement?: "start" | "end") => void;
  focus: () => void;
};

type MermaidEntry = { id: string; code: string };

function collectMermaidBlocks(blocks: readonly BlockLike[], out: MermaidEntry[] = []): MermaidEntry[] {
  for (const block of blocks) {
    if (block.type === "codeBlock" && typeof block.props?.language === "string" && block.props.language.toLowerCase() === "mermaid") {
      out.push({ id: block.id, code: codeBlockText(block as Parameters<typeof codeBlockText>[0]) });
    }
    if (Array.isArray(block.children) && block.children.length) {
      collectMermaidBlocks(block.children, out);
    }
  }
  return out;
}

function sameEntries(a: readonly MermaidEntry[], b: readonly MermaidEntry[]) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].code !== b[i].code) return false;
  }
  return true;
}

function findCodeBlockElement(root: HTMLElement, id: string): HTMLElement | null {
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id.replace(/["\\]/g, "\\$&");
  const outer = root.querySelector<HTMLElement>(`.bn-block-outer[data-id="${escaped}"]`);
  return outer?.querySelector<HTMLElement>(':scope > .bn-block > .bn-block-content[data-content-type="codeBlock"]') ?? null;
}

function NoteMermaidCard({
  entry,
  container,
  editable,
  theme,
  editing,
  onToggleMode,
  onEnterEdit,
}: {
  entry: MermaidEntry;
  container: HTMLElement;
  editable: boolean;
  theme: MermaidTheme;
  editing: boolean;
  onToggleMode: () => void;
  onEnterEdit: () => void;
}) {
  const t = useT();
  const [status, setStatus] = useState<{ rendered: boolean; error: string | null }>({ rendered: false, error: null });
  const handleStatus = useCallback((next: { rendered: boolean; error: string | null }) => {
    setStatus((prev) => (prev.rendered === next.rendered && prev.error === next.error ? prev : next));
  }, []);

  const previewOnly = !editing && status.rendered;

  useEffect(() => {
    container.classList.toggle("is-mermaid-preview", previewOnly);
    return () => {
      container.classList.remove("is-mermaid-preview");
    };
  }, [container, previewOnly]);

  const trimmed = entry.code.trim();

  return (
    <div className={`notes-mermaid-panel ${previewOnly ? "is-preview-only" : "is-editing"}`}>
      {trimmed && (
        <button
          type="button"
          className="notes-mermaid-toggle"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onToggleMode}
          aria-label={previewOnly ? t("View code") : t("Preview diagram")}
          title={previewOnly ? t("View code") : t("Preview diagram")}
        >
          {previewOnly ? <Code2 size={14} strokeWidth={2} aria-hidden="true" /> : <Eye size={14} strokeWidth={2} aria-hidden="true" />}
          <span>{previewOnly ? t("Code") : t("Preview")}</span>
        </button>
      )}
      {trimmed && (
        <div
          className="notes-mermaid-canvas"
          onClick={previewOnly && editable ? onEnterEdit : undefined}
          role={previewOnly && editable ? "button" : undefined}
          tabIndex={previewOnly && editable ? 0 : undefined}
          onKeyDown={previewOnly && editable ? (e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              onEnterEdit();
            }
          } : undefined}
          title={previewOnly && editable ? t("Click to edit Mermaid code") : undefined}
        >
          <MermaidDiagram code={entry.code} theme={theme} onStatusChange={handleStatus} />
        </div>
      )}
      {trimmed && status.error && (
        <p className="notes-mermaid-error" role="status">
          {t("Could not render Mermaid diagram.")}
        </p>
      )}
    </div>
  );
}

export function NoteMermaidRenderer({
  editor,
  editorWrapRef,
  editable,
  theme,
}: {
  editor: EditorLike;
  editorWrapRef: RefObject<HTMLDivElement | null>;
  editable: boolean;
  theme: MermaidTheme;
}) {
  const [entries, setEntries] = useState<MermaidEntry[]>(() => collectMermaidBlocks(editor.document));
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null);
  const [manualCodeIds, setManualCodeIds] = useState<ReadonlySet<string>>(() => new Set());
  const hostsRef = useRef(new Map<string, { container: HTMLElement; host: HTMLElement }>());
  const [mountedHosts, setMountedHosts] = useState<ReadonlyMap<string, { container: HTMLElement; host: HTMLElement }>>(() => new Map());

  const syncEntries = useCallback(() => {
    const next = collectMermaidBlocks(editor.document);
    setEntries((prev) => (sameEntries(prev, next) ? prev : next));
  }, [editor]);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) syncEntries(); });
    const unsubChange = editor.onChange(syncEntries);
    const unsubSelection = editor.onSelectionChange(() => {
      try {
        const currentId = editor.getTextCursorPosition().block.id;
        setActiveBlockId((prev) => (prev === currentId ? prev : currentId));
      } catch {
        setActiveBlockId(null);
      }
    });
    return () => {
      active = false;
      unsubChange();
      unsubSelection();
    };
  }, [editor, syncEntries]);

  // DOM にホスト要素を作成・再利用し、不要になったブロックの後始末を行う。
  useEffect(() => {
    const root = editorWrapRef.current;
    if (!root) return;
    const activeIds = new Set(entries.map((e) => e.id));
    let changed = false;

    for (const [id, item] of hostsRef.current) {
      if (!activeIds.has(id) || !item.container.isConnected) {
        item.container.classList.remove("is-mermaid-preview");
        item.host.remove();
        hostsRef.current.delete(id);
        changed = true;
      }
    }

    for (const entry of entries) {
      const container = findCodeBlockElement(root, entry.id);
      if (!container) continue;
      const existing = hostsRef.current.get(entry.id);
      if (existing && existing.container === container && existing.host.parentElement === container) continue;
      if (existing) {
        existing.container.classList.remove("is-mermaid-preview");
        existing.host.remove();
      }
      const host = document.createElement("div");
      host.className = "notes-mermaid-host";
      host.contentEditable = "false";
      container.appendChild(host);
      hostsRef.current.set(entry.id, { container, host });
      changed = true;
    }

    if (changed) setMountedHosts(new Map(hostsRef.current));
  }, [entries, editorWrapRef]);

  // アンマウント時に全ホストを掃除する。
  useEffect(() => {
    const map = hostsRef.current;
    return () => {
      for (const item of map.values()) {
        item.container.classList.remove("is-mermaid-preview");
        item.host.remove();
      }
      map.clear();
    };
  }, []);

  if (!entries.length) return null;

  return (
    <>
      {entries.map((entry) => {
        const mounted = mountedHosts.get(entry.id);
        if (!mounted || !mounted.host.isConnected) return null;
        const editing = (editable && activeBlockId === entry.id) || manualCodeIds.has(entry.id);
        return createPortal(
          <NoteMermaidCard
            key={entry.id}
            entry={entry}
            container={mounted.container}
            editable={editable}
            theme={theme}
            editing={editing}
            onToggleMode={() => {
              if (editing) {
                setManualCodeIds((prev) => {
                  if (!prev.has(entry.id)) return prev;
                  const next = new Set(prev);
                  next.delete(entry.id);
                  return next;
                });
                if (activeBlockId === entry.id) {
                  setActiveBlockId(null);
                  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
                }
              } else {
                setManualCodeIds((prev) => new Set(prev).add(entry.id));
                if (editable) {
                  try {
                    editor.setTextCursorPosition(entry.id, "end");
                    editor.focus();
                  } catch { /* ignore */ }
                }
              }
            }}
            onEnterEdit={() => {
              setManualCodeIds((prev) => new Set(prev).add(entry.id));
              try {
                editor.setTextCursorPosition(entry.id, "end");
                editor.focus();
              } catch { /* ignore */ }
            }}
          />,
          mounted.host,
        );
      })}
    </>
  );
}
