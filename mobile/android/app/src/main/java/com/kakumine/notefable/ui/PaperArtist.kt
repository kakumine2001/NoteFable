package com.kakumine.notefable.ui

import android.animation.ValueAnimator
import android.os.SystemClock
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.animation.core.withInfiniteAnimationFrameMillis
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R
import com.kakumine.notefable.data.CharacterId
import com.kakumine.notefable.data.CharacterStatePose
import com.kakumine.notefable.data.MascotFrame
import com.kakumine.notefable.data.PostcardArt
import com.kakumine.notefable.data.PostcardPose
import com.kakumine.notefable.data.PropPart
import com.kakumine.notefable.data.ResolvedAppIcon
import com.kakumine.notefable.data.postcardPose
import com.kakumine.notefable.data.resolveAppIcon
import kotlin.math.PI
import kotlin.math.sin

private val arrivalEase = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)

@Composable
internal fun GeneratingImagePreview(startedAt: Long) {
    val animate = ValueAnimator.areAnimatorsEnabled()
    val arrival = remember(startedAt, animate) {
        Animatable(if (animate) ((SystemClock.uptimeMillis() - startedAt) / 300f).coerceIn(0f, 1f) else 1f)
    }
    LaunchedEffect(arrival) {
        if (arrival.value < 1f) arrival.animateTo(1f, tween((300 * (1 - arrival.value)).toInt(), easing = androidx.compose.animation.core.LinearEasing))
    }
    val shape = RoundedCornerShape(16.dp)
    Box(
        Modifier.widthIn(max = 448.dp).fillMaxWidth().aspectRatio(1.5f)
            .graphicsLayer {
                alpha = arrivalEase.transform(arrival.value)
                scaleX = 0.98f + 0.02f * alpha
                scaleY = scaleX
            }.clip(shape)
            .border(1.dp, Sm.pick(Color(0x0F0F172A), Color(0x1AFFFFFF)), shape),
    ) {
        PaperArtist(Modifier.matchParentSize(), startedAt)
        Text(
            stringResource(R.string.generating_image),
            modifier = Modifier.align(Alignment.BottomCenter).padding(horizontal = 8.dp, vertical = 20.dp)
                .semantics { liveRegion = LiveRegionMode.Polite },
            textAlign = TextAlign.Center, fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium,
            color = Sm.pick(Color(0xFF574A3D), Color(0xFFF4EDDB)),
        )
    }
}

@Composable
internal fun PaperReveal(modifier: Modifier, startedAt: Long) {
    if (!ValueAnimator.areAnimatorsEnabled()) return
    val fold = remember { Animatable(0f) }
    LaunchedEffect(fold) { fold.animateTo(1f, tween(840)) }
    if (fold.value < 1f) PaperArtist(modifier, startedAt, fold)
}

// Placeholder, image decoding and the diagonal fold share one monotonic origin.
@Composable
private fun PaperArtist(modifier: Modifier, startedAt: Long, fold: Animatable<Float, *>? = null) {
    val icon = resolveAppIcon(currentAppIcon())
    val id = (icon as? ResolvedAppIcon.Character)?.characterId ?: CharacterId.Default
    val dark = Sm.isDark
    val animate = ValueAnimator.areAnimatorsEnabled()
    val live = animate && rememberLifecycleResumed()
    val time = remember(startedAt) { mutableFloatStateOf((SystemClock.uptimeMillis() - startedAt) / 1000f) }
    LaunchedEffect(live, startedAt) {
        if (!live) return@LaunchedEffect
        while (true) withInfiniteAnimationFrameMillis { now ->
            time.floatValue = (now - startedAt).coerceAtLeast(0L) / 1000f
        }
    }
    Canvas(modifier) {
        val w = size.width
        val h = size.height
        val d = 2 * (1f - (fold?.value ?: 0f))
        val scale = minOf(w / 600f, h / 400f)
        val mask = Path().apply { moveTo(0f, 0f); lineTo(d * w, 0f); lineTo(0f, d * h); close() }
        clipPath(mask) {
            drawRect(if (dark) Color(0xFF242322) else Color(0xFFFCF8EF))
            translate((w - scale * 600) / 2, (h - scale * 400) / 2) {
                scale(scale, pivot = Offset.Zero) {
                    drawPostcard(id, dark, postcardPose(if (animate) time.floatValue else null))
                }
            }
            if (fold != null) {
                val colors = if (dark) listOf(Color(0xFF45403A), Color(0xFF6C5C4B), Color(0xFF3E3936))
                else listOf(Color(0xFFDEC7A8), Color(0xFFFFF9E9), Color(0xFFFCF2DC))
                val middle = Offset(w * d / 2, h * d / 2)
                val brush = Brush.linearGradient(colors, middle, middle - Offset(h, w) * .08f)
                drawRect(brush, Offset(w * (d - 1), h * (d - 1)), size)
            }
        }
    }
}

private val scenery by lazy { PostcardArt.paths.mapValues { PathParser().parsePathString(it.value).toPath() } }
private val dots by lazy {
    Path().apply {
        for (x in 10 until 600 step 20) for (y in 10 until 400 step 20) {
            addOval(Rect(Offset(x.toFloat(), y.toFloat()), 1.25f))
        }
    }
}

private fun DrawScope.place(x: Float, y: Float, radians: Float, k: Float, paint: DrawScope.() -> Unit) =
    withTransform({
        translate(x, y)
        rotate(Math.toDegrees(radians.toDouble()).toFloat(), Offset.Zero)
        scale(k, k, Offset.Zero)
    }, paint)

private fun DrawScope.drawPostcard(id: CharacterId, dark: Boolean, frame: PostcardPose) {
    val palette = if (dark) PostcardArt.dark else PostcardArt.light
    fun color(name: String) = Color(palette.getValue(name))
    val ink = color("ink")
    val sky = color("sky")
    val sun = color("sun")
    val paper = color("paper")
    val wash = color("wash")
    val guide = color("guide")
    val t = frame.time
    val u = frame.u
    fun smooth(a: Float, b: Float, p: Float = u): Float {
        val v = ((p - a) / (b - a)).coerceIn(0f, 1f)
        return v * v * (3 - 2 * v)
    }
    fun stroke(w: Float) = Stroke(w, cap = StrokeCap.Round, join = StrokeJoin.Round)
    fun paint(name: String, fill: Color? = null, width: Float = 4f, outline: Color = ink, alpha: Float = 1f) {
        val path = scenery.getValue(name)
        if (fill != null) drawPath(path, fill, alpha)
        drawPath(path, outline, alpha, style = stroke(width))
    }
    fun star(x: Float, y: Float, r: Float, fill: Color) = place(x, y, 0f, r / 26) {
        val path = propPaths.getValue("star").first().second
        drawPath(path, fill)
        drawPath(path, ink, style = stroke(6.2f))
    }
    drawPath(dots, guide, alpha = 0.46f)
    val peek = sin(t * 1.55f)
    val look = sin(PI.toFloat() * u)
    val gaze = if (id == CharacterId.Loop) 0.46f else 1f
    place(115 - 4 * peek + frame.intro * 9, 207 + 6 * peek + frame.intro * 12, -0.29f + 0.05f * peek + 0.06f * frame.intro, 0.76f) {
        translate(-120f, -120f) {
            val pose = CharacterStatePose(0f, 0f, 1f, 0f, (3 + 5 * look) * gaze, (-8 + 7 * look) * gaze, frame.blink)
            drawCharacterBody(id, MascotFrame(pose, 0f, 1f, 0f, 0f, 0f, emptyList()), dark)
        }
    }
    paint("peek")
    place(314f, 175 + 8 * frame.intro, -0.083f, 1f) {
        drawRoundRect(color("shadow"), Offset(-144f, -99f), Size(310f, 225f), CornerRadius(8f))
        paint("frame", paper, 5.4f)
        val inset = Path().apply { addRoundRect(RoundRect(Rect(-136f, -92f, 134f, 76f), CornerRadius(2f))) }
        drawPath(inset, color("leaf"))
        clipPath(inset) {
            paint("grid", width = 1.4f, outline = guide)
            val fade = 1 - smooth(0.81f, 0.99f)
            val open = smooth(0.01f, 0.42f)
            drawOval(wash, Offset(-76 - open * 265, 61 - open * 191), Size(open * 530, open * 382), alpha = fade)
            val radius = smooth(0.18f, 0.43f) * 26
            if (radius >= 0.1f) place(if (frame.hills) -54f else 37f, -18f, 0f, radius / 30) {
                drawCircle(sun, 30f, Offset.Zero, alpha = fade)
                drawCircle(ink, 30f, Offset.Zero, alpha = fade, style = stroke(3.8f))
                repeat(8) { i -> rotate(45f * i, Offset.Zero) { paint("ray", width = 3.6f, alpha = fade) } }
            }
            val m = smooth(0.275f, 0.655f)
            if (m > 0f) clipRect(-138f, -93f, -138 + 276 * m, 77f) {
                if (frame.hills) {
                    paint("hills", paper, alpha = fade)
                    paint("river", sky, 4.5f, alpha = fade)
                    fun pine(x: Float, y: Float, k: Float) = place(x, y, 0f, k) {
                        paint("trunk", width = 5f, alpha = fade)
                        paint("pine", ink, 3.4f, alpha = fade)
                    }
                    pine(74f, 12f, 0.9f)
                    pine(41f, 24f, 0.63f)
                    pine(-96f, 64f, 0.55f)
                } else {
                    paint("mountain", paper, 4.8f, alpha = fade)
                    paint("snow", wash, 3.7f, alpha = fade)
                    paint("ridge", sky, 4.5f, alpha = fade)
                    paint("water", wash, alpha = fade)
                    paint("ripple", outline = sky, alpha = fade)
                }
            }
            val f = smooth(0.47f, 0.8f)
            if (f > 0.01f) place(-24 + 138 * f, -53 - 16 * f - 6 * sin(PI.toFloat() * f), 0f, smooth(0f, 0.18f, f)) {
                drawPath(scenery.getValue("trail"), sky, fade,
                    style = Stroke(2.8f, cap = StrokeCap.Round, pathEffect = PathEffect.dashPathEffect(floatArrayOf(4f, 6f))))
                place(0f, 0f, 0.27f, 0.35f) {
                    paint("plane", paper, 5.5f, alpha = fade)
                    paint("folds", width = 5.5f, alpha = fade)
                }
            }
            for (x in listOf(-46f, 44f)) for (y in listOf(-36f, 20f)) {
                translate(x, y) { paint("cross", width = 1.7f, alpha = 0.18f) }
            }
        }
        drawPath(inset, ink, style = stroke(3.4f))
        paint("caption", outline = guide)
        listOf(sky, sun, color("orange")).forEachIndexed { i, c -> drawCircle(c, 3.7f, Offset(105f + i * 13, 93f)) }
        place(-130f, -100f, -0.44f, 1f) {
            paint("tape", sun, 2.8f, alpha = 0.91f)
            paint("shine", width = 3f, outline = paper, alpha = 0.35f)
        }
        place(frame.pencilX, frame.pencilY, frame.angle, 0.84f) { drawProps(listOf(PropPart("pencil", 0f, 0f)), dark) }
    }
    star(503f, 89f, 16 + 2 * sin(t * 1.6f), sun)
    star(527f, 115f, 8f, color("orange"))
}
