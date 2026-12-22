package app.furby.android

import androidx.compose.runtime.*
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * A lost clear response is recovered by its saved key. Re-entry never repeats a destructive POST.
 */
class BrowserStorageController(
    private val scope: CoroutineScope,
    private val read: (String) -> String?,
    private val write: (String, String?) -> Unit,
    private val denied: (String) -> Unit,
    private val now: () -> Instant = Instant::now,
) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var operation: Job? = null
    private var pending: JSONObject? = null
    private var savedReview: JSONObject? = null
    var info by mutableStateOf<BrowserStorageInfo?>(null)
        private set

    var review by mutableStateOf<BrowserStorageReview?>(null)
        private set

    var receipt by mutableStateOf<BrowserStorageReceipt?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var retryAllowed by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    val unresolved
        get() = pending != null

    val canReview
        get() = info != null && !busy && !blocked && !unresolved

    val canConfirm
        get() = review?.expiresAt?.isAfter(now()) == true && !busy && !blocked && !unresolved

    private fun key() = "browser-storage:" + requireNotNull(installation)

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        epoch++
        operation?.cancel()
        api = client
        installation = id
        info = null
        review = null
        receipt = null
        savedReview = null
        pending = null
        busy = false
        blocked = false
        retryAllowed = false
        error = null
        notice = null
        if (client != null && id != null)
            try {
                read(key())?.let {
                    val saved = JSONObject(it)
                    val body = saved.getJSONObject("body")
                    browserStorageId(body.getString("requestKey"))
                    val v = saved.getJSONObject("review")
                    val parsed = BrowserStorageReview.from(v)
                    require(parsed.installationId == id && parsed.id == body.getString("reviewId"))
                    pending = body
                    savedReview = v
                    review = parsed
                }
            } catch (_: Exception) {
                blocked = true
                error =
                    "Saved browser cleanup recovery is unreadable. Check its server receipt before another cleanup."
            }
    }

    private fun fail(e: Exception) {
        if (e is ApiFailure && e.status == 401) {
            bind(null, null)
            denied("This device no longer has access. Pair again to reconnect.")
        } else error = e.message ?: "Browser storage could not be checked."
    }

    private fun launch(action: suspend (FurbyApi, Int) -> Unit) {
        val client = api ?: return
        if (busy || blocked) return
        val generation = epoch
        busy = true
        error = null
        operation = scope.launch {
            try {
                action(client, generation)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (epoch == generation) fail(e)
            } finally {
                if (epoch == generation) busy = false
            }
        }
    }

    fun enter() {
        if (unresolved) recover() else refresh()
    }

    fun refresh() = launch { client, generation ->
        val value = BrowserStorageInfo.from(client.request("/v1/browser/storage"))
        require(value.installationId == installation)
        if (epoch == generation) info = value
    }

    fun prepare(kind: String) {
        if (!canReview) return
        require(kind in listOf("cache", "profile"))
        launch { client, generation ->
            val raw =
                client.request(
                    "/v1/browser/storage/reviews",
                    "POST",
                    JSONObject().put("kind", kind).put("requestKey", UUID.randomUUID().toString()),
                )
            val value = BrowserStorageReview.from(raw)
            require(value.installationId == installation && value.kind == kind)
            if (epoch == generation) {
                savedReview = raw
                review = value
                receipt = null
                notice = null
            }
        }
    }

    fun cancelReview() {
        if (!busy && !unresolved) {
            review = null
            savedReview = null
        }
    }

    fun back(): Boolean {
        if (busy) return true
        if (unresolved) return false
        if (receipt != null) {
            done()
            return true
        }
        if (review != null) {
            cancelReview()
            return true
        }
        return false
    }

    fun confirm() {
        if (!canConfirm) return
        try {
            val body =
                JSONObject()
                    .put("requestKey", UUID.randomUUID().toString())
                    .put("reviewId", review!!.id)
            write(key(), JSONObject().put("body", body).put("review", savedReview).toString())
            pending = body
            retryExact()
        } catch (e: Exception) {
            fail(e)
        }
    }

    private fun accept(raw: JSONObject) {
        val value = BrowserStorageReceipt.from(raw)
        val body = pending ?: return
        require(
            value.installationId == installation &&
                value.requestKey == body.getString("requestKey") &&
                value.reviewId == body.getString("reviewId") &&
                value.kind == review?.kind
        )
        receipt = value
        retryAllowed = false
        if (value.terminal) {
            write(key(), null)
            pending = null
            notice =
                if (value.status == "completed")
                    "Browser cleanup completed. Saved keys, pairings and conversations are unchanged."
                else
                    "Cleanup ${value.status}. Inspect browser storage before a new review; this request will not repeat."
        }
    }

    fun retryExact() {
        val body = pending?.let { JSONObject(it.toString()) } ?: return
        launch { client, generation ->
            try {
                val raw = client.request("/v1/browser/storage/clear", "POST", body)
                if (epoch == generation) accept(raw)
            } catch (e: ApiFailure) {
                if (
                    e.fromFurby &&
                        e.status == 409 &&
                        e.code == "browser_storage_review_stale" &&
                        epoch == generation
                ) {
                    write(key(), null)
                    pending = null
                    review = null
                    savedReview = null
                    receipt = null
                    retryAllowed = false
                    info = null
                    notice =
                        "The server closed this unaccepted review. Review current browser storage before another cleanup."
                    val value = BrowserStorageInfo.from(client.request("/v1/browser/storage"))
                    require(value.installationId == installation)
                    if (epoch == generation) info = value
                } else throw e
            }
        }
    }

    fun recover() {
        val request = pending?.getString("requestKey") ?: return
        launch { client, generation ->
            try {
                val raw = client.request("/v1/browser/storage/by-request/$request")
                if (epoch == generation) accept(raw)
            } catch (e: ApiFailure) {
                if (e.fromFurby && e.status == 404 && epoch == generation) {
                    retryAllowed = true
                    notice =
                        "No saved cleanup receipt was found. Retry the exact reviewed request to recover acceptance or close an expired review."
                } else throw e
            }
        }
    }

    fun done() {
        if (busy || unresolved) return
        review = null
        savedReview = null
        receipt = null
        refresh()
    }
}
