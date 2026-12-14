package com.kakumine.notefable.ui

import android.animation.ValueAnimator
import android.graphics.BitmapFactory
import android.os.SystemClock
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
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
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.kakumine.notefable.R
import java.lang.ref.WeakReference
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.sin

@Composable
internal fun GeneratingImagePreview() {
    val shape = RoundedCornerShape(16.dp)
    Box(
        Modifier.widthIn(max = 448.dp).fillMaxWidth().aspectRatio(1.5f).clip(shape)
            .border(1.dp, Sm.pick(Color(0x0F0F172A), Color(0x1AFFFFFF)), shape),
    ) {
        PaperArtist(Modifier.matchParentSize())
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
internal fun PaperReveal(modifier: Modifier) {
    if (!ValueAnimator.areAnimatorsEnabled()) return
    val fold = remember { Animatable(0f) }
    LaunchedEffect(fold) { fold.animateTo(1f, tween(840)) }
    if (fold.value < 1f) PaperArtist(modifier, fold)
}

// Reuse the already decoded artwork during the handoff from the placeholder to the fold.
private var cachedArt = WeakReference<ImageBitmap>(null)

private fun sketchTime(millis: Long) = (millis * 0.00082 % 1000).toFloat()

@Composable
private fun PaperArtist(modifier: Modifier, fold: Animatable<Float, *>? = null) {
    val assets = LocalContext.current.assets
    val art = produceState(cachedArt.get(), assets) {
        if (value == null) {
            val bitmap = withContext(Dispatchers.IO) {
                assets.open("paper_artist.png").use { BitmapFactory.decodeStream(it).asImageBitmap() }
            }
            cachedArt = WeakReference(bitmap)
            value = bitmap
        }
    }
    val dark = Sm.isDark
    // Seed each handoff from the frame clock's time base, before the first callback.
    val animate = ValueAnimator.areAnimatorsEnabled()
    val time = remember(animate) {
        mutableFloatStateOf(if (animate) sketchTime(SystemClock.uptimeMillis()) else 0f)
    }
    if (animate) {
        LaunchedEffect(Unit) {
            var last = 0L
            while (true) {
                withFrameMillis { now ->
                    if (now - last >= 30) {
                        time.floatValue = sketchTime(now)
                        last = now
                    }
                }
            }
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
                    art.value?.let { drawArtist(it, dark, time.floatValue + 2.66f) }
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

// The sheet has two 600 × 400 landscapes, then the two expressions, shadow and spark (all at 2×).
private fun DrawScope.drawArtist(art: ImageBitmap, dark: Boolean, clock: Float) {
    fun sprite(x: Int, y: Int, w: Int, h: Int, left: Int, top: Int, width: Int = w, height: Int = h, alpha: Float = 1f) {
        drawImage(art, IntOffset(2 * x, 2 * y), IntSize(2 * w, 2 * h), IntOffset(left, top), IntSize(width, height), alpha)
    }
    fun height(u: Float, ridge: Boolean): Float {
        val a = PI * u
        return (253 - sin(a) * (if (ridge) 49 - 25 * cos(6.4 * a) + 15 * sin(3 * a) else 44 + 17 * sin(3 * a))).toFloat()
    }
    val phase = clock % 5f
    val forward = clock % 10 < 5
    val t = phase / 5
    val progress = t * t * (3 - 2 * t)
    val u = if (forward) progress else 1 - progress
    val edge = minOf(phase, 5f - phase)
    val lift = exp(-40f * edge * edge)
    val x = 123 + 394 * u
    val y = height(u, forward) - 21 * lift
    val ink = if (dark) Color(0xFFFF9A52) else Color(0xFFE46732)
    fun trace(ridge: Boolean, start: Float, end: Float, opacity: Float) {
        val path = Path()
        for (i in 0..120) {
            val p = start + (end - start) * i / 120
            if (i == 0) path.moveTo(123 + 394 * p, height(p, ridge)) else path.lineTo(123 + 394 * p, height(p, ridge))
        }
        drawPath(path, ink, alpha = opacity, style = Stroke(3.35f, cap = StrokeCap.Round))
    }
    sprite(0, if (dark) 400 else 0, 600, 400, 0, 0)
    trace(!forward, 0f, 1f, 1f - progress)
    trace(forward, if (forward) 0f else u, if (forward) u else 1f, 1f)
    translate(x, y) {
        sprite(300, 860, 170, 40, -131, (270 - y).toInt())
        val tilt = .068 * sin(clock * 3.6) + .05 * sin(clock * PI / 5)
        rotate(Math.toDegrees(tilt).toFloat(), pivot = Offset.Zero) {
            sprite(if (clock % 3.62f < .14f) 150 else 0, 800, 150, 160, -105, -138)
        }
        repeat(3) {
            val age = (clock * 1.5f + it / 3f) % 1f
            val r = (1 - age) * 6
            val dx = (if (forward) -1 else 1) * (7 + age * 29)
            val side = (2 * r).toInt()
            if (side > 0) sprite(472, 868, 24, 24, (dx - r).toInt(), (-27 * age - r).toInt(), side, side, (1 - age) * (1 - lift))
        }
    }
}
