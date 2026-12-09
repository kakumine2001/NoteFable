package com.kakumine.notefable.ui

import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * 用户消息里图片附件与气泡的排版规则（与网页及 iOS `UserAttachmentLayout` 对齐）。
 */
internal object UserAttachmentLayout {
    enum class ImageGridMode {
        SINGLE,
        PAIR,
        GRID,
    }

    data class CardSizeDp(val widthDp: Float, val heightDp: Float)

    fun imageGridMode(count: Int): ImageGridMode = when {
        count <= 1 -> ImageGridMode.SINGLE
        count == 2 -> ImageGridMode.PAIR
        else -> ImageGridMode.GRID
    }

    fun imageCornerRadiusDp(count: Int): Float = when (imageGridMode(count)) {
        ImageGridMode.SINGLE -> 18f
        ImageGridMode.PAIR -> 16f
        ImageGridMode.GRID -> 14f
    }

    fun bubbleMaxWidthDp(columnWidthDp: Float): Float {
        if (!columnWidthDp.isFinite() || columnWidthDp <= 0f) return 300f
        val clamped = min(560f, columnWidthDp * 0.82f)
        return min(columnWidthDp, max(200f, clamped))
    }

    fun singleImageSizeDp(naturalWidth: Int?, naturalHeight: Int?, columnWidthDp: Float): CardSizeDp {
        val safeColumn = if (columnWidthDp.isFinite() && columnWidthDp > 0f) columnWidthDp else 360f
        val maxWidth = min(240f, max(160f, safeColumn * 0.72f))
        val maxHeight = 260f
        val minSide = min(120f, maxWidth)

        if (naturalWidth == null || naturalHeight == null || naturalWidth <= 0 || naturalHeight <= 0) {
            val placeholder = min(200f, maxWidth)
            return CardSizeDp(placeholder, placeholder)
        }

        val aspect = naturalWidth.toFloat() / naturalHeight.toFloat()
        var width: Float
        var height: Float
        if (aspect >= 1f) {
            width = maxWidth
            height = width / aspect
            if (height > maxHeight) {
                height = maxHeight
                width = height * aspect
            }
        } else {
            height = maxHeight
            width = height * aspect
            if (width > maxWidth) {
                width = maxWidth
                height = width / aspect
            }
        }

        width = min(maxWidth, max(minSide, width)).roundToInt().toFloat()
        height = min(maxHeight, max(minSide, height)).roundToInt().toFloat()
        return CardSizeDp(width, height)
    }

    fun multiImageSideDp(count: Int, columnWidthDp: Float, spacingDp: Float = 6f): Float {
        val safeColumn = if (columnWidthDp.isFinite() && columnWidthDp > 0f) columnWidthDp else 360f
        return when (imageGridMode(count)) {
            ImageGridMode.SINGLE -> min(200f, max(160f, safeColumn * 0.72f)).roundToInt().toFloat()
            ImageGridMode.PAIR -> {
                val available = safeColumn * 0.84f - spacingDp
                min(132f, max(108f, floor(available / 2f)))
            }
            ImageGridMode.GRID -> {
                val available = safeColumn * 0.86f - spacingDp * 2f
                min(104f, max(84f, floor(available / 3f)))
            }
        }
    }
}
