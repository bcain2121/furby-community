package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

/** Local selections and upload bytes stay bound to the installation and original thread. */
class ComposerFiles(
    context: PlatformContext,
    private val drafts: PlatformPreferences,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage = ArtifactStorage(context, "composer-uploads")
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var generation = 0
    private var thread: String? = null
    private var job: Job? = null
    private var transferSerial = 0
    var selected by mutableStateOf<List<ArtifactRecord>>(emptyList())
        private set

    var pending by mutableStateOf<UploadDraft?>(null)
        private set

    var preparing by mutableStateOf(false)
        private set

    var transferring by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var library by mutableStateOf<List<ArtifactRecord>>(emptyList())
        private set

    var libraryOpen by mutableStateOf(false)
        private set

    var libraryLoading by mutableStateOf(false)
        private set

    var libraryAll by mutableStateOf(false)
        private set

    var libraryNext by mutableStateOf<String?>(null)
        private set

    var libraryThread: String? = null
        private set

    var libraryAgent: String? = null
        private set

    private var librarySerial = 0

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        generation++
        transferSerial++
        job?.cancel()
        librarySerial++
        api = client
        installation = id
        thread = null
        selected = emptyList()
        libraryOpen = false
        library = emptyList()
        libraryThread = null
        libraryAgent = null
        libraryNext = null
        libraryLoading = false
        libraryAll = false
        error = null
        storage.bind(id)
        pending = storage.pending()
        preparing = false
        transferring = false
    }

    fun key(threadId: String) =
        "attachments:" +
            (installation ?: throw IllegalStateException("Connect first")) +
            ":" +
            threadId

    private fun locked(threadId: String): Boolean {
        val id = installation ?: return false
        return drafts.contains("pending:" + id + ":" + threadId)
    }

    fun selections(threadId: String): List<ArtifactRecord> =
        try {
            JSONArray(drafts.getString(key(threadId), "[]")).items(ArtifactRecord::from).take(3)
        } catch (_: Exception) {
            emptyList()
        }

    fun enter(threadId: String?) {
        thread = threadId
        selected = threadId?.let(::selections).orEmpty()
    }

    fun reload() {
        enter(thread)
    }

    fun clearError() {
        error = null
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied(e.message ?: "Pair again")
            return
        }
        error = e.message ?: "The attachment operation did not finish"
    }

    private fun add(record: ArtifactRecord, target: String) {
        require(!locked(target)) {
            "Resolve this conversation’s pending message before changing its files"
        }
        val files = selections(target)
        if (files.any { it.id == record.id }) return
        require(record.available) { "This file is unavailable" }
        require(files.size < 3) { "Attach up to three files per message" }
        require(files.sumOf { it.bytes } + record.bytes <= 16L * 1024 * 1024) {
            "Attachments can total up to 16 MiB"
        }
        check(
            drafts
                .edit()
                .putString(
                    key(target),
                    JSONArray().apply { (files + record).forEach { put(it.json()) } }.toString(),
                )
                .commit()
        ) {
            "Could not save the selected files"
        }
        reload()
    }

    fun remove(id: String) {
        try {
            val target = thread ?: return
            require(!locked(target)) { "Retry the pending message before changing attachments" }
            check(
                drafts
                    .edit()
                    .putString(
                        key(target),
                        JSONArray()
                            .apply {
                                selections(target)
                                    .filterNot { it.id == id }
                                    .forEach { put(it.json()) }
                            }
                            .toString(),
                    )
                    .commit()
            )
            reload()
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun choose(uri: PlatformUri, agent: Agent, target: String) {
        if (preparing || transferring) return
        if (pending != null) {
            storage.discard()
            pending = null
        }
        val epoch = generation
        val serial = ++transferSerial
        preparing = true
        error = null
        job = scope.launch {
            var staged: UploadDraft? = null
            try {
                require(!locked(target)) { "Resolve the pending message first" }
                val draft = storage.stage(uri, agent, target)
                if (epoch == generation && serial == transferSerial) {
                    pending = draft
                    staged = draft
                }
            } catch (e: Exception) {
                if (epoch == generation && serial == transferSerial) fail(e)
            } finally {
                if (epoch == generation && serial == transferSerial) preparing = false
            }
            val client = api
            if (epoch == generation && serial == transferSerial && staged != null && client != null) {
                transferring = true
                try {
                    require(!locked(staged.threadId)) {
                        "Resolve that conversation’s pending message first"
                    }
                    val result =
                        client.uploadArtifact(
                            staged.threadId,
                            JSONObject().put("requestKey", staged.key).put("name", staged.name),
                            storage.uploadBytes(staged),
                            staged.mime,
                        )
                    if (epoch != generation || serial != transferSerial) return@launch
                    add(ArtifactRecord.from(result.getJSONObject("artifact")), staged.threadId)
                    storage.discard()
                    pending = null
                } catch (e: Exception) {
                    if (epoch == generation && serial == transferSerial) fail(e)
                } finally {
                    if (epoch == generation && serial == transferSerial) transferring = false
                }
            }
        }
    }

    fun discard() {
        if (transferring) return
        transferSerial++
        job?.cancel()
        storage.discard()
        pending = null
        error = null
        preparing = false
    }

    fun stop() {
        transferSerial++
        job?.cancel()
        transferring = false
        error =
            "Transfer stopped before confirmation. Retry uses the same selected bytes and upload key; the file may already be saved."
    }

    fun upload() {
        val client = api ?: return
        val draft = pending ?: return
        if (transferring) return
        val epoch = generation
        val serial = ++transferSerial
        transferring = true
        error = null
        job = scope.launch {
            try {
                require(!locked(draft.threadId)) {
                    "Resolve that conversation’s pending message first"
                }
                val result =
                    client.uploadArtifact(
                        draft.threadId,
                        JSONObject().put("requestKey", draft.key).put("name", draft.name),
                        storage.uploadBytes(draft),
                        draft.mime,
                    )
                if (epoch != generation || serial != transferSerial) return@launch
                add(ArtifactRecord.from(result.getJSONObject("artifact")), draft.threadId)
                storage.discard()
                pending = null
            } catch (e: Exception) {
                if (epoch == generation && serial == transferSerial) fail(e)
            } finally {
                if (epoch == generation && serial == transferSerial) transferring = false
            }
        }
    }

    fun openLibrary(agentId: String, target: String) {
        libraryAgent = agentId
        libraryThread = target
        libraryAll = false
        libraryOpen = true
        loadLibrary()
    }

    fun closeLibrary() {
        librarySerial++
        libraryOpen = false
        library = emptyList()
        libraryLoading = false
    }

    fun allOrigins(value: Boolean) {
        libraryAll = value
        loadLibrary()
    }

    fun loadLibrary(before: String? = null) {
        val client = api ?: return
        val epoch = generation
        val serial = ++librarySerial
        val agent = libraryAgent ?: return
        libraryLoading = true
        error = null
        val query = if (libraryAll) "" else "agentId=" + agent
        scope.launch {
            try {
                val page =
                    client.request(
                        "/v1/artifacts?" +
                            query +
                            (before?.let { "&before=" + java.net.URLEncoder.encode(it, "UTF-8") }
                                ?: "")
                    )
                if (epoch == generation && serial == librarySerial) {
                    library = page.getJSONArray("artifacts").items(ArtifactRecord::from)
                    libraryNext = page.optionalText("nextBefore")
                }
            } catch (e: Exception) {
                if (epoch == generation && serial == librarySerial) fail(e)
            } finally {
                if (epoch == generation && serial == librarySerial) libraryLoading = false
            }
        }
    }

    fun selectExisting(file: ArtifactRecord) {
        try {
            val target = libraryThread ?: return
            add(file, target)
            closeLibrary()
        } catch (e: Exception) {
            fail(e)
        }
    }

    internal fun addToDraft(file: ArtifactRecord, target: String) {
        try {
            add(file, target)
        } catch (e: Exception) {
            fail(e)
        }
    }
}
