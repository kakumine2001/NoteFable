package com.kakumine.notefable.data

import com.kakumine.notefable.R
import com.kakumine.notefable.ui.filterProjectNotes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PageTitleTest {
    @Test fun blankAndSentinelArePlaceholderOnly() {
        for (title in listOf(null, "", "   ", "Untitled", " Untitled ", "\nUntitled\t")) {
            assertTrue(isUntitledPageTitle(title))
            assertEquals("", editablePageTitle(title))
            assertEquals("新页面", displayPageTitle(title, "新页面"))
        }
    }

    @Test fun namedTitlesKeepCaseAndOnlyTrimEdges() {
        for (name in listOf("My note", "untitled", "Untitled 2", "新页面")) {
            val title = "  $name\n"
            assertFalse(isUntitledPageTitle(title))
            assertEquals(name, editablePageTitle(title))
            assertEquals(name, displayPageTitle(title, "新規ページ"))
        }
    }

    @Test fun placeholderByKind() {
        assertEquals(R.string.sb_untitled, untitledPageTitleRes())
        assertEquals(R.string.sb_untitled, untitledPageTitleRes(PageKind.Note))
        assertEquals(R.string.ws_new_whiteboard, untitledPageTitleRes(PageKind.Whiteboard))
        assertEquals(R.string.ws_new_slides, untitledPageTitleRes(PageKind.Slides))
    }

    @Test fun pickerMatchesVisibleLabelOnly() {
        val pages = listOf(
            ChatProjectNote("a", "Untitled"),
            ChatProjectNote("b", " Untitled ", kind = PageKind.Slides),
            ChatProjectNote("c", "My note"),
        )
        assertEquals(listOf(pages[0]), filterProjectNotes(pages, "新規", "新規ページ", "ボード", "スライド"))
        assertEquals(listOf(pages[1]), filterProjectNotes(pages, " スライド ", "新規ページ", "ボード", "スライド"))
        assertTrue(filterProjectNotes(pages, "Untitled", "新規ページ").isEmpty())
    }
}
