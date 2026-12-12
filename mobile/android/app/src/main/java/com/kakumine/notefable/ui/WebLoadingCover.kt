package com.kakumine.notefable.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R
import kotlinx.coroutines.delay

/** 网页内容出来之前盖住 WebView 的那层，过了这么久还没出来才显示转圈和「加载中」。 */
internal const val WEB_LOADING_GRACE_MS = 250L

/**
 * 全屏的向导 / 导入 / AI 生成 / 提案预览画面在网页内容出来之前盖住 WebView 的一层（底色和画面一样，挡住停靠时留下的空白网页）。
 * 常驻 WebView 预热好时内容几乎马上就出来，所以转圈和「加载中」过了 [WEB_LOADING_GRACE_MS] 还没出来才显示，不闪一下（#310）。
 * [onClose] 不是 null 时右上角有关闭按钮（加载中也能离开）。
 */
@Composable
internal fun WebLoadingCover(onClose: (() -> Unit)? = null) {
    var labelVisible by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(WEB_LOADING_GRACE_MS)
        labelVisible = true
    }
    Box(Modifier.fillMaxSize().background(Sm.Background)) {
        if (onClose != null) {
            Box(Modifier.align(Alignment.TopEnd).padding(8.dp)) {
                TopIconButton(Lucide.X, stringResource(R.string.close), onClose)
            }
        }
        if (labelVisible) {
            Row(
                Modifier.align(Alignment.Center).semantics { liveRegion = LiveRegionMode.Polite },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.Center,
            ) {
                Spinner(16.dp, Sm.Muted)
                Spacer(Modifier.width(8.dp))
                Text(stringResource(R.string.sb_loading), color = Sm.Muted, fontSize = 14.sp, lineHeight = 20.sp)
            }
        }
    }
}
