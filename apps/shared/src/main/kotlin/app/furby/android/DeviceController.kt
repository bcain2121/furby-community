package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONObject

/** Owner installation access only. A request targets an immutable credential, never an agent. */
class DeviceController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    val enrollment =
        EnrollmentController(context, scope, denied) {
            refresh()
            selected?.let { inspect(it.id) }
        }
    private val storage =
        context.getSharedPreferences("device-access-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var detailSerial = 0
    var devices by mutableStateOf<List<DeviceAccess>>(emptyList())
        private set

    var current by mutableStateOf<DeviceAccess?>(null)
        private set

    var selected by mutableStateOf<DeviceAccess?>(null)
        private set

    var currentDeviceId by mutableStateOf<String?>(null)
        private set

    var nextBefore by mutableStateOf<String?>(null)
        private set

    var observedAt by mutableStateOf<String?>(null)
        private set

    var review by mutableStateOf(false)
        private set

    var pending by mutableStateOf<DeviceRevocation?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    var inspecting by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun key(id: String) = "pending:$id"

    fun bind(client: FurbyApi?, id: String?, enrollmentSupported: Boolean = false) {
        enrollment.bind(client, id, enrollmentSupported)
        if (api === client && installation == id) return
        val old = installation
        epoch++
        serial++
        detailSerial++
        api = client
        installation = id
        loading = false
        inspecting = false
        busy = false
        review = false
        if (old != id || client == null) {
            devices = emptyList()
            current = null
            selected = null
            currentDeviceId = null
            nextBefore = null
            observedAt = null
            notice = null
            error = null
        }
        if (client == null && old != null) storage.edit().remove(key(old)).commit()
        blocked = false
        pending =
            id?.let { storage.getString(key(it), null) }
                ?.let {
                    try {
                        DeviceRevocation.from(it)
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "The saved revocation cannot be read. Further revocations are locked until local recovery data is reviewed."
                        null
                    }
                }
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied(
                "This phone no longer has access. Pair again to reconnect; server history is retained."
            )
            return
        }
        error = e.message ?: "Device access could not be checked."
    }

    private fun checkScope(j: JSONObject) {
        check(j.getString("installationId") == installation) {
            "Installation changed. Reconnect before reviewing access."
        }
        val deviceId = j.getString("currentDeviceId")
        check(currentDeviceId == null || currentDeviceId == deviceId) {
            "Device credential changed. Reconnect before reviewing access."
        }
    }

    fun enter() {
        refresh()
        enrollment.refresh()
    }

    fun refresh(older: Boolean = false) {
        if (busy || older && loading) return
        val client = api ?: return
        val before = if (older) nextBefore ?: return else null
        val generation = epoch
        val request = ++serial
        loading = true
        if (!blocked) error = null
        scope.launch {
            try {
                val page = client.request("/v1/devices" + (before?.let { "?before=$it" } ?: ""))
                if (generation != epoch || request != serial) return@launch
                checkScope(page)
                val rows = page.getJSONArray("devices").items(DeviceAccess::from)
                val self =
                    rows.find { it.id == page.getString("currentDeviceId") }
                        ?: DeviceAccess.from(
                            client
                                .request("/v1/devices/" + page.getString("currentDeviceId"))
                                .also { checkScope(it) }
                                .getJSONObject("device")
                        )
                if (generation != epoch || request != serial) return@launch
                currentDeviceId = page.getString("currentDeviceId")
                current = self
                observedAt = page.getString("serverTime")
                nextBefore = page.optionalText("nextBefore")
                devices = if (older) (devices + rows).distinctBy { it.id } else rows
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun inspect(id: String, forReview: Boolean = false) {
        if (busy || forReview && (pending != null || blocked)) return
        val client = api ?: return
        val generation = epoch
        val request = ++detailSerial
        inspecting = true
        review = false
        if (!forReview) selected = null
        if (!blocked) error = null
        notice = null
        scope.launch {
            try {
                val result = client.request("/v1/devices/$id")
                if (generation != epoch || request != detailSerial) return@launch
                checkScope(result)
                val value = DeviceAccess.from(result.getJSONObject("device"))
                check(value.id == id) { "Device access target changed. Refresh the list." }
                currentDeviceId = result.getString("currentDeviceId")
                selected = value
                observedAt = result.getString("serverTime")
                review = forReview && value.canRevoke
                if (forReview && !value.canRevoke) notice = "This credential is already revoked."
            } catch (e: Exception) {
                if (generation == epoch && request == detailSerial) fail(e)
            } finally {
                if (generation == epoch && request == detailSerial) inspecting = false
            }
        }
    }

    fun prepare() {
        selected?.let { inspect(it.id, true) }
    }

    fun confirm() {
        if (!review || busy || inspecting || pending != null || blocked) return
        val target = selected ?: return
        val id = installation ?: return
        try {
            val value = DeviceRevocation(target.id, target.name, target.id == currentDeviceId)
            check(storage.edit().putString(key(id), value.json()).commit()) {
                "Could not keep this revocation for a safe retry"
            }
            pending = value
            review = false
            submit(value)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun retry() {
        if (!busy && !blocked) pending?.let(::submit)
    }

    private fun submit(value: DeviceRevocation) {
        val client = api ?: return
        val id = installation ?: return
        val generation = epoch
        busy = true
        serial++
        detailSerial++
        loading = false
        inspecting = false
        error = null
        notice = null
        scope.launch {
            try {
                val read = client.request("/v1/devices/" + value.id)
                if (generation != epoch) return@launch
                checkScope(read)
                val before = DeviceAccess.from(read.getJSONObject("device"))
                check(before.id == value.id) { "Device credential changed" }
                if (before.canRevoke) {
                    val result = client.request("/v1/devices/" + value.id, "DELETE")
                    check(result.getBoolean("revoked")) { "Revocation was not acknowledged" }
                }
                if (generation != epoch) return@launch
                if (value.id == currentDeviceId) {
                    check(storage.edit().remove(key(id)).commit()) {
                        "Access was revoked, but the local receipt needs recovery."
                    }
                    pending = null
                    denied(
                        "You revoked this phone. Pair again to reconnect; your Companion, Minions and history remain on the server."
                    )
                    return@launch
                }
                // Resolve the exact credential after a lost acknowledgement before offering other
                // mutations.
                val result = client.request("/v1/devices/" + value.id)
                if (generation != epoch) return@launch
                checkScope(result)
                val target = DeviceAccess.from(result.getJSONObject("device"))
                check(target.id == value.id && target.status == "revoked") {
                    "Refresh to check device status"
                }
                check(storage.edit().remove(key(id)).commit()) {
                    "Access was revoked, but the local receipt needs recovery. Retry checks the same credential."
                }
                pending = null
                devices = devices.map { if (it.id == value.id) target else it }
                if (selected?.id == value.id) selected = target
                notice = "Access revoked for ${value.name}. History and running work are retained."
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun updated(id: String) {
        if (busy) return
        refresh()
        if (selected?.id == id && !review) inspect(id)
    }

    fun back(): Boolean {
        if (busy) return true
        if (review) {
            review = false
            return true
        }
        if (inspecting || selected != null) {
            detailSerial++
            inspecting = false
            selected = null
            review = false
            notice = null
            return true
        }
        return false
    }
}
