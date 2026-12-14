"use client";

import { Download, Minus, Plus, Share, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/components/i18n-provider";
import { useBackToClose } from "@/lib/use-back-to-close";
import {
  IDENTITY_TRANSFORM,
  IMAGE_VIEWER_MIN_SCALE,
  backdropOpacityForDrag,
  clampTransform,
  computeFittedSize,
  dismissScaleForDrag,
  isDismissDragDirection,
  isZoomed,
  maxScaleForImage,
  naturalScalePercent,
  panTransform,
  shouldDismissVerticalDrag,
  snapPinchReleaseScale,
  toggleDoubleTapZoom,
  zoomAtPoint,
  type ViewerPoint,
  type ViewerSize,
  type ViewerTransform,
} from "@/lib/image-viewer";
import { TABLET_UP_MEDIA_QUERY } from "@/lib/breakpoints";

export type ViewerImage = {
  id: string;
  src: string;
  alt: string;
  mimeType: string;
  downloadName: string;
};

type ImageViewerProps = {
  image: ViewerImage;
  onClose: () => void;
  /** Element to restore focus to on close; falls back to document.activeElement captured on mount. */
  returnFocusTo?: HTMLElement | null;
};

const KEYBOARD_ZOOM_FACTOR = 1.25;
const KEYBOARD_PAN_STEP = 80;
const DOUBLE_TAP_WINDOW_MS = 300;
const DOUBLE_TAP_MAX_DIST = 28;
const TAP_SLOP_PX = 8;
const CLOSE_DURATION_MS = 150;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function canShareImageFile(mimeType: string, fileName: string): boolean {
  if (
    typeof navigator === "undefined" ||
    typeof navigator.share !== "function" ||
    typeof navigator.canShare !== "function"
  ) {
    return false;
  }
  try {
    const probe = new File([new Uint8Array(1)], fileName, { type: mimeType || "image/png" });
    return navigator.canShare({ files: [probe] });
  } catch {
    return false;
  }
}

export function ImageViewer({ image, onClose, returnFocusTo }: ImageViewerProps) {
  const t = useT();
  const dialogRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);

  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(TABLET_UP_MEDIA_QUERY).matches
      : true,
  );
  const [phase, setPhase] = useState<"entering" | "open" | "closing">(() =>
    prefersReducedMotion() ? "open" : "entering",
  );
  const [rawTransform, setTransform] = useState<ViewerTransform>(IDENTITY_TRANSFORM);
  const [drag, setDrag] = useState<ViewerPoint>({ x: 0, y: 0 });
  const [animating, setAnimating] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [shareFailed, setShareFailed] = useState(false);
  const shareFileRef = useRef<File | null>(null);
  const [viewport, setViewport] = useState<ViewerSize>({ width: 0, height: 0 });
  const [natural, setNatural] = useState<ViewerSize>({ width: 0, height: 0 });

  const isDesktopRef = useRef(isDesktop);
  const viewportRef = useRef(viewport);
  const naturalRef = useRef(natural);
  const onCloseRef = useRef(onClose);
  const closingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closingRef = useRef(false);

  // Active pointers for mouse pan, touch pinch, and 1x touch swipe-to-dismiss.
  const pointersRef = useRef<Map<number, ViewerPoint>>(new Map());
  const singlePointerRef = useRef<{
    id: number;
    pointerType: string;
    startX: number;
    startY: number;
    lastX: number;
    lastY: number;
    lastTime: number;
    velocityY: number;
    mode: "pending" | "pan" | "dismiss";
    startedOnImage: boolean;
  } | null>(null);
  const pinchRef = useRef<{
    distance: number;
    center: ViewerPoint;
  } | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number } | null>(null);
  const lastTouchDoubleTapAtRef = useRef(0);
  const suppressClickUntilRef = useRef(0);
  // Whether the latest press began on the image (the click that follows is sent to the stage, see handleStageClick).
  const pressStartedOnImageRef = useRef(false);

  // Desktop stage pads around the image so the floating top-end controls never overlap it at fit.
  const fitContainer = useMemo<ViewerSize>(() => {
    if (!isDesktop) return viewport;
    return {
      width: Math.max(0, viewport.width - 48),
      height: Math.max(0, viewport.height - 104),
    };
  }, [isDesktop, viewport]);

  const fitted = useMemo(
    () => computeFittedSize(natural, fitContainer, false),
    [natural, fitContainer],
  );
  const fittedRef = useRef(fitted);

  const maxScale = useMemo(
    () => maxScaleForImage(natural, fitted, isDesktop),
    [natural, fitted, isDesktop],
  );
  const maxScaleRef = useRef(maxScale);

  const transform = useMemo(
    () => clampTransform(rawTransform, fitted, viewport, maxScale),
    [rawTransform, fitted, viewport, maxScale],
  );
  const transformRef = useRef(transform);

  useLayoutEffect(() => {
    isDesktopRef.current = isDesktop;
    viewportRef.current = viewport;
    naturalRef.current = natural;
    onCloseRef.current = onClose;
    fittedRef.current = fitted;
    maxScaleRef.current = maxScale;
    transformRef.current = transform;
  });

  const showShare = useMemo(
    () => canShareImageFile(image.mimeType, image.downloadName),
    [image.mimeType, image.downloadName],
  );

  const requestClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    if (prefersReducedMotion()) {
      onCloseRef.current();
      return;
    }
    setPhase("closing");
    closingTimerRef.current = setTimeout(() => {
      closingTimerRef.current = null;
      onCloseRef.current();
    }, CLOSE_DURATION_MS);
  }, []);

  // Trigger the 200ms open transition on the next frame (skipped under reduced motion).
  useEffect(() => {
    if (phase !== "entering") return;
    const raf = requestAnimationFrame(() => setPhase("open"));
    return () => cancelAnimationFrame(raf);
  }, [phase]);

  useEffect(() => {
    return () => {
      if (closingTimerRef.current !== null) clearTimeout(closingTimerRef.current);
    };
  }, []);

  // Track desktop vs phone breakpoint cleanly.
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(TABLET_UP_MEDIA_QUERY);
    const onChange = () => setIsDesktop(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  // Close via Esc or browser/Android Back button.
  useBackToClose(true, () => {
    requestClose();
  });

  // Lock page scrolling behind the viewer and manage focus entry + restoration.
  useEffect(() => {
    const previousFocus =
      returnFocusTo ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButtonRef.current?.focus({ preventScroll: true });

    return () => {
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [returnFocusTo]);

  // Measure the stage viewport and re-clamp the transform on resize or breakpoint change.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const measure = () => {
      const next = { width: stage.clientWidth, height: stage.clientHeight };
      setViewport(next);
      const container = isDesktopRef.current
        ? { width: Math.max(0, next.width - 48), height: Math.max(0, next.height - 104) }
        : next;
      const nextFitted = computeFittedSize(naturalRef.current, container, false);
      const nextMax = maxScaleForImage(naturalRef.current, nextFitted, isDesktopRef.current);
      setTransform((prev) => clampTransform(prev, nextFitted, next, nextMax));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNatural({ width: img.naturalWidth, height: img.naturalHeight });
    }
    return () => observer.disconnect();
  }, []);

  const focalFromClient = useCallback((clientX: number, clientY: number): ViewerPoint => {
    const rect = stageRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return {
      x: clientX - rect.left - rect.width / 2,
      y: clientY - rect.top - rect.height / 2,
    };
  }, []);

  // Desktop mouse/trackpad wheel:
  // - Ctrl/Cmd + wheel (and trackpad pinch, which browsers report with ctrlKey=true) zooms around the pointer
  //   without triggering browser page zoom.
  // - Plain wheel pans when zoomed in and does nothing at fit (still prevents scrolling the page behind).
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? viewportRef.current.height || 800
            : 1;
      if (event.ctrlKey || event.metaKey) {
        if (event.deltaY === 0) return;
        setAnimating(false);
        // Clamp per-event delta so discrete mouse wheels zoom in ~1.27x steps while trackpad pinch stays smooth.
        const delta = Math.max(-30, Math.min(30, event.deltaY * unit));
        const factor = Math.exp(-delta * 0.008);
        const focal = focalFromClient(event.clientX, event.clientY);
        setTransform((prev) =>
          zoomAtPoint(
            prev,
            prev.scale * factor,
            focal,
            fittedRef.current,
            viewportRef.current,
            focal,
            maxScaleRef.current,
          ),
        );
        return;
      }

      if (isZoomed(transformRef.current.scale)) {
        setAnimating(false);
        setTransform((prev) =>
          panTransform(
            prev,
            { x: -event.deltaX * unit, y: -event.deltaY * unit },
            fittedRef.current,
            viewportRef.current,
            maxScaleRef.current,
          ),
        );
      }
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [focalFromClient]);

  const zoomStep = useCallback((factor: number) => {
    setAnimating(!prefersReducedMotion());
    setTransform((prev) =>
      zoomAtPoint(
        prev,
        prev.scale * factor,
        { x: 0, y: 0 },
        fittedRef.current,
        viewportRef.current,
        { x: 0, y: 0 },
        maxScaleRef.current,
      ),
    );
  }, []);

  const resetToFit = useCallback(() => {
    setAnimating(!prefersReducedMotion());
    setTransform(IDENTITY_TRANSFORM);
  }, []);

  // Keyboard shortcuts (+ / - / 0 / Arrow keys) and Tab focus trap.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog) return;

      if (event.key === "Tab") {
        const focusables = Array.from(
          dialog.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !dialog.contains(active)) {
            event.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialog.contains(active)) {
          event.preventDefault();
          first.focus();
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;

      if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        zoomStep(KEYBOARD_ZOOM_FACTOR);
      } else if (event.key === "-" || event.key === "_") {
        event.preventDefault();
        zoomStep(1 / KEYBOARD_ZOOM_FACTOR);
      } else if (event.key === "0") {
        event.preventDefault();
        resetToFit();
      } else if (
        isZoomed(transformRef.current.scale) &&
        (event.key === "ArrowLeft" ||
          event.key === "ArrowRight" ||
          event.key === "ArrowUp" ||
          event.key === "ArrowDown")
      ) {
        event.preventDefault();
        const delta: ViewerPoint =
          event.key === "ArrowLeft"
            ? { x: KEYBOARD_PAN_STEP, y: 0 }
            : event.key === "ArrowRight"
              ? { x: -KEYBOARD_PAN_STEP, y: 0 }
              : event.key === "ArrowUp"
                ? { x: 0, y: KEYBOARD_PAN_STEP }
                : { x: 0, y: -KEYBOARD_PAN_STEP };
        setAnimating(!prefersReducedMotion());
        setTransform((prev) =>
          panTransform(prev, delta, fittedRef.current, viewportRef.current, maxScaleRef.current),
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [resetToFit, zoomStep]);

  const handleDoubleTapAt = useCallback(
    (clientX: number, clientY: number) => {
      const focal = focalFromClient(clientX, clientY);
      setAnimating(!prefersReducedMotion());
      setTransform((prev) =>
        toggleDoubleTapZoom(
          prev,
          focal,
          fittedRef.current,
          viewportRef.current,
          maxScaleRef.current,
        ),
      );
    },
    [focalFromClient],
  );

  const handleStagePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const stage = stageRef.current;
    if (!stage) return;

    const target = event.target as HTMLElement | null;
    const startedOnImage = Boolean(target?.closest(".image-viewer-img"));
    pressStartedOnImageRef.current = startedOnImage;

    // The pointer can already be gone (released between the event and this call): the gesture then simply is not tracked outside the stage.
    try {
      stage.setPointerCapture(event.pointerId);
    } catch {
      // Nothing to do: the press is still tracked while it stays over the stage.
    }
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 2) {
      const [a, b] = Array.from(pointersRef.current.values());
      pinchRef.current = {
        distance: Math.hypot(b.x - a.x, b.y - a.y),
        center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
      };
      singlePointerRef.current = null;
      lastTapRef.current = null;
      suppressClickUntilRef.current = performance.now() + 350;
      setAnimating(false);
      setDrag({ x: 0, y: 0 });
      return;
    }

    if (pointersRef.current.size === 1) {
      singlePointerRef.current = {
        id: event.pointerId,
        pointerType: event.pointerType,
        startX: event.clientX,
        startY: event.clientY,
        lastX: event.clientX,
        lastY: event.clientY,
        lastTime: performance.now(),
        velocityY: 0,
        mode: "pending",
        startedOnImage,
      };
    }
  }, []);

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!pointersRef.current.has(event.pointerId)) return;
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

      if (pointersRef.current.size === 2 && pinchRef.current) {
        const [a, b] = Array.from(pointersRef.current.values());
        const nextDistance = Math.hypot(b.x - a.x, b.y - a.y);
        const nextCenter = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (pinchRef.current.distance > 0 && nextDistance > 0) {
          const factor = nextDistance / pinchRef.current.distance;
          const prevFocal = focalFromClient(pinchRef.current.center.x, pinchRef.current.center.y);
          const nextFocal = focalFromClient(nextCenter.x, nextCenter.y);
          setAnimating(false);
          setTransform((prev) =>
            zoomAtPoint(
              prev,
              prev.scale * factor,
              prevFocal,
              fittedRef.current,
              viewportRef.current,
              nextFocal,
              maxScaleRef.current,
            ),
          );
        }
        pinchRef.current = { distance: nextDistance, center: nextCenter };
        return;
      }

      const active = singlePointerRef.current;
      if (!active || active.id !== event.pointerId) return;

      const dxTotal = event.clientX - active.startX;
      const dyTotal = event.clientY - active.startY;
      const dx = event.clientX - active.lastX;
      const dy = event.clientY - active.lastY;
      const now = performance.now();
      const dt = Math.max(1, now - active.lastTime);
      active.velocityY = (dy / dt) * 1000;
      active.lastX = event.clientX;
      active.lastY = event.clientY;
      active.lastTime = now;

      if (active.mode === "pending") {
        if (Math.hypot(dxTotal, dyTotal) < TAP_SLOP_PX) return;
        if (isZoomed(transformRef.current.scale)) {
          active.mode = "pan";
          suppressClickUntilRef.current = performance.now() + 350;
        } else if (
          active.pointerType !== "mouse" &&
          isDismissDragDirection(dxTotal, dyTotal, true)
        ) {
          active.mode = "dismiss";
          suppressClickUntilRef.current = performance.now() + 350;
        } else {
          return;
        }
      }

      if (active.mode === "pan") {
        setAnimating(false);
        setTransform((prev) =>
          panTransform(
            prev,
            { x: dx, y: dy },
            fittedRef.current,
            viewportRef.current,
            maxScaleRef.current,
          ),
        );
      } else if (active.mode === "dismiss") {
        setAnimating(false);
        setDrag({ x: dxTotal * 0.85, y: Math.max(0, dyTotal) });
      }
    },
    [focalFromClient],
  );

  const handleStagePointerEnd = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (!pointersRef.current.has(event.pointerId)) return;
      pointersRef.current.delete(event.pointerId);

      if (pinchRef.current && pointersRef.current.size < 2) {
        pinchRef.current = null;
        suppressClickUntilRef.current = performance.now() + 350;
        const snappedScale = snapPinchReleaseScale(transformRef.current.scale, maxScaleRef.current);
        if (snappedScale === IMAGE_VIEWER_MIN_SCALE && isZoomed(transformRef.current.scale)) {
          transformRef.current = IDENTITY_TRANSFORM;
          setAnimating(!prefersReducedMotion());
          setTransform(IDENTITY_TRANSFORM);
        }
        if (pointersRef.current.size === 1) {
          const [[remainingId, point]] = Array.from(pointersRef.current.entries());
          singlePointerRef.current = {
            id: remainingId,
            pointerType: event.pointerType,
            startX: point.x,
            startY: point.y,
            lastX: point.x,
            lastY: point.y,
            lastTime: performance.now(),
            velocityY: 0,
            mode: isZoomed(snappedScale) ? "pan" : "pending",
            startedOnImage: true,
          };
        }
        return;
      }

      const active = singlePointerRef.current;
      if (!active || active.id !== event.pointerId) return;
      singlePointerRef.current = null;

      if (active.mode === "dismiss") {
        suppressClickUntilRef.current = performance.now() + 350;
        const finalDragY = Math.max(0, event.clientY - active.startY);
        if (
          event.type !== "pointercancel" &&
          shouldDismissVerticalDrag(finalDragY, active.velocityY, viewportRef.current.height, true)
        ) {
          requestClose();
          return;
        }
        setAnimating(!prefersReducedMotion());
        setDrag({ x: 0, y: 0 });
        return;
      }

      if (active.mode === "pan") {
        suppressClickUntilRef.current = performance.now() + 350;
        return;
      }

      if (event.type === "pointercancel") return;

      if (active.pointerType !== "mouse") {
        if (active.startedOnImage) {
          const now = performance.now();
          const prev = lastTapRef.current;
          if (
            prev &&
            now - prev.time <= DOUBLE_TAP_WINDOW_MS &&
            Math.hypot(event.clientX - prev.x, event.clientY - prev.y) <= DOUBLE_TAP_MAX_DIST
          ) {
            lastTapRef.current = null;
            lastTouchDoubleTapAtRef.current = now;
            handleDoubleTapAt(event.clientX, event.clientY);
            return;
          }
          lastTapRef.current = { time: now, x: event.clientX, y: event.clientY };
        } else {
          lastTapRef.current = null;
        }
      }
    },
    [handleDoubleTapAt, requestClose],
  );

  // The stage captures the pointer, so the browser sends click / dblclick to the stage even when the pointer is on the image.
  // `event.target` therefore cannot tell the image from the backdrop: compare the point with the image's box instead.
  const isOnImage = useCallback((clientX: number, clientY: number) => {
    const rect = imgRef.current?.getBoundingClientRect();
    return !!rect && clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom;
  }, []);

  const handleStageClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (performance.now() < suppressClickUntilRef.current) {
        return;
      }
      // Close only when the press both started and ended on the backdrop.
      if (pressStartedOnImageRef.current || isOnImage(event.clientX, event.clientY)) return;
      requestClose();
    },
    [isOnImage, requestClose],
  );

  const handleStageDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (performance.now() - lastTouchDoubleTapAtRef.current < 450) {
        return;
      }
      if (!isOnImage(event.clientX, event.clientY)) return;
      handleDoubleTapAt(event.clientX, event.clientY);
    },
    [handleDoubleTapAt, isOnImage],
  );

  const handleShare = useCallback(async () => {
    if (sharing) return;
    setSharing(true);
    setShareFailed(false);
    try {
      // The file is kept once read. If reading took so long that the browser no longer accepts the tap as the reason
      // to share (Safari), the share fails this time and the next tap shares at once from the kept file.
      let file = shareFileRef.current;
      if (!file) {
        const response = await fetch(image.src, { credentials: "same-origin" });
        if (!response.ok) throw new Error("image request failed");
        const blob = await response.blob();
        file = new File([blob], image.downloadName, { type: blob.type || image.mimeType || "image/png" });
        shareFileRef.current = file;
      }
      if (!navigator.canShare?.({ files: [file] })) throw new Error("cannot share this file");
      await navigator.share({ files: [file] });
    } catch (error) {
      // Closing the share sheet without choosing is not a failure.
      if (error instanceof DOMException && error.name === "AbortError") return;
      setShareFailed(true);
    } finally {
      setSharing(false);
    }
  }, [image.downloadName, image.mimeType, image.src, sharing]);

  const zoomed = isZoomed(transform.scale);
  const atMinZoom = transform.scale <= IMAGE_VIEWER_MIN_SCALE + 0.01;
  const atMaxZoom = transform.scale >= maxScale - 0.01;
  const displayPercent = naturalScalePercent(transform.scale, natural, fitted);
  const dragDistance = Math.hypot(drag.x, drag.y);
  const draggingDismiss = drag.y > 0 || drag.x !== 0;
  const dismissScale = draggingDismiss ? dismissScaleForDrag(drag.x, drag.y, viewport.height) : 1;
  const backdropOpacity = draggingDismiss ? backdropOpacityForDrag(dragDistance, viewport.height) : 1;
  const controlsOpacity = draggingDismiss ? Math.max(0, 1 - dragDistance / 120) : 1;

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={image.alt || t("Generated image")}
      data-state={phase}
      className="image-viewer"
    >
      <div
        className={`image-viewer-backdrop${animating ? " is-animating" : ""}`}
        style={draggingDismiss ? { opacity: backdropOpacity } : undefined}
        aria-hidden="true"
      />
      <div
        ref={stageRef}
        className={`image-viewer-stage${zoomed ? " is-zoomed" : ""}`}
        onPointerDown={handleStagePointerDown}
        onPointerMove={handleStagePointerMove}
        onPointerUp={handleStagePointerEnd}
        onPointerCancel={handleStagePointerEnd}
        onClick={handleStageClick}
        onDoubleClick={handleStageDoubleClick}
      >
        <div className="image-viewer-frame">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            ref={imgRef}
            src={image.src}
            alt={image.alt || t("Generated image")}
            draggable={false}
            data-loaded={natural.width > 0 ? "true" : undefined}
            className={`image-viewer-img${animating ? " is-animating" : ""}`}
            style={{
              transform: `translate3d(${transform.x + drag.x}px, ${transform.y + drag.y}px, 0) scale(${transform.scale * dismissScale})`,
            }}
            onLoad={(event) => {
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setNatural({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
          />
        </div>
      </div>

      {isDesktop ? (
        <div
          className={`image-viewer-bar image-viewer-bar-desktop${animating ? " is-animating" : ""}`}
          style={draggingDismiss ? { opacity: controlsOpacity } : undefined}
        >
          <div className="image-viewer-zoom-pill">
            <button
              type="button"
              className="image-viewer-zoom-btn"
              aria-label={t("Zoom out")}
              title={t("Zoom out")}
              disabled={atMinZoom}
              onClick={() => zoomStep(1 / KEYBOARD_ZOOM_FACTOR)}
            >
              <Minus size={15} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="image-viewer-zoom-pct"
              aria-label={t("Fit to screen")}
              title={t("Fit to screen")}
              onClick={resetToFit}
            >
              {displayPercent}%
            </button>
            <button
              type="button"
              className="image-viewer-zoom-btn"
              aria-label={t("Zoom in")}
              title={t("Zoom in")}
              disabled={atMaxZoom}
              onClick={() => zoomStep(KEYBOARD_ZOOM_FACTOR)}
            >
              <Plus size={15} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
          <a
            href={image.src}
            download={image.downloadName}
            className="image-viewer-pill-icon"
            aria-label={t("Download image")}
            title={t("Download image")}
          >
            <Download size={18} strokeWidth={1.9} aria-hidden="true" />
          </a>
          {showShare && (
            <button
              type="button"
              className="image-viewer-pill-share"
              disabled={sharing}
              onClick={() => void handleShare()}
            >
              <Share size={16} strokeWidth={1.9} aria-hidden="true" />
              <span>{t("Share")}</span>
            </button>
          )}
          <button
            ref={closeButtonRef}
            type="button"
            className="image-viewer-pill-icon"
            aria-label={t("Close")}
            title={t("Close")}
            onClick={requestClose}
          >
            <X size={18} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      ) : (
        <div
          className={`image-viewer-bar image-viewer-bar-phone${animating ? " is-animating" : ""}`}
          style={draggingDismiss ? { opacity: controlsOpacity } : undefined}
        >
          <button
            ref={closeButtonRef}
            type="button"
            className="image-viewer-circle"
            aria-label={t("Close")}
            title={t("Close")}
            onClick={requestClose}
          >
            <X size={20} strokeWidth={2} aria-hidden="true" />
          </button>
          <div className="image-viewer-actions">
            <a
              href={image.src}
              download={image.downloadName}
              className="image-viewer-circle"
              aria-label={t("Download image")}
              title={t("Download image")}
            >
              <Download size={20} strokeWidth={2} aria-hidden="true" />
            </a>
            {showShare && (
              <button
                type="button"
                className="image-viewer-share"
                disabled={sharing}
                onClick={() => void handleShare()}
              >
                {t("Share")}
              </button>
            )}
          </div>
        </div>
      )}
      {shareFailed && (
        <p role="alert" className="image-viewer-alert">{t("Something went wrong. Try again.")}</p>
      )}
    </div>,
    document.body,
  );
}
