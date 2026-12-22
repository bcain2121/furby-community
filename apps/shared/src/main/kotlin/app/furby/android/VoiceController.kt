package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

data class VoiceTarget(
    val agentId: String,
    val threadId: String,
    val taskId: String?,
    val name: String,
)

class VoiceController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val use: (VoiceDraft, VoiceJob, String) -> Unit,
    private val sent: () -> Unit = {},
    private val captureFactory:
        (java.io.File, (Int, Float) -> Unit, (Boolean, String?) -> Unit) -> VoiceCapture =
        ::PcmCapture,
) {
    private val storage = VoiceStorage(context)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var generation = 0
    private var serial = 0
    private var operation: Job? = null
    private var capture: VoiceCapture? = null
    private var player: PlatformAudioPlayer? = null
    var draft by mutableStateOf<VoiceDraft?>(null)
        private set

    var target by mutableStateOf<VoiceTarget?>(null)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var level by mutableStateOf(0f)
        private set

    var playing by mutableStateOf(false)
        private set

    val recording
        get() = capture != null

    private var sendOnRelease = false
    private var discardOnFinish = false

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        generation++
        serial++
        operation?.cancel()
        capture?.stop(true)
        capture = null
        stopPlayback()
        api = client
        installation = id
        storage.bind(id)
        draft = if (id == null) null else storage.load()
        target = draft?.let { VoiceTarget(it.agentId, it.threadId, it.taskId, it.name) }
        error =
            if (draft?.phase == "error" && draft?.job == null)
                "The saved recording could not be recovered. Discard it before recording again."
            else null
        busy = false
        level = 0f
    }

    fun open(agent: Agent, thread: String, task: String?) {
        if (draft == null) target = VoiceTarget(agent.id, thread, task, agent.name)
        resume()
    }

    private fun save(value: VoiceDraft) {
        storage.save(value)
        draft = value
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied(e.message ?: "Pair again")
            return
        }
        val timedOut =
            e is java.net.SocketTimeoutException ||
                e is java.io.InterruptedIOException ||
                e.message?.trim().equals("timeout", ignoreCase = true)
        error =
            if (timedOut) {
                if (draft?.uploaded == true)
                    "Upload timed out on a slow connection. Your recording is saved — tap Retry same message."
                else "Connection timed out. Your recording is saved locally."
            } else {
                e.message ?: "The voice operation did not finish"
            }
    }

    fun start(message: Boolean = false, replyToMessageId: String? = null) {
        if (draft != null || capture != null || busy) return
        val recipient = target ?: return
        val epoch = generation
        error = null
        stopPlayback()
        sendOnRelease = false
        discardOnFinish = false
        val clip =
            VoiceDraft(
                UUID.randomUUID().toString(),
                UUID.randomUUID().toString(),
                recipient.agentId,
                recipient.threadId,
                recipient.taskId,
                recipient.name,
                mode = if (message) "message" else "review",
                replyToMessageId = replyToMessageId,
            )
        try {
            save(clip)
            val microphone =
                captureFactory(
                    storage.file(clip),
                    { duration, rms ->
                        scope.launch {
                            if (generation == epoch && draft?.id == clip.id) {
                                draft = draft?.copy(durationMs = duration)
                                level = rms
                            }
                        }
                    },
                    { interrupted, reason ->
                        scope.launch {
                            if (generation == epoch && draft?.id == clip.id) {
                                capture = null
                                level = 0f
                                try {
                                    if (discardOnFinish) {
                                        storage.clear()
                                        draft = null
                                        target = null
                                        error = null
                                    } else {
                                        save(storage.complete(clip, interrupted))
                                        error =
                                            reason
                                                ?: if (interrupted)
                                                    "Recording interrupted. The recovered audio is kept and has not been sent."
                                                else null
                                        if (
                                            message &&
                                                sendOnRelease &&
                                                !interrupted &&
                                                reason == null
                                        ) {
                                            if (draft!!.durationMs >= 400) transcribe()
                                            else {
                                                storage.clear()
                                                draft = null
                                                error =
                                                    "Hold the microphone a little longer to record a voice message."
                                            }
                                        }
                                    }
                                } catch (e: Exception) {
                                    draft = clip.copy(phase = "error")
                                    fail(e)
                                }
                            }
                        }
                    },
                )
            capture = microphone
            microphone.start()
        } catch (e: Exception) {
            capture = null
            draft = clip.copy(phase = "error")
            try {
                save(draft!!)
            } catch (_: Exception) {}
            fail(e)
        }
    }

    fun stopRecording(interrupted: Boolean = false) {
        capture?.stop(interrupted)
    }

    fun release() {
        if (draft?.mode != "message") return
        sendOnRelease = true
        if (recording) stopRecording()
        else if (draft?.phase == "recorded" && draft?.interrupted == false) transcribe()
    }

    fun cancelGesture() {
        sendOnRelease = false
        if (recording) {
            discardOnFinish = true
            stopRecording(true)
        } else if (draft?.mode == "message" && draft?.uploaded == false) {
            storage.clear()
            draft = null
            target = null
        }
    }

    fun background() {
        sendOnRelease = false
        stopRecording(true)
        stopPlayback()
        if (draft?.phase == "transcribing") {
            serial++
            operation?.cancel()
            busy = false
        }
    }

    fun stopPlayback() {
        player?.release()
        player = null
        playing = false
    }

    fun play() {
        val clip = draft ?: return
        if (recording) return
        stopPlayback()
        try {
            val audio = PlatformAudioPlayer()
            player = audio
            audio.setDataSource(storage.file(clip).absolutePath)
            audio.setOnCompletionListener { stopPlayback() }
            audio.prepare()
            audio.start()
            playing = true
        } catch (e: Exception) {
            stopPlayback()
            fail(e)
        }
    }

    fun edit(text: String) {
        val clip = draft ?: return
        if (clip.phase != "review" || busy) return
        try {
            save(clip.copy(review = text.take(32000)))
        } catch (e: Exception) {
            fail(e)
        }
    }

    private fun checked(job: VoiceJob, clip: VoiceDraft): VoiceJob {
        require(
            job.threadId == clip.threadId &&
                job.agentId == clip.agentId &&
                job.sha256 == clip.sha256
        ) {
            "The recording response belongs to another input"
        }
        return job
    }

    private fun applyJob(job: VoiceJob, clip: VoiceDraft) {
        if (clip.mode == "message" && (job.appliedRunId != null || job.stopCommandId != null)) {
            storage.clear()
            draft = null
            target = null
            error = null
            sent()
            return
        }
        val phase =
            when {
                job.appliedRunId != null -> "already-sent"
                job.status == "ready" -> "review"
                job.status in listOf("queued", "transcribing") -> "transcribing"
                else -> "error"
            }
        save(
            clip.copy(
                job = job,
                phase = if (clip.mode == "message" && phase == "review") "error" else phase,
                review =
                    if (phase == "review" && clip.phase != "review") job.transcript.orEmpty()
                    else clip.review,
            )
        )
        error = job.error
    }

    fun transcribe() {
        val client = api ?: return
        val clip = draft ?: return
        if (recording || busy || clip.durationMs < 400) return
        val epoch = generation
        val request = ++serial
        busy = true
        error = null
        operation = scope.launch {
            try {
                val next = clip.copy(phase = "uploading", uploaded = true)
                save(next)
                val bytes = withContext(Dispatchers.IO) { storage.bytes(next) }
                val result =
                    client.uploadVoice(
                        next.threadId,
                        next.key,
                        bytes,
                        next.mode,
                        next.replyToMessageId,
                    )
                if (epoch != generation || request != serial) return@launch
                applyJob(checked(VoiceJob.from(result.getJSONObject("job")), next), next)
            } catch (e: Exception) {
                if (epoch == generation && request == serial) {
                    draft?.let {
                        try {
                            save(it.copy(phase = "recorded"))
                        } catch (_: Exception) {}
                    }
                    fail(e)
                }
            } finally {
                if (epoch == generation && request == serial) {
                    busy = false
                    if (draft?.phase == "transcribing") resume()
                }
            }
        }
    }

    fun stopTransfer() {
        serial++
        operation?.cancel()
        busy = false
        draft?.let {
            try {
                save(it.copy(phase = "recorded", interrupted = true))
            } catch (e: Exception) {
                fail(e)
            }
        }
        error =
            "Upload confirmation is missing. Retry checks the same recording and cannot send it twice."
    }

    fun resume() {
        val client = api ?: return
        val clip = draft ?: return
        val id = clip.job?.id ?: return
        if (clip.phase !in listOf("transcribing", "review", "error", "already-sent") || busy) return
        val epoch = generation
        val request = ++serial
        operation?.cancel()
        operation = scope.launch {
            try {
                while (isActive) {
                    val current = draft ?: return@launch
                    val job = checked(VoiceJob.from(client.request("/v1/voice/" + id)), current)
                    if (epoch != generation || request != serial) return@launch
                    applyJob(job, current)
                    if (draft?.phase != "transcribing") break
                    delay(1500)
                }
            } catch (e: Exception) {
                if (epoch == generation && request == serial) fail(e)
            }
        }
    }

    fun clearError() {
        if (draft == null && !recording) error = null
    }

    fun retry() {
        val client = api ?: return
        val clip = draft ?: return
        val id = clip.job?.id ?: return transcribe()
        if (busy) return
        val epoch = generation
        val request = ++serial
        operation?.cancel()
        busy = true
        error = null
        operation = scope.launch {
            try {
                val current = checked(VoiceJob.from(client.request("/v1/voice/" + id)), clip)
                val next =
                    if (
                        current.status in listOf("failed", "interrupted") ||
                            clip.mode == "message" &&
                                current.status == "ready" &&
                                current.appliedRunId == null &&
                                current.stopCommandId == null
                    )
                        VoiceJob.from(
                            client.request(
                                "/v1/voice/" + id + "/retry",
                                "POST",
                                JSONObject().put("revision", current.revision),
                            )
                        )
                    else current
                if (epoch == generation && request == serial) applyJob(checked(next, clip), clip)
            } catch (e: Exception) {
                if (epoch == generation && request == serial) fail(e)
            } finally {
                if (epoch == generation && request == serial) {
                    busy = false
                    if (draft?.phase == "transcribing") resume()
                }
            }
        }
    }

    fun useInMessage() {
        val client = api ?: return
        val clip = draft ?: return
        val job = clip.job ?: return
        if (busy || clip.phase != "review" || clip.review.isBlank()) return
        val epoch = generation
        val request = ++serial
        operation?.cancel()
        busy = true
        error = null
        operation = scope.launch {
            try {
                val fresh = checked(VoiceJob.from(client.request("/v1/voice/" + job.id)), clip)
                if (epoch != generation || request != serial) return@launch
                require(
                    fresh.status == "ready" &&
                        fresh.appliedRunId == null &&
                        fresh.revision == job.revision
                ) {
                    "This recording changed or was already sent. Refresh its review"
                }
                use(clip, fresh, clip.review)
                storage.clear()
                draft = null
                target = null
                error = null
            } catch (e: Exception) {
                if (epoch == generation && request == serial) fail(e)
            } finally {
                if (epoch == generation && request == serial) busy = false
            }
        }
    }

    fun discard() {
        val clip = draft ?: return
        if (recording) {
            stopRecording()
            error = "Stop recording before discarding the recovered clip"
            return
        }
        val client = api
        val epoch = generation
        val request = ++serial
        operation?.cancel()
        stopPlayback()
        busy = true
        error = null
        operation = scope.launch {
            try {
                if (clip.uploaded) {
                    require(client != null) { "Reconnect to confirm removal from the server" }
                    client.request(
                        "/v1/threads/" + clip.threadId + "/voice/cancel-upload",
                        "POST",
                        JSONObject().put("requestKey", clip.key),
                    )
                }
                if (epoch != generation || request != serial) return@launch
                storage.clear()
                draft = null
                target = null
            } catch (e: Exception) {
                if (epoch == generation && request == serial) fail(e)
            } finally {
                if (epoch == generation && request == serial) busy = false
            }
        }
    }

    fun close() {
        generation++
        serial++
        operation?.cancel()
        capture?.stop(true)
        capture = null
        stopPlayback()
    }
}
