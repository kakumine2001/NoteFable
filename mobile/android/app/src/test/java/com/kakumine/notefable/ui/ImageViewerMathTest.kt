package com.kakumine.notefable.ui

import com.kakumine.notefable.data.ImageSaver
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageViewerMathTest {
    private val viewport = ViewerSize(400f, 800f)
    private val squareFitted = ImageViewerMath.computeFittedSize(ViewerSize(1024f, 1024f), viewport)

    @Test
    fun `computeFittedSize fits image inside viewport without cropping`() {
        assertEquals(400f, squareFitted.width, 0.01f)
        assertEquals(400f, squareFitted.height, 0.01f)

        val wide = ImageViewerMath.computeFittedSize(ViewerSize(1600f, 800f), viewport)
        assertEquals(400f, wide.width, 0.01f)
        assertEquals(200f, wide.height, 0.01f)

        val tall = ImageViewerMath.computeFittedSize(ViewerSize(600f, 1800f), viewport)
        assertEquals(800f / 3f, tall.width, 0.01f)
        assertEquals(800f, tall.height, 0.01f)

        assertEquals(ViewerSize(0f, 0f), ImageViewerMath.computeFittedSize(ViewerSize(0f, 100f), viewport))
    }

    @Test
    fun `clampScale restricts range to 1x through 5x`() {
        assertEquals(1f, ImageViewerMath.clampScale(0.2f), 0.001f)
        assertEquals(2.5f, ImageViewerMath.clampScale(2.5f), 0.001f)
        assertEquals(5f, ImageViewerMath.clampScale(12f), 0.001f)
        assertEquals(1f, ImageViewerMath.clampScale(Float.NaN), 0.001f)
        assertFalse(ImageViewerMath.isZoomed(1f))
        assertFalse(ImageViewerMath.isZoomed(1.005f))
        assertTrue(ImageViewerMath.isZoomed(1.2f))
    }

    @Test
    fun `pan bounds prevent image from leaving viewport edges`() {
        val at1x = ImageViewerMath.maxPanOffset(squareFitted, viewport, 1f)
        assertEquals(0f, at1x.x, 0.01f)
        assertEquals(0f, at1x.y, 0.01f)

        val at1_5x = ImageViewerMath.maxPanOffset(squareFitted, viewport, 1.5f)
        assertEquals(100f, at1_5x.x, 0.01f)
        assertEquals(0f, at1_5x.y, 0.01f)

        val at2_5x = ImageViewerMath.maxPanOffset(squareFitted, viewport, 2.5f)
        assertEquals(300f, at2_5x.x, 0.01f)
        assertEquals(100f, at2_5x.y, 0.01f)
    }

    @Test
    fun `pan only works while zoomed and clamps to viewport edges`() {
        assertEquals(
            ImageViewerMath.Identity,
            ImageViewerMath.panTransform(ImageViewerMath.Identity, ViewerOffset(50f, 50f), squareFitted, viewport),
        )
        val panned = ImageViewerMath.panTransform(
            ViewerTransform(2.5f, 0f, 0f),
            ViewerOffset(120f, -250f),
            squareFitted,
            viewport,
        )
        assertEquals(2.5f, panned.scale, 0.001f)
        assertEquals(120f, panned.x, 0.01f)
        assertEquals(-100f, panned.y, 0.01f)
    }

    @Test
    fun `zoomAtPoint anchors focal point and handles centroid translation`() {
        val zoomed = ImageViewerMath.zoomAtPoint(
            ImageViewerMath.Identity,
            2f,
            ViewerOffset(100f, 0f),
            squareFitted,
            viewport,
        )
        assertEquals(2f, zoomed.scale, 0.001f)
        assertEquals(-100f, zoomed.x, 0.01f)
        assertEquals(0f, zoomed.y, 0.01f)

        val pinched = ImageViewerMath.zoomAtPoint(
            zoomed,
            3f,
            ViewerOffset(100f, 0f),
            squareFitted,
            viewport,
            ViewerOffset(120f, 20f),
        )
        assertEquals(3f, pinched.scale, 0.001f)
        assertEquals(-180f, pinched.x, 0.01f)
        assertEquals(20f, pinched.y, 0.01f)
    }

    @Test
    fun `toggleDoubleTapZoom switches between 1x and 2_5x centered on tap`() {
        val zoomed = ImageViewerMath.toggleDoubleTapZoom(
            ImageViewerMath.Identity,
            ViewerOffset(80f, 40f),
            squareFitted,
            viewport,
        )
        assertEquals(2.5f, zoomed.scale, 0.001f)
        assertEquals(-120f, zoomed.x, 0.01f)
        assertEquals(-60f, zoomed.y, 0.01f)

        val reset = ImageViewerMath.toggleDoubleTapZoom(zoomed, ViewerOffset(0f, 0f), squareFitted, viewport)
        assertEquals(ImageViewerMath.Identity, reset)
    }

    @Test
    fun `vertical drag backdrop alpha and dismiss threshold`() {
        assertEquals(1f, ImageViewerMath.backdropAlphaForDrag(0f, 800f), 0.001f)
        assertTrue(ImageViewerMath.backdropAlphaForDrag(180f, 800f) < 0.7f)
        assertEquals(0.15f, ImageViewerMath.backdropAlphaForDrag(1000f, 800f), 0.001f)

        assertFalse(ImageViewerMath.shouldDismissVerticalDrag(40f, 100f, 800f))
        assertTrue(ImageViewerMath.shouldDismissVerticalDrag(120f, 0f, 800f))
        assertTrue(ImageViewerMath.shouldDismissVerticalDrag(-120f, 0f, 800f))
        assertTrue(ImageViewerMath.shouldDismissVerticalDrag(30f, 800f, 800f))
        assertFalse(ImageViewerMath.shouldDismissVerticalDrag(-150f, -800f, 800f, downwardOnly = true))

        assertTrue(ImageViewerMath.isDismissDragDirection(0f, 20f, downwardOnly = false))
        assertTrue(ImageViewerMath.isDismissDragDirection(25f, 20f, downwardOnly = false))
        assertTrue(ImageViewerMath.isDismissDragDirection(-25f, -20f, downwardOnly = false))
        assertFalse(ImageViewerMath.isDismissDragDirection(50f, 10f, downwardOnly = false))
        assertFalse(ImageViewerMath.isDismissDragDirection(0f, -20f, downwardOnly = true))

        assertEquals(1f, ImageViewerMath.dismissScaleForDrag(0f, 0f, 800f), 0.001f)
        assertTrue(ImageViewerMath.dismissScaleForDrag(60f, 180f, 800f) < 0.95f)
        assertEquals(0.78f, ImageViewerMath.dismissScaleForDrag(0f, 1000f, 800f), 0.001f)

        assertEquals(1f, ImageViewerMath.snapPinchReleaseScale(1.03f), 0.001f)
        assertEquals(1f, ImageViewerMath.snapPinchReleaseScale(1.05f), 0.001f)
        assertEquals(1.2f, ImageViewerMath.snapPinchReleaseScale(1.2f), 0.001f)
    }

    @Test
    fun `sniffMimeType identifies PNG JPEG GIF WebP from header bytes`() {
        assertEquals("image/png", ImageSaver.sniffMimeType(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D)))
        assertEquals("image/jpeg", ImageSaver.sniffMimeType(byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte(), 0xE0.toByte())))
        assertEquals("image/gif", ImageSaver.sniffMimeType(byteArrayOf(0x47, 0x49, 0x46, 0x38, 0x39, 0x61)))
        assertEquals(
            "image/webp",
            ImageSaver.sniffMimeType(byteArrayOf(0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50)),
        )
        assertNull(ImageSaver.sniffMimeType(byteArrayOf(1, 2, 3)))
    }
}
