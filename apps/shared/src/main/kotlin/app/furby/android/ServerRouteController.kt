package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONObject

/** Routes come from the authenticated installation or this device's previous verified route. */
class ServerRouteController(
    private val scope: CoroutineScope,
    private val apply: (JSONObject) -> Unit,
    private val probe: suspend (String, String) -> JSONObject = { origin, token ->
        FurbyApi(origin, token).request("/v1/capabilities")
    },
) {
    private var session: JSONObject? = null
    private var epoch = 0
    var publicOrigin by mutableStateOf<String?>(null)
        private set

    var previousOrigin by mutableStateOf<String?>(null)
        private set

    var currentOrigin by mutableStateOf<String?>(null)
        private set

    var review by mutableStateOf<String?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    val bound
        get() = session != null

    private fun https(value: String) =
        FurbyApi.normalizeAddress(value).also {
            require(it.startsWith("https://")) { "The advertised address must use HTTPS." }
        }

    fun bind(value: JSONObject?, advertised: String?) {
        val changed =
            session?.optionalText("installationId") != value?.optionalText("installationId") ||
                session?.optionalText("token") != value?.optionalText("token") ||
                currentOrigin != value?.optionalText("server")
        if (changed) {
            epoch++
            review = null
            busy = false
            error = null
            notice = null
        }
        session = value?.let { JSONObject(it.toString()) }
        currentOrigin = value?.optionalText("server")
        previousOrigin = null
        try {
            val next = advertised?.let(::https)
            if (next != publicOrigin) {
                epoch++
                review = null
                busy = false
            }
            publicOrigin = next
            previousOrigin =
                value?.optionalText("previousServer")?.let(FurbyApi::normalizeAddress)?.takeUnless {
                    it == currentOrigin
                }
        } catch (_: Exception) {
            epoch++
            review = null
            busy = false
            publicOrigin = null
            error = "The saved server route is invalid. Your current pairing is kept."
        }
    }

    fun ask(origin: String) {
        if (busy || session == null) return
        require(origin == publicOrigin || origin == previousOrigin) {
            "Choose a route supplied by this installation"
        }
        if (origin == currentOrigin) return
        review = origin
        error = null
        notice = null
    }

    fun dismiss() {
        if (!busy) review = null
    }

    fun confirm() {
        if (busy) return
        val target = review ?: return
        val original = session?.let { JSONObject(it.toString()) } ?: return
        require(target == publicOrigin || target == previousOrigin)
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val caps = probe(target, original.getString("token"))
                if (generation != epoch) return@launch
                require(
                    caps.getInt("protocol") == 1 &&
                        caps.getString("installationId") == original.getString("installationId")
                ) {
                    "This address is a different Furby installation. Your current pairing is kept."
                }
                val next =
                    JSONObject(original.toString())
                        .put("server", target)
                        .put("previousServer", original.getString("server"))
                apply(next)
                if (generation == epoch) {
                    review = null
                    notice = "Server address updated. Pairing, history and local drafts are kept."
                }
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException)
                    error =
                        if (e is ApiFailure && e.status == 401)
                            "This address did not accept this device's access. Your current pairing is kept."
                        else
                            e.message
                                ?: "The selected server could not be reached. Your current address is kept."
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }
}
