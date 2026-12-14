package com.kakumine.notefable.ui

/**
 * Chat / Workspace 切换两键的宽度（网页 `.notion-segmented` 的 `repeat(2, minmax(max-content, 1fr))`）。
 * 两边的名字都放得下一半时各占一半；一边比一半宽时它按自己的宽度、另一边拿剩下的；
 * 两边加起来都放不下时按各自宽度的比例分（文字自己省略）。iOS 是 `workspaceSegmentWidths`。
 */
internal fun segmentWidths(available: Int, first: Int, second: Int): Pair<Int, Int> {
    if (available <= 0) return 0 to 0
    val half = available / 2
    return when {
        first <= half && second <= half -> half to available - half
        first + second <= available -> if (first > half) first to available - first else available - second to second
        else -> {
            val firstShare = (available.toLong() * first / (first + second)).toInt()
            firstShare to available - firstShare
        }
    }
}

internal enum class WorkspaceSwitchOrientation { Horizontal, Stacked }

internal data class WorkspaceSwitchLayout(
    val orientation: WorkspaceSwitchOrientation,
    val firstWidth: Int,
    val secondWidth: Int,
)

/**
 * Chat / Workspace 切换的自适应布局决策：
 * - 两项在一行内能完整放下（`firstWidth + secondWidth <= availableWidth - gap`）时保持紧凑横向分段（沿用 [segmentWidths]）；
 * - 窄屏或无障碍大字号导致横向放不下时改为纵向双行堆叠，两项各占满可用宽度，不缩小用户字号、不省略标签。
 */
internal fun resolveWorkspaceSwitchLayout(
    availableWidth: Int,
    gap: Int,
    firstWidth: Int,
    secondWidth: Int,
): WorkspaceSwitchLayout {
    if (availableWidth <= 0) {
        return WorkspaceSwitchLayout(WorkspaceSwitchOrientation.Horizontal, 0, 0)
    }
    val horizontalAvailable = (availableWidth - gap.coerceAtLeast(0)).coerceAtLeast(0)
    if (firstWidth + secondWidth <= horizontalAvailable) {
        val (first, second) = segmentWidths(horizontalAvailable, firstWidth, secondWidth)
        return WorkspaceSwitchLayout(WorkspaceSwitchOrientation.Horizontal, first, second)
    }
    return WorkspaceSwitchLayout(WorkspaceSwitchOrientation.Stacked, availableWidth, availableWidth)
}
