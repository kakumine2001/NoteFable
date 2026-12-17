"use client";

import { createExtension } from "@blocknote/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { Code2, Eye } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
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
  prosemirrorView?: {
    state: { tr: { setMeta: (key: PluginKey, value: unknown) => unknown } };
    dispatch: (tr: unknown) => void;
  };
  onChange: (cb: () => void) => () => void;
  onSelectionChange: (cb: () => void) => () => void;
  getTextCursorPosition: () => { block: { id: string } };
  setTextCursorPosition: (id: string, placement?: "start" | "end") => void;
  focus: () => void;
};

type MermaidEntry = { id: string; code: string };

const noteMermaidKey = new PluginKey<{ previewIds: ReadonlySet<string> }>("noteMermaidPreview");

export type NoteMermaidHostStore = {
  getOrCreate: (id: string) => HTMLElement;
  snapshot: () => ReadonlyMap<string, HTMLElement>;
  subscribe: (listener: () => void) => () => void;
  prune: (activeIds: ReadonlySet<string>) => void;
};

export function createNoteMermaidHostStore(): NoteMermaidHostStore {
  const hosts = new Map<string, HTMLElement>();
  const listeners = new Set<() => void>();
  let notifyScheduled = false;

  function scheduleNotify() {
    if (notifyScheduled) return;
    notifyScheduled = true;
    queueMicrotask(() => {
      notifyScheduled = false;
      listeners.forEach((fn) => fn());
    });
  }

  return {
    getOrCreate(id: string) {
      let el = hosts.get(id);
      if (!el) {
        el = document.createElement("div");
        el.className = "notes-mermaid-host";
        el.contentEditable = "false";
        el.dataset.mermaidBlockId = id;
        hosts.set(id, el);
        scheduleNotify();
      }
      return el;
    },
    snapshot() {
      return new Map(hosts);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    prune(activeIds: ReadonlySet<string>) {
      let removed = false;
      for (const id of hosts.keys()) {
        if (!activeIds.has(id)) {
          hosts.delete(id);
          removed = true;
        }
      }
      if (removed) scheduleNotify();
    },
  };
}

// ProseMirror の Decoration.widget + Decoration.node として Mermaid プレビューを差し込む。
// codeBlock 本体の DOM には一切直接変更を加えないため、入力・IME・ドラッグ再描画と干渉しない。
export function noteMermaidExtension(store: NoteMermaidHostStore) {
  return createExtension({
    key: "noteMermaidPreview",
    prosemirrorPlugins: [
      new Plugin<{ previewIds: ReadonlySet<string> }>({
        key: noteMermaidKey,
        state: {
          init: () => ({ previewIds: new Set<string>() }),
          apply(tr, prev) {
            const next = tr.getMeta(noteMermaidKey) as ReadonlySet<string> | undefined;
            return next ? { previewIds: next } : prev;
          },
        },
        props: {
          decorations(state) {
            const pluginState = noteMermaidKey.getState(state);
            const previewIds = pluginState?.previewIds ?? new Set<string>();
            const decorations: Decoration[] = [];
            state.doc.descendants((node, pos) => {
              if (node.type.name !== "blockContainer") return true;
              const content = node.firstChild;
              if (!content || content.type.name !== "codeBlock") return true;
              const language = typeof content.attrs?.language === "string" ? content.attrs.language.toLowerCase() : "";
              if (language !== "mermaid") return true;
              const blockId = typeof node.attrs?.id === "string" ? node.attrs.id : "";
              if (!blockId) return true;
              const contentStart = pos + 1;
              const contentEnd = contentStart + content.nodeSize;
              if (previewIds.has(blockId)) {
                decorations.push(Decoration.node(contentStart, contentEnd, { class: "is-mermaid-preview" }));
              }
              decorations.push(
                Decoration.widget(
                  contentEnd,
                  () => store.getOrCreate(blockId),
                  { side: -1, key: `mermaid-${blockId}`, ignoreSelection: true },
                ),
              );
              return true;
            });
            return decorations.length ? DecorationSet.create(state.doc, decorations) : DecorationSet.empty;
          },
        },
      }),
    ],
  });
}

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

function NoteMermaidCard({
  entry,
  editable,
  theme,
  editing,
  onPreviewChange,
  onToggleMode,
  onEnterEdit,
}: {
  entry: MermaidEntry;
  editable: boolean;
  theme: MermaidTheme;
  editing: boolean;
  onPreviewChange: (id: string, previewOnly: boolean) => void;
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
    onPreviewChange(entry.id, previewOnly);
    return () => {
      onPreviewChange(entry.id, false);
    };
  }, [entry.id, previewOnly, onPreviewChange]);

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
  hostStore,
  editable,
  theme,
}: {
  editor: EditorLike;
  hostStore: NoteMermaidHostStore;
  editable: boolean;
  theme: MermaidTheme;
}) {
  const [entries, setEntries] = useState<MermaidEntry[]>(() => collectMermaidBlocks(editor.document));
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null);
  const [manualCodeIds, setManualCodeIds] = useState<ReadonlySet<string>>(() => new Set());
  const [previewIds, setPreviewIds] = useState<ReadonlySet<string>>(() => new Set());
  const [hosts, setHosts] = useState<ReadonlyMap<string, HTMLElement>>(() => hostStore.snapshot());

  const syncEntries = useCallback(() => {
    const next = collectMermaidBlocks(editor.document);
    setEntries((prev) => (sameEntries(prev, next) ? prev : next));
    hostStore.prune(new Set(next.map((e) => e.id)));
  }, [editor, hostStore]);

  useEffect(() => hostStore.subscribe(() => setHosts(hostStore.snapshot())), [hostStore]);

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

  useEffect(() => {
    const view = editor.prosemirrorView;
    if (!view) return;
    try {
      view.dispatch(view.state.tr.setMeta(noteMermaidKey, previewIds));
    } catch { /* ignore if view is unmounting */ }
  }, [editor, previewIds]);

  const handlePreviewChange = useCallback((id: string, previewOnly: boolean) => {
    setPreviewIds((prev) => {
      if (prev.has(id) === previewOnly) return prev;
      const next = new Set(prev);
      if (previewOnly) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  if (!entries.length) return null;

  return (
    <>
      {entries.map((entry) => {
        const host = hosts.get(entry.id);
        if (!host) return null;
        const editing = (editable && activeBlockId === entry.id) || manualCodeIds.has(entry.id);
        return createPortal(
          <NoteMermaidCard
            key={entry.id}
            entry={entry}
            editable={editable}
            theme={theme}
            editing={editing}
            onPreviewChange={handlePreviewChange}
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
          host,
        );
      })}
    </>
  );
}
