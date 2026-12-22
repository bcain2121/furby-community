package app.furby.android

import androidx.compose.runtime.*
import java.net.URLEncoder
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

data class SearchHit(
    val id: String,
    val kind: String,
    val agentId: String,
    val agentName: String,
    val threadId: String,
    val taskId: String?,
    val runId: String?,
    val messageId: String?,
    val artifactVersionId: String?,
    val role: String?,
    val title: String,
    val snippet: String,
    val snippetTruncated: Boolean,
    val createdAt: String,
    val availability: String?,
) {
    companion object {
        fun from(j: JSONObject) =
            SearchHit(
                j.getString("id"),
                j.getString("kind"),
                j.getString("agentId"),
                j.getString("agentName"),
                j.getString("threadId"),
                j.optionalText("taskId"),
                j.optionalText("runId"),
                j.optionalText("messageId"),
                j.optionalText("artifactVersionId"),
                j.optionalText("role"),
                j.getString("title"),
                j.getString("snippet"),
                j.getBoolean("snippetTruncated"),
                j.getString("createdAt"),
                j.optionalText("availability"),
            )
    }
}

data class SearchBrowser(
    val entryScope: String? = null,
    val origin: String? = entryScope,
    val query: String = "",
    val type: String = "messages",
    val before: String? = null,
    val next: String? = null,
    val results: List<SearchHit> = emptyList(),
    val loaded: Boolean = false,
    val index: Int = 0,
    val scroll: Int = 0,
) {
    val pageKey
        get() = listOf(entryScope, origin, type, query, before).joinToString("|")
}

/**
 * Only navigation filters are saved. Search snippets remain bounded, in-memory owner-device data.
 */
class SearchController(
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val changed: () -> Unit = {},
) {
    var browser by mutableStateOf(SearchBrowser())
        private set

    var loading by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var operation: Job? = null
    private val browsers = linkedMapOf<String, SearchBrowser>()

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        epoch++
        serial++
        operation?.cancel()
        loading = false
        error = null
        if (id != installation || client == null) {
            browsers.clear()
            browser = SearchBrowser()
        }
        api = client
        installation = id
    }

    private fun remember() {
        browsers[browser.entryScope ?: "owner"] = browser
        while (browsers.size > 33) browsers.remove(browsers.keys.first())
        changed()
    }

    fun saved(): String {
        rememberWithoutCallback()
        return JSONArray()
            .apply {
                for (value in browsers.values) put(
                    JSONObject()
                        .put("scope", value.entryScope)
                        .put("origin", value.origin)
                        .put("query", value.query)
                        .put("type", value.type)
                        .put("before", value.before)
                        .put("index", value.index)
                        .put("scroll", value.scroll)
                )
            }
            .toString()
    }

    private fun rememberWithoutCallback() {
        browsers[browser.entryScope ?: "owner"] = browser
        while (browsers.size > 33) browsers.remove(browsers.keys.first())
    }

    fun restore(value: String?) {
        if (value == null || browsers.isNotEmpty() || browser.loaded) return
        try {
            val entries = JSONArray(value)
            for (i in 0 until minOf(entries.length(), 33)) {
                val j = entries.getJSONObject(i)
                val type = j.optString("type", "messages")
                if (type !in listOf("messages", "threads", "files")) continue
                val entry =
                    SearchBrowser(
                        j.optionalText("scope"),
                        j.optionalText("origin"),
                        j.optString("query").take(200),
                        type,
                        j.optionalText("before")?.take(1024),
                        index = j.optInt("index").coerceIn(0, 50),
                        scroll = j.optInt("scroll").coerceIn(0, 50000),
                    )
                browsers[entry.entryScope ?: "owner"] = entry
            }
            browser = browsers["owner"] ?: browser
        } catch (_: Exception) {}
    }

    fun enter(agentId: String?) {
        if (browser.entryScope != agentId) {
            serial++
            operation?.cancel()
            rememberWithoutCallback()
            browser = browsers[agentId ?: "owner"] ?: SearchBrowser(entryScope = agentId)
            error = null
            loading = false
        }
        remember()
        if (!browser.loaded && browser.query.isNotBlank()) load()
    }

    fun scroll(index: Int, offset: Int) {
        browser = browser.copy(index = index.coerceIn(0, 50), scroll = offset.coerceIn(0, 50000))
        remember()
    }

    fun query(value: String) {
        if (value == browser.query) return
        update(browser.copy(query = value.take(200)), debounce = true)
    }

    fun type(value: String) {
        if (value !in listOf("messages", "threads", "files") || value == browser.type) return
        update(browser.copy(type = value))
    }

    fun origin(value: String?) {
        if (value == browser.origin) return
        update(browser.copy(origin = value))
    }

    private fun update(next: SearchBrowser, debounce: Boolean = false) {
        serial++
        operation?.cancel()
        browser =
            next.copy(
                before = null,
                next = null,
                results = emptyList(),
                loaded = false,
                index = 0,
                scroll = 0,
            )
        error = null
        loading = false
        remember()
        if (browser.query.isNotBlank()) load(debounce = debounce)
    }

    fun earlier() {
        val next = browser.next ?: return
        browser =
            browser.copy(
                before = next,
                results = emptyList(),
                loaded = false,
                index = 0,
                scroll = 0,
            )
        remember()
        load()
    }

    fun latest() {
        browser =
            browser.copy(
                before = null,
                results = emptyList(),
                loaded = false,
                index = 0,
                scroll = 0,
            )
        remember()
        load()
    }

    fun load(debounce: Boolean = false) {
        val client = api ?: return
        if (browser.query.isBlank()) return
        val generation = epoch
        val request = ++serial
        val target = browser
        operation?.cancel()
        loading = true
        error = null
        operation = scope.launch {
            try {
                if (debounce) delay(350)
                val filters =
                    mapOf(
                            "query" to target.query.trim(),
                            "type" to target.type,
                            "agentId" to target.origin,
                            "before" to target.before,
                        )
                        .filterValues { it != null }
                        .entries
                        .joinToString("&") { it.key + "=" + URLEncoder.encode(it.value, "UTF-8") }
                val page = client.request("/v1/search?" + filters)
                if (generation != epoch || request != serial) return@launch
                require(page.toString().toByteArray(Charsets.UTF_8).size <= 40000) {
                    "Search response exceeds its byte limit"
                }
                val returnedScope = page.getJSONObject("scope")
                require(
                    returnedScope.optionalText("agentId") == target.origin &&
                        returnedScope.getString("mode") ==
                            if (target.origin == null) "owner" else "identity"
                ) {
                    "Search response belongs to another identity"
                }
                require(
                    page.getString("type") == target.type &&
                        page.getString("query") == target.query.trim()
                ) {
                    "Search response belongs to another query"
                }
                val results = page.getJSONArray("results").items(SearchHit::from)
                require(
                    results.size <= 25 &&
                        results.all { target.origin == null || it.agentId == target.origin }
                ) {
                    "Search response exceeds its scope or limit"
                }
                browser =
                    browser.copy(
                        results = results,
                        next = page.optionalText("nextBefore"),
                        loaded = true,
                    )
                remember()
            } catch (e: Exception) {
                if (generation == epoch && request == serial && e !is CancellationException) {
                    browser = browser.copy(results = emptyList(), loaded = false)
                    if (e is ApiFailure && e.status == 401) denied(e.message ?: "Pair again")
                    else error = e.message ?: "Search did not finish"
                }
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun connectionLost() {
        serial++
        operation?.cancel()
        loading = false
        browsers.replaceAll { _, value -> value.copy(results = emptyList(), loaded = false) }
        browser = browser.copy(results = emptyList(), loaded = false)
        error = null
    }

    fun close() {
        epoch++
        serial++
        operation?.cancel()
    }
}
