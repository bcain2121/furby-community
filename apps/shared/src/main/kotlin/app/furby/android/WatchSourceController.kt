package app.furby.android

import androidx.compose.runtime.*
import java.time.Instant
import kotlinx.coroutines.*
import org.json.JSONObject

data class WatchSourceReceipt(
    val id: String,
    val watchId: String,
    val definitionRevision: Int,
    val approvalEpoch: Int,
    val reviewId: String,
    val kind: String,
    val candidateId: String?,
    val count: Int,
    val reason: String?,
    val createdAt: String,
) {
    companion object {
        fun from(j: JSONObject, watchId: String): WatchSourceReceipt {
            val value =
                WatchSourceReceipt(
                    watchUuid(j.getString("id")),
                    watchUuid(j.getString("watchId")),
                    j.getInt("definitionRevision"),
                    j.getInt("approvalEpoch"),
                    watchUuid(j.getString("reviewId")),
                    j.getString("kind"),
                    j.optionalText("candidateId"),
                    j.getInt("count"),
                    j.optionalText("reason"),
                    j.getString("createdAt"),
                )
            require(
                value.watchId == watchId &&
                    value.definitionRevision > 0 &&
                    value.approvalEpoch > 0 &&
                    value.count >= 0 &&
                    value.kind in
                        listOf(
                            "baseline",
                            "history",
                            "observation",
                            "retry",
                            "gap",
                            "hold",
                            "rebaseline",
                        )
            ) {
                "Source receipt belongs to another rule or has invalid provenance."
            }
            Instant.parse(value.createdAt)
            return value
        }
    }
}

data class WatchSourceObservation(
    val candidateId: String,
    val definitionRevision: Int,
    val intakeEpoch: Int,
    val intakeReviewId: String,
    val observedEpoch: Int?,
    val observedReviewId: String?,
    val status: String,
    val observation: JSONObject?,
    val createdAt: String,
    val observedAt: String?,
) {
    companion object {
        fun from(j: JSONObject): WatchSourceObservation {
            val value =
                WatchSourceObservation(
                    j.getString("candidateId"),
                    j.getInt("definitionRevision"),
                    j.getInt("intakeEpoch"),
                    watchUuid(j.getString("intakeReviewId")),
                    if (j.isNull("observedEpoch")) null else j.getInt("observedEpoch"),
                    j.optionalText("observedReviewId")?.let(::watchUuid),
                    j.getString("status"),
                    j.optJSONObject("observation")?.let { JSONObject(it.toString()) },
                    j.getString("createdAt"),
                    j.optionalText("observedAt"),
                )
            require(
                value.candidateId.matches(Regex("[A-Za-z0-9_-]{1,128}")) &&
                    value.definitionRevision > 0 &&
                    value.intakeEpoch > 0 &&
                    value.status in listOf("pending", "recorded", "withheld")
            ) {
                "Invalid saved source observation."
            }
            Instant.parse(value.createdAt)
            value.observedAt?.let(Instant::parse)
            if (value.status != "recorded")
                require(
                    value.observation == null &&
                        value.observedEpoch == null &&
                        value.observedReviewId == null
                ) {
                    "Unaccepted source content must stay withheld."
                }
            else {
                require(
                    value.observedEpoch != null &&
                        value.observedEpoch > 0 &&
                        value.observedReviewId != null &&
                        value.observation != null
                ) {
                    "Saved observation is missing its read approval."
                }
                val source = value.observation
                require(source.getString("id") == value.candidateId) {
                    "Source observation changed its message identity."
                }
                when (source.getString("disposition")) {
                    "matched" -> {
                        require(source.getString("threadId").matches(Regex("[A-Za-z0-9_-]{1,128}")))
                        require(
                            source.getString("sender").length <= 254 &&
                                source.getString("subject").length <= 1024
                        )
                        val body = source.getJSONObject("body")
                        val status = body.getString("status")
                        require(
                            status in
                                listOf(
                                    "not-requested",
                                    "plain-text",
                                    "truncated",
                                    "unavailable",
                                    "too-large",
                                )
                        )
                        require(body.has("text"))
                        require(
                            (status in listOf("plain-text", "truncated")) == !body.isNull("text")
                        )
                        if (!body.isNull("text")) require(body.getString("text").length <= 12000)
                    }
                    "filtered" ->
                        require(source.getString("reason") in listOf("label", "sender", "subject"))
                    "unsupported" ->
                        require(source.getString("reason") in listOf("headers", "sender"))
                    "missing" -> Unit
                    else -> error("Unsupported saved source disposition.")
                }
            }
            return value
        }
    }
}

/**
 * Read-only, installation/rule-bound paging. Source content is held in memory, never preferences.
 */
class WatchSourceFeed<T>(
    private val scope: CoroutineScope,
    private val endpoint: String,
    private val array: String,
    private val decode: (JSONObject, String) -> T,
    private val key: (T) -> String,
    private val denied: (String) -> Unit,
) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var watchId: String? = null
    private var generation = 0
    private var serial = 0
    private var job: Job? = null
    private var liveJob: Job? = null
    private var followingNewest = true
    private var refreshAfterLoad = false
    private var window by mutableStateOf(WatchPageWindow<T>())
    val items
        get() = window.items

    val next
        get() = window.next

    val trimmed
        get() = window.trimmed

    var loading by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var loaded by mutableStateOf(false)
        private set

    var updatesAvailable by mutableStateOf(false)
        private set

    fun bind(client: FurbyApi?, installationId: String?, id: String?) {
        if (api === client && installation == installationId && watchId == id) return
        generation++
        serial++
        job?.cancel()
        job = null
        liveJob?.cancel()
        liveJob = null
        followingNewest = true
        refreshAfterLoad = false
        updatesAvailable = false
        api = client
        installation = installationId
        watchId = id?.let(::watchUuid)
        window = WatchPageWindow()
        loading = false
        error = null
        loaded = false
        if (client != null && installationId != null && id != null) newest()
    }

    fun newest() {
        liveJob?.cancel()
        liveJob = null
        followingNewest = true
        refreshAfterLoad = false
        updatesAvailable = false
        load(false)
    }

    fun older() {
        if (loading || window.next == null) return
        liveJob?.cancel()
        liveJob = null
        followingNewest = false
        if (refreshAfterLoad) updatesAvailable = true
        refreshAfterLoad = false
        load(true)
    }

    /**
     * Commit hints only refresh saved GET data. Older pages stay in place until the owner chooses
     * newest.
     */
    fun changed() {
        if (api == null || installation == null || watchId == null) return
        if (!followingNewest) {
            updatesAvailable = true
            return
        }
        refreshAfterLoad = true
        if (loading || liveJob?.isActive == true) return
        val epoch = generation
        liveJob = scope.launch {
            delay(150)
            if (epoch == generation && followingNewest && !loading && refreshAfterLoad) {
                refreshAfterLoad = false
                load(false)
            }
        }
    }

    private fun load(older: Boolean) {
        val client = api ?: return
        val id = watchId ?: return
        if (older && loading) return
        val before = if (older) window.next ?: return else null
        val expected = window
        val epoch = generation
        val request = ++serial
        job?.cancel()
        loading = true
        error = null
        job = scope.launch {
            try {
                val page =
                    client.request(
                        "/v1/watches/$id/$endpoint" + (before?.let { "?before=$it" } ?: "")
                    )
                if (epoch != generation || request != serial || watchId != id) return@launch
                val raw = page.getJSONArray(array)
                require(raw.length() <= 20) { "Source history page exceeds its supported size." }
                require(page.has("nextBefore")) {
                    "Source history did not return its continuation state."
                }
                val cursor =
                    if (page.isNull("nextBefore")) null else watchUuid(page.getString("nextBefore"))
                val rows = raw.items { decode(it, id) }
                val accepted = expected.accept(rows, cursor, before, older, key)
                if (epoch == generation && request == serial && watchId == id) {
                    window = accepted
                    loaded = true
                }
            } catch (e: Exception) {
                if (
                    epoch == generation &&
                        request == serial &&
                        watchId == id &&
                        e !is CancellationException
                ) {
                    if (e is ApiFailure && e.fromFurby && e.status == 401)
                        denied("Pair this phone again to inspect saved source history.")
                    else
                        error =
                            e.message
                                ?: "Saved source history could not be loaded. Its previous page is retained."
                }
            } finally {
                if (epoch == generation && request == serial && watchId == id) {
                    loading = false
                    if (refreshAfterLoad && followingNewest) changed()
                }
            }
        }
    }
}

class WatchSourceController(scope: CoroutineScope, denied: (String) -> Unit) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var selected: String? = null
    val receipts =
        WatchSourceFeed(scope, "history", "receipts", WatchSourceReceipt::from, { it.id }, denied)
    val observations =
        WatchSourceFeed(
            scope,
            "observations",
            "observations",
            { j, _ -> WatchSourceObservation.from(j) },
            { it.candidateId },
            denied,
        )

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        api = client
        installation = id
        selected = null
        receipts.bind(client, id, null)
        observations.bind(client, id, null)
    }

    fun updated(id: String? = null) {
        if (selected != null && (id == null || id == selected)) {
            receipts.changed()
            observations.changed()
        }
    }

    fun select(id: String?) {
        val target = id?.let(::watchUuid)
        if (selected == target) return
        selected = target
        receipts.bind(api, installation, target)
        observations.bind(api, installation, target)
    }
}
