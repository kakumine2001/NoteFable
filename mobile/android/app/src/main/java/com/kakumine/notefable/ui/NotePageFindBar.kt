package com.kakumine.notefable.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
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
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R

/** 输入框最多收这么多字（网页 FIND_QUERY_MAX）。 */
internal const val FIND_QUERY_MAX = 200

/** 查找栏窄的时候怎么摆（网页 .find-count 的容器查询，iOS FindFieldFit）。 */
internal data class FindBarFit(val showsIcon: Boolean, val showsFull: Boolean)

/**
 * 输入框至少留 [minInput]，看得清正在改的词；放不下 "No results" 这样的长文案时只显示 "0/0"（读屏仍念完整的文案）；
 * 连这样都放不下就去掉行首的搜索图标。"4999/5000" 这样的长计数本身就是简短的写法，照常完整显示。
 * [room] 是图标、输入框和计数一共能用的宽（还没量出来时 ≤ 0，照常全显示），[icon] 是搜索图标占的宽，
 * [full] / [short] 是完整和简短的计数连左右留白有多宽（还没输入、不显示计数时是 0）。单位都是 dp。
 */
internal fun findBarFit(room: Float, icon: Float, full: Float, short: Float, minInput: Float = 56f): FindBarFit = when {
    room <= 0f || room - icon - full >= minInput -> FindBarFit(showsIcon = true, showsFull = true)
    room - icon - short >= minInput -> FindBarFit(showsIcon = true, showsFull = false)
    else -> FindBarFit(showsIcon = false, showsFull = false)
}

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
    val shown = query.isNotBlank()
    val full = if (count > 0) "${index + 1}/$count" else stringResource(R.string.find_no_results)
    val short = if (count > 0) full else "0/0"
    val countStyle = TextStyle(fontSize = 13.sp, lineHeight = 18.sp)
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    BoxWithConstraints(Modifier.fillMaxWidth().statusBarsPadding().height(56.dp).padding(horizontal = 10.4.dp)) {
        // 窄屏（320dp 起）也给输入框留够宽：计数和搜索图标先让位（FindBarFit）。
        val fit = run {
            fun width(text: String): Float =
                if (!shown) 0f else with(density) { measurer.measure(text, countStyle, maxLines = 1).size.width.toDp().value } + 12f
            // 行尾三个 40 的按钮之外，就是图标、输入框和计数能用的宽。
            findBarFit(room = maxWidth.value - 120f, icon = 40f, full = width(full), short = width(short))
        }
        Row(Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically) {
            if (fit.showsIcon) Box(Modifier.size(40.dp), Alignment.Center) { LucideIcon(Lucide.Search, 18.dp, Sm.Muted) }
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
            if (shown) Text(
                if (fit.showsFull) full else short,
                color = Sm.Muted, fontSize = 13.sp, lineHeight = 18.sp, maxLines = 1, softWrap = false,
                modifier = Modifier.padding(horizontal = 6.dp).semantics { contentDescription = full },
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
}
