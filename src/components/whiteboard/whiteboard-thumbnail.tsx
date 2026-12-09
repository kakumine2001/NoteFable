"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useT } from "@/components/i18n-provider";
import { useTheme } from "@/lib/theme";
import type { WhiteboardFileUrlMode } from "@/lib/whiteboard/frames";
import { peekWhiteboardSvgStatus, readCachedWhiteboardSvg, renderWhiteboardSvg } from "@/lib/whiteboard/render-frame";

// 保存済みのホワイトボード（全体または 1 つの枠）を、エディターを開かずに絵として見せる。
// Excalidraw は開いた時だけ読む（呼び出し側が next/dynamic で読む）。
// 同じ絵を描いたことがあれば（render-frame.ts の描画済み SVG キャッシュ）、「読み込み中」を挟まずにすぐ出す。

type ThumbnailStatus = "loading" | "ready" | "empty" | "missing-frame" | "error";

export type WhiteboardThumbnailProps = {
  data: unknown;
  frameId?: string | null;
  fileUrlMode?: WhiteboardFileUrlMode;
  padding?: number;
  canvasBackgroundColor?: string | false;
  // 同じ中身だと分かっている保存データの名前（例：`${pageId}:${version}`）。読み直しで data が別のオブジェクトになっても描画済みの絵を使う。
  cacheKey?: string;
  ariaLabel?: string;
  loadingLabel?: string;
  emptyLabel?: string;
  missingFrameLabel?: string;
  errorLabel?: string;
  className?: string;
  onStatusChange?: (status: ThumbnailStatus) => void;
};

export default function WhiteboardThumbnail({
  data,
  frameId = null,
  fileUrlMode = "owner",
  padding,
  canvasBackgroundColor = false,
  cacheKey,
  ariaLabel,
  loadingLabel,
  emptyLabel,
  missingFrameLabel,
  errorLabel,
  className = "",
  onStatusChange,
}: WhiteboardThumbnailProps) {
  const t = useT();
  const { resolved: theme } = useTheme();
  const ref = useRef<HTMLDivElement>(null);
  const statusCallbackRef = useRef(onStatusChange);
  useLayoutEffect(() => { statusCallbackRef.current = onStatusChange; }, [onStatusChange]);

  const resolvedAriaLabel = ariaLabel ?? t("Whiteboard preview");

  // いま出したい絵（中身と描き方）。これが替わったら描き直す。
  const request = useMemo(
    () => ({ data, options: { frameId, theme, fileUrlMode, padding, canvasBackgroundColor, cacheKey, ariaLabel: resolvedAriaLabel } }),
    [data, frameId, theme, fileUrlMode, padding, canvasBackgroundColor, cacheKey, resolvedAriaLabel],
  );
  const [settled, setSettled] = useState<{ request: object; status: ThumbnailStatus } | null>(null);
  // まだ結果を受け取っていない絵は、描画済みならその状態を、無ければ「読み込み中」を出す。
  const state: ThumbnailStatus = settled?.request === request
    ? settled.status
    : peekWhiteboardSvgStatus(request.data, request.options) ?? "loading";

  // 描画済みの絵は最初の描画の前に入れる（useLayoutEffect）ので、「読み込み中」も空白も挟まらない。
  // ここでやるのは複製を入れるだけ。描画済みでない絵を描く重い処理は、下の useEffect（描画の後）で始める。
  const mountedFromCacheRef = useRef<object | null>(null);
  useLayoutEffect(() => {
    let cancelled = false;
    // 別の版・別の枠に切り替えたとき、前の絵を残さない。
    ref.current?.replaceChildren();
    mountedFromCacheRef.current = null;
    const cached = readCachedWhiteboardSvg(request.data, request.options);
    if (!cached) return;
    mountedFromCacheRef.current = request;
    if (cached.status === "ready") ref.current?.replaceChildren(cached.svg);
    queueMicrotask(() => {
      if (cancelled) return;
      setSettled({ request, status: cached.status });
      statusCallbackRef.current?.(cached.status);
    });
    return () => { cancelled = true; };
  }, [request]);

  useEffect(() => {
    if (mountedFromCacheRef.current === request) return;
    let cancelled = false;
    const report = (next: ThumbnailStatus) => {
      if (cancelled) return;
      setSettled({ request, status: next });
      statusCallbackRef.current?.(next);
    };
    queueMicrotask(() => report("loading"));
    renderWhiteboardSvg(request.data, request.options).then((result) => {
      const host = ref.current;
      if (cancelled || !host) return;
      if (result.status === "ready") {
        host.replaceChildren(result.svg);
        report("ready");
      } else {
        report(result.status);
      }
    }).catch(() => report("error"));
    return () => { cancelled = true; };
  }, [request]);

  return (
    <div className={`whiteboard-thumbnail${className ? ` ${className}` : ""}`} data-state={state}>
      <div ref={ref} className="whiteboard-thumbnail-image" />
      {state === "loading" && <p className="notes-loading">{loadingLabel ?? t("Loading whiteboard…")}</p>}
      {state === "empty" && <p className="canvas-placeholder-empty">{emptyLabel ?? t("This whiteboard is empty.")}</p>}
      {state === "missing-frame" && <p className="canvas-placeholder-empty">{missingFrameLabel ?? t("This frame is no longer on the whiteboard.")}</p>}
      {state === "error" && <p className="canvas-placeholder-empty">{errorLabel ?? t("Could not show this version.")}</p>}
    </div>
  );
}
