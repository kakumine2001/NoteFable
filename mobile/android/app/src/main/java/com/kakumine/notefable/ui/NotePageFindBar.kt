package com.kakumine.notefable.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R

/** 输入框最多收这么多字（网页 FIND_QUERY_MAX）。 */
internal const val FIND_QUERY_MAX = 200

// 页面内查找栏（网页 page-find-bar.tsx；iOS NotePageFindBar.swift）："…"菜单第一项 Find in page 打开，盖住编辑页的顶栏。
// 聊天内查找（ChatFind.kt）也用这一条盖住聊天的顶栏，只是名字换成 Find in chat。
// 高 56、左右 10.4（和编辑页顶栏一样）：搜索图标 18 灰、输入框 16sp、"3/12"（13sp 灰，没找到是 No results）、上一处 / 下一处 / 关闭各 40。
// 找的是开着的这一页（笔记的文字、白板和幻灯片里带字的元素），由网页做（window.notefableEmbed.find），结果随 find 消息回来。
// 键盘的"搜索"键 = 下一处。打开时输入框自动获得焦点。
@Composable
internal fun NotePageFindBar(
    query: String,
    /** 网页对 [query] 报来的匹配数和当前这一处（从 0 起）；结果还没回来时是 0 / -1。 */
    count: Int,
    index: Int,
    onQuery: (String) -> Unit,
    /** true 是下一处，false 是上一处。 */
    onStep: (Boolean) -> Unit,
    onClose: () -> Unit,
    /** 输入框的名字和占位文字（页面里是 Find in page，聊天里是 Find in chat）。 */
    label: String = stringResource(R.string.find_in_page),
) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    Row(
        Modifier.fillMaxWidth().statusBarsPadding().height(56.dp).padding(horizontal = 10.4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(40.dp), Alignment.Center) { LucideIcon(Lucide.Search, 18.dp, Sm.Muted) }
        BasicTextField(
            value = query,
            // 网页按 UTF-16 截到同样的长度；不把一个代理对（表情）截成两半。
            onValueChange = { text ->
                val cut = text.take(FIND_QUERY_MAX)
                onQuery(if (cut.length < text.length && cut.last().isHighSurrogate()) cut.dropLast(1) else cut)
            },
            singleLine = true,
            modifier = Modifier.weight(1f).height(40.dp).focusRequester(focus).semantics { contentDescription = label },
            textStyle = TextStyle(fontSize = 16.sp, lineHeight = 24.sp, color = Sm.Text),
            cursorBrush = SolidColor(Sm.Ink),
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search, autoCorrectEnabled = false),
            keyboardActions = KeyboardActions(onSearch = { onStep(true) }),
            decorationBox = { inner ->
                Box(Modifier.fillMaxSize(), Alignment.CenterStart) {
                    // 长译文缩小字号放进一行（最小 12sp），还放不下才省略（和检索框一样）。
                    if (query.isEmpty()) BasicText(
                        label,
                        style = LocalTextStyle.current.merge(TextStyle(color = Sm.Faint, lineHeight = 24.sp)),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        autoSize = TextAutoSize.StepBased(minFontSize = 12.sp, maxFontSize = 16.sp, stepSize = 0.5.sp),
                    )
                    inner()
                }
            },
        )
        if (query.isNotBlank()) Text(
            if (count > 0) "${index + 1}/$count" else stringResource(R.string.find_no_results),
            color = Sm.Muted, fontSize = 13.sp, lineHeight = 18.sp, maxLines = 1,
            modifier = Modifier.padding(horizontal = 6.dp),
        )
        val found = count > 0
        Box(Modifier.alpha(if (found) 1f else 0.4f)) {
            TopIconButton(Lucide.ChevronUp, stringResource(R.string.find_previous_match), { onStep(false) }, enabled = found)
        }
        Box(Modifier.alpha(if (found) 1f else 0.4f)) {
            TopIconButton(Lucide.ChevronDown, stringResource(R.string.find_next_match), { onStep(true) }, enabled = found)
        }
        TopIconButton(Lucide.X, stringResource(R.string.close), onClose)
    }
}
