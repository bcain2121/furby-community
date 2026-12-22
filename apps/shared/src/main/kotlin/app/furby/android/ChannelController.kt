package app.furby.android

import androidx.compose.runtime.*
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * Delivery approvals survive recreation. Entry and recovery perform GETs, never a silent retry
 * POST.
 */
class ChannelController(
    private val scope: CoroutineScope,
    private val read: (String) -> String?,
    private val write: (String, String?) -> Unit,
    private val denied: (String) -> Unit,
    private val now: () -> Instant = Instant::now,
) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var infoSeq = 0
    private var partsSeq = 0
    private var inputsSeq = 0
    private var receiptSeq = 0
    private var pending: JSONObject? = null
    var supported by mutableStateOf(false)
        private set

    var controlsSupported by mutableStateOf(false)
        private set

    var info by mutableStateOf<ChannelInfo?>(null)
        private set

    var parts by mutableStateOf<List<ChannelPart>>(emptyList())
        private set

    var inputs by mutableStateOf<List<ChannelInput>>(emptyList())
        private set

    var nextParts by mutableStateOf<Long?>(null)
        private set

    var nextInputs by mutableStateOf<Long?>(null)
        private set

    var selected by mutableStateOf<ChannelPart?>(null)
        private set

    var review by mutableStateOf<ChannelReview?>(null)
        private set

    var receipt by mutableStateOf<ChannelReceipt?>(null)
        private set

    var kind by mutableStateOf<String?>(null)
        private set

    var view by mutableStateOf("home")
        private set

    var section by mutableStateOf("deliveries")
        private set

    var busy by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    private var partsLoading by mutableStateOf(false)
    private var inputsLoading by mutableStateOf(false)
    val paging
        get() = partsLoading || inputsLoading

    var observing by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var retryAllowed by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    val unresolved
        get() = kind == "control-create" && receipt == null

    val canConfirm
        get() =
            controlsSupported &&
                kind == "review-ready" &&
                !busy &&
                !blocked &&
                review?.bindingId == info?.bindingId &&
                review?.expiresAt?.let { Instant.parse(it) > now() } == true &&
                (review?.action != "retry-part" || info?.canSend == true)

    private fun key() = "channel-control:" + requireNotNull(installation)

    fun bind(
        client: FurbyApi?,
        id: String?,
        available: Boolean = false,
        controls: Boolean = false,
    ) {
        if (
            api === client &&
                installation == id &&
                supported == available &&
                controlsSupported == controls
        )
            return
        epoch++
        infoSeq++
        partsSeq++
        inputsSeq++
        receiptSeq++
        api = client
        installation = id
        supported = available
        controlsSupported = controls
        info = null
        parts = emptyList()
        inputs = emptyList()
        nextParts = null
        nextInputs = null
        selected = null
        review = null
        receipt = null
        pending = null
        kind = null
        view = "home"
        busy = false
        loading = false
        partsLoading = false
        inputsLoading = false
        observing = false
        blocked = false
        retryAllowed = false
        error = null
        if (client != null && id != null)
            try {
                read(key())?.let { adopt(JSONObject(it), true) }
            } catch (_: Exception) {
                blocked = true
                error =
                    "Saved delivery recovery is unreadable. No new delivery control will be sent. Inspect its server receipt before changing local recovery."
            }
    }

    private fun adopt(value: JSONObject?, open: Boolean = false) {
        if (value == null) {
            pending = null
            kind = null
            review = null
            receipt = null
            view = if (selected == null) "home" else "part"
            retryAllowed = false
            return
        }
        val k = value.getString("kind")
        require(k in listOf("review-create", "review-ready", "control-create", "control-saved"))
        val body = value.getJSONObject("body")
        serviceId(body.getString("requestKey"))
        val r = value.optJSONObject("review")?.let(ChannelReview::from)
        val c = value.optJSONObject("receipt")?.let(ChannelReceipt::from)
        if (k.startsWith("review")) {
            serviceId(body.getString("deliveryId"))
            require(
                body.getString("action") in
                    listOf("retry-part", "confirm-received", "dismiss-response")
            )
            require(c == null)
            if (r != null)
                require(
                    r.requestKey == body.getString("requestKey") &&
                        r.deliveryId == body.getString("deliveryId") &&
                        r.action == body.getString("action")
                )
        } else {
            require(r != null && r.id == serviceId(body.getString("reviewId")))
            body.getBoolean("duplicateRiskAccepted")
            if (c != null)
                require(
                    c.requestKey == body.getString("requestKey") &&
                        c.reviewId == r.id &&
                        c.deliveryId == r.deliveryId &&
                        c.bindingId == r.bindingId &&
                        c.action == r.action
                )
        }
        require(r == null || r.installationId == installation)
        require(c == null || c.installationId == installation)
        require(k != "review-ready" || r != null)
        require(k != "control-saved" || c != null)
        pending = JSONObject(value.toString())
        kind = k
        review = r
        receipt = c
        if (open)
            view =
                if (k == "review-ready") "review"
                else if (k.startsWith("control")) "receipt" else "home"
    }

    private fun persist(value: JSONObject?, open: Boolean = false) {
        write(key(), value?.toString())
        adopt(value, open)
    }

    fun enter() {
        refresh()
        if (supported) refreshParts()
        if (unresolved) observe()
    }

    fun refresh() {
        val client = api ?: return
        if (!supported) return
        val e = epoch
        val s = ++infoSeq
        loading = true
        scope.launch {
            try {
                val value = ChannelInfo.from(client.request("/v1/channels/telegram"))
                require(value.installationId == installation)
                if (e == epoch && s == infoSeq) {
                    info = value
                    if (!blocked) error = null
                }
            } catch (x: Exception) {
                if (e == epoch && s == infoSeq) fail(x)
            } finally {
                if (e == epoch && s == infoSeq) loading = false
            }
        }
    }

    fun showSection(value: String) {
        require(value in listOf("deliveries", "inputs"))
        section = value
        if (value == "inputs") refreshInputs() else refreshParts()
    }

    fun refreshParts(more: Boolean = false) {
        val client = api ?: return
        if (!supported || partsLoading) return
        val before = if (more) nextParts ?: return else null
        val path =
            "/v1/channels/telegram/deliveries" +
                (if (controlsSupported) "?controlVersion=1" else "") +
                (before?.let { (if (controlsSupported) "&" else "?") + "before=$it" } ?: "")
        val e = epoch
        val s = ++partsSeq
        partsLoading = true
        scope.launch {
            try {
                val raw = client.request(path)
                require(raw.getString("installationId") == installation)
                val rows = raw.getJSONArray("items").items(ChannelPart::from)
                val next = raw.optionalText("nextBefore")?.toLong()
                require(
                    rows.size <= 50 &&
                        (next == null || next > 0 && (before == null || next < before))
                )
                if (e == epoch && s == partsSeq) {
                    parts = rows
                    nextParts = next
                    selected?.let { old -> parts.find { it.id == old.id }?.let { selected = it } }
                }
            } catch (x: Exception) {
                if (e == epoch && s == partsSeq) fail(x)
            } finally {
                if (e == epoch && s == partsSeq) partsLoading = false
            }
        }
    }

    fun refreshInputs(more: Boolean = false) {
        val client = api ?: return
        if (!supported || inputsLoading) return
        val before = if (more) nextInputs ?: return else null
        val e = epoch
        val s = ++inputsSeq
        inputsLoading = true
        scope.launch {
            try {
                val raw =
                    client.request(
                        "/v1/channels/telegram/inputs" + (before?.let { "?before=$it" } ?: "")
                    )
                require(raw.getString("installationId") == installation)
                val rows = raw.getJSONArray("items").items(ChannelInput::from)
                val next = raw.optionalText("nextBefore")?.toLong()
                require(
                    rows.size <= 50 &&
                        (next == null || next > 0 && (before == null || next < before))
                )
                if (e == epoch && s == inputsSeq) {
                    inputs = rows
                    nextInputs = next
                }
            } catch (x: Exception) {
                if (e == epoch && s == inputsSeq) fail(x)
            } finally {
                if (e == epoch && s == inputsSeq) inputsLoading = false
            }
        }
    }

    fun select(part: ChannelPart) {
        selected = part
        view = "part"
    }

    fun prepare(action: String) {
        val part = selected ?: return
        if (!controlsSupported || busy || blocked || pending != null || !part.needsReview) return
        require(action in listOf("retry-part", "confirm-received", "dismiss-response"))
        val body =
            JSONObject()
                .put("requestKey", UUID.randomUUID().toString())
                .put("deliveryId", part.id)
                .put("action", action)
        try {
            persist(JSONObject().put("kind", "review-create").put("body", body))
            transmitReview()
        } catch (x: Exception) {
            fail(x)
        }
    }

    fun recoverReview() {
        if (kind == "review-create" && !busy && !blocked && controlsSupported) transmitReview()
    }

    private fun transmitReview() {
        val client = api ?: return
        val saved = JSONObject(pending!!.toString())
        val e = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val raw =
                    client.request(
                        "/v1/channels/telegram/delivery-reviews",
                        "POST",
                        saved.getJSONObject("body"),
                    )
                val r = ChannelReview.from(raw)
                val body = saved.getJSONObject("body")
                require(
                    r.installationId == installation &&
                        r.deliveryId == body.getString("deliveryId") &&
                        r.action == body.getString("action") &&
                        r.requestKey == body.getString("requestKey")
                )
                if (e == epoch) persist(saved.put("kind", "review-ready").put("review", raw), true)
            } catch (x: Exception) {
                if (e == epoch) fail(x)
            } finally {
                if (e == epoch) busy = false
            }
        }
    }

    fun confirm(duplicateRiskAccepted: Boolean) {
        if (!canConfirm || review!!.duplicateRisk && !duplicateRiskAccepted) return
        val body =
            JSONObject()
                .put("requestKey", UUID.randomUUID().toString())
                .put("reviewId", review!!.id)
                .put("duplicateRiskAccepted", duplicateRiskAccepted)
        try {
            persist(
                JSONObject()
                    .put("kind", "control-create")
                    .put("body", body)
                    .put("review", pending!!.getJSONObject("review")),
                true,
            )
            transmitControl()
        } catch (x: Exception) {
            fail(x)
        }
    }

    fun retryExact() {
        if (unresolved && retryAllowed && !busy && !blocked && controlsSupported) transmitControl()
    }

    private fun transmitControl() {
        val client = api ?: return
        val saved = JSONObject(pending!!.toString())
        val e = epoch
        busy = true
        retryAllowed = false
        error = null
        scope.launch {
            try {
                val raw =
                    client.request(
                        "/v1/channels/telegram/delivery-controls",
                        "POST",
                        saved.getJSONObject("body"),
                    )
                raw.getBoolean("created")
                if (e == epoch) accept(raw.getJSONObject("receipt"))
            } catch (x: Exception) {
                if (e == epoch && receipt == null) {
                    if (
                        x is ApiFailure &&
                            x.fromFurby &&
                            (x.status == 409 &&
                                x.code in
                                    listOf(
                                        "telegram_review_expired",
                                        "telegram_delivery_changed",
                                        "telegram_delivery_busy",
                                    ) || x.status == 422 && x.code == "telegram_retry_unavailable")
                    ) {
                        try {
                            persist(null)
                            refreshParts()
                        } catch (storage: Exception) {
                            fail(storage)
                        }
                    }
                    fail(x)
                }
            } finally {
                if (e == epoch) {
                    busy = false
                    if (unresolved) observe()
                }
            }
        }
    }

    private fun accept(raw: JSONObject) {
        val saved = JSONObject(pending?.toString() ?: return)
        val r = ChannelReceipt.from(raw)
        val expected = ChannelReview.from(saved.getJSONObject("review"))
        require(
            r.installationId == installation &&
                r.requestKey == saved.getJSONObject("body").getString("requestKey") &&
                r.reviewId == expected.id &&
                r.deliveryId == expected.deliveryId &&
                r.bindingId == expected.bindingId &&
                r.action == expected.action
        ) {
            "Delivery receipt does not match the exact reviewed control"
        }
        receipt?.let {
            require(it == r)
            return
        }
        persist(saved.put("kind", "control-saved").put("receipt", raw), true)
        error = null
        retryAllowed = false
        refreshParts()
        refresh()
    }

    fun observe() {
        val client = api ?: return
        if (!unresolved || blocked || observing) return
        val e = epoch
        val s = ++receiptSeq
        observing = true
        retryAllowed = false
        scope.launch {
            try {
                val raw =
                    client.request(
                        "/v1/channels/telegram/control-requests/" +
                            pending!!.getJSONObject("body").getString("requestKey")
                    )
                if (e == epoch && s == receiptSeq) accept(raw)
            } catch (x: Exception) {
                if (e == epoch && s == receiptSeq) {
                    if (
                        x is ApiFailure &&
                            x.fromFurby &&
                            x.status == 404 &&
                            x.code == "telegram_control_missing"
                    ) {
                        retryAllowed = true
                        error =
                            "No acceptance was found at this check. An explicit retry uses the same request."
                    } else fail(x)
                }
            } finally {
                if (e == epoch && s == receiptSeq) observing = false
            }
        }
    }

    fun openPending() {
        if (pending != null)
            view =
                if (kind == "review-ready") "review"
                else if (kind?.startsWith("control") == true) "receipt" else "home"
    }

    fun cancelReview() {
        if (kind?.startsWith("review") == true && !busy)
            try {
                persist(null)
            } catch (x: Exception) {
                fail(x)
            }
    }

    fun done() {
        if (receipt != null && !busy)
            try {
                persist(null)
            } catch (x: Exception) {
                fail(x)
            }
    }

    fun back(): Boolean {
        if (view == "review" && !busy) {
            cancelReview()
            return true
        }
        if (view != "home") {
            view = "home"
            return true
        }
        return false
    }

    fun updated(requestKey: String) {
        if (unresolved && pending?.getJSONObject("body")?.getString("requestKey") == requestKey)
            observe()
        refreshParts()
        refresh()
    }

    private fun fail(x: Exception) {
        if (x is CancellationException) return
        if (x is ApiFailure && x.fromFurby && x.status == 401)
            denied("Pair this phone again to inspect channels")
        else
            error =
                x.message ?: "Channel request could not be confirmed. Its saved request is kept."
    }
}
