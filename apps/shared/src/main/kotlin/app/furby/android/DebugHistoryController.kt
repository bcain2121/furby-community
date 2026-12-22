package app.furby.android

import androidx.compose.runtime.*
import java.io.File
import java.time.Instant
import kotlinx.coroutines.*
import org.json.JSONObject

data class DebugInput(val raw: JSONObject) {
    val id
        get() = raw.getString("id")

    val kind
        get() = raw.getString("kind")

    val agentId
        get() = raw.getString("agentId")

    val agentName
        get() = raw.getString("agentName")

    val threadId
        get() = raw.getString("threadId")

    val runId
        get() = raw.optionalText("runId")

    val requestKey
        get() = raw.optionalText("requestKey")

    val text
        get() = raw.getString("text")

    val at
        get() = raw.getString("at")

    val status
        get() = raw.getString("status")
}

/** Owner-only diagnostic projection. No model tool or automatic upload reads this phone journal. */
class DebugHistoryController(
    context: PlatformContext,
    private val journal: InputJournal,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val app = context.applicationContext
    private val exportFolder = File(app.cacheDir, "owner-debug-exports")
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var remoteSerial = 0
    private var localSerial = 0
    private var exportSerial = 0
    private var exportJob: Job? = null
    private var saveJob: Job? = null
    private var localBefore = Long.MAX_VALUE
    private var remoteBefore: String? = null
    var supported by mutableStateOf(false)
        private set

    var agentId by mutableStateOf<String?>(null)
        private set

    var tab by mutableStateOf("server")
        private set

    var entries by mutableStateOf<List<DebugInput>>(emptyList())
        private set

    var phoneInputs by mutableStateOf<List<LocalInput>>(emptyList())
        private set

    var selected by mutableStateOf<DebugInput?>(null)
        private set

    var selectedPhone by mutableStateOf<LocalInput?>(null)
        private set

    var next by mutableStateOf<String?>(null)
        private set

    var phoneNext by mutableStateOf<Long?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    var phoneLoading by mutableStateOf(false)
        private set

    var exporting by mutableStateOf(false)
        private set

    var saving by mutableStateOf(false)
        private set

    var checking by mutableStateOf(false)
        private set

    var exportCount by mutableIntStateOf(0)
        private set

    var prepared by mutableStateOf<File?>(null)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    var redaction by mutableStateOf<String?>(null)
        private set

    var observedAt by mutableStateOf<String?>(null)
        private set

    var reviewClear by mutableStateOf(false)

    init {
        exportFolder
            .listFiles()
            ?.filter { it.isFile && it.name.startsWith("furby-debug-") }
            ?.forEach { it.delete() }
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied("This phone no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "Debug history could not be checked."
    }

    fun bind(client: FurbyApi?, id: String?, available: Boolean = false) {
        if (api === client && installation == id && supported == available) return
        val old = installation
        epoch++
        remoteSerial++
        localSerial++
        exportSerial++
        exportJob?.cancel()
        saveJob?.cancel()
        api = client
        installation = id
        supported = available
        loading = false
        phoneLoading = false
        exporting = false
        saving = false
        checking = false
        if (old != id || client == null) {
            entries = emptyList()
            phoneInputs = emptyList()
            selected = null
            selectedPhone = null
            next = null
            phoneNext = null
            prepared?.delete()
            prepared = null
            agentId = null
            error = null
            notice = null
            reviewClear = false
        }
    }

    fun enter(id: String?, phoneOnly: Boolean = false) {
        epoch++
        remoteSerial++
        localSerial++
        exportSerial++
        exportJob?.cancel()
        saveJob?.cancel()
        prepared?.delete()
        prepared = null
        agentId = id
        selected = null
        selectedPhone = null
        entries = emptyList()
        phoneInputs = emptyList()
        remoteBefore = null
        localBefore = Long.MAX_VALUE
        next = null
        phoneNext = null
        exporting = false
        saving = false
        checking = false
        notice = null
        error = null
        tab = if (phoneOnly || !supported) "phone" else "server"
        refreshPhone()
        if (supported) refresh()
    }

    fun chooseTab(value: String) {
        selected = null
        selectedPhone = null
        tab = value
        if (value == "phone") refreshPhone() else refresh()
    }

    fun refresh(before: String? = remoteBefore) {
        val client = api ?: return
        if (!supported) return
        val generation = epoch
        val request = ++remoteSerial
        val filter = agentId
        loading = true
        error = null
        scope.launch {
            try {
                val query =
                    listOfNotNull(filter?.let { "agentId=$it" }, before?.let { "before=$it" })
                        .joinToString("&")
                val page =
                    client.request("/v1/debug/history" + if (query.isEmpty()) "" else "?$query")
                if (generation != epoch || request != remoteSerial) return@launch
                require(
                    page.getString("installationId") == installation &&
                        page.optionalText("agentId") == filter
                )
                entries = page.getJSONArray("entries").items { DebugInput(it) }
                selected?.let { old ->
                    entries.firstOrNull { it.id == old.id }?.let { selected = it }
                }
                next = page.optionalText("nextBefore")
                redaction = page.getString("redaction")
                observedAt = page.getString("observedAt")
                remoteBefore = before
            } catch (e: Exception) {
                if (generation == epoch && request == remoteSerial) fail(e)
            } finally {
                if (generation == epoch && request == remoteSerial) loading = false
            }
        }
    }

    fun refreshPhone(before: Long = localBefore) {
        val install = installation ?: return
        val generation = epoch
        val request = ++localSerial
        val filter = agentId
        phoneLoading = true
        scope.launch {
            try {
                val values =
                    withContext(Dispatchers.IO) {
                        journal.page(install, filter, before, limit = 31)
                    }
                val inspected =
                    selectedPhone?.requestKey?.let {
                        withContext(Dispatchers.IO) { journal.get(install, it) }
                    }
                if (generation != epoch || request != localSerial) return@launch
                phoneInputs = values.take(30)
                phoneNext = if (values.size > 30) phoneInputs.last().row else null
                localBefore = before
                if (selectedPhone != null) selectedPhone = inspected
            } catch (e: Exception) {
                if (generation == epoch && request == localSerial) fail(e)
            } finally {
                if (generation == epoch && request == localSerial) phoneLoading = false
            }
        }
    }

    fun latest() {
        selected = null
        selectedPhone = null
        if (tab == "phone") refreshPhone(Long.MAX_VALUE) else refresh(null)
    }

    fun older() {
        if (tab == "phone") phoneNext?.let(::refreshPhone) else next?.let(::refresh)
    }

    fun inspect(input: DebugInput) {
        selected = input
        selectedPhone = null
    }

    fun inspect(input: LocalInput) {
        selectedPhone = input
        selected = null
    }

    fun checkAcceptance(input: LocalInput) {
        if (checking) return
        val client = api ?: return
        if (!supported) {
            error =
                "This gateway cannot check canonical input receipts yet. A network failure does not prove the message was rejected."
            return
        }
        val install = installation ?: return
        val generation = epoch
        checking = true
        error = null
        scope.launch {
            try {
                val kind = if (input.kind == "run-stop") "stop" else input.kind
                val entry =
                    DebugInput(
                        client.request("/v1/debug/history/receipts/${input.requestKey}?kind=$kind")
                    )
                require(
                    entry.agentId == input.agentId &&
                        entry.threadId == input.threadId &&
                        entry.requestKey == input.requestKey
                )
                if (generation != epoch) return@launch
                withContext(Dispatchers.IO) {
                    if (generation == epoch)
                        journal.reconcile(install, input.requestKey, entry.runId)
                }
                if (generation == epoch) {
                    notice =
                        "Gateway acceptance confirmed. Earlier attempts keep their original receipt states."
                    refreshPhone()
                }
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) checking = false
            }
        }
    }

    fun clearPhone() {
        if (exporting || saving) return
        val install = installation ?: return
        val generation = epoch
        reviewClear = false
        scope.launch {
            try {
                withContext(Dispatchers.IO) { journal.clear(install, false) }
                if (generation == epoch) {
                    selectedPhone = null
                    notice = "Phone attempt history cleared. Accepted server history is unchanged."
                    refreshPhone(Long.MAX_VALUE)
                }
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun prepareExport(includeServer: Boolean) {
        if (saving) return
        val client = api
        val install = installation ?: return
        if (includeServer && (!supported || client == null)) {
            error =
                "This gateway needs an update for a combined export. Phone-only export is available."
            return
        }
        val generation = epoch
        val serial = ++exportSerial
        val filter = agentId
        exportJob?.cancel()
        prepared?.delete()
        prepared = null
        exporting = true
        exportCount = 0
        error = null
        notice = null
        exportJob = scope.launch {
            var file: File? = null
            try {
                val result =
                    withContext(Dispatchers.IO) {
                        val folder = exportFolder.apply { mkdirs() }
                        val target = File.createTempFile("furby-debug-", ".jsonl", folder)
                        file = target
                        privateClientFile(target)
                        val localBoundary = journal.boundary(install)
                        val seen = mutableMapOf<String, String>()
                        val localKeys = mutableSetOf<String>()
                        var scanBefore = Long.MAX_VALUE
                        do {
                            ensureActive()
                            val page = journal.page(install, filter, scanBefore, localBoundary, 100)
                            page.forEach {
                                localKeys.add(
                                    (if (it.kind == "run-stop") "stop" else it.kind) +
                                        ":" +
                                        it.requestKey
                                )
                            }
                            scanBefore = page.lastOrNull()?.row ?: 0L
                        } while (page.isNotEmpty())
                        var serverCount = 0
                        var localCount = 0
                        var attempts = 0
                        var withheld = 0
                        target.bufferedWriter(Charsets.UTF_8).use { out ->
                            fun line(value: JSONObject) {
                                out.write(value.toString())
                                out.newLine()
                            }
                            line(
                                JSONObject()
                                    .put("type", "manifest")
                                    .put("format", "furby-owner-history-v1")
                                    .put("installationId", install)
                                    .put("agentId", filter ?: JSONObject.NULL)
                                    .put("exportedAt", Instant.now().toString())
                                    .put("containsPrivateConversationText", true)
                                    .put("serverIncluded", includeServer)
                                    .put("phoneIncluded", true)
                                    .put(
                                        "coverageNote",
                                        "Accepted server history includes older messages. Device attempts and recorded Stop text begin with their logging build; earlier unrecorded events cannot be reconstructed. Status is observed per page.",
                                    )
                                    .put(
                                        "redactionNote",
                                        "Server text masks current known keys and recognized patterns. Phone text masks recognized patterns. Protected form values are never journaled; unknown secrets manually pasted into ordinary chat cannot all be detected.",
                                    )
                            )
                            if (includeServer) {
                                var before: String? = null
                                do {
                                    ensureActive()
                                    val query =
                                        listOfNotNull(
                                                filter?.let { "agentId=$it" },
                                                before?.let { "before=$it" },
                                            )
                                            .joinToString("&")
                                    val page =
                                        client!!.request(
                                            "/v1/debug/history" +
                                                if (query.isEmpty()) "" else "?$query"
                                        )
                                    require(
                                        page.getString("installationId") == install &&
                                            page.optionalText("agentId") == filter
                                    )
                                    for (raw in page.getJSONArray("entries").items { it }) {
                                        ensureActive()
                                        line(
                                            JSONObject(raw.toString())
                                                .put("type", "server-input")
                                                .put("observedAt", page.getString("observedAt"))
                                        )
                                        raw.optionalText("requestKey")?.let {
                                            val key = raw.getString("kind") + ":" + it
                                            if (key in localKeys) seen[key] = raw.getString("id")
                                        }
                                        serverCount++
                                        if (raw.optBoolean("textWithheld")) withheld++
                                    }
                                    before = page.optionalText("nextBefore")
                                    withContext(Dispatchers.Main.immediate) {
                                        if (generation == epoch && serial == exportSerial)
                                            exportCount = serverCount
                                    }
                                } while (before != null)
                            }
                            var before = Long.MAX_VALUE
                            do {
                                ensureActive()
                                val rows = journal.page(install, filter, before, localBoundary, 50)
                                for (input in rows) {
                                    ensureActive()
                                    val kind = if (input.kind == "run-stop") "stop" else input.kind
                                    val canonical = seen[kind + ":" + input.requestKey]
                                    line(
                                        input
                                            .json(canonical == null)
                                            .put("canonicalRecordId", canonical ?: JSONObject.NULL)
                                    )
                                    localCount++
                                    attempts += input.attempts.size
                                }
                                before = rows.lastOrNull()?.row ?: 0L
                                withContext(Dispatchers.Main.immediate) {
                                    if (generation == epoch && serial == exportSerial)
                                        exportCount = serverCount + localCount
                                }
                            } while (rows.isNotEmpty())
                            line(
                                JSONObject()
                                    .put("type", "complete")
                                    .put("serverInputs", serverCount)
                                    .put("phoneRequests", localCount)
                                    .put("transportAttempts", attempts)
                                    .put("serverTextWithheld", withheld)
                            )
                        }
                        target
                    }
                if (generation == epoch && serial == exportSerial) {
                    prepared = result
                    notice =
                        "Private export prepared · $exportCount records. Save it to a location you choose."
                } else result.delete()
            } catch (e: Exception) {
                file?.delete()
                if (generation == epoch && serial == exportSerial) {
                    if (e is CancellationException)
                        notice = "Export cancelled; no complete export was prepared."
                    else fail(e)
                }
            } finally {
                if (generation == epoch && serial == exportSerial) exporting = false
            }
        }
    }

    fun cancelExport() {
        exportJob?.cancel()
    }

    fun save(uri: PlatformUri, expectedPath: String) {
        val file = prepared ?: return
        if (file.absolutePath != expectedPath) {
            error = "The prepared export changed. Choose a destination again."
            return
        }
        require(uri.scheme == "content")
        val generation = epoch
        saving = true
        error = null
        saveJob = scope.launch {
            try {
                withContext(Dispatchers.IO) {
                    app.contentResolver.openOutputStream(uri, "wt")?.use { out ->
                        file.inputStream().use { input ->
                            val buffer = ByteArray(32768)
                            while (true) {
                                ensureActive()
                                check(generation == epoch) { "Debug session changed" }
                                val count = input.read(buffer)
                                if (count < 0) break
                                out.write(buffer, 0, count)
                            }
                        }
                    } ?: throw java.io.IOException("The export destination could not be opened")
                }
                if (generation == epoch) notice = "Debug export saved to your selected destination."
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) saving = false
            }
        }
    }

    fun back(): Boolean {
        if (selected != null || selectedPhone != null) {
            selected = null
            selectedPhone = null
            return true
        }
        return false
    }

    fun close() {
        epoch++
        remoteSerial++
        localSerial++
        exportSerial++
        exportJob?.cancel()
        saveJob?.cancel()
        prepared?.delete()
        prepared = null
    }
}
