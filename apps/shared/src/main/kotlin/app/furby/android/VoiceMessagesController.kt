package app.furby.android

import androidx.compose.runtime.*
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.*
import org.json.JSONObject

class VoiceMessagesController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val root = File(context.cacheDir, "voice-message-audio")
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var enabled = false
    private var epoch = 0
    private var serial = 0
    var threadId by mutableStateOf<String?>(null)
        private set

    var items by mutableStateOf<List<VoiceJob>>(emptyList())
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var audio by mutableStateOf<Map<String, File>>(emptyMap())
        private set

    var loadingAudio by mutableStateOf<Set<String>>(emptySet())
        private set

    fun bind(client: FurbyApi?, id: String?, supported: Boolean = false) {
        if (api === client && installation == id && enabled == supported) return
        epoch++
        serial++
        api = client
        installation = id
        enabled = supported
        threadId = null
        items = emptyList()
        error = null
        audio = emptyMap()
        loadingAudio = emptySet()
        root.deleteRecursively()
    }

    fun enter(thread: String) {
        if (threadId == thread) return
        serial++
        threadId = thread
        items = emptyList()
        error = null
        refresh()
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401)
            denied("Pair this phone again to open voice messages")
        else error = e.message ?: "Voice messages could not be opened"
    }

    fun refresh() {
        val client = api ?: return
        if (!enabled) return
        val thread = threadId ?: return
        val generation = epoch
        val request = ++serial
        scope.launch {
            try {
                val page = client.request("/v1/threads/$thread/voice")
                val values = page.getJSONArray("messages").items(VoiceJob::from)
                require(
                    values.size <= 40 &&
                        values.all { it.threadId == thread && it.mode == "message" }
                )
                if (generation == epoch && request == serial) {
                    items = values
                    error = null
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            }
        }
    }

    fun retry(job: VoiceJob) {
        val client = api ?: return
        val generation = epoch
        scope.launch {
            try {
                client.request(
                    "/v1/voice/${job.id}/retry",
                    "POST",
                    JSONObject().put("revision", job.revision),
                )
                if (generation == epoch) refresh()
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun loadAudio(id: String) {
        val client = api ?: return
        gmailUuid(id)
        if (id in loadingAudio || id in audio) return
        val generation = epoch
        val owner = installation ?: return
        loadingAudio = loadingAudio + id
        error = null
        scope.launch {
            try {
                val job = VoiceJob.from(client.request("/v1/voice/$id"))
                require(job.id == id && job.mode == "message" && job.audioAvailable) {
                    "This recording is unavailable"
                }
                val bytes = client.voiceBytes(id)
                require(
                    bytes.size == job.bytes &&
                        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") {
                            "%02x".format(it)
                        } == job.sha256
                ) {
                    "The voice recording does not match its saved receipt"
                }
                if (generation != epoch) return@launch
                val file =
                    withContext(Dispatchers.IO) {
                        val directory = File(root, owner).apply { mkdirs() }
                        File(directory, "$id.wav").apply { writeBytes(bytes) }
                    }
                if (generation == epoch) audio = audio + (id to file) else file.delete()
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) loadingAudio = loadingAudio - id
            }
        }
    }
}
