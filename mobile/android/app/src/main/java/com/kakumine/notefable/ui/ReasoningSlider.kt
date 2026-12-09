package com.kakumine.notefable.ui

import android.animation.ValueAnimator
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.ProgressBarRangeInfo
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.progressBarRangeInfo
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.setProgress
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sin

private const val PARTICLE_COUNT = 14
private const val PARTICLE_TRAVEL_SECONDS = 1.9f

private val SliderEase = CubicBezierEasing(0.23f, 1f, 0.32f, 1f)

internal data class ReasoningParticle(
    val duration: Float,
    val opacity: Float,
    val scale: Float,
    val stagger: Float,
    val topFraction: Float,
)

private fun seededFraction(index: Int, seed: Int): Float {
    val value = sin((index + 1) * 12.9898 + seed * 78.233) * 43758.5453
    return (value - floor(value)).toFloat()
}

internal val REASONING_PARTICLES: List<ReasoningParticle> = List(PARTICLE_COUNT) { index ->
    val speedScale = 1f + (seededFraction(index, 21) - 0.5f) * 0.4f
    val duration = PARTICLE_TRAVEL_SECONDS / speedScale
    ReasoningParticle(
        duration = duration,
        opacity = 0.4f + seededFraction(index, 11) * 0.6f,
        scale = 0.5f + seededFraction(index, 12) * 0.45f,
        stagger = index * (PARTICLE_TRAVEL_SECONDS / PARTICLE_COUNT),
        topFraction = 0.12f + seededFraction(index, 23) * 0.76f,
    )
}

/** 网页 `getReasoningSliderPositions` 的等价规则：把模型支持的各档推理强度均匀铺满 0..100。 */
internal fun reasoningSliderPositions(efforts: List<String>): Map<String, Float> {
    if (efforts.isEmpty()) return emptyMap()
    val lastIndex = efforts.lastIndex
    return buildMap(efforts.size) {
        efforts.forEachIndexed { index, effort ->
            put(effort, if (lastIndex <= 0) 0f else (index * 100f) / lastIndex)
        }
    }
}

/** 网页 `pointerPositionFromClientX` 的等价规则：把轨道内的横坐标换算成滑块圆心行程上的 0..100。 */
internal fun sliderPositionFromX(xPx: Float, trackWidthPx: Float, thumbDiameterPx: Float): Float {
    val usableWidth = trackWidthPx - thumbDiameterPx
    if (!usableWidth.isFinite() || usableWidth <= 0f) return 0f
    val start = thumbDiameterPx / 2f
    return (((xPx - start) / usableWidth) * 100f).coerceIn(0f, 100f)
}

/** 网页 `snapReasoningEffort` 的等价规则：吸附到最近的档位，距离相同时取较低一档。 */
internal fun snapReasoningEffort(
    position: Float,
    efforts: List<String>,
    positions: Map<String, Float> = reasoningSliderPositions(efforts),
): String? {
    if (efforts.isEmpty()) return null
    val clamped = position.coerceIn(0f, 100f)
    return efforts.reduce { closest, effort ->
        val dist = abs((positions[effort] ?: 0f) - clamped)
        val closestDist = abs((positions[closest] ?: 0f) - clamped)
        if (dist < closestDist) effort else closest
    }
}

internal fun stepReasoningEffort(current: String, efforts: List<String>, delta: Int): String? {
    if (efforts.isEmpty()) return null
    val idx = efforts.indexOf(current).coerceAtLeast(0)
    val next = (idx + delta).coerceIn(0, efforts.lastIndex)
    return efforts[next]
}

/**
 * 与桌面端网页（`ReasoningSlider`）一致的推理强度滑块，带厂商色（OpenAI/DeepSeek 蓝、Claude 暖橙、Gemini 蓝紫渐变）、
 * 粒子流（Gemini 四芒星 / 其余柔和光点）、刻度圆点与可拖拽圆形滑块；固定 LTR（见 docs/architecture/i18n.md）。
 */
@Composable
internal fun ReasoningSlider(
    provider: String,
    efforts: List<String>,
    current: String,
    currentLabel: String,
    currentDescription: String,
    onSelect: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (efforts.size <= 1) return

    val positions = remember(efforts) { reasoningSliderPositions(efforts) }
    val resolvedCurrent = if (current in efforts) current else efforts.first()
    val currentIndex = efforts.indexOf(resolvedCurrent).coerceAtLeast(0)
    val targetPosition = positions[resolvedCurrent] ?: 0f

    val animatorsEnabled = remember { ValueAnimator.areAnimatorsEnabled() }
    var dragging by remember { mutableStateOf(false) }

    val animatedPosition by animateFloatAsState(
        targetValue = targetPosition,
        animationSpec = if (!animatorsEnabled) tween(0) else tween(if (dragging) 150 else 280, easing = SliderEase),
        label = "reasoningSliderPosition",
    )
    val thumbScale by animateFloatAsState(
        targetValue = if (dragging && animatorsEnabled) 1.12f else 1f,
        animationSpec = if (!animatorsEnabled) tween(0) else tween(200, easing = SliderEase),
        label = "reasoningThumbScale",
    )

    val showParticles = animatorsEnabled && resolvedCurrent != "none"
    var particleTimeSec by remember { mutableFloatStateOf(0f) }
    LaunchedEffect(showParticles) {
        if (!showParticles) return@LaunchedEffect
        var startNanos = -1L
        while (true) {
            withFrameNanos { frameNanos ->
                if (startNanos < 0L) startNanos = frameNanos
                particleTimeSec = ((frameNanos - startNanos) / 1_000_000_000.0).toFloat()
            }
        }
    }

    val haptics = LocalHapticFeedback.current
    val latestEfforts by rememberUpdatedState(efforts)
    val latestPositions by rememberUpdatedState(positions)
    val latestCurrent by rememberUpdatedState(resolvedCurrent)
    val latestOnSelect by rememberUpdatedState(onSelect)

    val isDark = Sm.isDark
    val trackBg = if (isDark) Color(0x1FFFFFFF) else Color(0xFFE5E7EB)
    val trackBorder = if (isDark) Color(0x29FFFFFF) else Color(0xFFD9DDE3)
    val tickColor = if (isDark) Color(0x57FFFFFF) else Color(0xFFADB5BF)
    val thumbBorder = if (isDark) Color(0x47000000) else Color(0x29141417)
    val thumbShadowColor = if (isDark) Color(0x66000000) else Color(0x290F0F0F)
    val endpointColor = if (dragging) Sm.Muted else Sm.Faint
    val sliderA11yLabel = stringResource(R.string.reasoning_effort)
    val fasterLabel = stringResource(R.string.reasoning_faster)
    val smarterLabel = stringResource(R.string.reasoning_smarter)

    // 滑块和“更快 / 更深入”固定 LTR，与阿拉伯语等 RTL 界面隔离（docs/architecture/i18n.md）。
    CompositionLocalProvider(LocalLayoutDirection provides LayoutDirection.Ltr) {
        Column(modifier = modifier.fillMaxWidth().padding(horizontal = 2.dp)) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .semantics {
                        contentDescription = sliderA11yLabel
                        stateDescription = "$currentLabel, $currentDescription"
                        progressBarRangeInfo = ProgressBarRangeInfo(
                            current = currentIndex.toFloat(),
                            range = 0f..efforts.lastIndex.toFloat(),
                            steps = (efforts.size - 2).coerceAtLeast(0),
                        )
                        setProgress { value ->
                            val targetIdx = value.roundToInt().coerceIn(0, latestEfforts.lastIndex)
                            val next = latestEfforts[targetIdx]
                            if (next != latestCurrent) {
                                latestOnSelect(next)
                                true
                            } else {
                                false
                            }
                        }
                    }
                    .pointerInput(Unit) {
                        val thumbDiameterPx = 30.dp.toPx()
                        val touchSlop = viewConfiguration.touchSlop
                        awaitEachGesture {
                            val down = awaitFirstDown(requireUnconsumed = false)
                            val start = down.position
                            var committed = false
                            var lastEmitted = latestCurrent

                            fun emitAt(xPx: Float) {
                                val pos = sliderPositionFromX(xPx, size.width.toFloat(), thumbDiameterPx)
                                val snapped = snapReasoningEffort(pos, latestEfforts, latestPositions)
                                if (snapped != null && snapped != lastEmitted) {
                                    lastEmitted = snapped
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    latestOnSelect(snapped)
                                }
                            }

                            try {
                                while (true) {
                                    val event = awaitPointerEvent()
                                    val change = event.changes.firstOrNull { it.id == down.id } ?: break
                                    if (!change.pressed) {
                                        if (committed || !change.isConsumed) {
                                            emitAt(change.position.x)
                                            change.consume()
                                        }
                                        break
                                    }
                                    if (!committed) {
                                        if (change.isConsumed) break
                                        val dx = abs(change.position.x - start.x)
                                        val dy = abs(change.position.y - start.y)
                                        if (dy > touchSlop && dy > dx) {
                                            // 纵向滑动让给外层 ScrollView / 底部抽屉下滑关闭，不误改推理强度。
                                            break
                                        }
                                        if (dx > touchSlop && dx >= dy) {
                                            committed = true
                                            dragging = true
                                            emitAt(change.position.x)
                                            change.consume()
                                        }
                                    } else {
                                        emitAt(change.position.x)
                                        change.consume()
                                    }
                                }
                            } finally {
                                dragging = false
                            }
                        }
                    },
                contentAlignment = Alignment.Center,
            ) {
                Canvas(Modifier.fillMaxSize()) {
                    val trackHeight = 28.dp.toPx()
                    val trackTop = (size.height - trackHeight) / 2f
                    val trackRadius = trackHeight / 2f
                    val edgeInset = 15.dp.toPx()
                    val usableWidth = (size.width - edgeInset * 2f).coerceAtLeast(0f)
                    val thumbCenterX = edgeInset + (animatedPosition / 100f) * usableWidth
                    val centerY = size.height / 2f

                    val trackRect = Rect(0f, trackTop, size.width, trackTop + trackHeight)
                    val trackClip = Path().apply {
                        addRoundRect(RoundRect(trackRect, CornerRadius(trackRadius, trackRadius)))
                    }

                    // 轨道底色
                    drawRoundRect(
                        color = trackBg,
                        topLeft = Offset(0f, trackTop),
                        size = Size(size.width, trackHeight),
                        cornerRadius = CornerRadius(trackRadius, trackRadius),
                    )

                    // 轨道内裁剪：填充条、流动粒子与刻度点
                    clipPath(trackClip) {
                        val fillWidth = thumbCenterX.coerceIn(0f, size.width)
                        if (fillWidth > 0f) {
                            when (provider) {
                                "anthropic" -> drawRect(
                                    color = Color(0xFFD97757),
                                    topLeft = Offset(0f, trackTop),
                                    size = Size(fillWidth, trackHeight),
                                )
                                "gemini" -> drawRect(
                                    brush = Brush.horizontalGradient(
                                        0f to Color(0xFF4F8EF7),
                                        0.62f to Color(0xFF7277F1),
                                        1f to Color(0xFF9A74D8),
                                        startX = 0f,
                                        endX = fillWidth.coerceAtLeast(1f),
                                    ),
                                    topLeft = Offset(0f, trackTop),
                                    size = Size(fillWidth, trackHeight),
                                )
                                else -> drawRect(
                                    color = Color(0xFF5B9FE6),
                                    topLeft = Offset(0f, trackTop),
                                    size = Size(fillWidth, trackHeight),
                                )
                            }

                            if (showParticles) {
                                clipRect(left = 0f, top = trackTop, right = fillWidth, bottom = trackTop + trackHeight) {
                                    drawReasoningParticles(
                                        provider = provider,
                                        trackTop = trackTop,
                                        trackHeight = trackHeight,
                                        trackWidth = size.width,
                                        sliderPosition = animatedPosition,
                                        elapsedSec = particleTimeSec,
                                    )
                                }
                            }
                        }

                        // 刻度圆点：已滑过的不显示，前方的保持淡灰圆点。
                        val tickRadius = 2.25.dp.toPx()
                        efforts.forEach { effort ->
                            val pos = positions[effort] ?: 0f
                            if (pos > animatedPosition + 0.5f) {
                                val tickX = edgeInset + (pos / 100f) * usableWidth
                                drawCircle(
                                    color = tickColor,
                                    radius = tickRadius,
                                    center = Offset(tickX, centerY),
                                )
                            }
                        }
                    }

                    // 轨道细描边
                    drawRoundRect(
                        color = trackBorder,
                        topLeft = Offset(0f, trackTop),
                        size = Size(size.width, trackHeight),
                        cornerRadius = CornerRadius(trackRadius, trackRadius),
                        style = Stroke(width = 0.5.dp.toPx()),
                    )

                    // 白色圆形滑块（含柔和投影与细描边）
                    val thumbRadius = 16.dp.toPx() * thumbScale
                    drawCircle(
                        color = thumbShadowColor,
                        radius = thumbRadius + 1.dp.toPx(),
                        center = Offset(thumbCenterX, centerY + 1.dp.toPx()),
                    )
                    drawCircle(
                        color = Color.White,
                        radius = thumbRadius,
                        center = Offset(thumbCenterX, centerY),
                    )
                    drawCircle(
                        color = thumbBorder,
                        radius = thumbRadius,
                        center = Offset(thumbCenterX, centerY),
                        style = Stroke(width = 0.5.dp.toPx()),
                    )
                }
            }

            Row(
                Modifier.fillMaxWidth().padding(horizontal = 2.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(fasterLabel, color = endpointColor, fontSize = 12.sp, lineHeight = 16.sp)
                Text(smarterLabel, color = endpointColor, fontSize = 12.sp, lineHeight = 16.sp)
            }
        }
    }
}

private fun DrawScope.drawReasoningParticles(
    provider: String,
    trackTop: Float,
    trackHeight: Float,
    trackWidth: Float,
    sliderPosition: Float,
    elapsedSec: Float,
) {
    val isGemini = provider == "gemini"
    val starBaseHalf = 4.dp.toPx()
    val dotBaseRadius = 1.5.dp.toPx()
    val glowBaseRadius = 3.2.dp.toPx()

    REASONING_PARTICLES.forEach { particle ->
        val delay = particle.stagger - particle.duration * (1f - sliderPosition / 100f)
        val rawCycle = ((elapsedSec - delay) % particle.duration + particle.duration) % particle.duration
        val progress = rawCycle / particle.duration // 0 -> 1, travels right (100%) to left (0%)
        val fade = when {
            progress < 0.08f -> progress / 0.08f
            progress > 0.92f -> (1f - progress) / 0.08f
            else -> 1f
        }
        val x = trackWidth * (1f - progress)
        val y = trackTop + trackHeight * particle.topFraction

        if (isGemini) {
            val half = starBaseHalf * particle.scale
            val alpha = (particle.opacity * 0.85f * 0.86f * fade).coerceIn(0f, 1f)
            if (alpha > 0.01f) {
                drawFourPointStar(center = Offset(x, y), halfSize = half, color = Color.White.copy(alpha = alpha))
            }
        } else {
            val alpha = (particle.opacity * 0.72f * fade).coerceIn(0f, 1f)
            if (alpha > 0.01f) {
                drawCircle(
                    color = Color.White.copy(alpha = alpha * 0.35f),
                    radius = glowBaseRadius * particle.scale,
                    center = Offset(x, y),
                )
                drawCircle(
                    color = Color.White.copy(alpha = alpha),
                    radius = dotBaseRadius * particle.scale,
                    center = Offset(x, y),
                )
            }
        }
    }
}

private fun DrawScope.drawFourPointStar(center: Offset, halfSize: Float, color: Color) {
    val cx = center.x
    val cy = center.y
    val c = halfSize * 0.4475f // matches SVG 8 -> 11.58/16 curve ratio
    val path = Path().apply {
        moveTo(cx, cy - halfSize)
        cubicTo(cx, cy - c, cx + c, cy, cx + halfSize, cy)
        cubicTo(cx + c, cy, cx, cy + c, cx, cy + halfSize)
        cubicTo(cx, cy + c, cx - c, cy, cx - halfSize, cy)
        cubicTo(cx - c, cy, cx, cy - c, cx, cy - halfSize)
        close()
    }
    drawPath(path, color = color)
}
