package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

data class PairingWindow(
    val open: Boolean,
    val id: String?,
    val expiresAt: Long?,
    val serverTime: Long,
) {
    companion object {
        fun from(j: JSONObject) =
            PairingWindow(
                j.getBoolean("open"),
                j.optionalText("windowId"),
                if (j.isNull("expiresAt")) null else j.getLong("expiresAt"),
                j.getLong("serverTime"),
            )
    }
}

/** Immutable retry target. Never stores an owner bearer or follows a server-supplied route. */
data class EnrollmentAction(
    val kind: String,
    val id: String,
    val code: String? = null,
    val expiresAt: Long? = null,
) {
    init {
        require(kind in listOf("open", "close", "approve"))
        require(UUID.fromString(id).toString() == id)
        require(
            if (kind == "approve")
                code?.matches(Regex("[A-F0-9]{10}")) == true && expiresAt != null && expiresAt >= 0
            else code == null && expiresAt == null
        )
    }

    val path
        get() = if (kind == "approve") "/v1/devices/$id/approve" else "/v1/pairing-window"

    val method
        get() = if (kind == "close") "DELETE" else "POST"

    fun body() =
        when (kind) {
            "approve" -> JSONObject().put("code", code).put("expiresAt", expiresAt)
            "open" -> JSONObject().put("requestKey", id)
            else -> JSONObject().put("windowId", id)
        }

    fun json() =
        JSONObject()
            .put("kind", kind)
            .put("id", id)
            .put("code", code ?: JSONObject.NULL)
            .put("expiresAt", expiresAt ?: JSONObject.NULL)
            .toString()

    companion object {
        fun from(raw: String): EnrollmentAction {
            val j = JSONObject(raw)
            require(j.length() == 4)
            return EnrollmentAction(
                j.getString("kind"),
                j.getString("id"),
                j.optionalText("code"),
                if (j.isNull("expiresAt")) null else j.getLong("expiresAt"),
            )
        }
    }
}

class EnrollmentController(
    private val scope: CoroutineScope,
    private val read: (String) -> String?,
    private val write: (String, String?) -> Boolean,
    private val denied: (String) -> Unit,
    private val changed: () -> Unit,
) {
    constructor(
        context: PlatformContext,
        scope: CoroutineScope,
        denied: (String) -> Unit,
        changed: () -> Unit,
    ) : this(
        scope,
        {
            context
                .getSharedPreferences("device-enrollment-recovery", PlatformContext.MODE_PRIVATE)
                .getString(it, null)
        },
        { key, value ->
            context
                .getSharedPreferences("device-enrollment-recovery", PlatformContext.MODE_PRIVATE)
                .edit()
                .let { if (value == null) it.remove(key) else it.putString(key, value) }
                .commit()
        },
        denied,
        changed,
    )

    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    var enabled by mutableStateOf(false)
        private set

    var window by mutableStateOf<PairingWindow?>(null)
        private set

    var pending by mutableStateOf<EnrollmentAction?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    var blocked by mutableStateOf(false)
        private set

    fun bind(client: FurbyApi?, id: String?, supported: Boolean) {
        if (api === client && installation == id && enabled == supported) return
        epoch++
        serial++
        api = client
        installation = id
        enabled = supported
        window = null
        busy = false
        loading = false
        error = null
        notice = null
        blocked = false
        pending =
            id?.let { read(it) }
                ?.let {
                    try {
                        EnrollmentAction.from(it)
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "The saved enrollment action cannot be read. Review local recovery before making another decision."
                        null
                    }
                }
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401)
            denied("This device no longer has access. Pair again to reconnect.")
        else error = e.message ?: "Device enrollment could not be checked."
    }

    fun refresh() {
        if (!enabled || busy) return
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        scope.launch {
            try {
                val result = client.request("/v1/pairing-window")
                if (generation == epoch && request == serial) window = PairingWindow.from(result)
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun open() = prepare(EnrollmentAction("open", UUID.randomUUID().toString()))

    fun close() {
        window?.id?.let { prepare(EnrollmentAction("close", it)) }
    }

    fun approve(device: DeviceAccess) {
        val code = device.pairingChallenge ?: return
        if (device.status == "pending")
            prepare(EnrollmentAction("approve", device.id, code, device.expiresAt))
    }

    private fun prepare(action: EnrollmentAction) {
        if (!enabled || busy || pending != null || blocked) return
        val id = installation ?: return
        try {
            check(write(id, action.json())) {
                "Could not save the exact enrollment action for retry."
            }
            pending = action
            submit(action)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun retry() {
        if (!busy && !blocked) pending?.let(::submit)
    }

    private fun submit(action: EnrollmentAction) {
        val client = api ?: return
        val id = installation ?: return
        val generation = epoch
        busy = true
        loading = false
        serial++
        error = null
        notice = null
        scope.launch {
            try {
                val result = client.request(action.path, action.method, action.body())
                if (generation != epoch) return@launch
                if (action.kind == "approve") {
                    check(result.getString("installationId") == id) {
                        "Installation changed. Reconnect before reviewing access."
                    }
                    val device = DeviceAccess.from(result.getJSONObject("device"))
                    check(device.id == action.id && device.status == "active") {
                        "The approval receipt did not match this request."
                    }
                    notice = "Device approved. It can now open this Furby installation."
                } else {
                    val receipt = PairingWindow.from(result)
                    check(receipt.id == action.id) {
                        "The window receipt did not match this action."
                    }
                    window = receipt
                    notice =
                        if (window?.open == true)
                            "Pairing is open for five minutes. Match the requesting device’s code before approving it."
                        else "Pairing is closed. Existing approved devices retain access."
                }
                check(write(id, null)) {
                    "The action completed, but its local receipt needs recovery. Retry checks the same action."
                }
                pending = null
            } catch (e: Exception) {
                if (generation == epoch) {
                    // An explicit protocol rejection is definitive; transport failures keep the
                    // same action.
                    if (
                        e is ApiFailure &&
                            e.status in listOf(400, 403, 404, 409, 410) &&
                            write(id, null)
                    )
                        pending = null
                    fail(e)
                }
            } finally {
                if (generation == epoch) {
                    busy = false
                    changed()
                    refresh()
                }
            }
        }
    }
}
