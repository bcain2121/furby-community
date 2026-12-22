package app.furby.android

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.io.File
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal data class VoiceActions(
    val toggle: () -> Unit,
    val start: () -> Unit,
    val release: () -> Unit,
    val cancel: () -> Unit,
)

@Composable
internal fun rememberVoiceActions(vm: FurbyViewModel, thread: String): VoiceActions {
    val lifecycle = LocalLifecycleOwner.current
    val haptics = LocalAppHaptics.current
    val permission = rememberMicrophonePermission(vm::voicePermissionDenied)
    DisposableEffect(lifecycle, thread) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) vm.voice.background()
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose {
            lifecycle.lifecycle.removeObserver(observer)
            vm.voice.background()
        }
    }
    val start = {
        if (!permission.granted) permission.request()
        else if (lifecycle.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) {
            haptics.heavy()
            vm.startVoiceMessage()
        }
    }
    val release = {
        haptics.confirm()
        vm.voice.release()
    }
    val cancel = {
        haptics.reject()
        vm.voice.cancelGesture()
    }
    return VoiceActions(
        { if (vm.voice.recording) release() else start() },
        start,
        release,
        cancel,
    )
}

internal fun pendingServerVoiceJob(vm: FurbyViewModel, thread: String): VoiceJob? {
    val s = vm.state
    if (s.viewingEarlier || vm.voiceMessages.threadId != thread) return null
    val newestLoadedAt = s.messages.maxOfOrNull { it.createdAt }
    val oldestLoadedAt = s.messages.minOfOrNull { it.createdAt }
    return vm.voiceMessages.items.firstOrNull { job ->
        job.stopCommandId == null &&
            job.status != "cancelled" &&
            s.messages.none { m ->
                m.voiceSource?.id == job.id ||
                    (job.appliedRunId != null && m.runId == job.appliedRunId && m.role == "user")
            } &&
            when {
                job.status in listOf("queued", "transcribing") && job.appliedRunId == null ->
                    oldestLoadedAt == null ||
                        job.createdAt >= oldestLoadedAt ||
                        vm.voice.draft?.job?.id == job.id
                job.status == "ready" && job.appliedRunId != null && job.error == null ->
                    newestLoadedAt == null || job.createdAt >= newestLoadedAt
                else -> false
            }
    }
}

private fun failedServerVoiceJob(
    vm: FurbyViewModel,
    thread: String,
    dismissedId: String?,
): VoiceJob? {
    val s = vm.state
    if (s.viewingEarlier || vm.voiceMessages.threadId != thread) return null
    val newestLoadedAt = s.messages.maxOfOrNull { it.createdAt }
    return vm.voiceMessages.items.firstOrNull { job ->
        job.id != dismissedId &&
            job.appliedRunId == null &&
            job.stopCommandId == null &&
            (job.status in listOf("failed", "interrupted") ||
                (job.status == "ready" && job.error != null)) &&
            (newestLoadedAt == null || job.createdAt >= newestLoadedAt) &&
            s.messages.none { it.voiceSource?.id == job.id }
    }
}

private data class VoiceStripPresentation(
    val kind: String,
    val durationMs: Int = 0,
    val error: String? = null,
    val uploaded: Boolean = false,
    val serverJob: VoiceJob? = null,
)

@Composable
internal fun VoiceDraftStrip(vm: FurbyViewModel, thread: String) {
    val voice = vm.voice
    val clip = voice.draft?.takeIf { it.threadId == thread }
    if (clip != null && clip.mode != "message") {
        TextButton(onClick = vm::openVoice) { Text("Resume earlier voice recording") }
        return
    }
    var dismissedFailedJobId by rememberSaveable(thread) { mutableStateOf<String?>(null) }
    val pendingJob = pendingServerVoiceJob(vm, thread)
    val failedJob =
        if (clip == null) failedServerVoiceJob(vm, thread, dismissedFailedJobId) else null
    val current =
        when {
            voice.recording && clip != null ->
                VoiceStripPresentation("recording", durationMs = clip.durationMs)
            !voice.recording &&
                ((clip != null &&
                    (voice.busy || clip.phase in listOf("uploading", "transcribing"))) ||
                    pendingJob != null) ->
                VoiceStripPresentation(
                    "transcribing",
                    durationMs = clip?.durationMs ?: pendingJob?.durationMs ?: 0,
                )
            clip != null && !voice.recording && !voice.busy ->
                VoiceStripPresentation(
                    "local-recovery",
                    durationMs = clip.durationMs,
                    error = voice.error,
                    uploaded = clip.uploaded,
                )
            failedJob != null ->
                VoiceStripPresentation(
                    "server-recovery",
                    durationMs = failedJob.durationMs,
                    error = failedJob.error ?: "Voice transcription was interrupted",
                    serverJob = failedJob,
                )
            else -> null
        }
    var remembered by remember(thread) { mutableStateOf(current) }
    if (current != null) remembered = current

    if (LocalCompanionMotion.current) {
        AnimatedVisibility(
            visible = current != null,
            enter =
                fadeIn(tween(140)) +
                    expandVertically(
                        spring(
                            dampingRatio = Spring.DampingRatioNoBouncy,
                            stiffness = Spring.StiffnessMediumLow,
                        )
                    ),
            exit =
                fadeOut(tween(110)) +
                    shrinkVertically(
                        spring(
                            dampingRatio = Spring.DampingRatioNoBouncy,
                            stiffness = Spring.StiffnessMediumLow,
                        )
                    ),
        ) {
            remembered?.let { state ->
                VoiceDraftStripBody(
                    state,
                    onRetryLocal = voice::retry,
                    onDiscardLocal = voice::discard,
                    onRetryServer = { job -> vm.voiceMessages.retry(job) },
                    onDismissServer = { job -> dismissedFailedJobId = job.id },
                )
            }
        }
    } else if (current != null) {
        VoiceDraftStripBody(
            current,
            onRetryLocal = voice::retry,
            onDiscardLocal = voice::discard,
            onRetryServer = { job -> vm.voiceMessages.retry(job) },
            onDismissServer = { job -> dismissedFailedJobId = job.id },
        )
    }
}

@Composable
private fun VoiceDraftStripBody(
    state: VoiceStripPresentation,
    onRetryLocal: () -> Unit,
    onDiscardLocal: () -> Unit,
    onRetryServer: (VoiceJob) -> Unit,
    onDismissServer: (VoiceJob) -> Unit,
) {
    when (state.kind) {
        "recording" -> {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.End,
            ) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Graphite,
                    border = BorderStroke(1.dp, Apricot.copy(alpha = .55f)),
                ) {
                    Row(
                        Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(Modifier.size(8.dp).background(Apricot, CircleShape))
                        Text(
                            if (PlatformInfo.enterSendsMessage)
                                "Recording ${voiceTime(state.durationMs)} · click mic to send"
                            else "Recording ${voiceTime(state.durationMs)} · slide left to cancel",
                            color = Apricot,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                }
            }
        }
        "transcribing" -> {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.End,
            ) {
                Surface(
                    shape = RoundedCornerShape(999.dp),
                    color = Graphite,
                    border = BorderStroke(1.dp, Apricot.copy(alpha = .38f)),
                    modifier =
                        Modifier.semantics { contentDescription = "Transcribing voice message" },
                ) {
                    Row(
                        Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(13.dp),
                            strokeWidth = 1.8.dp,
                            color = Apricot,
                        )
                        VoiceMicIcon(Apricot, 14.dp)
                        Text(
                            if (state.durationMs > 0)
                                "Transcribing… · ${voiceTime(state.durationMs)}"
                            else "Transcribing…",
                            color = MaterialTheme.colorScheme.onSurface,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
                }
            }
        }
        "local-recovery" -> {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)) {
                Text(
                    when {
                        state.uploaded -> "Voice message needs confirmation"
                        state.durationMs >= VoicePcm.maxSeconds * 1000 - 250 ->
                            "Reached 10:00 limit · ready to send"
                        else -> "Recording kept · not sent"
                    },
                    color = Apricot,
                    style = MaterialTheme.typography.bodySmall,
                )
                state.error?.let {
                    Text(
                        it,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                Row {
                    TextButton(onClick = onRetryLocal) {
                        Text(if (state.uploaded) "Retry same message" else "Send recording")
                    }
                    TextButton(onClick = onDiscardLocal) { Text("Discard") }
                }
            }
        }
        "server-recovery" -> {
            val job = state.serverJob ?: return
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)) {
                Text(
                    state.error ?: "Voice transcription failed",
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
                Row {
                    TextButton(onClick = { onRetryServer(job) }) { Text("Retry voice message") }
                    TextButton(onClick = { onDismissServer(job) }) { Text("Dismiss") }
                }
            }
        }
    }
}

@Composable
internal fun VoiceMemoBadge(c: VoiceMessagesController, source: MessageVoiceSource) {
    val lifecycle = LocalLifecycleOwner.current
    val scope = rememberCoroutineScope()
    var player by remember(source.id) { mutableStateOf<PlatformAudioPlayer?>(null) }
    var playing by remember(source.id) { mutableStateOf(false) }
    var playPendingLoad by rememberSaveable(source.id) { mutableStateOf(false) }
    var remainingMs by remember(source.id) { mutableStateOf(source.durationMs) }
    var playbackError by remember(source.id) { mutableStateOf<String?>(null) }

    fun stopPlayback() {
        player?.release()
        player = null
        playing = false
        remainingMs = source.durationMs
    }

    fun startPlayback(file: File) {
        stopPlayback()
        try {
            val audio = PlatformAudioPlayer()
            player = audio
            audio.setDataSource(file.absolutePath)
            audio.setOnCompletionListener {
                scope.launch { stopPlayback() }
            }
            audio.prepare()
            audio.start()
            playbackError = null
            playing = true
        } catch (e: Exception) {
            stopPlayback()
            playbackError = e.message ?: "Recording could not be played"
        }
    }

    DisposableEffect(lifecycle, source.id) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) stopPlayback()
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose {
            lifecycle.lifecycle.removeObserver(observer)
            stopPlayback()
        }
    }

    val cachedFile = c.audio[source.id]
    val loading = source.id in c.loadingAudio
    LaunchedEffect(cachedFile, playPendingLoad) {
        if (playPendingLoad && cachedFile != null) {
            playPendingLoad = false
            startPlayback(cachedFile)
        }
    }
    LaunchedEffect(c.error, loading) {
        if (playPendingLoad && !loading && cachedFile == null && c.error != null) {
            playPendingLoad = false
            playbackError = c.error
        }
    }
    LaunchedEffect(playing, source.id) {
        if (!playing) return@LaunchedEffect
        val startedAt = System.currentTimeMillis()
        while (playing) {
            val elapsed = (System.currentTimeMillis() - startedAt).toInt()
            remainingMs = (source.durationMs - elapsed).coerceAtLeast(0)
            delay(200)
        }
    }

    val playable = source.audioAvailable == true
    val badgeShape = RoundedCornerShape(999.dp)
    Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        if (playable) {
            Surface(
                onClick = {
                    if (playing) {
                        playPendingLoad = false
                        stopPlayback()
                    } else if (cachedFile != null) {
                        startPlayback(cachedFile)
                    } else if (!loading) {
                        playbackError = null
                        playPendingLoad = true
                        c.loadAudio(source.id)
                    }
                },
                shape = badgeShape,
                color = MaterialTheme.colorScheme.surface.copy(alpha = .36f),
                border = BorderStroke(1.dp, Apricot.copy(alpha = if (playing) .72f else .32f)),
                modifier =
                    Modifier.semantics {
                        contentDescription =
                            if (playing) "Stop voice memo"
                            else "Play voice memo (${voiceTime(source.durationMs)})"
                    },
            ) {
                Row(
                    Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    VoiceMicIcon(Apricot, 12.dp)
                    if (loading) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(10.dp),
                            strokeWidth = 1.5.dp,
                            color = Apricot,
                        )
                    } else {
                        Text(
                            if (playing) "■" else "▶",
                            color = Apricot,
                            style = MaterialTheme.typography.labelSmall,
                        )
                    }
                    Text(
                        voiceTime(if (playing) remainingMs else source.durationMs),
                        color =
                            if (playing) Apricot
                            else MaterialTheme.colorScheme.onSurface.copy(alpha = .88f),
                        style = MaterialTheme.typography.labelSmall,
                    )
                }
            }
        } else {
            Surface(
                shape = badgeShape,
                color = MaterialTheme.colorScheme.surface.copy(alpha = .24f),
                border = BorderStroke(1.dp, Stone.copy(alpha = .28f)),
            ) {
                Row(
                    Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    VoiceMicIcon(Stone, 11.dp)
                    Text(
                        voiceTime(source.durationMs),
                        color = Stone,
                        style = MaterialTheme.typography.labelSmall,
                    )
                }
            }
        }
        playbackError?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.labelSmall,
            )
        }
    }
}

@Composable
private fun VoiceMicIcon(color: Color, size: Dp) {
    Canvas(Modifier.size(size)) {
        val u = this.size.width / 24f
        val stroke = 2.1f * u
        drawRoundRect(
            color,
            Offset(9 * u, 2 * u),
            Size(6 * u, 12 * u),
            CornerRadius(3 * u),
            style = Stroke(stroke),
        )
        drawArc(
            color,
            0f,
            180f,
            false,
            Offset(5 * u, 7 * u),
            Size(14 * u, 12 * u),
            style = Stroke(stroke, cap = StrokeCap.Round),
        )
        drawLine(
            color,
            Offset(12 * u, 19 * u),
            Offset(12 * u, 22 * u),
            stroke,
            StrokeCap.Round,
        )
    }
}
