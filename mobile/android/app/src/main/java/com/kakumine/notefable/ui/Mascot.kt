package com.kakumine.notefable.ui

import android.os.SystemClock
import android.provider.Settings
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.withInfiniteAnimationFrameMillis
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.FilterQuality
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.kakumine.notefable.data.CharacterCatalog
import com.kakumine.notefable.data.CharacterEye
import com.kakumine.notefable.data.CharacterId
import com.kakumine.notefable.data.CharacterPath
import com.kakumine.notefable.data.CharacterProps
import com.kakumine.notefable.data.CharacterState
import com.kakumine.notefable.data.CharacterViewBox
import com.kakumine.notefable.data.MascotFrame
import com.kakumine.notefable.data.PropPart
import com.kakumine.notefable.data.ResolvedAppIcon
import com.kakumine.notefable.data.blendFrom
import com.kakumine.notefable.data.characterDwellMs
import com.kakumine.notefable.data.characterFrame
import com.kakumine.notefable.data.resolveAppIcon
import kotlin.math.min
import kotlinx.coroutines.delay

private class ParsedLayer(
    val path: Path,
    val fill: Color?,
    val stroke: Color?,
    val strokeStyle: Stroke?,
)

private sealed interface ParsedEye {
    val cx: Float
    val cy: Float
    val fill: Color

    class Capsule(
        val x: Float,
        val y: Float,
        val width: Float,
        val height: Float,
        val rx: Float,
        val rotation: Float,
        override val cx: Float,
        override val cy: Float,
        override val fill: Color,
    ) : ParsedEye

    class Polygon(
        val path: Path,
        override val cx: Float,
        override val cy: Float,
        override val fill: Color,
    ) : ParsedEye
}

private class ParsedCharacter(
    val backAccents: List<ParsedLayer>,
    val body: List<ParsedLayer>,
    val frontAccents: List<ParsedLayer>,
    val eyes: List<ParsedEye>,
)

private fun parseLayer(spec: CharacterPath): ParsedLayer {
    val path = PathParser().parsePathString(spec.d).toPath().apply {
        if (spec.evenOdd) fillType = PathFillType.EvenOdd
    }
    val strokeColor = spec.strokeArgb?.let(::Color)
    val strokeStyle = if (strokeColor != null && spec.strokeWidth > 0f) {
        val cap = when (spec.strokeCap) {
            "round" -> StrokeCap.Round
            "square" -> StrokeCap.Square
            else -> StrokeCap.Butt
        }
        val join = when (spec.strokeJoin) {
            "round" -> StrokeJoin.Round
            "bevel" -> StrokeJoin.Bevel
            else -> StrokeJoin.Miter
        }
        Stroke(width = spec.strokeWidth, cap = cap, join = join)
    } else null
    return ParsedLayer(path, spec.fillArgb?.let(::Color), strokeColor, strokeStyle)
}

private fun parseCharacter(characterId: CharacterId): ParsedCharacter {
    val spec = CharacterCatalog.spec(characterId)
    return ParsedCharacter(
        backAccents = spec.backAccentPaths.map(::parseLayer),
        body = spec.bodyPaths.map(::parseLayer),
        frontAccents = spec.frontAccentPaths.map(::parseLayer),
        eyes = spec.eyes.map { eye ->
            when (eye) {
                is CharacterEye.Capsule -> ParsedEye.Capsule(
                    x = eye.x, y = eye.y, width = eye.width, height = eye.height, rx = eye.rx,
                    rotation = eye.rotation, cx = eye.cx, cy = eye.cy, fill = Color(eye.fillArgb),
                )
                is CharacterEye.Polygon -> ParsedEye.Polygon(
                    path = PathParser().parsePathString(eye.d).toPath(),
                    cx = eye.cx, cy = eye.cy, fill = Color(eye.fillArgb),
                )
            }
        },
    )
}

private fun DrawScope.drawLayers(layers: List<ParsedLayer>, rim: Boolean) {
    if (rim) layers.forEach { layer ->
        if (layer.fill == null) return@forEach
        drawPath(layer.path, Color(0xFF98ABC5), alpha = 0.78f, style = roundStroke((layer.strokeStyle?.width ?: 0f) + 6f))
    }
    layers.forEach { layer ->
        layer.fill?.let { drawPath(layer.path, it) }
        if (layer.stroke != null && layer.strokeStyle != null) {
            drawPath(layer.path, layer.stroke, style = layer.strokeStyle)
        }
    }
}

@Composable
internal fun rememberReducedMotion(): Boolean {
    val context = LocalContext.current
    return remember(context) {
        runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
}

@Composable
internal fun rememberLifecycleResumed(): Boolean {
    val owner = LocalLifecycleOwner.current
    var resumed by remember(owner) { mutableStateOf(owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) }
    DisposableEffect(owner) {
        val observer = LifecycleEventObserver { _, _ ->
            resumed = owner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        }
        owner.lifecycle.addObserver(observer)
        onDispose { owner.lifecycle.removeObserver(observer) }
    }
    return resumed
}

private val parsedCharacters by lazy { CharacterId.entries.associateWith(::parseCharacter) }

internal fun DrawScope.drawCharacterBody(characterId: CharacterId, frame: MascotFrame, dark: Boolean) {
    val spec = CharacterCatalog.spec(characterId)
    val parsed = parsedCharacters.getValue(characterId)
    val rim = dark && characterId in CharacterProps.darkBodies
    val pose = frame.pose
    val (px, py) = CharacterProps.pivots.getValue("body")
    val pivot = Offset(px, py)
    val accent = Offset(spec.accentPivotX, spec.accentPivotY)
    withTransform({
        translate(frame.bodyX, pose.bodyOffsetY)
        rotate(pose.bodyTiltDeg, pivot)
        scale(pose.bodyScale, frame.scaleY, pivot)
    }) {
        rotate(pose.accentDeg, accent) { drawLayers(parsed.backAccents, rim) }
        drawLayers(parsed.body, rim)
        rotate(pose.accentDeg, accent) { drawLayers(parsed.frontAccents, rim) }
        translate(pose.gazeX, pose.gazeY) {
            parsed.eyes.forEach { eye ->
                val center = Offset(eye.cx, eye.cy)
                rotate((eye as? ParsedEye.Capsule)?.rotation ?: 0f, center) {
                    scale(1f, pose.eyeScaleY, center) {
                        when (eye) {
                            is ParsedEye.Capsule -> drawRoundRect(
                                eye.fill, Offset(eye.x, eye.y), Size(eye.width, eye.height),
                                CornerRadius(eye.rx, eye.rx), alpha = 1 - frame.joy,
                            )
                            is ParsedEye.Polygon -> drawPath(eye.path, eye.fill, alpha = 1 - frame.joy)
                        }
                    }
                }
                if (frame.joy > 0f) translate(eye.cx, eye.cy) {
                    scale(1f, frame.joy, Offset.Zero) { drawPath(smile, eye.fill, frame.joy, style = roundStroke(7f)) }
                }
            }
        }
    }
}

// Draw-only history. Reading and updating this never schedules recomposition.
private class PoseHistory {
    var last: MascotFrame? = null
}

enum class CharacterStage { Icon, Brand, Chat, Hero }

private val smile by lazy { PathParser().parsePathString("M-9 3Q0-11 9 3").toPath() }
internal val propPaths by lazy {
    CharacterProps.paths.mapValues { (_, paths) ->
        paths.map { spec -> spec to PathParser().parsePathString(spec.d).toPath() }
    }
}

private fun roundStroke(width: Float) = Stroke(width, cap = StrokeCap.Round, join = StrokeJoin.Round)

internal fun DrawScope.drawProps(parts: List<PropPart>, dark: Boolean, opacity: Float = 1f) {
    val palette = if (dark) CharacterProps.dark else CharacterProps.light
    fun paint(part: PropPart, children: Boolean = false) {
        if (part.opacity <= 0f) return
        withTransform({
            translate(part.x, part.y)
            rotate(part.angle, Offset.Zero)
            scale(part.sx, part.sy, Offset.Zero)
        }) {
            propPaths.getValue(part.name).forEachIndexed { index, (spec, original) ->
                if (dark && index == 0 && part.name in listOf("book", "note", "pencil")) {
                    drawPath(original, Color(palette.getValue("ink")), alpha = opacity, style = roundStroke(13f))
                }
                val path = if (part.length == null) original else {
                    val measure = PathMeasure().apply { setPath(original, false) }
                    Path().apply { measure.getSegment(0f, min(part.length, measure.length), this, true) }
                }
                val alpha = spec.opacity * part.opacity * opacity
                (part.color ?: spec.fill)?.let { drawPath(path, Color(palette.getValue(it)), alpha) }
                spec.stroke?.let { drawPath(path, Color(palette.getValue(it)), alpha, style = roundStroke(spec.width)) }
            }
            if (children) for (index in 1 until parts.size) paint(parts[index])
        }
    }
    when (parts.firstOrNull()?.name) {
        "lens", "book", "note" -> paint(parts.first(), true)
        else -> parts.forEach { paint(it) }
    }
}

@Composable
private fun displayState(target: CharacterState): CharacterState {
    if (!target.active) return target
    var shown by remember { mutableStateOf(target) }
    var since by remember { mutableLongStateOf(SystemClock.uptimeMillis()) }
    LaunchedEffect(target) {
        if (target == shown) return@LaunchedEffect
        delay(characterDwellMs(shown, target, SystemClock.uptimeMillis() - since))
        since = SystemClock.uptimeMillis()
        shown = target
    }
    return shown
}

@Composable
fun CharacterGraphic(
    characterId: CharacterId,
    size: Dp,
    state: CharacterState = CharacterState.Idle,
    stage: CharacterStage = CharacterStage.Icon,
    animated: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val spec = CharacterCatalog.spec(characterId)
    val enabled = animated && state != CharacterState.Hidden
    val shown = displayState(if (enabled) state else CharacterState.Idle)
    val hero = enabled && stage == CharacterStage.Hero
    val dark = Sm.isDark
    val reduced = rememberReducedMotion()
    val live = enabled && !reduced && rememberLifecycleResumed()
    // Read the frame clock inside Canvas so ticks only invalidate drawing.
    val history = remember(characterId) { PoseHistory() }
    val previous = remember(shown, characterId) { history.last }
    val settling = !enabled && previous != null && state != CharacterState.Hidden && !reduced
    val elapsed = remember(shown) { mutableLongStateOf(0L) }
    LaunchedEffect(shown, live, settling) {
        if (!live && !settling) return@LaunchedEffect
        val limit = if (settling) 140L else shown.burstMs
        val start = withFrameMillis { it } - elapsed.longValue
        if (limit == null) {
            // Respect Compose's InfiniteAnimationPolicy (including UI test clocks).
            while (true) elapsed.longValue = withInfiniteAnimationFrameMillis { it } - start
        } else {
            while (elapsed.longValue < limit) elapsed.longValue = withFrameMillis { it } - start
        }
    }
    val drawRestingPencil = (stage == CharacterStage.Brand || stage == CharacterStage.Chat || hero) && state != CharacterState.Hidden
    val hasRestingPencil = drawRestingPencil && shown == CharacterState.Idle
    val heroSteady = hero && (shown == CharacterState.Idle || shown == CharacterState.Typing)
    val height = if (hero) size * 1.0625f else size
    val box = when {
        stage == CharacterStage.Brand -> CharacterViewBox(16f, 14f, 264f, 212f)
        stage == CharacterStage.Chat || shown.hasProps -> CharacterProps.stage
        heroSteady -> CharacterViewBox(12f, 10f, 272f, 229.5f)
        hero -> CharacterViewBox(CharacterCatalog.HERO_VIEW_X, CharacterCatalog.HERO_VIEW_Y, CharacterCatalog.HERO_VIEW_W, CharacterCatalog.HERO_VIEW_H)
        else -> CharacterViewBox(CharacterCatalog.ICON_VIEW_X, CharacterCatalog.ICON_VIEW_Y, CharacterCatalog.ICON_VIEW_W, CharacterCatalog.ICON_VIEW_H)
    }
    val width = when {
        stage == CharacterStage.Brand -> height * (264f / 212f)
        stage == CharacterStage.Chat && hasRestingPencil -> height * (284f / 222f)
        heroSteady -> height * (272f / 229.5f)
        shown.hasProps -> height * (box.width / box.height)
        else -> size
    }
    val slotWidth = if (stage == CharacterStage.Chat && !reduced) {
        animateDpAsState(width, tween(220, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)), label = "avatar-width").value
    } else width
    Canvas(modifier.size(slotWidth, height)) {
        val frame = characterFrame(characterId, shown, if (live) elapsed.longValue / 1000f else null, restingPencil = drawRestingPencil)
            .blendFrom(previous, if (live || settling) elapsed.longValue else 140L)
        history.last = frame
        val pose = frame.pose
        val fit = this.size.height / box.height
        withTransform({
            translate(if (stage == CharacterStage.Chat) 0f else (this@Canvas.size.width - box.width * fit) / 2f, 0f)
            scale(fit, fit, Offset.Zero)
            translate(-box.x, -box.y)
        }) {
            if (hero) {
                val rx = spec.shadowRx * (1 + pose.bodyOffsetY * 0.012f)
                drawOval(if (dark) Color(0xFFAAB9D2) else Color(0xFF13233F),
                    Offset(120 - rx, 220.5f), Size(rx * 2, 13f), alpha = 0.105f + pose.bodyOffsetY * 0.003f)
            }
            drawCharacterBody(characterId, frame, dark)
            val enter = if (live && !hasRestingPencil) (elapsed.longValue / 180f).coerceIn(0f, 1f) else 1f
            val opacity = 1 - (1 - enter) * (1 - enter) * (1 - enter)
            if (frame.parts.isNotEmpty() && opacity > 0f) translate(frame.propX, frame.propY) {
                scale(0.86f + 0.14f * opacity, pivot = Offset(244f, 120f)) {
                    drawProps(frame.parts, dark, opacity)
                }
            }
        }
    }
}

/**
 * 空白聊天首页的主视觉角色（网页 src/components/mascot.tsx）：
 * 展示用户选择的官方角色（默认 Quill）或自定义上传图片，跟随真实聊天状态反馈。
 */
@Composable
fun Mascot(
    lookDown: Boolean = false,
    state: CharacterState? = null,
    size: Dp = 64.dp,
    modifier: Modifier = Modifier,
) {
    val resolved = resolveAppIcon(currentAppIcon())
    val effectiveState = state ?: if (lookDown) CharacterState.Typing else CharacterState.Idle

    when (resolved) {
        is ResolvedAppIcon.Image -> {
            val bitmap = rememberAppIconImage(resolved.dataUrl)
            if (bitmap != null) {
                Box(modifier.size(size, size * 1.0625f), Alignment.Center) {
                    val shape = RoundedCornerShape(percent = 22)
                    Image(
                        bitmap = bitmap,
                        contentDescription = null,
                        modifier = Modifier.size(size * (60f / 64f)).shadow(6.dp, shape).clip(shape),
                        contentScale = ContentScale.Crop,
                        filterQuality = FilterQuality.Medium,
                    )
                }
            } else {
                CharacterGraphic(
                    characterId = CharacterId.Default,
                    size = size,
                    state = effectiveState,
                    stage = CharacterStage.Hero,
                    animated = true,
                    modifier = modifier,
                )
            }
        }
        is ResolvedAppIcon.Character -> {
            CharacterGraphic(
                characterId = resolved.characterId,
                size = size,
                state = effectiveState,
                stage = CharacterStage.Hero,
                animated = true,
                modifier = modifier,
            )
        }
    }
}
