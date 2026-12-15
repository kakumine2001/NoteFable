package com.kakumine.notefable.ui

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.widget.Toast
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import coil3.compose.AsyncImage
import coil3.request.ImageRequest
import com.kakumine.notefable.NoteFableApp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.GeneratedImageDto
import com.kakumine.notefable.data.ImageSaver
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.roundToInt

/** 全屏图片查看器要展示的一张图（生成图片或用户附件图片）。 */
data class ViewerImage(
    val id: String,
    val dataUrl: String,
    val mimeType: String,
    val alt: String? = null,
) {
    fun toGeneratedImageDto(): GeneratedImageDto = GeneratedImageDto(id = id, dataUrl = dataUrl, mimeType = mimeType)
}

/** 打开全屏图片查看器的回调，由 ChatScreen 提供给 AssistantTurn 与 UserTurn。 */
val LocalOpenImageViewer = staticCompositionLocalOf<(ViewerImage) -> Unit> { {} }

private const val DOUBLE_TAP_WINDOW_MS = 300L

@Composable
internal fun ImageViewerDialog(
    image: ViewerImage,
    onSave: (GeneratedImageDto) -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val density = LocalDensity.current
    val currentOnDismiss by rememberUpdatedState(onDismiss)

    val reduceMotion = remember(context) {
        runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }

    var viewportSize by remember { mutableStateOf(IntSize.Zero) }
    var intrinsicSize by remember { mutableStateOf(Size.Unspecified) }
    var sharing by remember { mutableStateOf(false) }
    var closing by remember { mutableStateOf(false) }

    val scaleAnim = remember { Animatable(1f) }
    val offsetXAnim = remember { Animatable(0f) }
    val offsetYAnim = remember { Animatable(0f) }
    val dragXAnim = remember { Animatable(0f) }
    val dragYAnim = remember { Animatable(0f) }
    val visibilityAnim = remember { Animatable(if (reduceMotion) 1f else 0f) }

    LaunchedEffect(Unit) {
        if (!reduceMotion) {
            visibilityAnim.animateTo(1f, tween(180))
        }
    }

    fun closeAnimated(dragDirectionY: Float = 0f) {
        if (closing) return
        closing = true
        if (reduceMotion) {
            currentOnDismiss()
            return
        }
        scope.launch {
            val targetY = when {
                dragDirectionY > 0f -> maxOf(dragYAnim.value + 180f, viewportSize.height * 0.45f)
                dragDirectionY < 0f -> minOf(dragYAnim.value - 180f, -viewportSize.height * 0.45f)
                else -> dragYAnim.value
            }
            val fadeJob = launch { visibilityAnim.animateTo(0f, tween(150)) }
            val moveJob = if (dragDirectionY != 0f) {
                launch { dragYAnim.animateTo(targetY, tween(150)) }
            } else {
                null
            }
            fadeJob.join()
            moveJob?.join()
            currentOnDismiss()
        }
    }

    fun currentViewport(): ViewerSize = ViewerSize(viewportSize.width.toFloat(), viewportSize.height.toFloat())
    fun currentFitted(): ViewerSize {
        val vp = currentViewport()
        if (vp.width <= 0f || vp.height <= 0f) return ViewerSize(0f, 0f)
        val nat = if (intrinsicSize != Size.Unspecified && intrinsicSize.width > 0f && intrinsicSize.height > 0f) {
            ViewerSize(intrinsicSize.width, intrinsicSize.height)
        } else {
            vp
        }
        return ImageViewerMath.computeFittedSize(nat, vp)
    }

    // 视口尺寸变化（旋转、分屏）时重新约束当前缩放与平移。
    LaunchedEffect(viewportSize, intrinsicSize) {
        val vp = currentViewport()
        if (vp.width <= 0f || vp.height <= 0f) return@LaunchedEffect
        val clamped = ImageViewerMath.clampTransform(
            ViewerTransform(scaleAnim.value, offsetXAnim.value, offsetYAnim.value),
            currentFitted(),
            vp,
        )
        scaleAnim.snapTo(clamped.scale)
        offsetXAnim.snapTo(clamped.x)
        offsetYAnim.snapTo(clamped.y)
    }

    Dialog(
        onDismissRequest = { if (!closing) onDismiss() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false,
        ),
    ) {
        val view = LocalView.current
        val window = (view.parent as? DialogWindowProvider)?.window
        LaunchedEffect(window) {
            window ?: return@LaunchedEffect
            window.setDimAmount(0f)
            // 黑色全屏背景上固定显示浅色状态栏和导航栏图标。
            WindowCompat.getInsetsController(window, view).apply {
                isAppearanceLightStatusBars = false
                isAppearanceLightNavigationBars = false
            }
        }

        val dismissThresholdPx = with(density) { ImageViewerMath.DISMISS_DISTANCE_PX.dp.toPx() }
        val dismissVelocityPx = with(density) { ImageViewerMath.DISMISS_VELOCITY_PX_PER_SEC.dp.toPx() }
        val doubleTapSlopPx = with(density) { 40.dp.toPx() }

        val dragDistance = hypot(dragXAnim.value, dragYAnim.value)
        val backdropAlpha = ImageViewerMath.backdropAlphaForDrag(
            dragY = dragDistance,
            viewportHeight = viewportSize.height.toFloat(),
        ) * visibilityAnim.value
        val dismissScale = ImageViewerMath.dismissScaleForDrag(
            dragX = dragXAnim.value,
            dragY = dragYAnim.value,
            viewportHeight = viewportSize.height.toFloat(),
        )
        val enterExitScale = 0.96f + 0.04f * visibilityAnim.value
        val controlsAlpha = (1f - dragDistance / with(density) { 120.dp.toPx() }).coerceIn(0f, 1f) * visibilityAnim.value

        Box(
            Modifier
                .fillMaxSize()
                .onSizeChanged { viewportSize = it }
                .background(Color.Black.copy(alpha = backdropAlpha)),
        ) {
            var lastTapTimeMs by remember { mutableStateOf(0L) }
            var lastTapPos by remember { mutableStateOf(Offset.Unspecified) }

            Box(
                Modifier
                    .fillMaxSize()
                    .pointerInput(reduceMotion, dismissThresholdPx, dismissVelocityPx) {
                        val touchSlop = viewConfiguration.touchSlop
                        awaitEachGesture {
                            val firstDown = awaitFirstDown(requireUnconsumed = false)
                            if (closing) return@awaitEachGesture
                            val downPos = firstDown.position
                            var mode = GestureMode.Pending
                            var totalPan = Offset.Zero
                            var everMultiTouch = false
                            // 同步维护本次手势的缩放与拖动位置，避免连续异步 snapTo 读取到旧值导致丢增量或漏吸附。
                            var transform = ViewerTransform(scaleAnim.value, offsetXAnim.value, offsetYAnim.value)
                            var dragX = dragXAnim.value
                            var dragY = dragYAnim.value
                            var snapJob: Job? = null
                            val velocityTracker = VelocityTracker()
                            velocityTracker.addPosition(firstDown.uptimeMillis, downPos)

                            while (true) {
                                val event = awaitPointerEvent()
                                if (closing) {
                                    snapJob?.cancel()
                                    return@awaitEachGesture
                                }
                                val pressed = event.changes.filter { it.pressed }
                                if (pressed.isEmpty()) break

                                if (pressed.size >= 2) {
                                    everMultiTouch = true
                                    val hadDrag = dragX != 0f || dragY != 0f
                                    if (hadDrag) {
                                        dragX = 0f
                                        dragY = 0f
                                    }
                                    mode = GestureMode.Pinch
                                    val zoomChange = event.calculateZoom()
                                    val panChange = event.calculatePan()
                                    val centroid = event.calculateCentroid(useCurrent = true)
                                    val prevCentroid = event.calculateCentroid(useCurrent = false)
                                    val transformChanged = zoomChange != 1f || panChange != Offset.Zero
                                    if (transformChanged) {
                                        val vp = currentViewport()
                                        val prevFocal = ViewerOffset(
                                            prevCentroid.x - vp.width / 2f,
                                            prevCentroid.y - vp.height / 2f,
                                        )
                                        val nextFocal = ViewerOffset(
                                            centroid.x - vp.width / 2f,
                                            centroid.y - vp.height / 2f,
                                        )
                                        transform = ImageViewerMath.zoomAtPoint(
                                            current = transform,
                                            targetScale = transform.scale * zoomChange,
                                            focal = prevFocal,
                                            fitted = currentFitted(),
                                            viewport = vp,
                                            nextFocal = nextFocal,
                                        )
                                        event.changes.forEach { if (it.positionChanged()) it.consume() }
                                    }
                                    if (hadDrag || transformChanged) {
                                        val committed = transform
                                        snapJob?.cancel()
                                        snapJob = scope.launch {
                                            if (hadDrag) {
                                                dragXAnim.snapTo(0f)
                                                dragYAnim.snapTo(0f)
                                            }
                                            if (transformChanged) {
                                                scaleAnim.snapTo(committed.scale)
                                                offsetXAnim.snapTo(committed.x)
                                                offsetYAnim.snapTo(committed.y)
                                            }
                                        }
                                    }
                                    continue
                                }

                                val change = pressed.first()
                                val delta = change.position - change.previousPosition
                                totalPan += delta
                                velocityTracker.addPosition(change.uptimeMillis, change.position)

                                if (mode == GestureMode.Pending && hypot(totalPan.x, totalPan.y) > touchSlop) {
                                    mode = if (ImageViewerMath.isZoomed(transform.scale)) {
                                        GestureMode.Pan
                                    } else if (ImageViewerMath.isDismissDragDirection(totalPan.x, totalPan.y, downwardOnly = false)) {
                                        GestureMode.Dismiss
                                    } else {
                                        GestureMode.Ignored
                                    }
                                }

                                when (mode) {
                                    GestureMode.Pan -> {
                                        transform = ImageViewerMath.panTransform(
                                            current = transform,
                                            delta = ViewerOffset(delta.x, delta.y),
                                            fitted = currentFitted(),
                                            viewport = currentViewport(),
                                        )
                                        val committed = transform
                                        snapJob?.cancel()
                                        snapJob = scope.launch {
                                            offsetXAnim.snapTo(committed.x)
                                            offsetYAnim.snapTo(committed.y)
                                        }
                                        if (change.positionChanged()) change.consume()
                                    }
                                    GestureMode.Dismiss -> {
                                        dragX += delta.x * 0.85f
                                        dragY += delta.y
                                        val committedX = dragX
                                        val committedY = dragY
                                        snapJob?.cancel()
                                        snapJob = scope.launch {
                                            dragXAnim.snapTo(committedX)
                                            dragYAnim.snapTo(committedY)
                                        }
                                        if (change.positionChanged()) change.consume()
                                    }
                                    else -> Unit
                                }
                            }

                            snapJob?.cancel()
                            if (closing) return@awaitEachGesture

                            when (mode) {
                                GestureMode.Pinch -> {
                                    val snapped = ImageViewerMath.snapPinchReleaseScale(transform.scale)
                                    val resetDrag = dragXAnim.value != 0f || dragYAnim.value != 0f
                                    if (snapped == ImageViewerMath.MIN_SCALE && ImageViewerMath.isZoomed(transform.scale)) {
                                        scope.launch {
                                            if (reduceMotion) {
                                                if (resetDrag) {
                                                    dragXAnim.snapTo(0f)
                                                    dragYAnim.snapTo(0f)
                                                }
                                                scaleAnim.snapTo(ImageViewerMath.MIN_SCALE)
                                                offsetXAnim.snapTo(0f)
                                                offsetYAnim.snapTo(0f)
                                            } else {
                                                if (resetDrag) {
                                                    launch { dragXAnim.animateTo(0f, tween(180)) }
                                                    launch { dragYAnim.animateTo(0f, tween(180)) }
                                                }
                                                launch { scaleAnim.animateTo(ImageViewerMath.MIN_SCALE, tween(180)) }
                                                launch { offsetXAnim.animateTo(0f, tween(180)) }
                                                launch { offsetYAnim.animateTo(0f, tween(180)) }
                                            }
                                        }
                                    } else {
                                        val committed = transform
                                        scope.launch {
                                            if (resetDrag) {
                                                dragXAnim.snapTo(0f)
                                                dragYAnim.snapTo(0f)
                                            }
                                            scaleAnim.snapTo(committed.scale)
                                            offsetXAnim.snapTo(committed.x)
                                            offsetYAnim.snapTo(committed.y)
                                        }
                                    }
                                }
                                GestureMode.Dismiss -> {
                                    val velocityY = runCatching { velocityTracker.calculateVelocity().y }.getOrDefault(0f)
                                    val currentDrag = dragY
                                    val shouldClose = ImageViewerMath.shouldDismissVerticalDrag(
                                        dragY = currentDrag,
                                        velocityY = velocityY,
                                        viewportHeight = viewportSize.height.toFloat(),
                                        downwardOnly = false,
                                        distanceThresholdPx = dismissThresholdPx,
                                        velocityThresholdPxPerSec = dismissVelocityPx,
                                    )
                                    if (shouldClose) {
                                        closeAnimated(dragDirectionY = currentDrag)
                                    } else {
                                        scope.launch {
                                            if (reduceMotion) {
                                                dragXAnim.snapTo(0f)
                                                dragYAnim.snapTo(0f)
                                            } else {
                                                val spec = spring<Float>(dampingRatio = 0.85f, stiffness = Spring.StiffnessMediumLow)
                                                launch { dragXAnim.animateTo(0f, spec) }
                                                launch { dragYAnim.animateTo(0f, spec) }
                                            }
                                        }
                                    }
                                }
                                GestureMode.Pan -> {
                                    val committed = transform
                                    scope.launch {
                                        offsetXAnim.snapTo(committed.x)
                                        offsetYAnim.snapTo(committed.y)
                                    }
                                }
                                GestureMode.Pending -> {
                                    if (!everMultiTouch) {
                                        val now = System.currentTimeMillis()
                                        val isDoubleTap = lastTapPos != Offset.Unspecified &&
                                            (now - lastTapTimeMs) <= DOUBLE_TAP_WINDOW_MS &&
                                            hypot(downPos.x - lastTapPos.x, downPos.y - lastTapPos.y) <= doubleTapSlopPx
                                        if (isDoubleTap) {
                                            lastTapTimeMs = 0L
                                            lastTapPos = Offset.Unspecified
                                            val vp = currentViewport()
                                            val focal = ViewerOffset(downPos.x - vp.width / 2f, downPos.y - vp.height / 2f)
                                            val current = ViewerTransform(scaleAnim.value, offsetXAnim.value, offsetYAnim.value)
                                            val target = ImageViewerMath.toggleDoubleTapZoom(
                                                current = current,
                                                tapFocal = focal,
                                                fitted = currentFitted(),
                                                viewport = vp,
                                            )
                                            scope.launch {
                                                if (reduceMotion) {
                                                    scaleAnim.snapTo(target.scale)
                                                    offsetXAnim.snapTo(target.x)
                                                    offsetYAnim.snapTo(target.y)
                                                } else {
                                                    launch { scaleAnim.animateTo(target.scale, tween(220)) }
                                                    launch { offsetXAnim.animateTo(target.x, tween(220)) }
                                                    launch { offsetYAnim.animateTo(target.y, tween(220)) }
                                                }
                                            }
                                        } else {
                                            lastTapTimeMs = now
                                            lastTapPos = downPos
                                        }
                                    }
                                }
                                else -> Unit
                            }
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                AsyncImage(
                    // 放大后要看清细节：按原图解码，不按屏幕大小缩小（特别大的图由 Coil 的 maxBitmapSize 限制在 4096 以内）。
                    model = remember(image.dataUrl, context) {
                        ImageRequest.Builder(context).data(imageModel(image.dataUrl)).size(coil3.size.Size.ORIGINAL).build()
                    },
                    contentDescription = image.alt ?: stringResource(R.string.generated_image),
                    contentScale = ContentScale.Fit,
                    onSuccess = { state ->
                        val size = state.painter.intrinsicSize
                        if (size != Size.Unspecified && size.width > 0f && size.height > 0f) {
                            intrinsicSize = size
                        }
                    },
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer {
                            val effectiveScale = scaleAnim.value * dismissScale * enterExitScale
                            scaleX = effectiveScale
                            scaleY = effectiveScale
                            translationX = offsetXAnim.value + dragXAnim.value
                            translationY = offsetYAnim.value + dragYAnim.value
                            alpha = visibilityAnim.value
                        }
                        .drawBehind {
                            // 仅在图片自身显示矩形后面铺不透明白底，避免透明/半透明 PNG 透出纯黑背景。
                            if (intrinsicSize != Size.Unspecified && intrinsicSize.width > 0f && intrinsicSize.height > 0f) {
                                val fitted = ImageViewerMath.computeFittedSize(
                                    ViewerSize(intrinsicSize.width, intrinsicSize.height),
                                    ViewerSize(size.width, size.height),
                                )
                                if (fitted.width > 0f && fitted.height > 0f) {
                                    val inset = if (fitted.width > 2f && fitted.height > 2f) 0.5f else 0f
                                    val left = ((size.width - fitted.width) / 2f).roundToInt().toFloat() + inset
                                    val top = ((size.height - fitted.height) / 2f).roundToInt().toFloat() + inset
                                    drawRect(
                                        color = Color.White,
                                        topLeft = Offset(left, top),
                                        size = Size(fitted.width - inset * 2f, fitted.height - inset * 2f),
                                    )
                                }
                            }
                        },
                )
            }

            // 顶部浮动控制栏：起始端关闭，末端下载 + 白色“分享”胶囊。避开状态栏与挖孔并在 RTL 下自动镜像。
            val closeLabel = stringResource(R.string.close)
            val downloadLabel = stringResource(R.string.image_download)
            val shareLabel = stringResource(R.string.share_action)
            Row(
                Modifier
                    .fillMaxWidth()
                    .align(Alignment.TopCenter)
                    .windowInsetsPadding(WindowInsets.statusBars.union(WindowInsets.displayCutout))
                    .padding(horizontal = 16.dp, vertical = 12.dp)
                    .graphicsLayer { alpha = controlsAlpha },
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(
                    Modifier
                        .size(44.dp)
                        .clip(CircleShape)
                        .background(Color(0x29FFFFFF))
                        .clickable(enabled = !closing, role = Role.Button) { closeAnimated() }
                        .semantics { contentDescription = closeLabel },
                    Alignment.Center,
                ) {
                    LucideIcon(Lucide.X, 20.dp, Color.White)
                }

                Row(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        Modifier
                            .size(44.dp)
                            .clip(CircleShape)
                            .background(Color(0x29FFFFFF))
                            .clickable(enabled = !closing, role = Role.Button) { onSave(image.toGeneratedImageDto()) }
                            .semantics { contentDescription = downloadLabel },
                        Alignment.Center,
                    ) {
                        LucideIcon(Lucide.Download, 20.dp, Color.White)
                    }

                    val system = rememberSystemText()
                    Box(
                        Modifier
                            .height(44.dp)
                            .clip(CircleShape)
                            .background(Color.White)
                            .clickable(enabled = !sharing && !closing, role = Role.Button) {
                                sharing = true
                                scope.launch {
                                    try {
                                        shareViewerImage(context, image.toGeneratedImageDto(), system)
                                    } finally {
                                        sharing = false
                                    }
                                }
                            }
                            .padding(horizontal = 18.dp)
                            .semantics { role = Role.Button },
                        Alignment.Center,
                    ) {
                        Text(
                            text = shareLabel,
                            color = Color(0xFF0F172A),
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }
        }
    }
}

private enum class GestureMode {
    Pending,
    Pinch,
    Pan,
    Dismiss,
    Ignored,
}

private suspend fun shareViewerImage(context: Context, image: GeneratedImageDto, system: com.kakumine.notefable.data.SystemTextTranslator) {
    val app = context.applicationContext as? NoteFableApp ?: return
    val (uri, mimeType) = try {
        ImageSaver.prepareShareUri(context, app.imageCaches.httpClient(app.api.httpClient), image, app.api::absoluteUrl)
    } catch (e: CancellationException) {
        throw e
    } catch (e: Throwable) {
        val reason = system.localize(chatFailureDetail(e))
        Toast.makeText(context, context.getString(R.string.request_failed, reason), Toast.LENGTH_LONG).show()
        return
    }
    val send = Intent(Intent.ACTION_SEND).apply {
        type = mimeType
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri(null, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    try {
        context.startActivity(Intent.createChooser(send, null))
    } catch (_: ActivityNotFoundException) {
        // 本机没有可接收分享的应用。
    }
}
