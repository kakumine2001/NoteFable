import { describe, expect, it } from "vitest";
import {
  IDENTITY_TRANSFORM,
  IMAGE_VIEWER_DOUBLE_TAP_SCALE,
  IMAGE_VIEWER_MAX_SCALE,
  IMAGE_VIEWER_MIN_SCALE,
  backdropOpacityForDrag,
  clampScale,
  clampTransform,
  computeFittedSize,
  dismissScaleForDrag,
  isDismissDragDirection,
  isZoomed,
  maxPanOffset,
  maxScaleForImage,
  naturalScalePercent,
  panTransform,
  shouldDismissVerticalDrag,
  snapPinchReleaseScale,
  toggleDoubleTapZoom,
  zoomAtPoint,
} from "@/lib/image-viewer";

describe("image-viewer math", () => {
  const viewport = { width: 400, height: 800 };
  const squareFitted = computeFittedSize({ width: 1024, height: 1024 }, viewport);

  it("computes contained fitted dimensions without cropping", () => {
    expect(squareFitted).toEqual({ width: 400, height: 400 });
    expect(computeFittedSize({ width: 1600, height: 800 }, { width: 400, height: 800 })).toEqual({
      width: 400,
      height: 200,
    });
    const tall = computeFittedSize({ width: 600, height: 1800 }, { width: 400, height: 800 });
    expect(tall.width).toBeCloseTo(800 / 3, 5);
    expect(tall.height).toBeCloseTo(800, 5);
    expect(computeFittedSize({ width: 0, height: 100 }, viewport)).toEqual({ width: 0, height: 0 });
    // With allowUpscale=false (matching CSS width/height:auto + max-width/max-height), small images stay at natural size.
    expect(computeFittedSize({ width: 300, height: 300 }, { width: 1200, height: 700 }, false)).toEqual({
      width: 300,
      height: 300,
    });
    expect(computeFittedSize({ width: 1024, height: 1024 }, { width: 1200, height: 700 }, false)).toEqual({
      width: 700,
      height: 700,
    });
  });

  it("clamps scale to [1, 5]", () => {
    expect(clampScale(0.2)).toBe(IMAGE_VIEWER_MIN_SCALE);
    expect(clampScale(1)).toBe(1);
    expect(clampScale(2.5)).toBe(2.5);
    expect(clampScale(9)).toBe(IMAGE_VIEWER_MAX_SCALE);
    expect(clampScale(Number.NaN)).toBe(IMAGE_VIEWER_MIN_SCALE);
    expect(isZoomed(1)).toBe(false);
    expect(isZoomed(1.005)).toBe(false);
    expect(isZoomed(1.2)).toBe(true);
  });

  it("computes pan bounds so the image never leaves viewport edges", () => {
    // At 1x: 400x400 inside 400x800 -> no pan allowed.
    expect(maxPanOffset(squareFitted, viewport, 1)).toEqual({ x: 0, y: 0 });
    // At 1.5x: 600x600 inside 400x800 -> x can pan +/-100, y still fits inside 800 so 0.
    expect(maxPanOffset(squareFitted, viewport, 1.5)).toEqual({ x: 100, y: 0 });
    // At 2.5x: 1000x1000 inside 400x800 -> x +/-300, y +/-100.
    expect(maxPanOffset(squareFitted, viewport, 2.5)).toEqual({ x: 300, y: 100 });
  });

  it("clamps pan offsets and snaps near-1x back to identity", () => {
    expect(clampTransform({ scale: 1.005, x: 50, y: -40 }, squareFitted, viewport)).toEqual(IDENTITY_TRANSFORM);
    expect(clampTransform({ scale: 2.5, x: 999, y: -999 }, squareFitted, viewport)).toEqual({
      scale: 2.5,
      x: 300,
      y: -100,
    });
  });

  it("pans only while zoomed", () => {
    expect(panTransform(IDENTITY_TRANSFORM, { x: 40, y: 40 }, squareFitted, viewport)).toEqual(IDENTITY_TRANSFORM);
    expect(panTransform({ scale: 2.5, x: 0, y: 0 }, { x: 120, y: -150 }, squareFitted, viewport)).toEqual({
      scale: 2.5,
      x: 120,
      y: -100,
    });
  });

  it("zooms around the focal point and respects clamping", () => {
    // Focal point at (100, 0) from center; zooming 1x -> 2x keeps image point (100, 0) under (100, 0):
    // x = 100 - 100 * 2 = -100 (within +/-200 bound at 2x for 400x400 in 400x800).
    const zoomed = zoomAtPoint(IDENTITY_TRANSFORM, 2, { x: 100, y: 0 }, squareFitted, viewport);
    expect(zoomed).toEqual({ scale: 2, x: -100, y: 0 });

    // Pinching with simultaneous centroid movement shifts accordingly.
    const pinched = zoomAtPoint(zoomed, 3, { x: 100, y: 0 }, squareFitted, viewport, { x: 120, y: 20 });
    // imageX = (100 - (-100)) / 2 = 100; x = 120 - 100 * 3 = -180 (within +/-400 bound).
    // imageY = 0; y = 20 (within +/-200 bound at 3x: (1200-800)/2 = 200).
    expect(pinched).toEqual({ scale: 3, x: -180, y: 20 });
  });

  it("toggles double-tap between 1x and 2.5x centered on tap point", () => {
    const zoomed = toggleDoubleTapZoom(IDENTITY_TRANSFORM, { x: 80, y: 40 }, squareFitted, viewport);
    expect(zoomed.scale).toBe(IMAGE_VIEWER_DOUBLE_TAP_SCALE);
    // x = 80 - 80 * 2.5 = -120 (within +/-300)
    // y = 40 - 40 * 2.5 = -60 (within +/-100)
    expect(zoomed.x).toBeCloseTo(-120, 5);
    expect(zoomed.y).toBeCloseTo(-60, 5);

    const reset = toggleDoubleTapZoom(zoomed, { x: 0, y: 0 }, squareFitted, viewport);
    expect(reset).toEqual(IDENTITY_TRANSFORM);
  });

  it("computes backdrop opacity and dismiss threshold for vertical drag", () => {
    expect(backdropOpacityForDrag(0, 800)).toBe(1);
    expect(backdropOpacityForDrag(180, 800)).toBeLessThan(0.7);
    expect(backdropOpacityForDrag(1000, 800)).toBeCloseTo(0.15, 5);

    expect(shouldDismissVerticalDrag(40, 100, 800)).toBe(false);
    expect(shouldDismissVerticalDrag(120, 0, 800)).toBe(true);
    expect(shouldDismissVerticalDrag(30, 800, 800)).toBe(true);
    expect(shouldDismissVerticalDrag(-150, -800, 800, true)).toBe(false);
    expect(shouldDismissVerticalDrag(-150, -800, 800, false)).toBe(true);

    expect(isDismissDragDirection(0, 20, true)).toBe(true);
    expect(isDismissDragDirection(25, 20, true)).toBe(true);
    expect(isDismissDragDirection(50, 10, true)).toBe(false);
    expect(isDismissDragDirection(0, -20, true)).toBe(false);
    expect(isDismissDragDirection(20, -20, false)).toBe(true);

    expect(dismissScaleForDrag(0, 0, 800)).toBe(1);
    expect(dismissScaleForDrag(60, 180, 800)).toBeLessThan(0.95);
    expect(dismissScaleForDrag(0, 1000, 800)).toBeCloseTo(0.78, 5);

    expect(snapPinchReleaseScale(1.03)).toBe(1);
    expect(snapPinchReleaseScale(1.05)).toBe(1);
    expect(snapPinchReleaseScale(1.2)).toBe(1.2);
  });

  it("computes desktop max scale (400% natural or 5x fit) and natural percentage", () => {
    // 1024x1024 fitted into 400x400 -> natural 400% is 4096/400 = 10.24x fit (> 5x).
    expect(maxScaleForImage({ width: 1024, height: 1024 }, { width: 400, height: 400 })).toBeCloseTo(10.24, 5);
    // Small 200x200 image fitted into 400x400 -> natural 400% is 2x fit, so 5x fit wins.
    expect(maxScaleForImage({ width: 200, height: 200 }, { width: 400, height: 400 })).toBe(5);
    // Phone mode caps at 5x fit.
    expect(maxScaleForImage({ width: 1024, height: 1024 }, { width: 400, height: 400 }, false)).toBe(5);
    // Percentage relative to natural size: 706 / 1024 ≈ 69% at fit (scale = 1).
    expect(naturalScalePercent(1, { width: 1024, height: 1024 }, { width: 706, height: 706 })).toBe(69);
    expect(naturalScalePercent(2, { width: 1024, height: 1024 }, { width: 706, height: 706 })).toBe(138);
  });
});
