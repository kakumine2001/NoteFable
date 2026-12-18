package com.kakumine.notefable.data

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.asinh
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.tanh

data class PropPart(
    val name: String, val x: Float, val y: Float, val angle: Float = 0f,
    val sx: Float = 1f, val sy: Float = sx, val opacity: Float = 1f,
    val length: Float? = null, val color: String? = null,
)

data class MascotFrame(
    val pose: CharacterStatePose, val bodyX: Float, val scaleY: Float, val joy: Float,
    val propX: Float, val propY: Float, val parts: List<PropPart>,
)

private fun ease(value: Float): Float {
    val v = value.coerceIn(0f, 1f)
    return v * v * (3 - 2 * v)
}

private fun ramp(p: Float, a: Float, b: Float) = ease((p - a) / (b - a))
private fun bell(p: Float, mid: Float, w: Float) = 1 - ease(abs(p - mid) / w)

// Arc length of the five quadratic waves, up to the nib.
private fun inkLength(i: Int, k: Float): Float {
    fun primitive(z: Float) = 0.5f * (z * hypot(12f, z) + 144 * asinh(z / 12))
    fun segment(start: Float, delta: Float, t: Float) =
        (primitive(start + delta * t) - primitive(start)) / delta
    if (i == 0) return segment(-22f, 36f, k)
    return segment(-22f, 36f, 1f) + (i - 1) * segment(-14f, 28f, 1f) + segment(-14f, 28f, k)
}

// Same local coordinates and seconds as character-motion.ts. Omit seconds for reduced motion.
fun characterFrame(id: CharacterId, state: CharacterState, seconds: Float? = null, restingPencil: Boolean = false): MascotFrame {
    val m = CharacterCatalog.spec(id).motion
    val anchor = CharacterProps.anchors.getValue(id)
    val tau = 2 * PI.toFloat()
    val t = seconds?.let { it + if (state == CharacterState.Responding) CharacterTiming.writingStart else 0f } ?: state.stillSeconds
    val breath = sin(t * tau / CharacterTiming.breath)
    val parts = ArrayList<PropPart>(3)
    fun trace(name: String, length: Float, fade: Float, x: Float = 0f, y: Float = 0f) {
        parts.add(PropPart(name, x, y, opacity = fade * min(1f, length / 5.5f), length = length))
    }
    var x = 0f
    var y = 0f
    var angle = 0f
    var sx = 1f
    var sy = 1f
    var accent = 0f
    var dx = 0f
    var dy = 0f
    var lid = 1f
    var joy = 0f
    if (seconds != null && state.burstMs == null && state != CharacterState.Hidden) {
        val blink = (t + id.ordinal * CharacterTiming.blinkStagger) % CharacterTiming.blink
        lid = 1 - 0.9f * maxOf(bell(blink, 2.63f, 0.105f), bell(blink, 5.83f, 0.105f), bell(blink, 6.1f, 0.105f))
    }
    when (state) {
        CharacterState.Hidden -> Unit
        CharacterState.Idle -> {
            val f = 0.5f - 0.5f * cos(t * tau * 1000 / m.floatDurationMs)
            val u = t % CharacterTiming.idleAccent
            if (restingPencil) {
                val tilt = if (seconds == null) 0f else bell(u, 1.1f, 0.38f) - 0.4f * bell(u, 1.55f, 0.27f)
                parts.add(PropPart("pencil", 190f + 3.3f * tilt, 191f - 4.1f * f, 30f - 8f * tilt, 0.9f))
            }
            y = -m.floatAmplitude * f
            angle = m.idleBodyTiltDeg * f
            accent = m.idleAccentDeg * (bell(u, 1.1f, 0.21f) - 0.36f * bell(u, 1.42f, 0.19f) + 0.3f * bell(u, 1.67f, 0.15f))
        }
        CharacterState.Typing -> {
            y = 2 + breath * 2.7f
            angle = m.typingTiltDeg * 2.45f + breath * 1.25f
            accent = -m.typingAccentDeg * (1.3f + 0.55f * breath)
            dx = 2f
            dy = m.typingGazeY
            lid *= 0.93f
        }
        CharacterState.Thinking -> {
            val rock = cos(t * tau / CharacterTiming.thinking)
            y = -3 - 2.7f * sin(t * tau / CharacterTiming.thinking)
            angle = m.thinkingTiltDeg * 1.7f * rock
            accent = m.thinkingAccentDeg * (0.4f + 0.65f * rock)
            dx = m.thinkingGazeX * tanh(rock * 2)
            dy = -5.2f + 1.5f * rock
            for (i in 0 until 3) {
                val k = sin((t - i * CharacterTiming.dotStagger) * tau / CharacterTiming.dots)
                val z = floatArrayOf(0.72f, 0.95f, 1.15f)[i] * (1 + k * 0.09f)
                parts.add(PropPart("dots", 223f + i * 34, 85 - i * 22 - k * 7, 0f, z, color = if (i == 2) "sun" else "warm"))
            }
        }
        CharacterState.Searching -> {
            val w = t * tau / CharacterTiming.searching
            val scan = sin(w)
            y = -1 - 4 * cos(w)
            angle = 1 + 4 * scan
            accent = m.thinkingAccentDeg * (0.4f + 0.52f * scan)
            dx = 3 + 5 * scan
            dy = -3 + 5 * cos(w * 2)
            parts.add(PropPart("lens", 252 + 8 * scan + anchor.lens, 112 + 17 * cos(w * 2), 10 + 15 * scan))
            val pulse = 1 + 0.07f * sin(2 * w)
            parts.add(PropPart("signal", 0f, 0f, 0f, pulse, pulse, 0.62f + 0.36f * sin(2 * w)))
        }
        CharacterState.Reading -> {
            val u = t % CharacterTiming.reading / CharacterTiming.reading
            val scan = ramp(u, 0f, 0.33f) - ramp(u, 0.33f, 0.41f) + ramp(u, 0.42f, 0.74f) - ramp(u, 0.8f, 1f)
            y = 2 + 2.6f * sin(u * 2 * tau)
            angle = 4 + 1.5f * sin(u * 2 * tau)
            accent = m.respondingAccentDeg * (0.6f + 0.4f * scan)
            dx = -4 + 11 * scan
            dy = 5 + 2 * scan
            lid *= 0.89f
            parts.add(PropPart("book", 232f, 172 + 2 * breath, -4 + 1.6f * breath))
            trace("mark", ramp(u, 0.15f, 0.48f) * 30.8f, 1 - ramp(u, 0.71f, 0.87f))
            val turn = ramp(u, 0.58f, 0.96f)
            parts.add(PropPart("flap", 0f, 0f, 0f, 1 - 2 * turn, 1 + 0.13f * sin(PI.toFloat() * turn), ramp(u, 0.55f, 0.64f) * (1 - ramp(u, 0.9f, 1f))))
        }
        CharacterState.Responding -> {
            val u = t % CharacterTiming.writing / CharacterTiming.writing
            val f = ramp(u, 0.035f, 0.78f)
            val back = ramp(u, 0.8f, 1f)
            val rhythm = sin(tau * f * 2.5f)
            val lift = sin(PI.toFloat() * back)
            y = -1 - 3.7f * rhythm - 3 * lift
            angle = m.respondingTiltDeg * 1.6f + 1.6f * rhythm
            accent = m.respondingAccentDeg * (0.68f + 0.5f * rhythm)
            dx = 4 + 4 * (f - back)
            dy = 6 - 2.5f * lift - rhythm
            val z = f * 5
            val i = min(4, z.toInt())
            val k = z - i
            val h = if (i == 0) -22 * k * (1 - k) - 4 * k * k else -4 + (if (i % 2 == 1) 14.0f else -14.0f) * k * (1 - k)
            trace("scribble", inkLength(i, k), 1 - ramp(u, 0.77f, 0.995f), 196f, 203f)
            parts.add(PropPart("pencil", 196 + 60 * (f - back), 203 + h - 30 * lift + 4 * back, 33 - 13 * f + 13 * back + 5 * rhythm - 8 * lift))
        }
        CharacterState.Drafting -> {
            val u = t % CharacterTiming.drafting / CharacterTiming.drafting
            val f = ramp(u, 0.15f, 0.67f)
            val back = ramp(u, 0.71f, 0.99f)
            val lift = sin(PI.toFloat() * back)
            val jot = sin(f * tau * 2)
            y = 1 + 2.7f * jot - 4 * lift
            angle = 4 + 1.8f * jot
            accent = m.typingAccentDeg * (0.4f + 0.6f * jot)
            dx = 2 + 5 * (f - back)
            dy = 6 - 4 * lift
            parts.add(PropPart("note", 240f, 150f, -8 + 1.4f * breath))
            trace("edit", f * 42, 1 - ramp(u, 0.8f, 1f))
            parts.add(PropPart("pencil", -21 + 42 * (f - back), 28 - 3 * jot - 26 * lift, 44 + 6 * jot - 7 * lift, 0.75f))
        }
        CharacterState.Completed -> {
            val dip = bell(t, 0.12f, 0.12f)
            val jump = bell(t, 0.34f, 0.22f)
            val land = bell(t, 0.61f, 0.16f)
            y = m.completedNodY * (dip + 0.58f * land) - 9 * jump
            angle = 3 * dip - 3 * jump + 1.4f * land
            sx = 1 + 0.055f * dip - 0.028f * jump + 0.028f * land
            sy = 1 - 0.058f * dip + 0.032f * jump - 0.03f * land
            accent = m.completedAccentDeg * (dip - 1.2f * jump + 0.4f * land)
            joy = ramp(t, 0.07f, 0.18f) * (1 - ramp(t, 0.54f, 0.72f))
            for (i in 0 until 3) {
                val u = t - i * CharacterTiming.starStagger
                val pop = ramp(u, 0.01f, 0.23f)
                val fade = 1 - ramp(u, 0.49f, 0.86f)
                val fly = ramp(u, 0f, 0.8f)
                val scale = floatArrayOf(1.0f, 0.62f, 0.49f)[i] * (pop + 0.17f * bell(u, 0.23f, 0.13f)) * (0.7f + 0.3f * fade)
                val starX = floatArrayOf(231.0f, 274.0f, 257.0f)[i] + fly * 13
                val starY = floatArrayOf(78.0f, 106.0f, 42.0f)[i] - fly * 17
                parts.add(PropPart("star", starX, starY, -20 + 40 * fly, scale, scale, fade * pop, color = if (i == 1) "orange" else "sun"))
            }
        }
        CharacterState.Error -> {
            val drop = ramp(t, 0f, 0.28f) * (1 - ramp(t, 0.64f, CharacterTiming.errorEnd))
            x = 7 * sin(t * tau * 5.5f) * (1 - ramp(t, 0.12f, 0.45f))
            y = drop * m.errorDropY * 1.55f
            angle = m.errorTiltDeg * 2 * drop
            accent = m.errorAccentDeg * drop
            dy = 6 * drop
            lid = 1 - 0.36f * drop
            val f = ramp(t, 0f, 0.2f) * (1 - ramp(t, 0.66f, 0.97f))
            val scale = f + 0.13f * bell(t, 0.22f, 0.12f)
            parts.add(PropPart("bang", 242f, 90f, 9 + 12 * sin(t * 14) * exp(-t * 2), scale, scale, f))
        }
    }
    if (id == CharacterId.Loop) {
        dy *= 0.48f
        dx *= 0.75f
    }
    if (id == CharacterId.Orbit || id == CharacterId.Velo) accent *= 0.46f
    val high = state == CharacterState.Thinking || state == CharacterState.Completed || state == CharacterState.Error
    val pose = CharacterStatePose(y, angle, sx, accent, dx, dy, lid * (1 - 0.8f * joy))
    return MascotFrame(pose, x, sy, joy, anchor.x + (if (high) anchor.top else 0f), anchor.y, parts)
}

fun MascotFrame.blendFrom(prior: MascotFrame?, elapsedMs: Long): MascotFrame {
    if (prior == null || elapsedMs >= 140) return this
    val v = 1 - elapsedMs.coerceAtLeast(0L) / 140f
    fun mix(a: Float, b: Float) = a + (b - a) * (1 - v * v * v)
    val a = prior.pose
    val b = pose
    return copy(
        bodyX = mix(prior.bodyX, bodyX), scaleY = mix(prior.scaleY, scaleY), joy = mix(prior.joy, joy),
        pose = CharacterStatePose(
            mix(a.bodyOffsetY, b.bodyOffsetY), mix(a.bodyTiltDeg, b.bodyTiltDeg), mix(a.bodyScale, b.bodyScale),
            mix(a.accentDeg, b.accentDeg), mix(a.gazeX, b.gazeX), mix(a.gazeY, b.gazeY), mix(a.eyeScaleY, b.eyeScaleY),
        ),
    )
}

data class PostcardPose(
    val time: Float, val u: Float, val hills: Boolean, val intro: Float,
    val pencilX: Float, val pencilY: Float, val angle: Float, val blink: Float,
)

fun postcardPose(seconds: Float?): PostcardPose {
    val t = seconds ?: 0f
    val beat = if (seconds == null) 0.681f else t / 8.6f + 0.05f
    val u = beat % 1f
    val f = ramp(u, 0.04f, 0.70f) - ramp(u, 0.795f, 1f)
    val lift = ramp(u, 0.7f, 0.79f) * (1 - ramp(u, 0.88f, 1f))
    val blink = ((t + 0.8f) % 4.73f - 3.17f) / 0.076f
    return PostcardPose(
        t, u, beat.toInt() % 2 == 1, if (seconds == null) 0f else 1 - ramp(t, 0f, 0.32f),
        -119 + 237 * f, -56 + 109 * f + 6 * sin(f * PI.toFloat() * 4) - 17 * lift,
        0.66f - 0.17f * f + 0.045f * cos(3 * t), if (seconds == null) 1f else 1 - 0.93f * exp(-blink * blink),
    )
}
