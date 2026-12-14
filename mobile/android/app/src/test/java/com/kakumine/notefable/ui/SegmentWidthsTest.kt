package com.kakumine.notefable.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class SegmentWidthsTest {
    @Test
    fun splitsInHalfWhenBothNamesFit() {
        assertEquals(109 to 109, segmentWidths(218, 70, 100))
        // 奇数宽度时多出来的 1 给第二个。
        assertEquals(109 to 110, segmentWidths(219, 70, 100))
    }

    @Test
    fun widerNameTakesItsWidthAndTheOtherGetsTheRest() {
        // 日文「チャット｜ワークスペース」在抽屉里（14sp）：第二个比一半宽。
        assertEquals(90 to 128, segmentWidths(218, 86, 128))
        // 第一个比一半宽时同理。
        assertEquals(130 to 88, segmentWidths(218, 130, 60))
    }

    @Test
    fun sharesByWidthWhenNeitherLayoutFits() {
        val (first, second) = segmentWidths(200, 100, 300)
        assertEquals(50, first)
        assertEquals(150, second)
        assertEquals(0 to 0, segmentWidths(0, 10, 10))
    }

    @Test
    fun resolvesHorizontalWhenBothSegmentsFitWithGap() {
        val even = resolveWorkspaceSwitchLayout(availableWidth = 220, gap = 2, firstWidth = 70, secondWidth = 100)
        assertEquals(WorkspaceSwitchOrientation.Horizontal, even.orientation)
        assertEquals(109, even.firstWidth)
        assertEquals(109, even.secondWidth)

        val weighted = resolveWorkspaceSwitchLayout(availableWidth = 220, gap = 2, firstWidth = 86, secondWidth = 128)
        assertEquals(WorkspaceSwitchOrientation.Horizontal, weighted.orientation)
        assertEquals(90, weighted.firstWidth)
        assertEquals(128, weighted.secondWidth)
    }

    @Test
    fun resolvesStackedWhenCombinedWidthExceedsAvailable() {
        val stacked = resolveWorkspaceSwitchLayout(availableWidth = 266, gap = 2, firstWidth = 160, secondWidth = 240)
        assertEquals(WorkspaceSwitchOrientation.Stacked, stacked.orientation)
        assertEquals(266, stacked.firstWidth)
        assertEquals(266, stacked.secondWidth)
    }

    @Test
    fun resolvesHorizontalSafelyForZeroWidth() {
        val empty = resolveWorkspaceSwitchLayout(availableWidth = 0, gap = 2, firstWidth = 100, secondWidth = 100)
        assertEquals(WorkspaceSwitchOrientation.Horizontal, empty.orientation)
        assertEquals(0, empty.firstWidth)
        assertEquals(0, empty.secondWidth)
    }
}
