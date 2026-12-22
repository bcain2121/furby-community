package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

data class GmailCatalog(
    val configured: Boolean,
    val installed: Boolean,
    val version: String?,
    val problem: String?,
    val accounts: List<String>,
    val suggestions: List<String>,
) {
    companion object {
        fun from(j: JSONObject) =
            GmailCatalog(
                j.getBoolean("clientConfigured"),
                j.getBoolean("installed"),
                j.optionalText("version"),
                j.optionalText("problem"),
                j.getJSONArray("accounts").items { it.getString("email") },
                j.getJSONArray("suggestedAccounts").let { a ->
                    (0 until a.length()).map { a.getString(it) }
                },
            )
    }
}

data class GmailAuthorization(
    val id: String,
    val account: String,
    val status: String,
    val reason: String?,
    val expiresAt: Long,
    val promptId: String?,
    val url: String?,
) {
    val active
        get() = status in listOf("running", "waiting")

    companion object {
        fun from(j: JSONObject) =
            GmailAuthorization(
                j.getString("id"),
                j.getString("account"),
                j.getString("status"),
                j.optionalText("reason"),
                j.getLong("expiresAt"),
                j.optJSONObject("prompt")?.getString("id"),
                j.optJSONObject("link")?.getString("url"),
            )
    }
}

/**
 * Only account, keyed admission and receipt ID survive recreation. Never persist auth
 * URLs/callbacks.
 */
class GmailController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("gmail-setup-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var poll: Job? = null
    private var attemptId: String? = null
    var catalog by mutableStateOf<GmailCatalog?>(null)
        private set

    var account by mutableStateOf("")
        private set

    var review by mutableStateOf<JSONObject?>(null)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var setup by mutableStateOf<GmailAuthorization?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var inputSending by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun key(name: String, id: String = installation ?: "") = "$name:$id"

    private fun validate(body: JSONObject): JSONObject {
        require(body.length() == 2)
        require(
            UUID.fromString(body.getString("requestKey")).toString() == body.getString("requestKey")
        )
        val address = body.getString("account")
        require(
            address.length <= 254 &&
                address.matches(Regex("[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+")) &&
                !protectedAuthInput(body.toString())
        )
        return body
    }

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        val old = installation
        val oldApi = api
        val active = setup?.takeIf { it.active }?.id
        epoch++
        serial++
        poll?.cancel()
        api = client
        installation = id
        busy = false
        inputSending = false
        loading = false
        review = null
        catalog = null
        setup = null
        error = null
        notice = null
        blocked = false
        if (client == null && old != null) {
            storage
                .edit()
                .remove(key("pending", old))
                .remove(key("attempt", old))
                .remove(key("account", old))
                .commit()
            if (oldApi != null && active != null)
                scope.launch {
                    try {
                        oldApi.request("/v1/gmail/authorizations/$active/cancel", "POST")
                    } catch (_: Exception) {}
                }
        }
        account = id?.let { storage.getString(key("account"), "") }.orEmpty()
        pending = null
        attemptId = null
        try {
            pending =
                id?.let { storage.getString(key("pending"), null) }
                    ?.let { validate(JSONObject(it)) }
            attemptId =
                id?.let { storage.getString(key("attempt"), null) }
                    ?.also { require(UUID.fromString(it).toString() == it) }
        } catch (_: Exception) {
            blocked = true
            error =
                "Google sign-in recovery cannot be read. New sign-in is locked until its receipt is reviewed."
        }
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied("This phone no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "Google setup could not be checked."
    }

    fun enter() {
        refresh()
        if (attemptId != null && !blocked) observe()
    }

    fun refresh() {
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        if (!blocked) error = null
        scope.launch {
            try {
                val next = GmailCatalog.from(client.request("/v1/gmail"))
                if (generation == epoch && request == serial) catalog = next
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun account(value: String) {
        if (busy || inputSending || review != null || pending != null || setup != null || blocked)
            return
        account = value.take(254)
        storage.edit().putString(key("account"), account).apply()
    }

    fun prepare() {
        if (busy || inputSending || pending != null || setup != null || blocked) return
        try {
            val body =
                validate(
                    JSONObject()
                        .put("account", account.trim().lowercase())
                        .put("requestKey", UUID.randomUUID().toString())
                )
            check(
                catalog?.configured == true &&
                    catalog?.installed == true &&
                    catalog?.problem == null
            ) {
                "Configure the existing Gmail CLI client on this server first."
            }
            review = body
            error = null
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun confirm() {
        if (busy || blocked || pending != null) return
        val body = review ?: return
        try {
            check(storage.edit().putString(key("pending"), body.toString()).commit()) {
                "Could not retain this sign-in for receipt recovery"
            }
            pending = body
            review = null
            start(body)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun retry() {
        if (!busy && !blocked) pending?.let(::start)
    }

    private fun start(body: JSONObject) {
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val next =
                    GmailAuthorization.from(
                        client.request("/v1/gmail/authorizations", "POST", body)
                    )
                if (generation != epoch) return@launch
                require(next.account == body.getString("account")) {
                    "Google sign-in account changed"
                }
                require(UUID.fromString(next.id).toString() == next.id)
                check(
                    storage
                        .edit()
                        .putString(key("attempt"), next.id)
                        .remove(key("pending"))
                        .commit()
                ) {
                    "Sign-in started, but its receipt needs recovery. Recover this same reviewed request."
                }
                pending = null
                attemptId = next.id
                setup = next
                observe()
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.status in listOf(400, 403, 404, 422, 429) &&
                            storage.edit().remove(key("pending")).commit()
                    )
                        pending = null
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun observe() {
        val client = api ?: return
        val id = attemptId ?: return
        if (blocked) return
        val generation = epoch
        poll?.cancel()
        poll = scope.launch {
            try {
                do {
                    val next =
                        GmailAuthorization.from(client.request("/v1/gmail/authorizations/$id"))
                    if (generation != epoch || attemptId != id) return@launch
                    require(next.id == id) { "Google sign-in receipt changed" }
                    setup = next
                    if (!next.active) {
                        refresh()
                        return@launch
                    }
                    delay(1000)
                } while (isActive)
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun input(value: String) {
        val client = api ?: return
        val current = setup ?: return
        val prompt = current.promptId ?: return
        if (inputSending || busy || !current.active) return
        val generation = epoch
        inputSending = true
        error = null
        poll?.cancel()
        scope.launch {
            try {
                client.request(
                    "/v1/gmail/authorizations/${current.id}/input",
                    "POST",
                    JSONObject().put("promptId", prompt).put("value", value),
                )
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) {
                    inputSending = false
                    notice =
                        "The callback was cleared. Check this step before entering another value."
                    observe()
                }
            }
        }
    }

    fun cancel() {
        val client = api ?: return
        val id = attemptId ?: return
        if (busy || inputSending) return
        val generation = epoch
        busy = true
        error = null
        poll?.cancel()
        scope.launch {
            try {
                val next =
                    GmailAuthorization.from(
                        client.request("/v1/gmail/authorizations/$id/cancel", "POST")
                    )
                if (generation == epoch) setup = next
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) {
                    busy = false
                    observe()
                }
            }
        }
    }

    fun dismiss() {
        if (busy || inputSending || setup?.active == true) return
        attemptId = null
        setup = null
        notice = null
        storage.edit().remove(key("attempt")).commit()
    }

    fun browserUnavailable() {
        error =
            "No browser could open Google sign-in. Use a supported browser or cancel this setup."
    }

    fun back(): Boolean {
        if (busy || inputSending) return true
        if (review != null) {
            review = null
            return true
        }
        return false
    }
}
