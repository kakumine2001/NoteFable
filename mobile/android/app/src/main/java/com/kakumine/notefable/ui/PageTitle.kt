package com.kakumine.notefable.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import com.kakumine.notefable.data.PageKind
import com.kakumine.notefable.data.editablePageTitle
import com.kakumine.notefable.data.isUntitledPageTitle
import com.kakumine.notefable.data.untitledPageTitleRes

@Composable
internal fun displayPageTitle(title: String?, kind: PageKind? = null): String =
    editablePageTitle(title).ifEmpty { stringResource(untitledPageTitleRes(kind)) }

internal fun pageTitleColor(title: String?, named: Color = Sm.Text): Color =
    if (isUntitledPageTitle(title)) Sm.Muted else named
