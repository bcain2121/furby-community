package app.furby.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.File
import java.net.URLEncoder
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

data class FileBrowser(
    val scope: String? = null,
    val origin: String? = scope,
    val query: String = "",
    val category: String = "all",
    val items: List<ArtifactRecord> = emptyList(),
    val before: String? = null,
    val next: String? = null,
    val loaded: Boolean = false,
    val index: Int = 0,
    val scroll: Int = 0,
)

class ArtifactController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    val storage = ArtifactStorage(context)
    var browser by mutableStateOf(FileBrowser())
        private set

    var selected by mutableStateOf<ArtifactRecord?>(null)
        private set

    var versions by mutableStateOf<List<ArtifactRecord>>(emptyList())
        private set

    var text by mutableStateOf<ArtifactText?>(null)
        private set

    var image by mutableStateOf<PlatformBitmap?>(null)
        private set

    var pdf by mutableStateOf<PdfPreview?>(null)
        private set

    var contentFile by mutableStateOf<File?>(null)
        private set

    var html by mutableStateOf<String?>(null)
        private set

    var officeText by mutableStateOf<String?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    var inspecting by mutableStateOf(false)
        private set

    var transferring by mutableStateOf(false)
        private set

    var preparing by mutableStateOf(false)
        private set

    var pending by mutableStateOf<UploadDraft?>(null)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var browserError by mutableStateOf<String?>(null)
        private set

    var previewError by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    val inlineRecords = mutableStateMapOf<String, ArtifactRecord>()
    val inlineImages = mutableStateMapOf<String, PlatformBitmap>()
    val inlineFiles = mutableStateMapOf<String, File>()
    val inlineLoading = mutableStateMapOf<String, Boolean>()
    val inlineErrors = mutableStateMapOf<String, String>()

    private var api: FurbyApi? = null
    private var installation: String? = null
    private var generation = 0
    private var bound = false
    private var listGeneration = 0
    private var inspectGeneration = 0
    private var previewJob: Job? = null
    private var uploadJob: Job? = null
    private val browsers = linkedMapOf<String, FileBrowser>()
    private val appContext = context.applicationContext

    fun bind(client: FurbyApi?, id: String?) {
        if (bound && api === client && installation == id) return
        bound = true
        if (api !== client || installation != id) {
            generation++
            previewJob?.cancel()
            uploadJob?.cancel()
        }
        if (installation != id || client == null) {
            browser = FileBrowser()
            selected = null
            versions = emptyList()
            text = null
            image = null
            pdf = null
            contentFile = null
            html = null
            officeText = null
            browsers.clear()
            inlineRecords.clear()
            inlineImages.clear()
            inlineFiles.clear()
            inlineLoading.clear()
            inlineErrors.clear()
            error = null
            browserError = null
            previewError = null
            notice = null
        }
        api = client
        installation = id
        storage.bind(id)
        pending = storage.pending()
        loading = false
        inspecting = false
        transferring = false
        preparing = false
    }

    private fun fail(error: Throwable, preview: Boolean = false) {
        if (error is CancellationException && error !is TimeoutCancellationException) return
        if (error is ApiFailure && error.status == 401) {
            denied(error.message ?: "Pair this device again")
            return
        }
        val message =
            if (error is TimeoutCancellationException && preview)
                "This preview took too long. The original can still be saved or shared."
            else error.message ?: "This file operation did not finish"
        if (preview) previewError = message else this.error = message
    }

    fun clearError() {
        error = null
        notice = null
    }

    fun savedBrowsers(): String {
        val all = browsers + ((browser.scope ?: "owner") to browser)
        return JSONArray()
            .apply {
                for (value in all.values.toList().takeLast(33)) put(
                    JSONObject()
                        .put("scope", value.scope)
                        .put("origin", value.origin)
                        .put("query", value.query)
                        .put("category", value.category)
                        .put("before", value.before)
                        .put("index", value.index)
                        .put("scroll", value.scroll)
                )
            }
            .toString()
    }

    fun restoreBrowsers(value: String?) {
        if (value == null || browsers.isNotEmpty() || browser.loaded) return
        try {
            val states = JSONArray(value)
            for (index in 0 until minOf(states.length(), 33)) {
                val saved = states.getJSONObject(index)
                val restored =
                    FileBrowser(
                        scope = saved.optionalText("scope"),
                        origin = saved.optionalText("origin"),
                        query = saved.optString("query").take(500),
                        category = saved.optString("category", "all"),
                        before = saved.optionalText("before")?.take(512),
                        index = saved.optInt("index").coerceIn(0, 100),
                        scroll = saved.optInt("scroll").coerceIn(0, 10000),
                    )
                browsers[restored.scope ?: "owner"] = restored
            }
            browser = browsers[browser.scope ?: "owner"] ?: browser
        } catch (_: Exception) {}
    }

    fun enter(agentId: String?) {
        if (browser.scope != agentId) {
            listGeneration++
            loading = false
            browserError = null
            browsers[browser.scope ?: "owner"] = browser
            while (browsers.size > 33) browsers.remove(browsers.keys.first())
            browser = browsers[agentId ?: "owner"] ?: FileBrowser(scope = agentId)
        }
        load()
    }

    fun scroll(index: Int, offset: Int) {
        browser = browser.copy(index = index, scroll = offset)
    }

    fun query(value: String) {
        browser =
            browser.copy(
                query = value.take(500),
                before = null,
                index = 0,
                scroll = 0,
                items = emptyList(),
            )
        load()
    }

    fun category(value: String) {
        browser =
            browser.copy(
                category = value,
                before = null,
                index = 0,
                scroll = 0,
                items = emptyList(),
            )
        load()
    }

    fun origin(value: String?) {
        if (browser.scope != null) return
        browser =
            browser.copy(origin = value, before = null, index = 0, scroll = 0, items = emptyList())
        load()
    }

    fun earlier() {
        browser.next?.let {
            browser = browser.copy(before = it, index = 0, scroll = 0)
            load()
        }
    }

    fun latest() {
        browser = browser.copy(before = null, index = 0, scroll = 0)
        load()
    }

    fun load() {
        val client = api ?: return
        val epoch = generation
        val serial = ++listGeneration
        val target = browser
        loading = true
        browserError = null
        val filters =
            mapOf(
                    "agentId" to target.origin,
                    "query" to target.query,
                    "category" to target.category,
                    "before" to target.before,
                )
                .filterValues { it != null }
                .entries
                .joinToString("&") { it.key + "=" + URLEncoder.encode(it.value, "UTF-8") }
        scope.launch {
            try {
                val page = client.request("/v1/artifacts?" + filters)
                if (epoch != generation || serial != listGeneration) return@launch
                browser =
                    browser.copy(
                        items = page.getJSONArray("artifacts").items(ArtifactRecord::from),
                        next = page.optionalText("nextBefore"),
                        loaded = true,
                    )
            } catch (e: Exception) {
                if (
                    epoch == generation && serial == listGeneration && e !is CancellationException
                ) {
                    if (e is ApiFailure && e.status == 401)
                        denied(e.message ?: "Pair this device again")
                    else browserError = e.message ?: "The file library could not be refreshed"
                }
            } finally {
                if (epoch == generation && serial == listGeneration) loading = false
            }
        }
    }

    fun rememberInlineRecord(record: ArtifactRecord) {
        if (inlineRecords.size >= 60 && !inlineRecords.containsKey(record.id)) {
            inlineRecords.remove(inlineRecords.keys.first())
        }
        inlineRecords[record.id] = record
    }

    fun open(id: String, offset: Int = 0, pdfPage: Int = 0) {
        val client = api ?: return
        val epoch = generation
        val serial = ++inspectGeneration
        previewJob?.cancel()
        val cachedRecord =
            inlineRecords[id] ?: browser.items.find { it.id == id } ?: versions.find { it.id == id }
        val cachedBitmap = inlineImages[id]
        val cachedMediaFile = inlineFiles[id]?.takeIf { it.exists() }
        if (selected?.id != id) {
            selected = cachedRecord
            text = null
            image = cachedBitmap
            pdf = null
            contentFile = cachedMediaFile
            html = null
            officeText = null
            versions = emptyList()
        }
        val alreadySeeded =
            selected != null &&
                ((artifactViewKind(selected!!) == ArtifactViewKind.Image && image != null) ||
                    (artifactViewKind(selected!!) in
                        listOf(ArtifactViewKind.Audio, ArtifactViewKind.Video) &&
                        contentFile != null))
        inspecting = !alreadySeeded
        previewError = null
        notice = null
        previewJob = scope.launch {
            try {
                val info = ArtifactRecord.from(client.request("/v1/artifact-versions/" + id))
                if (epoch != generation || serial != inspectGeneration) return@launch
                rememberInlineRecord(info)
                selected = info
                if (!info.available) return@launch
                when (artifactViewKind(info)) {
                    ArtifactViewKind.Text,
                    ArtifactViewKind.Markdown -> {
                        val value =
                            ArtifactText.from(
                                client.request(
                                    "/v1/artifact-versions/" + id + "/text?offset=" + offset
                                )
                            )
                        if (epoch == generation && serial == inspectGeneration) text = value
                    }
                    ArtifactViewKind.Image -> {
                        if (image == null) {
                            val bytes = client.artifactBytes(id, true)
                            val decoded =
                                withContext(Dispatchers.IO) {
                                    decodeImage(bytes, 1024)
                                }
                            if (epoch == generation && serial == inspectGeneration) {
                                image = decoded
                                if (inlineImages.size >= 40 && !inlineImages.containsKey(id))
                                    inlineImages.remove(inlineImages.keys.first())
                                inlineImages[id] = decoded
                            }
                        }
                    }
                    ArtifactViewKind.Pdf -> {
                        val file = storage.original(client, info)
                        val page = renderPdfPreview(appContext, file, pdfPage)
                        if (epoch == generation && serial == inspectGeneration) pdf = page
                    }
                    ArtifactViewKind.Audio,
                    ArtifactViewKind.Video -> {
                        if (contentFile == null || !contentFile!!.exists()) {
                            val file = storage.original(client, info)
                            if (epoch == generation && serial == inspectGeneration)
                                contentFile = file
                        }
                    }
                    ArtifactViewKind.Html -> {
                        val file = storage.original(client, info)
                        val value = withContext(Dispatchers.IO) { file.readText(Charsets.UTF_8) }
                        if (epoch == generation && serial == inspectGeneration) html = value
                    }
                    ArtifactViewKind.Office -> {
                        val file = storage.original(client, info)
                        val value =
                            withContext(Dispatchers.IO) { officeDocumentText(file, info.name) }
                        if (epoch == generation && serial == inspectGeneration) officeText = value
                    }
                    ArtifactViewKind.Unsupported -> Unit
                }
                try {
                    val history =
                        client
                            .request("/v1/artifacts/" + info.artifactId + "/versions")
                            .getJSONArray("versions")
                            .items(ArtifactRecord::from)
                    if (epoch == generation && serial == inspectGeneration) versions = history
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    if (e is ApiFailure && e.status == 401) throw e
                    if (epoch == generation && serial == inspectGeneration)
                        notice =
                            "Version history could not be refreshed. The selected preview remains available."
                }
            } catch (e: Exception) {
                if (epoch == generation && serial == inspectGeneration) fail(e, preview = true)
            } finally {
                if (epoch == generation && serial == inspectGeneration) inspecting = false
            }
        }
    }

    fun closePreview() {
        previewJob?.cancel()
        inspectGeneration++
        selected = null
        text = null
        image = null
        pdf = null
        contentFile = null
        html = null
        officeText = null
        versions = emptyList()
        inspecting = false
        previewError = null
    }

    fun choose(uri: PlatformUri, agent: Agent) {
        if (preparing || transferring) return
        if (pending != null) {
            storage.discard()
            pending = null
        }
        val epoch = generation
        preparing = true
        error = null
        notice = null
        uploadJob = scope.launch {
            var staged: UploadDraft? = null
            try {
                val draft = storage.stage(uri, agent)
                if (epoch == generation) {
                    pending = draft
                    staged = draft
                }
            } catch (e: Exception) {
                if (epoch == generation) fail(e)
            } finally {
                if (epoch == generation) preparing = false
            }
            if (epoch == generation && staged != null && api != null) {
                upload()
            }
        }
    }

    fun discardUpload() {
        if (transferring) return
        uploadJob?.cancel()
        storage.discard()
        pending = null
        error = null
    }

    fun cancelTransfer() {
        uploadJob?.cancel()
        transferring = false
        error =
            "Transfer stopped before confirmation. Retry checks the same upload; it may already be saved in Files."
    }

    fun upload() {
        val client = api ?: return
        val draft = pending ?: return
        if (transferring) return
        val epoch = generation
        transferring = true
        error = null
        notice = null
        uploadJob = scope.launch {
            try {
                val metadata = JSONObject().put("requestKey", draft.key).put("name", draft.name)
                val accepted =
                    client.uploadArtifact(
                        draft.threadId,
                        metadata,
                        storage.uploadBytes(draft),
                        draft.mime,
                    )
                if (epoch != generation) return@launch
                val record = ArtifactRecord.from(accepted.getJSONObject("artifact"))
                storage.discard()
                pending = null
                notice = "Saved " + record.name + " to the file library. No message was sent."
                if (browser.origin == null || browser.origin == record.agentId) load()
            } catch (e: Exception) {
                if (epoch == generation) fail(e)
            } finally {
                if (epoch == generation) transferring = false
            }
        }
    }

    fun original(record: ArtifactRecord, onReady: suspend (File) -> Unit) {
        val client = api ?: return
        if (transferring) return
        val epoch = generation
        transferring = true
        error = null
        scope.launch {
            try {
                val file = storage.original(client, record)
                if (epoch == generation) onReady(file)
            } catch (e: Exception) {
                if (epoch == generation) fail(e)
            } finally {
                if (epoch == generation) transferring = false
            }
        }
    }

    fun ensureInlineImage(record: ArtifactRecord) {
        rememberInlineRecord(record)
        val client = api ?: return
        if (
            !record.available ||
                inlineImages.containsKey(record.id) ||
                inlineLoading[record.id] == true
        )
            return
        val epoch = generation
        inlineLoading[record.id] = true
        inlineErrors.remove(record.id)
        scope.launch {
            try {
                val bytes = client.artifactBytes(record.id, record.preview == "image")
                val decoded = withContext(Dispatchers.IO) { decodeImage(bytes, 1024) }
                if (epoch == generation) {
                    if (inlineImages.size >= 40) inlineImages.remove(inlineImages.keys.first())
                    inlineImages[record.id] = decoded
                }
            } catch (e: Exception) {
                if (epoch == generation && e !is CancellationException) {
                    inlineErrors[record.id] = "Preview unavailable · tap to inspect"
                }
            } finally {
                if (epoch == generation) inlineLoading.remove(record.id)
            }
        }
    }

    fun ensureInlineFile(record: ArtifactRecord) {
        rememberInlineRecord(record)
        val client = api ?: return
        val existing = inlineFiles[record.id]
        if (
            !record.available ||
                (existing != null && existing.exists()) ||
                inlineLoading[record.id] == true
        )
            return
        val epoch = generation
        inlineLoading[record.id] = true
        inlineErrors.remove(record.id)
        scope.launch {
            try {
                val file = storage.original(client, record)
                if (epoch == generation) {
                    if (inlineFiles.size >= 24) inlineFiles.remove(inlineFiles.keys.first())
                    inlineFiles[record.id] = file
                }
            } catch (e: Exception) {
                if (epoch == generation && e !is CancellationException) {
                    inlineErrors[record.id] = e.message ?: "Media file could not be loaded"
                }
            } finally {
                if (epoch == generation) inlineLoading.remove(record.id)
            }
        }
    }

    fun save(record: ArtifactRecord, uri: PlatformUri) =
        original(record) { file ->
            withContext(Dispatchers.IO) {
                appContext.contentResolver.openOutputStream(uri, "wt")?.use { out ->
                    file.inputStream().use { it.copyTo(out) }
                } ?: throw IllegalArgumentException("The selected destination could not be opened")
            }
            notice = "Saved " + record.name + " to your selected location."
        }
}
