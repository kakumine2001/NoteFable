// Full-screen image viewer transform, clamping, and swipe-dismiss math.
// Kept pure and DOM-free so unit tests cover every boundary and gesture calculation.

export const IMAGE_VIEWER_MIN_SCALE = 1;
export const IMAGE_VIEWER_MAX_SCALE = 5;
export const IMAGE_VIEWER_MAX_NATURAL_SCALE = 4;
export const IMAGE_VIEWER_DOUBLE_TAP_SCALE = 2.5;
export const IMAGE_VIEWER_ZOOM_EPSILON = 0.01;
export const IMAGE_VIEWER_PINCH_SNAP_SCALE = 1.05;
export const IMAGE_VIEWER_DISMISS_DISTANCE = 110;
export const IMAGE_VIEWER_DISMISS_VELOCITY = 650;
export const IMAGE_VIEWER_DISMISS_SLOPE = 0.6;

export type ViewerSize = { width: number; height: number };
export type ViewerPoint = { x: number; y: number };
export type ViewerTransform = { scale: number; x: number; y: number };

export const IDENTITY_TRANSFORM: ViewerTransform = { scale: 1, x: 0, y: 0 };

/**
 * Maximum zoom relative to fit: on desktop, 400% of natural image size or 5x fit,
 * whichever is larger; falls back to 5x fit when image dimensions are unavailable.
 */
export function maxScaleForImage(
  natural: ViewerSize,
  fitted: ViewerSize,
  allowNaturalUpscale = true,
): number {
  if (
    !allowNaturalUpscale ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(fitted.width) ||
    natural.width <= 0 ||
    fitted.width <= 0
  ) {
    return IMAGE_VIEWER_MAX_SCALE;
  }
  const naturalFourX = (IMAGE_VIEWER_MAX_NATURAL_SCALE * natural.width) / fitted.width;
  return Math.max(IMAGE_VIEWER_MAX_SCALE, naturalFourX);
}

/** Displayed zoom percentage relative to the image's natural pixel dimensions. */
export function naturalScalePercent(
  scale: number,
  natural: ViewerSize,
  fitted: ViewerSize,
): number {
  const safeScale = Number.isFinite(scale) && scale > 0 ? scale : 1;
  if (
    !Number.isFinite(natural.width) ||
    !Number.isFinite(fitted.width) ||
    natural.width <= 0 ||
    fitted.width <= 0
  ) {
    return Math.round(safeScale * 100);
  }
  return Math.max(1, Math.round((fitted.width / natural.width) * safeScale * 100));
}

export function clampScale(scale: number, maxScale = IMAGE_VIEWER_MAX_SCALE): number {
  if (!Number.isFinite(scale)) return IMAGE_VIEWER_MIN_SCALE;
  const ceiling = Number.isFinite(maxScale) && maxScale >= IMAGE_VIEWER_MIN_SCALE
    ? maxScale
    : IMAGE_VIEWER_MAX_SCALE;
  return Math.min(ceiling, Math.max(IMAGE_VIEWER_MIN_SCALE, scale));
}

export function isZoomed(scale: number): boolean {
  return Number.isFinite(scale) && scale > IMAGE_VIEWER_MIN_SCALE + IMAGE_VIEWER_ZOOM_EPSILON;
}

/** Computes the 1x fitted (contain) image size inside the viewport without cropping. */
export function computeFittedSize(
  natural: ViewerSize,
  viewport: ViewerSize,
  allowUpscale = true,
): ViewerSize {
  if (
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    natural.width <= 0 ||
    natural.height <= 0 ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return { width: 0, height: 0 };
  }
  const rawScale = Math.min(viewport.width / natural.width, viewport.height / natural.height);
  const scale = allowUpscale ? rawScale : Math.min(1, rawScale);
  return {
    width: natural.width * scale,
    height: natural.height * scale,
  };
}

/** Maximum allowed horizontal/vertical pan from center so the image never leaves viewport edges. */
export function maxPanOffset(
  fitted: ViewerSize,
  viewport: ViewerSize,
  scale: number,
  maxScale = IMAGE_VIEWER_MAX_SCALE,
): ViewerPoint {
  const s = clampScale(scale, maxScale);
  return {
    x: Math.max(0, (fitted.width * s - viewport.width) / 2),
    y: Math.max(0, (fitted.height * s - viewport.height) / 2),
  };
}

/** Clamps scale to [1, maxScale] and translation so the image never exposes empty gaps inside its edges. */
export function clampTransform(
  transform: ViewerTransform,
  fitted: ViewerSize,
  viewport: ViewerSize,
  maxScale = IMAGE_VIEWER_MAX_SCALE,
): ViewerTransform {
  const scale = clampScale(transform.scale, maxScale);
  if (!isZoomed(scale)) return IDENTITY_TRANSFORM;
  const max = maxPanOffset(fitted, viewport, scale, maxScale);
  const rawX = Number.isFinite(transform.x) ? transform.x : 0;
  const rawY = Number.isFinite(transform.y) ? transform.y : 0;
  return {
    scale,
    x: Math.min(max.x, Math.max(-max.x, rawX)),
    y: Math.min(max.y, Math.max(-max.y, rawY)),
  };
}

/**
 * Zooms to `targetScale`, keeping the image point under `focal` anchored at `nextFocal`
 * (both coordinates are relative to the viewport center).
 */
export function zoomAtPoint(
  current: ViewerTransform,
  targetScale: number,
  focal: ViewerPoint,
  fitted: ViewerSize,
  viewport: ViewerSize,
  nextFocal: ViewerPoint = focal,
  maxScale = IMAGE_VIEWER_MAX_SCALE,
): ViewerTransform {
  const s0 = clampScale(current.scale, maxScale);
  const s1 = clampScale(targetScale, maxScale);
  if (!isZoomed(s1)) return IDENTITY_TRANSFORM;
  const imageX = (focal.x - current.x) / s0;
  const imageY = (focal.y - current.y) / s0;
  return clampTransform(
    {
      scale: s1,
      x: nextFocal.x - imageX * s1,
      y: nextFocal.y - imageY * s1,
    },
    fitted,
    viewport,
    maxScale,
  );
}

/** Pans only while zoomed; at 1x stays locked at origin. */
export function panTransform(
  current: ViewerTransform,
  delta: ViewerPoint,
  fitted: ViewerSize,
  viewport: ViewerSize,
  maxScale = IMAGE_VIEWER_MAX_SCALE,
): ViewerTransform {
  if (!isZoomed(current.scale)) return IDENTITY_TRANSFORM;
  return clampTransform(
    {
      scale: current.scale,
      x: current.x + delta.x,
      y: current.y + delta.y,
    },
    fitted,
    viewport,
    maxScale,
  );
}

/** Double-tap / double-click toggles between 1x and 2.5x centered on the tapped point. */
export function toggleDoubleTapZoom(
  current: ViewerTransform,
  tapFocal: ViewerPoint,
  fitted: ViewerSize,
  viewport: ViewerSize,
  maxScale = IMAGE_VIEWER_MAX_SCALE,
): ViewerTransform {
  if (isZoomed(current.scale)) return IDENTITY_TRANSFORM;
  return zoomAtPoint(
    IDENTITY_TRANSFORM,
    IMAGE_VIEWER_DOUBLE_TAP_SCALE,
    tapFocal,
    fitted,
    viewport,
    tapFocal,
    maxScale,
  );
}

/** Snaps tiny residual pinch zoom near 1x back to 1x so swipe-to-dismiss is never silently blocked. */
export function snapPinchReleaseScale(scale: number, maxScale = IMAGE_VIEWER_MAX_SCALE): number {
  const clamped = clampScale(scale, maxScale);
  return clamped <= IMAGE_VIEWER_PINCH_SNAP_SCALE ? IMAGE_VIEWER_MIN_SCALE : clamped;
}

/** Whether a 1x single-finger drag vector should enter swipe-to-dismiss (allows natural diagonal thumb pulls). */
export function isDismissDragDirection(dx: number, dy: number, downwardOnly = true): boolean {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  if (downwardOnly && dy <= 0) return false;
  const ay = Math.abs(dy);
  return ay > 0 && ay >= Math.abs(dx) * IMAGE_VIEWER_DISMISS_SLOPE;
}

/** Scales the image gently down (1 -> 0.78) as the user drags to dismiss at 1x. */
export function dismissScaleForDrag(dragX: number, dragY: number, viewportHeight: number): number {
  if (!Number.isFinite(dragX) || !Number.isFinite(dragY) || !Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return 1;
  }
  const distance = Math.hypot(dragX, dragY);
  const range = Math.max(1, viewportHeight * 0.45);
  const ratio = Math.min(1, distance / range);
  return Math.max(0.78, 1 - ratio * 0.22);
}

/** Fades backdrop opacity smoothly as the user drags vertically to dismiss at 1x. */
export function backdropOpacityForDrag(dragY: number, viewportHeight: number): number {
  if (!Number.isFinite(dragY) || !Number.isFinite(viewportHeight) || viewportHeight <= 0) return 1;
  const range = Math.max(1, viewportHeight * 0.45);
  const ratio = Math.min(1, Math.abs(dragY) / range);
  return Math.max(0.15, 1 - ratio * 0.85);
}

/** Decides whether releasing a vertical drag at 1x dismisses the viewer. */
export function shouldDismissVerticalDrag(
  dragY: number,
  velocityY: number,
  viewportHeight: number,
  downwardOnly = true,
): boolean {
  if (!Number.isFinite(dragY) || !Number.isFinite(velocityY)) return false;
  if (downwardOnly && dragY <= 0) return false;
  const distance = Math.abs(dragY);
  const directionalVelocity = dragY >= 0 ? velocityY : -velocityY;
  const threshold = Math.min(
    IMAGE_VIEWER_DISMISS_DISTANCE,
    Math.max(72, (Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 800) * 0.16),
  );
  return distance >= threshold || (distance >= 24 && directionalVelocity >= IMAGE_VIEWER_DISMISS_VELOCITY);
}
