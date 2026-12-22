package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlin.math.log10

@Composable
internal fun VoiceScreen(vm: FurbyViewModel) {
    val voice = vm.voice
    val s = vm.state
    val context = LocalPlatformContext.current
    val lifecycle = LocalLifecycleOwner.current
    val permission = rememberMicrophonePermission()
    val permitted = permission.granted
    val requested = permission.requested
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) voice.background()
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose {
            lifecycle.lifecycle.removeObserver(observer)
            voice.background()
        }
    }
    LaunchedEffect(Unit) { voice.resume() }
    val clip = voice.draft
    val target = voice.target
    val agent = s.agents.find { it.id == (clip?.agentId ?: target?.agentId) }
    ScrollPage {
        BackTitle(
            "Voice for " + (agent?.name ?: clip?.name ?: target?.name ?: "your Companion"),
            {
                voice.background()
                vm.back()
            },
        )
        agent?.let { Avatar(it.look, 78.dp) }
        Text("A little easier to say it.", style = MaterialTheme.typography.headlineSmall)
        Text(
            "Record up to 10 minutes. English transcription happens on your Furby server. Review the words before adding them to your message.",
            color = Stone,
        )
        if (!s.voiceReady)
            SoftCard {
                Text("Speech transcription needs setup on this server.")
                Text("Your existing chats and drafts remain available.", color = Stone)
            }
        if (clip == null) {
            Text(
                "For " +
                    (agent?.name ?: target?.name ?: "the selected recipient") +
                    if (target?.taskId != null) " · selected work thread"
                    else " · main conversation",
                color = Stone,
            )
            if (!permitted && requested) {
                Text(
                    "Microphone permission is off. You can enable it when you want to record.",
                    color = Stone,
                )
                OutlinedButton(onClick = { permission.openSettings() }) {
                    Text("Open microphone settings")
                }
            }
            Button(
                onClick = {
                    if (
                        permitted &&
                            lifecycle.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                    )
                        voice.start()
                    else permission.request()
                },
                enabled = s.voiceReady && target != null && !voice.busy,
                modifier = Modifier.fillMaxWidth().heightIn(min = 60.dp),
            ) {
                Text(if (permitted) "Start recording" else "Enable microphone")
            }
        } else {
            Text(
                "Kept for " +
                    (agent?.name ?: clip.name) +
                    if (clip.taskId != null) " · selected work thread" else " · main conversation",
                color = Stone,
            )
            if (voice.recording) {
                Text(
                    "Recording · " + voiceTime(clip.durationMs) + " / 10:00",
                    style = MaterialTheme.typography.titleLarge,
                )
                val measured =
                    ((20 * log10(voice.level.coerceAtLeast(.00001f)) + 60) / 60).coerceIn(0f, 1f)
                LinearProgressIndicator(
                    progress = { measured },
                    modifier = Modifier.fillMaxWidth(),
                    color = Apricot,
                    trackColor = Graphite,
                )
                Text("Microphone level", color = Stone, style = MaterialTheme.typography.bodySmall)
                Primary("Stop recording", true) { voice.stopRecording() }
            } else {
                Text(
                    "Recording · " + voiceTime(clip.durationMs),
                    style = MaterialTheme.typography.titleMedium,
                )
                if (clip.interrupted)
                    Text("An interrupted recording was kept for review.", color = Stone)
                if (clip.phase == "uploading") {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Text("Uploading the original recording…", color = Stone)
                    OutlinedButton(onClick = voice::stopTransfer) { Text("Stop upload") }
                } else if (clip.phase == "transcribing") {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                    Text(
                        if (clip.job?.status == "queued") "Waiting for transcription…"
                        else "Transcribing on your server…",
                        color = Stone,
                    )
                    Text(
                        "You can return later. Nothing is sent to the conversation yet.",
                        color = Stone,
                    )
                } else if (clip.phase == "review") {
                    Text("Review your words", style = MaterialTheme.typography.titleLarge)
                    OutlinedTextField(
                        value = clip.review,
                        onValueChange = voice::edit,
                        label = { Text("Transcript") },
                        modifier = Modifier.fillMaxWidth().heightIn(min = 140.dp, max = 420.dp),
                        minLines = 4,
                        maxLines = 12,
                        enabled = !voice.busy,
                    )
                    Text(
                        "Add this to the original message draft, then press Send when you’re ready.",
                        color = Stone,
                    )
                    Primary(
                        "Use in message",
                        clip.review.isNotBlank() && !voice.busy,
                        voice::useInMessage,
                    )
                } else if (clip.phase == "already-sent") {
                    Text(
                        "This recording was already used in a message. Its conversation is retained.",
                        color = Stone,
                    )
                } else {
                    Primary(
                        if (clip.job == null) "Transcribe recording" else "Retry transcription",
                        clip.durationMs >= 400 && s.voiceReady && !voice.busy,
                        if (clip.job == null) voice::transcribe else voice::retry,
                    )
                    if (clip.durationMs < 400)
                        Text(
                            "The recording is too short. Discard it and record at least half a second.",
                            color = Stone,
                        )
                }
                if (clip.phase != "uploading")
                    OutlinedButton(
                        onClick = { if (voice.playing) voice.stopPlayback() else voice.play() },
                        enabled = !voice.busy && clip.durationMs > 0,
                    ) {
                        Text(if (voice.playing) "Stop playback" else "Play recording")
                    }
                OutlinedButton(
                    onClick = voice::discard,
                    enabled = !voice.busy,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                ) {
                    Text("Discard recording")
                }
                TextButton(
                    onClick = {
                        voice.background()
                        vm.back()
                    }
                ) {
                    Text("Keep for later")
                }
            }
        }
        if (voice.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        voice.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    }
}

internal fun voiceTime(ms: Int) =
    String.format(java.util.Locale.US, "%d:%02d", ms / 60000, ms / 1000 % 60)
