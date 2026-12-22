package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*

class NoticeInboxController(
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var watchAlerts = false
    private var inAppNotices = false
    var history by mutableStateOf<List<NoticeBatch>>(emptyList())
        private set

    var historyNext by mutableStateOf<String?>(null)
        private set

    var batch by mutableStateOf<NoticeBatch?>(null)
        private set

    var sources by mutableStateOf<List<NoticeSource>>(emptyList())
        private set

    var next by mutableStateOf<Long?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    fun bind(
        client: FurbyApi?,
        id: String?,
        supportsWatchAlerts: Boolean = false,
        supportsInAppNotices: Boolean = false,
    ) {
        if (
            api === client &&
                installation == id &&
                watchAlerts == supportsWatchAlerts &&
                inAppNotices == supportsInAppNotices
        )
            return
        inAppNotices = supportsInAppNotices
        epoch++
        serial++
        api = client
        installation = id
        watchAlerts = supportsWatchAlerts
        history = emptyList()
        historyNext = null
        batch = null
        sources = emptyList()
        next = null
        busy = false
        error = null
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401)
            denied("Pair this phone again to inspect saved alerts")
        else error = e.message ?: "Saved alerts could not be checked."
    }

    fun list(older: Boolean = false) {
        val client = api ?: return
        if (busy) return
        val before = if (older) historyNext ?: return else null
        val generation = epoch
        val request = ++serial
        busy = true
        if (!older) {
            batch = null
            sources = emptyList()
            next = null
        }
        error = null
        scope.launch {
            try {
                val page =
                    client.request(
                        "/v1/attention/deliveries" +
                            (before?.let { "?before=$it" } ?: "") +
                            noticeSourceQuery(false, before != null, inAppNotices)
                    )
                val values = page.getJSONArray("batches").items(NoticeBatch::from)
                if (generation == epoch && request == serial) {
                    history =
                        if (older) (history + values).distinctBy { it.id }.takeLast(100) else values
                    historyNext = page.optionalText("nextBefore")
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) busy = false
            }
        }
    }

    fun open(id: String, older: Boolean = false, replace: Boolean = false) {
        val client = api ?: return
        gmailUuid(id)
        if (busy && !replace) return
        val after = if (older) next ?: return else 0L
        val generation = epoch
        val request = ++serial
        busy = true
        error = null
        if (!older) {
            batch = null
            sources = emptyList()
            next = null
        }
        scope.launch {
            try {
                val page =
                    client.request(
                        "/v1/attention/deliveries/$id/items?after=$after" +
                            noticeSourceQuery(watchAlerts, true, inAppNotices)
                    )
                val group = NoticeBatch.from(page.getJSONObject("batch"))
                require(group.id == id)
                val values = page.getJSONArray("items").items(NoticeSource::from)
                if (generation == epoch && request == serial) {
                    batch = group
                    sources =
                        if (older) (sources + values).distinctBy { it.seq }.takeLast(100)
                        else values
                    next = if (page.isNull("nextAfter")) null else page.getLong("nextAfter")
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) busy = false
            }
        }
    }

    fun back(): Boolean {
        if (batch != null && !busy) {
            batch = null
            sources = emptyList()
            next = null
            return true
        }
        return false
    }
}
