"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { isImeKeyEvent } from "@/lib/ime";
import { localizeSystemText, msg } from "@/lib/i18n/translate";
import { useBackToClose } from "@/lib/use-back-to-close";

export type InlineRenameNormalizeMode = "title" | "group";

export function normalizeInlineRenameValue(raw: string, mode: InlineRenameNormalizeMode = "title"): string {
  return mode === "group"
    ? raw.replace(/\s+/g, " ").trim()
    : raw.replace(/\r?\n/g, " ").trim();
}

export function resolveInlineRenameAction(
  raw: string,
  initialValue: string,
  mode: InlineRenameNormalizeMode = "title",
  dirty = true,
): { kind: "close" } | { kind: "commit"; value: string } {
  if (!dirty) {
    return { kind: "close" };
  }
  const normalized = normalizeInlineRenameValue(raw, mode);
  const initialNormalized = normalizeInlineRenameValue(initialValue, mode);
  if (!normalized || normalized === initialNormalized) {
    return { kind: "close" };
  }
  return { kind: "commit", value: normalized };
}

export function SidebarInlineRename({
  initialValue,
  placeholder,
  label,
  maxLength,
  normalize = "title",
  error = "",
  onCommit,
  onClose,
}: {
  initialValue: string;
  placeholder?: string;
  label: string;
  maxLength: number;
  normalize?: InlineRenameNormalizeMode;
  error?: string;
  onCommit: (nextValue: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const t = useT();
  const [value, setValue] = useState(initialValue);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [localError, setLocalError] = useState("");
  const wrapperRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const doneRef = useRef(false);
  const savingRef = useRef(false);
  const composingRef = useRef(false);
  const dirtyRef = useRef(false);
  const openedInitialRef = useRef(initialValue);
  const lastFailedValueRef = useRef<string | null>(null);

  useBackToClose(true, () => {
    if (savingRef.current) return false;
    cancel(true);
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, []);

  function finishClose(restoreFocus: boolean) {
    const row = restoreFocus ? wrapperRef.current?.closest<HTMLElement>(".notion-session-row") : null;
    onClose();
    if (row && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (!row.isConnected) return;
        const active = document.activeElement;
        if (active && active !== document.body) return;
        row.querySelector<HTMLElement>(
          "button.row-drag, button.chat-project-toggle, button[data-inline-rename-trigger]",
        )?.focus({ preventScroll: true });
      });
    }
  }

  function cancel(restoreFocus: boolean) {
    if (savingRef.current || doneRef.current) return;
    doneRef.current = true;
    finishClose(restoreFocus);
  }

  async function commit(source: "enter" | "blur") {
    if (savingRef.current || doneRef.current) return;
    const action = resolveInlineRenameAction(value, openedInitialRef.current, normalize, dirtyRef.current);
    if (action.kind === "close") {
      doneRef.current = true;
      finishClose(source === "enter");
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setFailed(false);
    setLocalError("");
    try {
      const ok = await onCommit(action.value);
      if (ok) {
        doneRef.current = true;
        if (mountedRef.current) finishClose(source === "enter");
        return;
      }
      lastFailedValueRef.current = action.value;
      if (mountedRef.current) {
        setFailed(true);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }
    } catch (caught) {
      lastFailedValueRef.current = action.value;
      if (mountedRef.current) {
        setLocalError(caught instanceof Error ? caught.message : "");
        setFailed(true);
        requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
      }
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  }

  const errorMessage = failed
    ? localizeSystemText(localError || error || msg("Could not save the change. Please try again."), t)
    : "";

  return (
    <div
      ref={wrapperRef}
      className="sidebar-inline-rename"
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <input
        ref={inputRef}
        type="text"
        className="sidebar-inline-rename-input"
        value={value}
        placeholder={placeholder}
        maxLength={maxLength}
        readOnly={saving}
        aria-busy={saving || undefined}
        aria-label={label}
        aria-invalid={failed || undefined}
        onChange={(event) => {
          dirtyRef.current = true;
          setValue(event.target.value);
          if (failed) setFailed(false);
          if (localError) setLocalError("");
          lastFailedValueRef.current = null;
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        onKeyDown={(event) => {
          if (composingRef.current || isImeKeyEvent(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
            void commit("enter");
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            cancel(true);
          }
        }}
        onBlur={() => {
          if (savingRef.current || doneRef.current) return;
          const normalized = normalizeInlineRenameValue(value, normalize);
          if (lastFailedValueRef.current !== null && normalized === lastFailedValueRef.current) {
            cancel(false);
            return;
          }
          void commit("blur");
        }}
      />
      {errorMessage && (
        <p role="alert" className="sidebar-inline-rename-error">
          {errorMessage}
        </p>
      )}
    </div>
  );
}
