package com.kakumine.notefable.data

import androidx.annotation.StringRes
import com.kakumine.notefable.R

/** 仅供显示和重命名使用。服务端和编辑器仍保留原始标题。 */
const val UNTITLED_PAGE_TITLE = "Untitled"

fun editablePageTitle(title: String?): String =
    title.orEmpty().trim().let { if (it == UNTITLED_PAGE_TITLE) "" else it }

fun isUntitledPageTitle(title: String?): Boolean = editablePageTitle(title).isEmpty()

@StringRes
fun untitledPageTitleRes(kind: PageKind? = null): Int = when (kind) {
    PageKind.Whiteboard -> R.string.ws_new_whiteboard
    PageKind.Slides -> R.string.ws_new_slides
    PageKind.Note, null -> R.string.sb_untitled
}

fun displayPageTitle(title: String?, untitled: String): String =
    editablePageTitle(title).ifEmpty { untitled }
