package com.kakumine.notefable.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.ImageLoader
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ChatCitations
import com.kakumine.notefable.data.WebCitation
import com.kakumine.notefable.newFaviconImageLoader
import kotlinx.coroutines.launch

/** テストやプレビューから外部ファビコン用 ImageLoader を差し替えるための Local。未指定時は Cookie なしの専用ローダーを使う。 */
internal val LocalFaviconImageLoader = staticCompositionLocalOf<ImageLoader?> { null }

@Composable
private fun rememberFaviconLoader(): ImageLoader {
    LocalFaviconImageLoader.current?.let { return it }
    val context = LocalContext.current.applicationContext
    (context as? NoteFableApp)?.faviconImageLoader?.let { return it }
    return remember(context) { newFaviconImageLoader(context) }
}

private val CompactBadgeSize = 23.dp
private val CompactBadgeRing = 1.5.dp
private val CompactBadgeOverlap = 6.dp
private val SheetBadgeSize = 32.dp
private val SheetBadgeShape = RoundedCornerShape(10.dp)

/**
 * 回答アクション行の末尾に出す常時表示のコンパクトな出典ボタン（Option A）。
 * 異なるサイト最大 3 件の重なり円形ファビコン + ローカライズ済み `chat_sources` + 件数 + シェブロン。
 */
@Composable
internal fun CitationSourcesButton(
    citations: List<WebCitation>,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    if (citations.isEmpty()) return
    val distinctSites = remember(citations) { ChatCitations.distinctSiteCitations(citations, limit = 3) }
    val sourcesLabel = stringResource(R.string.chat_sources)
    val label = "$sourcesLabel ${citations.size}"

    Row(
        modifier = modifier
            .heightIn(min = 36.dp)
            .clip(RoundedCornerShape(999.dp))
            .semantics(mergeDescendants = true) { contentDescription = label }
            .clickable(role = Role.Button, onClick = onClick)
            .padding(start = 6.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        CitationFaviconStack(distinctSites)
        Text(
            text = label,
            color = Sm.Muted,
            fontSize = 13.sp,
            lineHeight = 18.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        LucideIcon(Lucide.ChevronRight, 14.dp, Sm.Faint, strokeWidth = 2.1f)
    }
}

@Composable
private fun CitationFaviconStack(sites: List<WebCitation>) {
    if (sites.isEmpty()) return
    Layout(
        content = {
            sites.forEach { citation ->
                Box(
                    modifier = Modifier
                        .size(CompactBadgeSize)
                        .clip(CircleShape)
                        .background(Sm.Background)
                        .padding(CompactBadgeRing),
                    contentAlignment = Alignment.Center,
                ) {
                    CitationFavicon(
                        citation = citation,
                        size = CompactBadgeSize - CompactBadgeRing * 2,
                        shape = CircleShape,
                        borderColor = Sm.pick(Color(0x24141417), Color(0x2EFFFFFF)),
                        borderWidth = 0.75.dp,
                        contentScale = ContentScale.Crop,
                        iconInset = 0.dp,
                    )
                }
            }
        },
    ) { measurables, _ ->
        val sizePx = CompactBadgeSize.roundToPx()
        val overlapPx = CompactBadgeOverlap.roundToPx()
        val stepPx = (sizePx - overlapPx).coerceAtLeast(1)
        val itemConstraints = androidx.compose.ui.unit.Constraints.fixed(sizePx, sizePx)
        val placeables = measurables.map { it.measure(itemConstraints) }
        val totalWidth = if (placeables.isEmpty()) 0 else sizePx + (placeables.size - 1) * stepPx
        layout(totalWidth, sizePx) {
            placeables.forEachIndexed { index, placeable ->
                placeable.placeRelative(x = index * stepPx, y = 0, zIndex = index.toFloat())
            }
        }
    }
}

/**
 * 1 サイト分のファビコン。公開 DNS ホスト名のみを Cookie なしローダーで取得し、
 * 読込前・失敗・非公開ホストではローカルの頭文字または地球アイコンを表示する。
 */
@Composable
internal fun CitationFavicon(
    citation: WebCitation,
    size: Dp,
    shape: Shape,
    borderColor: Color,
    borderWidth: Dp = 1.dp,
    contentScale: ContentScale = ContentScale.Fit,
    iconInset: Dp = 0.dp,
) {
    val faviconUrl = citation.faviconUrl
    var loaded by remember(faviconUrl) { mutableStateOf(false) }
    val fallbackBg = Sm.pick(Color(0xFFF3F4F6), Color(0xFF282830))
    val context = LocalContext.current
    val loader = rememberFaviconLoader()

    Box(
        modifier = Modifier
            .size(size)
            .clip(shape)
            .background(if (loaded) Color.White else fallbackBg),
        contentAlignment = Alignment.Center,
    ) {
        if (!loaded) {
            val monogram = citation.fallbackMonogram
            if (monogram != null) {
                // 固定サイズの小さなアイコン枠なので、大文字設定でも枠から溢れないよう dp 基準で描く。
                val glyphSp = with(LocalDensity.current) { (size * 0.52f).toSp() }
                Text(
                    text = monogram,
                    color = Sm.Muted,
                    fontSize = glyphSp,
                    lineHeight = glyphSp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    softWrap = false,
                )
            } else {
                LucideIcon(Lucide.Globe, size * 0.56f, Sm.Muted, strokeWidth = 1.9f)
            }
        }
        if (faviconUrl != null) {
            val request = remember(context, faviconUrl) {
                ImageRequest.Builder(context)
                    .data(faviconUrl)
                    .build()
            }
            AsyncImage(
                model = request,
                contentDescription = null,
                imageLoader = loader,
                contentScale = contentScale,
                onSuccess = { loaded = true },
                onError = { loaded = false },
                modifier = Modifier
                    .fillMaxSize()
                    .padding(iconInset),
            )
        }
        Box(
            Modifier
                .matchParentSize()
                .border(borderWidth, borderColor, shape),
        )
    }
}

/** ネイティブ Material 3 ボトムシートで出典一覧を表示する。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun CitationSourcesSheet(
    citations: List<WebCitation>,
    onDismiss: () -> Unit,
    onOpenUrl: ((String) -> Unit)? = null,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current

    fun dismiss() {
        scope.launch { sheetState.hide() }.invokeOnCompletion { onDismiss() }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = Sm.Surface,
        shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp),
        scrimColor = Sm.scrim(Color(0x590F0F0F)),
        tonalElevation = 0.dp,
        dragHandle = {
            Box(
                Modifier
                    .padding(top = 12.dp, bottom = 6.dp)
                    .size(width = 40.dp, height = 4.dp)
                    .clip(CircleShape)
                    .background(Sm.SheetGrab),
            )
        },
    ) {
        CitationSourcesSheetContent(
            citations = citations,
            onClose = ::dismiss,
            onOpenCitation = { citation ->
                if (!ChatCitations.isSafeHttpUrl(citation.url)) return@CitationSourcesSheetContent
                if (onOpenUrl != null) {
                    onOpenUrl(citation.url)
                } else {
                    runCatching { uriHandler.openUri(citation.url) }
                }
            },
        )
    }
}

@Composable
internal fun CitationSourcesSheetContent(
    citations: List<WebCitation>,
    onClose: () -> Unit,
    onOpenCitation: (WebCitation) -> Unit,
) {
    val sourcesLabel = stringResource(R.string.chat_sources)
    val closeLabel = stringResource(R.string.close)
    val largeText = LocalDensity.current.fontScale >= 1.5f
    val titleMaxLines = if (largeText) 3 else 2
    val hostMaxLines = if (largeText) 2 else 1

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .windowInsetsPadding(WindowInsets.navigationBars),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 18.dp, end = 12.dp, top = 4.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = Modifier.weight(1f),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = sourcesLabel,
                    color = Sm.Ink,
                    fontSize = 19.sp,
                    lineHeight = 25.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .semantics { heading() },
                )
                Box(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(Sm.CountBg)
                        .padding(horizontal = 8.dp, vertical = 2.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = citations.size.toString(),
                        color = Sm.CountText,
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                    )
                }
            }
            Spacer(Modifier.width(8.dp))
            Box(
                modifier = Modifier
                    .size(40.dp)
                    .clip(CircleShape)
                    .clickable(role = Role.Button, onClick = onClose)
                    .semantics { contentDescription = closeLabel },
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .background(Sm.CountBg),
                    contentAlignment = Alignment.Center,
                ) {
                    LucideIcon(Lucide.X, 16.dp, Sm.Ink, strokeWidth = 2.2f)
                }
            }
        }

        LazyColumn(
            modifier = Modifier
                .fillMaxWidth()
                .weight(1f, fill = false),
            contentPadding = PaddingValues(bottom = 16.dp),
        ) {
            itemsIndexed(citations, key = { _, item -> item.url }) { index, citation ->
                if (index > 0) {
                    Box(
                        Modifier
                            .fillMaxWidth()
                            .padding(start = 62.dp, end = 18.dp)
                            .height(1.dp)
                            .background(Sm.Border),
                    )
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 60.dp)
                        .clickable(role = Role.Button) { onOpenCitation(citation) }
                        .padding(horizontal = 18.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CitationFavicon(
                        citation = citation,
                        size = SheetBadgeSize,
                        shape = SheetBadgeShape,
                        borderColor = Sm.Border,
                    )
                    Spacer(Modifier.width(12.dp))
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = citation.title,
                            color = Sm.Ink,
                            fontSize = 14.5.sp,
                            lineHeight = 20.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = titleMaxLines,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (citation.hasDistinctTitle) {
                            Text(
                                text = citation.host,
                                color = Sm.Muted,
                                fontSize = 12.5.sp,
                                lineHeight = 17.sp,
                                maxLines = hostMaxLines,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    Spacer(Modifier.width(10.dp))
                    LucideIcon(Lucide.ArrowUpRight, 16.dp, Sm.Faint, strokeWidth = 1.9f, mirrorInRtl = true)
                }
            }
        }
    }
}
