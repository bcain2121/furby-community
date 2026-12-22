package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONObject

class NotificationController(
    private val context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    var route by mutableStateOf<JSONObject?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    val independentDevices
        get() = route?.optString("deliveryMode") == "per-device"

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && id == installation) return
        epoch++
        api = client
        installation = id
        route = null
        busy = false
        error = null
    }

    fun enter() {
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val value = client.request("/v1/notification-route")
                if (generation == epoch) route = value
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun enable() {
        val client = api ?: return
        val id = installation ?: return
        val prior = route ?: return
        if (busy) return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val next =
                    client.request(
                        "/v1/notification-route",
                        "PUT",
                        JSONObject().put("revision", prior.getInt("revision")).put("enabled", true),
                    )
                if (generation != epoch) return@launch
                require(
                    next.getBoolean("enabled") &&
                        next.getString("deviceId") == next.getString("currentDeviceId")
                ) {
                    "Notification destination changed"
                }
                route = next
                BackgroundConnectionService.start(context, id)
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun stop() {
        BackgroundConnectionService.stop(context)
        val client = api ?: return
        val prior = route ?: return
        if (busy || prior.optionalText("deviceId") != prior.optionalText("currentDeviceId")) return
        val generation = epoch
        busy = true
        scope.launch {
            try {
                val next =
                    client.request(
                        "/v1/notification-route",
                        "PUT",
                        JSONObject()
                            .put("revision", prior.getInt("revision"))
                            .put("enabled", false),
                    )
                if (generation == epoch) route = next
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401)
            denied("This phone needs pairing before it can receive alerts")
        else error = "The connection could not be changed. Refresh and try again."
    }
}
