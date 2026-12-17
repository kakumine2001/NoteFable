"use client";

import { useEffect, useState } from "react";
import { cachedMermaidSvg, renderMermaidSvg, type MermaidTheme } from "@/lib/mermaid-render";

function readDocumentTheme(): MermaidTheme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

function useDocumentTheme(explicit?: MermaidTheme): MermaidTheme {
  const [docTheme, setDocTheme] = useState<MermaidTheme>(readDocumentTheme);
  useEffect(() => {
    if (explicit || typeof document === "undefined") return;
    const update = () => setDocTheme(readDocumentTheme());
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, [explicit]);
  return explicit ?? docTheme;
}

export function MermaidDiagram({
  code,
  theme,
  className = "",
  onStatusChange,
}: {
  code: string;
  theme?: MermaidTheme;
  className?: string;
  onStatusChange?: (status: { rendered: boolean; error: string | null }) => void;
}) {
  const activeTheme = useDocumentTheme(theme);
  const trimmed = code.trim();
  const cached = cachedMermaidSvg(trimmed, activeTheme);
  const [state, setState] = useState<{ key: string; svg: string | null; error: string | null }>(() => ({
    key: `${activeTheme}\0${trimmed}`,
    svg: cached,
    error: null,
  }));

  const currentKey = `${activeTheme}\0${trimmed}`;
  const svg = cached ?? (state.key === currentKey ? state.svg : null);
  const error = cached ? null : state.key === currentKey ? state.error : null;

  useEffect(() => {
    if (!trimmed) {
      onStatusChange?.({ rendered: false, error: null });
      return;
    }
    const hit = cachedMermaidSvg(trimmed, activeTheme);
    if (hit) {
      onStatusChange?.({ rendered: true, error: null });
      return;
    }
    let cancelled = false;
    // ストリーミング中や連続入力中に毎回描画キューを詰まらせないよう 250ms 待つ。
    const timer = window.setTimeout(() => {
      if (cancelled) return;
      void renderMermaidSvg(trimmed, activeTheme, { isCancelled: () => cancelled }).then((result) => {
        if (cancelled) return;
        setState({ key: currentKey, svg: result.svg, error: result.error });
        onStatusChange?.({ rendered: Boolean(result.svg), error: result.error });
      });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [trimmed, activeTheme, currentKey, onStatusChange]);

  if (!svg) return null;

  return (
    <div
      className={`mermaid-diagram ${className}`.trim()}
      dir="ltr"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}
