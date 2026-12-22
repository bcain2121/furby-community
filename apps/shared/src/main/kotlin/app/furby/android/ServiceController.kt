package app.furby.android

import androidx.compose.runtime.*
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/** Installation-bound operational receipts. Re-entry/reconnect never replays a restart POST. */
class ServiceController(
    private val scope: CoroutineScope,
    private val read: (String) -> String?,
    private val write: (String, String?) -> Unit,
    private val denied: (String) -> Unit,
    private val reconnect: () -> Unit,
    private val now: () -> Instant = Instant::now,
) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var readerGeneration = 7
    private var epoch = 0
    private var serial = 0
    private var receiptSerial = 0
    private var operation: Job? = null
    private var polling: Job? = null
    private var pending: JSONObject? = null
    var info by mutableStateOf<ServiceInfo?>(null)
        private set

    var doctor by mutableStateOf<ServiceDoctor?>(null)
        private set

    var review by mutableStateOf<RestartReview?>(null)
        private set

    var command by mutableStateOf<ServiceCommand?>(null)
        private set

    var kind by mutableStateOf<String?>(null)
        private set

    var view by mutableStateOf("detail")
        private set

    var loading by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var observing by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var retryAllowed by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    val canReview
        get() = info?.restartSupported == true && !busy && !blocked && pending == null

    val canConfirm
        get() =
            kind == "review-ready" &&
                !busy &&
                !blocked &&
                info?.restartSupported == true &&
                review?.instanceId == info?.instanceId &&
                review?.backend == info?.backend &&
                review?.expiresAt?.let { Instant.parse(it) > now() } == true

    val unresolved
        get() = kind in listOf("restart-create", "restart-watch") && command?.terminal != true

    private fun key() = "service-admin:" + requireNotNull(installation)

    fun bind(client: FurbyApi?, id: String?, reader: Int = 7) {
        require(reader in 7..10)
        if (api === client && installation == id && readerGeneration == reader) return
        readerGeneration = reader
        epoch++
        serial++
        receiptSerial++
        operation?.cancel()
        polling?.cancel()
        api = client
        installation = id
        info = null
        doctor = null
        review = null
        command = null
        pending = null
        kind = null
        view = "detail"
        loading = false
        busy = false
        observing = false
        retryAllowed = false
        blocked = false
        error = null
        notice = null
        if (client != null && id != null)
            try {
                read(key())?.let { adopt(JSONObject(it), open = true) }
            } catch (_: Exception) {
                blocked = true
                error =
                    "Saved restart recovery could not be read. No new restart will be sent. Use the operator guide to inspect its server receipt."
            }
    }

    private fun adopt(value: JSONObject?, open: Boolean = false) {
        val previous = view
        if (value == null) {
            pending = null
            kind = null
            review = null
            command = null
            view = "detail"
            return
        }
        val nextKind = value.getString("kind")
        require(
            nextKind in listOf("review-create", "review-ready", "restart-create", "restart-watch")
        )
        val body = value.getJSONObject("body")
        serviceId(body.getString("requestKey"))
        val nextReview = value.optJSONObject("review")?.let(RestartReview::from)
        val nextCommand = value.optJSONObject("command")?.let(ServiceCommand::from)
        if (nextKind.startsWith("review")) {
            serviceId(body.getString("instanceId"))
            require(nextCommand == null)
            if (nextReview != null)
                require(
                    nextReview.requestKey == body.getString("requestKey") &&
                        nextReview.instanceId == body.getString("instanceId")
                )
        } else {
            require(nextReview != null)
            require(nextReview.id == serviceId(body.getString("reviewId")))
            if (nextCommand != null)
                require(
                    nextCommand.requestKey == body.getString("requestKey") &&
                        nextCommand.reviewId == nextReview.id &&
                        nextCommand.oldInstanceId == nextReview.instanceId &&
                        nextCommand.backend == nextReview.backend
                )
        }
        require(nextReview == null || nextReview.installationId == installation)
        require(nextCommand == null || nextCommand.installationId == installation)
        require(nextKind != "review-ready" || nextReview != null)
        require(nextKind != "restart-watch" || nextCommand != null)
        pending = JSONObject(value.toString())
        kind = nextKind
        review = nextReview
        command = nextCommand
        view =
            if (!open && previous == "detail") "detail"
            else if (nextKind.startsWith("restart")) "restart"
            else if (nextKind == "review-ready") "review" else "detail"
    }

    private fun persist(value: JSONObject?, open: Boolean = false) {
        write(key(), value?.toString())
        adopt(value, open)
    }

    fun enter() {
        refresh()
        if (unresolved) observe()
    }

    fun refresh() {
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        scope.launch {
            try {
                val value =
                    ServiceInfo.from(
                        client.request("/v1/service?readerGeneration=" + readerGeneration)
                    )
                require(value.installationId == installation)
                if (generation == epoch && request == serial) {
                    if (info?.instanceId != value.instanceId) doctor = null
                    info = value
                    if (!blocked) error = null
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial && e !is CancellationException)
                    failed(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun checkStorage() {
        val client = api ?: return
        if (busy || blocked) return
        val generation = epoch
        busy = true
        error = null
        operation = scope.launch {
            try {
                val value = ServiceDoctor.from(client.request("/v1/service/doctor"))
                require(
                    value.installationId == installation && value.instanceId == info?.instanceId
                ) {
                    "The server changed. Refresh its status before checking storage."
                }
                if (generation == epoch) doctor = value
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) failed(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun prepareReview() {
        if (!canReview) return
        val body =
            JSONObject()
                .put("requestKey", UUID.randomUUID().toString())
                .put("instanceId", info!!.instanceId)
        try {
            persist(JSONObject().put("kind", "review-create").put("body", body), open = true)
            transmitReview()
        } catch (e: Exception) {
            failed(e)
        }
    }

    fun recoverReview() {
        if (kind == "review-create" && !busy && !blocked) transmitReview()
    }

    private fun transmitReview() {
        val client = api ?: return
        val saved = JSONObject(pending!!.toString())
        val generation = epoch
        busy = true
        error = null
        operation = scope.launch {
            try {
                val raw =
                    client.request(
                        "/v1/service/restart-reviews",
                        "POST",
                        saved.getJSONObject("body"),
                    )
                val value = RestartReview.from(raw)
                require(
                    value.installationId == installation &&
                        value.requestKey == saved.getJSONObject("body").getString("requestKey") &&
                        value.instanceId == saved.getJSONObject("body").getString("instanceId")
                )
                if (generation == epoch)
                    persist(saved.put("kind", "review-ready").put("review", raw), open = true)
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) failed(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun confirm() {
        if (!canConfirm) return
        val snapshot = pending!!.getJSONObject("review")
        val body =
            JSONObject()
                .put("requestKey", UUID.randomUUID().toString())
                .put("reviewId", review!!.id)
        try {
            persist(
                JSONObject()
                    .put("kind", "restart-create")
                    .put("body", body)
                    .put("review", snapshot),
                open = true,
            )
            transmitRestart()
        } catch (e: Exception) {
            failed(e)
        }
    }

    fun retryExact() {
        if (kind == "restart-create" && retryAllowed && !busy && !blocked) transmitRestart()
    }

    private fun transmitRestart() {
        val client = api ?: return
        val saved = JSONObject(pending!!.toString())
        val generation = epoch
        busy = true
        retryAllowed = false
        error = null
        notice = null
        operation = scope.launch {
            try {
                val response =
                    client.request("/v1/service/restarts", "POST", saved.getJSONObject("body"))
                val raw = response.getJSONObject("command")
                response.getBoolean("created")
                if (generation == epoch) {
                    acceptCommand(raw)
                    if (command?.terminal != true) reconnect()
                }
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) {
                    if (
                        e is ApiFailure &&
                            e.fromFurby &&
                            (e.status == 409 &&
                                e.code in listOf("service_review_expired", "service_busy") ||
                                e.status == 422 && e.code == "service_restart_unavailable")
                    ) {
                        try {
                            persist(null)
                            notice =
                                "The server did not accept this restart: ${e.message}. Review its current status before another attempt."
                            refresh()
                        } catch (storage: Exception) {
                            failed(storage)
                        }
                    } else failed(e)
                }
            } finally {
                if (generation == epoch) {
                    busy = false
                    if (unresolved) observe()
                }
            }
        }
    }

    private fun acceptCommand(raw: JSONObject) {
        val current = pending ?: return
        val saved = JSONObject(current.toString())
        val value = ServiceCommand.from(raw)
        val snapshot = RestartReview.from(saved.getJSONObject("review"))
        val body = saved.getJSONObject("body")
        require(
            value.installationId == installation &&
                value.requestKey == body.getString("requestKey") &&
                value.reviewId == snapshot.id &&
                value.oldInstanceId == snapshot.instanceId &&
                value.backend == snapshot.backend
        ) {
            "Restart receipt does not match this reviewed request."
        }
        command?.let { previous ->
            require(previous.id == value.id) { "Restart receipt identity changed." }
            val order =
                mapOf(
                    "accepted" to 0,
                    "draining" to 1,
                    "awaiting-restart" to 2,
                    "completed" to 3,
                    "failed" to 3,
                    "interrupted" to 3,
                )
            if (previous.terminal || order.getValue(previous.status) > order.getValue(value.status))
                return
        }
        persist(saved.put("kind", "restart-watch").put("command", raw))
        retryAllowed = false
        error = null
        if (value.terminal) {
            notice =
                if (value.status == "completed")
                    "The server recorded a completed restart. Your pairing and saved work are retained."
                else
                    "This restart did not record completion. Inspect its receipt before another attempt."
            refresh()
        }
    }

    fun observe() {
        val client = api ?: return
        if (!unresolved || blocked) return
        polling?.cancel()
        val generation = epoch
        val request = ++receiptSerial
        observing = true
        retryAllowed = false
        polling = scope.launch {
            try {
                val completed =
                    withTimeoutOrNull(120_000) {
                        while (
                            isActive &&
                                generation == epoch &&
                                request == receiptSerial &&
                                unresolved
                        ) {
                            val key = pending!!.getJSONObject("body").getString("requestKey")
                            try {
                                val raw = client.request("/v1/service/restart-requests/$key")
                                if (generation != epoch || request != receiptSerial)
                                    return@withTimeoutOrNull true
                                acceptCommand(raw)
                                if (command?.terminal == true) return@withTimeoutOrNull true
                            } catch (e: CancellationException) {
                                throw e
                            } catch (e: Exception) {
                                if (generation != epoch || request != receiptSerial)
                                    return@withTimeoutOrNull true
                                if (e is ApiFailure && e.fromFurby && e.status == 401) {
                                    denied("Pair this phone again to inspect its restart receipt.")
                                    return@withTimeoutOrNull true
                                }
                                if (
                                    e is ApiFailure &&
                                        e.fromFurby &&
                                        e.status == 404 &&
                                        e.code == "service_receipt_missing"
                                ) {
                                    retryAllowed = kind == "restart-create"
                                    notice =
                                        "The server has no acceptance for this request yet. An explicit retry uses the same request."
                                    return@withTimeoutOrNull true
                                }
                                if (
                                    e !is java.io.IOException || e is ApiFailure && e.status < 500
                                ) {
                                    failed(e)
                                    return@withTimeoutOrNull true
                                }
                                notice =
                                    "Waiting for the server. The exact restart request is kept; it will not be sent again automatically."
                            }
                            delay(1000)
                        }
                        true
                    }
                if (completed == null && generation == epoch && request == receiptSerial)
                    notice =
                        "Still waiting for a restart receipt. It is kept on this device; check again later."
            } finally {
                if (generation == epoch && request == receiptSerial) observing = false
            }
        }
    }

    fun openPending() {
        if (pending != null)
            view =
                if (kind == "review-ready") "review"
                else if (kind?.startsWith("restart") == true) "restart" else "detail"
    }

    fun updated(requestKey: String) {
        if (unresolved && pending?.optJSONObject("body")?.optString("requestKey") == requestKey)
            observe()
    }

    fun cancelReview() {
        if (kind?.startsWith("review") == true && !busy)
            try {
                persist(null)
                error = null
            } catch (e: Exception) {
                failed(e)
            }
    }

    fun done() {
        if (command?.terminal == true && !busy)
            try {
                persist(null)
                notice = null
            } catch (e: Exception) {
                failed(e)
            }
    }

    fun back(): Boolean {
        if (view == "review" && !busy) {
            cancelReview()
            return true
        }
        if (view == "restart") {
            view = "detail"
            return true
        }
        return false
    }

    private fun failed(e: Exception) {
        if (e is ApiFailure && e.fromFurby && e.status == 401)
            denied("Pair this phone again to manage the server.")
        else
            error =
                e.message ?: "Server operation could not be confirmed. Its saved request is kept."
    }
}
