package com.kakumine.notefable.ui

import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min

/** 纯 Kotlin 缩放 / 平移 / 边界约束与下拉关闭计算（与网页 `src/lib/image-viewer.ts` 一致，便于 JVM 单元测试）。 */
data class ViewerSize(val width: Float, val height: Float)
data class ViewerOffset(val x: Float, val y: Float)
data class ViewerTransform(val scale: Float = 1f, val x: Float = 0f, val y: Float = 0f)

object ImageViewerMath {
    const val MIN_SCALE = 1f
    const val MAX_SCALE = 5f
    const val DOUBLE_TAP_SCALE = 2.5f
    const val ZOOM_EPSILON = 0.01f
    const val PINCH_SNAP_SCALE = 1.05f
    const val DISMISS_DISTANCE_PX = 110f
    const val DISMISS_VELOCITY_PX_PER_SEC = 650f
    const val DISMISS_SLOPE = 0.6f

    val Identity = ViewerTransform(1f, 0f, 0f)

    fun clampScale(scale: Float): Float {
        if (!scale.isFinite()) return MIN_SCALE
        return scale.coerceIn(MIN_SCALE, MAX_SCALE)
    }

    fun isZoomed(scale: Float): Boolean = scale.isFinite() && scale > MIN_SCALE + ZOOM_EPSILON

    /** 双指捏合回到接近 1× 时自动吸附到 1×，避免残留极小倍率导致下滑关闭失效。 */
    fun snapPinchReleaseScale(scale: Float): Float {
        val clamped = clampScale(scale)
        return if (clamped <= PINCH_SNAP_SCALE) MIN_SCALE else clamped
    }

    /** 1× 下单指拖动是否应进入跟手关闭（允许自然的单手斜向滑动）。 */
    fun isDismissDragDirection(dx: Float, dy: Float, downwardOnly: Boolean = false): Boolean {
        if (!dx.isFinite() || !dy.isFinite()) return false
        if (downwardOnly && dy <= 0f) return false
        val ay = abs(dy)
        return ay > 0f && ay >= abs(dx) * DISMISS_SLOPE
    }

    /** 1× 拖动关闭时图片随位移平滑微缩（1.0 → 0.78）。 */
    fun dismissScaleForDrag(dragX: Float, dragY: Float, viewportHeight: Float): Float {
        if (!dragX.isFinite() || !dragY.isFinite() || !viewportHeight.isFinite() || viewportHeight <= 0f) return 1f
        val distance = hypot(dragX, dragY)
        val range = max(1f, viewportHeight * 0.45f)
        val ratio = min(1f, distance / range)
        return max(0.78f, 1f - ratio * 0.22f)
    }

    /** 1× 下等比放入视口（不裁剪）后的显示尺寸。 */
    fun computeFittedSize(natural: ViewerSize, viewport: ViewerSize): ViewerSize {
        if (!natural.width.isFinite() || !natural.height.isFinite() ||
            !viewport.width.isFinite() || !viewport.height.isFinite() ||
            natural.width <= 0f || natural.height <= 0f ||
            viewport.width <= 0f || viewport.height <= 0f
        ) {
            return ViewerSize(0f, 0f)
        }
        val factor = min(viewport.width / natural.width, viewport.height / natural.height)
        return ViewerSize(natural.width * factor, natural.height * factor)
    }

    /** 当前倍率下允许偏离中心的最大位移，保证图片四边不会离开视口边界。 */
    fun maxPanOffset(fitted: ViewerSize, viewport: ViewerSize, scale: Float): ViewerOffset {
        val s = clampScale(scale)
        return ViewerOffset(
            x = max(0f, (fitted.width * s - viewport.width) / 2f),
            y = max(0f, (fitted.height * s - viewport.height) / 2f),
        )
    }

    fun clampTransform(transform: ViewerTransform, fitted: ViewerSize, viewport: ViewerSize): ViewerTransform {
        val scale = clampScale(transform.scale)
        if (!isZoomed(scale)) return Identity
        val maxOffset = maxPanOffset(fitted, viewport, scale)
        val x = if (transform.x.isFinite()) transform.x else 0f
        val y = if (transform.y.isFinite()) transform.y else 0f
        return ViewerTransform(
            scale = scale,
            x = x.coerceIn(-maxOffset.x, maxOffset.x),
            y = y.coerceIn(-maxOffset.y, maxOffset.y),
        )
    }

    /**
     * 以视口中心为原点的焦点坐标 [focal] 缩放到 [targetScale]，并保持该图像点对齐到 [nextFocal]。
     */
    fun zoomAtPoint(
        current: ViewerTransform,
        targetScale: Float,
        focal: ViewerOffset,
        fitted: ViewerSize,
        viewport: ViewerSize,
        nextFocal: ViewerOffset = focal,
    ): ViewerTransform {
        val s0 = clampScale(current.scale)
        val s1 = clampScale(targetScale)
        if (!isZoomed(s1)) return Identity
        val imageX = (focal.x - current.x) / s0
        val imageY = (focal.y - current.y) / s0
        return clampTransform(
            ViewerTransform(
                scale = s1,
                x = nextFocal.x - imageX * s1,
                y = nextFocal.y - imageY * s1,
            ),
            fitted = fitted,
            viewport = viewport,
        )
    }

    /** 仅在放大状态下平移；1× 锁在原点。 */
    fun panTransform(
        current: ViewerTransform,
        delta: ViewerOffset,
        fitted: ViewerSize,
        viewport: ViewerSize,
    ): ViewerTransform {
        if (!isZoomed(current.scale)) return Identity
        return clampTransform(
            ViewerTransform(
                scale = current.scale,
                x = current.x + delta.x,
                y = current.y + delta.y,
            ),
            fitted = fitted,
            viewport = viewport,
        )
    }

    /** 双击在 1× 与 2.5×（以点击点为中心）之间切换。 */
    fun toggleDoubleTapZoom(
        current: ViewerTransform,
        tapFocal: ViewerOffset,
        fitted: ViewerSize,
        viewport: ViewerSize,
    ): ViewerTransform {
        if (isZoomed(current.scale)) return Identity
        return zoomAtPoint(
            current = Identity,
            targetScale = DOUBLE_TAP_SCALE,
            focal = tapFocal,
            fitted = fitted,
            viewport = viewport,
        )
    }

    /** 1× 纵向拖动关闭时，背景黑幕随拖动距离平滑变淡。 */
    fun backdropAlphaForDrag(dragY: Float, viewportHeight: Float): Float {
        if (!dragY.isFinite() || !viewportHeight.isFinite() || viewportHeight <= 0f) return 1f
        val range = max(1f, viewportHeight * 0.45f)
        val ratio = min(1f, abs(dragY) / range)
        return max(0.15f, 1f - ratio * 0.85f)
    }

    /** 1× 纵向拖动松手时是否满足关闭条件（距离阈值或同向甩动速度）。 */
    fun shouldDismissVerticalDrag(
        dragY: Float,
        velocityY: Float,
        viewportHeight: Float,
        downwardOnly: Boolean = false,
        distanceThresholdPx: Float = DISMISS_DISTANCE_PX,
        velocityThresholdPxPerSec: Float = DISMISS_VELOCITY_PX_PER_SEC,
    ): Boolean {
        if (!dragY.isFinite() || !velocityY.isFinite()) return false
        if (downwardOnly && dragY <= 0f) return false
        val distance = abs(dragY)
        val directionalVelocity = if (dragY >= 0f) velocityY else -velocityY
        val safeHeight = if (viewportHeight.isFinite() && viewportHeight > 0f) viewportHeight else 800f
        val threshold = min(distanceThresholdPx, max(distanceThresholdPx * 0.65f, safeHeight * 0.16f))
        return distance >= threshold || (distance >= 24f && directionalVelocity >= velocityThresholdPxPerSec)
    }
}
