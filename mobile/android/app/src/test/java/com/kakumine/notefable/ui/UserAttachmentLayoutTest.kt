package com.kakumine.notefable.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class UserAttachmentLayoutTest {
    @Test
    fun modesAndCornerRadiiMatchSpec() {
        assertEquals(UserAttachmentLayout.ImageGridMode.SINGLE, UserAttachmentLayout.imageGridMode(1))
        assertEquals(UserAttachmentLayout.ImageGridMode.PAIR, UserAttachmentLayout.imageGridMode(2))
        assertEquals(UserAttachmentLayout.ImageGridMode.GRID, UserAttachmentLayout.imageGridMode(3))
        assertEquals(18f, UserAttachmentLayout.imageCornerRadiusDp(1), 0.01f)
        assertEquals(16f, UserAttachmentLayout.imageCornerRadiusDp(2), 0.01f)
        assertEquals(14f, UserAttachmentLayout.imageCornerRadiusDp(5), 0.01f)
    }

    @Test
    fun bubbleMaxWidthClampsAcrossWidths() {
        assertEquals(345f * 0.82f, UserAttachmentLayout.bubbleMaxWidthDp(345f), 0.05f)
        assertEquals(560f, UserAttachmentLayout.bubbleMaxWidthDp(760f), 0.01f)
        assertEquals(200f, UserAttachmentLayout.bubbleMaxWidthDp(220f), 0.01f)
        assertEquals(180f, UserAttachmentLayout.bubbleMaxWidthDp(180f), 0.01f)
    }

    @Test
    fun singleImagePreservesOrientationAndClampsExtremes() {
        val loading = UserAttachmentLayout.singleImageSizeDp(null, null, 345f)
        assertEquals(200f, loading.widthDp, 0.01f)
        assertEquals(200f, loading.heightDp, 0.01f)

        val portrait = UserAttachmentLayout.singleImageSizeDp(900, 1200, 345f)
        assertEquals(195f, portrait.widthDp, 0.01f)
        assertEquals(260f, portrait.heightDp, 0.01f)

        val landscape = UserAttachmentLayout.singleImageSizeDp(1600, 900, 345f)
        assertEquals(240f, landscape.widthDp, 0.01f)
        assertEquals(135f, landscape.heightDp, 0.01f)

        val panorama = UserAttachmentLayout.singleImageSizeDp(3000, 300, 345f)
        assertEquals(240f, panorama.widthDp, 0.01f)
        assertEquals(120f, panorama.heightDp, 0.01f)
    }

    @Test
    fun multiImageTileSidesStayInRange() {
        val pair = UserAttachmentLayout.multiImageSideDp(2, 345f)
        assertTrue(pair in 108f..132f)
        val grid = UserAttachmentLayout.multiImageSideDp(4, 345f)
        assertTrue(grid in 84f..104f)
    }
}
