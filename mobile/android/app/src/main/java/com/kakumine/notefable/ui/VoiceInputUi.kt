package com.kakumine.notefable.ui

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.StringRes
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextDirection
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.kakumine.notefable.R
import com.kakumine.notefable.data.ApiException
import com.kakumine.notefable.data.ChatBackend
import com.kakumine.notefable.data.VoiceRecorder
import com.kakumine.notefable.data.formatDuration
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch

internal sealed interface VoiceNotice {
    data class Local(@param:StringRes val message: Int) : VoiceNotice
    data class Server(val message: String) : VoiceNotice
}

// Owned by the chat ViewModel so a navigation/identity change can invalidate even a pending permission
// result immediately. The composer also cancels on disposal, including when switching workspaces.
internal class VoiceInput(private val scope: CoroutineScope, private val backend: ChatBackend) {
    var notice by mutableStateOf<VoiceNotice?>(null)
    var requesting by mutableStateOf(false)
        private set
    var active by mutableStateOf(false)
        private set
    var transcribing by mutableStateOf(false)
        private set
    var preview by mutableStateOf("")
        private set
    var seconds by mutableIntStateOf(0)
        private set
    var levels by mutableStateOf(emptyList<Float>())
        private set
    private var job: Job? = null
    private var finishSignal: CompletableDeferred<Unit>? = null

    fun request(context: Context, launch: () -> Unit) {
        if (requesting || active) return
        notice = null
        if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_MICROPHONE)) {
            notice = VoiceNotice.Local(R.string.voice_no_mic)
            return
        }
        requesting = true
        launch()
    }

    fun permissionResult(context: Context, granted: Boolean, insert: (String) -> Unit) {
        if (!requesting) return
        requesting = false
        if (!granted || !context.canRecordAudio()) {
            notice = VoiceNotice.Local(R.string.voice_mic_denied)
            return
        }
        val finish = CompletableDeferred<Unit>()
        finishSignal = finish
        active = true
        seconds = 0
        levels = emptyList()
        job = scope.launch {
            try {
                val result = VoiceRecorder.record(
                    backend, context.cacheDir, finish,
                    onSample = { elapsed, sample ->
                        seconds = elapsed
                        levels = levels.takeLast(159) + sample
                    },
                    onFinish = { transcribing = true },
                    onPreview = { preview = it },
                )
                ensureActive()
                if (result.interrupted) {
                    notice = VoiceNotice.Local(R.string.check_connection)
                    // An interruption must never act as confirmation.
                    if (result.text.isBlank()) return@launch
                    if (!transcribing) finish.await()
                }
                if (result.text.isBlank()) notice = VoiceNotice.Local(R.string.voice_no_speech)
                else insert(result.text)
                if (result.interrupted) notice = VoiceNotice.Local(R.string.check_connection)
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                ensureActive()
                notice = when {
                    error is ApiException -> VoiceNotice.Server(error.message.orEmpty())
                    transcribing || error is java.io.IOException -> VoiceNotice.Local(R.string.check_connection)
                    error is SecurityException -> VoiceNotice.Local(R.string.voice_mic_denied)
                    else -> VoiceNotice.Local(R.string.voice_start_failed)
                }
            } finally {
                if (finishSignal === finish) reset()
            }
        }
    }

    fun finish() {
        finishSignal?.complete(Unit)
    }

    fun cancel() {
        job?.cancel()
        reset()
        notice = null
    }

    private fun reset() {
        job = null
        finishSignal = null
        requesting = false
        preview = ""
        active = false
        transcribing = false
        levels = emptyList()
    }
}

internal fun Context.canRecordAudio() =
    ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

@Composable
internal fun VoiceLifecycle(voice: VoiceInput) {
    BackHandler(enabled = voice.active) { voice.cancel() }
    // A dialog can obscure the recorder without stopping the activity. The runtime permission
    // prompt also takes focus, but does so before capture starts.
    val windowFocused = LocalWindowInfo.current.isWindowFocused
    LaunchedEffect(windowFocused) {
        if (!windowFocused && voice.active) voice.cancel()
    }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { voice.cancel() }
    DisposableEffect(voice) { onDispose { voice.cancel() } }
}

@Composable
internal fun VoiceMicButton(voice: VoiceInput, enabled: Boolean, insert: (String) -> Unit) {
    val context = LocalContext.current.applicationContext
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (enabled) voice.permissionResult(context, granted, insert) else voice.cancel()
    }
    VoiceButton(Lucide.Mic, R.string.voice_input, enabled = enabled && !voice.requesting) {
        voice.request(context) {
            if (context.canRecordAudio()) voice.permissionResult(context, true, insert)
            else permission.launch(Manifest.permission.RECORD_AUDIO)
        }
    }
}

@Composable
internal fun VoiceBar(voice: VoiceInput) {
    val reduced = rememberReducedMotion()
    val ink = Sm.Ink
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        VoiceButton(Lucide.X, R.string.cancel, onClick = voice::cancel)
        Canvas(Modifier.weight(1f).height(32.dp)) {
            val levels = if (reduced) emptyList() else voice.levels
            val count = (size.width / 5.dp.toPx()).toInt().coerceAtLeast(1)
            val step = size.width / count
            repeat(count) { i ->
                val sample = levels.getOrNull(levels.size - count + i)
                val height = if (reduced) 0.14f else 0.08f + (sample ?: 0f) * 0.86f
                val x = (if (layoutDirection == LayoutDirection.Rtl) count - i - 0.5f else i + 0.5f) * step
                val y = center.y * height
                drawLine(
                    if (sample == null) ink.copy(alpha = 0.28f) else ink,
                    Offset(x, center.y - y), Offset(x, center.y + y), 2.5.dp.toPx(), StrokeCap.Round,
                )
            }
        }
        Text(
            formatDuration(voice.seconds), color = Sm.Text, maxLines = 1,
            style = TextStyle(fontSize = 15.sp, fontFeatureSettings = "tnum", textDirection = TextDirection.Ltr),
        )
        if (voice.transcribing) {
            val label = stringResource(R.string.voice_transcribing)
            Box(Modifier.size(40.dp).semantics { contentDescription = label }, Alignment.Center) {
                UploadProgressRing(null, size = 22.dp)
            }
        } else {
            VoiceButton(Lucide.Check, R.string.voice_finish, primary = true, onClick = voice::finish)
        }
    }
}

@Composable
private fun VoiceButton(
    icon: List<String>,
    @StringRes label: Int,
    enabled: Boolean = true,
    primary: Boolean = false,
    onClick: () -> Unit,
) {
    val description = stringResource(label)
    Box(
        Modifier.size(40.dp).clip(CircleShape)
            .background(if (primary) Sm.Ink else Sm.Hover)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = description },
        Alignment.Center,
    ) {
        LucideIcon(icon, 20.dp, if (primary) Sm.OnInk else if (enabled) Sm.Ink else Sm.Faint)
    }
}
