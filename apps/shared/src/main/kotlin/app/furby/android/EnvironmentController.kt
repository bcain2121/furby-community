package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

data class ServiceKey(
    val id: String,
    val ownerId: String,
    val name: String,
    val label: String,
    val revision: Int,
    val sharedWith: List<String>,
) {
    companion object {
        fun from(j: JSONObject) =
            ServiceKey(
                j.getString("id"),
                j.getString("agentId"),
                j.getString("name"),
                j.getString("label"),
                j.getInt("revision"),
                j.getJSONArray("sharedWith").let { a ->
                    (0 until a.length()).map { a.getString(it) }
                },
            )
    }
}

data class KeySetup(
    val id: String,
    val agentId: String,
    val threadId: String,
    val name: String,
    val label: String,
    val purpose: String,
    val status: String = "pending",
    val requestedBy: String = agentId,
    val entryId: String? = null,
) {
    companion object {
        fun from(j: JSONObject) =
            KeySetup(
                j.getString("id"),
                j.getString("agentId"),
                j.getString("threadId"),
                j.getString("name"),
                j.getString("label"),
                j.getString("purpose"),
                j.optString("status", "pending"),
                j.optString("requestedBy", j.getString("agentId")),
                j.optionalText("entryId"),
            )
    }
}

/**
 * This draft contains metadata only. Secret input stays solely in the protected composable and
 * in-flight request.
 */
data class KeyForm(
    val agentId: String,
    val id: String = UUID.randomUUID().toString(),
    val revision: Int = 0,
    val name: String = "",
    val label: String = "",
    val setupId: String? = null,
)

data class KeyChange(
    val agentId: String,
    val entryId: String,
    val action: String,
    val body: JSONObject,
) {
    fun path() =
        "/v1/agents/$agentId/environment/$entryId" + if (action == "save") "" else "/$action"

    fun json(): String {
        require(!body.has("value"))
        return JSONObject()
            .put("agentId", agentId)
            .put("entryId", entryId)
            .put("action", action)
            .put("body", body)
            .toString()
    }

    companion object {
        fun from(value: String): KeyChange {
            val j = JSONObject(value)
            val agent = j.getString("agentId")
            val entry = j.getString("entryId")
            val action = j.getString("action")
            val body = j.getJSONObject("body")
            require(action in listOf("save", "remove", "share", "unshare"))
            listOf(agent, entry, body.getString("requestKey")).forEach {
                require(UUID.fromString(it).toString() == it)
            }
            require(
                !body.has("value") &&
                    body.keys().asSequence().all {
                        it in
                            setOf(
                                "revision",
                                "requestKey",
                                "name",
                                "label",
                                "setupRequestId",
                                "agentId",
                            )
                    }
            )
            require(body.getInt("revision") >= 0)
            return KeyChange(agent, entry, action, body)
        }
    }
}

class EnvironmentController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val cardId: String?,
) {
    constructor(
        context: PlatformContext,
        scope: CoroutineScope,
        denied: (String) -> Unit,
    ) : this(context, scope, denied, null)

    private val storage =
        context.getSharedPreferences("environment-metadata-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    var agentId by mutableStateOf<String?>(null)
        private set

    var ownerId by mutableStateOf<String?>(null)
        private set

    var entries by mutableStateOf<List<ServiceKey>>(emptyList())
        private set

    var ownerChoices by mutableStateOf<List<ServiceKey>>(emptyList())
        private set

    var requests by mutableStateOf<List<KeySetup>>(emptyList())
        private set

    var form by mutableStateOf<KeyForm?>(null)
        private set

    var pending by mutableStateOf<KeyChange?>(null)
        private set

    var review by mutableStateOf<KeyChange?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun key() = "pending:" + installation + (cardId?.let { ":card:$it" } ?: "")

    fun bind(client: FurbyApi?, id: String?, forgetLocal: Boolean = true) {
        if (api === client && installation == id) return
        val old = installation
        val oldKey = key()
        epoch++
        serial++
        api = client
        installation = id
        busy = false
        loading = false
        form = null
        review = null
        error = null
        notice = null
        if (old != id || client == null) {
            entries = emptyList()
            ownerChoices = emptyList()
            requests = emptyList()
            agentId = null
            ownerId = null
        }
        if (client == null && old != null && forgetLocal) storage.edit().remove(oldKey).commit()
        if (id != null && cardId != null && storage.getString(key(), null) == null) {
            val legacy = "pending:$id"
            val raw = storage.getString(legacy, null)
            if (
                raw != null &&
                    runCatching {
                            KeyChange.from(raw).body.optionalText("setupRequestId") == cardId
                        }
                        .getOrDefault(false)
            )
                check(storage.edit().putString(key(), raw).remove(legacy).commit())
        }
        blocked = false
        pending =
            id?.let { storage.getString(key(), null) }
                ?.let {
                    try {
                        KeyChange.from(it)
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "A saved key-change receipt cannot be read. Resolve recovery before making another change."
                        null
                    }
                }
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.fromFurby && e.status == 401) {
            denied("This device no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "Service-key setup could not be checked."
    }

    fun enter(id: String) {
        if (busy) return
        if (agentId != id) {
            entries = emptyList()
            ownerChoices = emptyList()
            requests = emptyList()
        }
        agentId = id
        form = null
        review = null
        refresh()
    }

    fun refresh() {
        val client = api ?: return
        val target = agentId ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        if (!blocked) error = null
        scope.launch {
            try {
                val result = client.request("/v1/agents/$target/environment")
                if (generation != epoch || request != serial) return@launch
                require(result.getString("agentId") == target)
                ownerId = result.getString("ownerAgentId")
                entries = result.getJSONArray("entries").items(ServiceKey::from)
                ownerChoices =
                    result.optJSONArray("ownerChoices")?.items(ServiceKey::from).orEmpty()
                requests = result.getJSONArray("requests").items(KeySetup::from)
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun add(request: KeySetup? = null) {
        if (busy || pending != null || blocked) return
        val target = request?.agentId ?: agentId ?: return
        form =
            KeyForm(
                target,
                name = request?.name.orEmpty(),
                label = request?.label.orEmpty(),
                setupId = request?.id,
            )
        notice = null
        error = null
    }

    fun replace(entry: ServiceKey) {
        if (busy || pending != null || blocked) return
        form = KeyForm(agentId ?: return, entry.id, entry.revision, entry.name, entry.label)
        notice = null
        error = null
    }

    fun save(name: String, label: String, value: String) {
        if (busy || blocked || value.isBlank()) return
        val draft = form ?: return
        val body =
            JSONObject()
                .put("revision", draft.revision)
                .put("requestKey", UUID.randomUUID().toString())
                .put("name", name.trim())
                .put("label", label.trim())
                .apply { draft.setupId?.let { put("setupRequestId", it) } }
        val command = pending ?: KeyChange(draft.agentId, draft.id, "save", body)
        if (command.action != "save") return
        try {
            if (pending == null) {
                check(storage.edit().putString(key(), command.json()).commit()) {
                    "Could not save non-secret receipt recovery"
                }
                pending = command
            }
            form = null
            dispatch(command, value)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun prepare(entry: ServiceKey, action: String, recipient: String? = null) {
        if (busy || pending != null || blocked) return
        val owner = ownerId ?: return
        require(action in listOf("remove", "share", "unshare"))
        val body =
            JSONObject()
                .put("revision", entry.revision)
                .put("requestKey", UUID.randomUUID().toString())
        recipient?.let { body.put("agentId", it) }
        review = KeyChange(owner, entry.id, action, body)
        notice = null
    }

    fun confirm() {
        if (busy || blocked || pending != null) return
        val command = review ?: return
        try {
            check(storage.edit().putString(key(), command.json()).commit()) {
                "Could not save receipt recovery"
            }
            pending = command
            review = null
            dispatch(command)
        } catch (e: Exception) {
            fail(e)
        }
    }

    private fun accepted(command: KeyChange, result: JSONObject) {
        require(
            result.getString("requestKey") == command.body.getString("requestKey") &&
                result.getString("entryId") == command.entryId &&
                result.getString("operation") == command.action
        ) {
            "Key-change receipt did not match"
        }
        check(storage.edit().remove(key()).commit()) {
            "Accepted change needs local receipt recovery"
        }
        pending = null
        form = null
        notice =
            when (command.action) {
                "save" -> "Key saved. The Companion holds it; Minion access stays scoped."
                "share" -> "Minion access shared."
                "unshare" -> "Minion access removed. The Companion keeps its key."
                else -> "Source key removed. Future Minion use is blocked."
            }
        refresh()
    }

    private fun dispatch(command: KeyChange, value: String? = null) {
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val body = JSONObject(command.body.toString())
                if (command.action == "save")
                    body.put(
                        "value",
                        value
                            ?: throw IllegalArgumentException(
                                "Re-enter the key to submit this change"
                            ),
                    )
                val result =
                    client.request(
                        command.path(),
                        if (command.action == "save") "PUT" else "POST",
                        body,
                    )
                if (generation != epoch) return@launch
                accepted(command, result)
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun recover() {
        if (busy || blocked) return
        val command = pending ?: return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val result =
                    client.request(
                        "/v1/environment-receipts/" + command.body.getString("requestKey")
                    )
                if (generation != epoch) return@launch
                accepted(command, result)
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (e is ApiFailure && e.status == 404) {
                        if (command.action == "save") {
                            form =
                                KeyForm(
                                    command.agentId,
                                    command.entryId,
                                    command.body.getInt("revision"),
                                    command.body.getString("name"),
                                    command.body.getString("label"),
                                    command.body.optionalText("setupRequestId"),
                                )
                            notice =
                                "No accepted receipt was found. Re-enter the key to retry this same change; its value was not stored on this device."
                        } else
                            try {
                                val result = client.request(command.path(), "POST", command.body)
                                if (generation == epoch) accepted(command, result)
                            } catch (retry: Exception) {
                                if (generation == epoch) fail(retry)
                            }
                    } else fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun abandon() {
        if (busy || blocked) return
        val command = pending ?: return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val result =
                    client.request(
                        "/v1/environment-receipts/" +
                            command.body.getString("requestKey") +
                            "/abandon",
                        "POST",
                        JSONObject(),
                    )
                if (generation != epoch) return@launch
                require(result.getString("requestKey") == command.body.getString("requestKey"))
                if (result.getString("status") == "accepted")
                    accepted(command, result.getJSONObject("receipt"))
                else {
                    require(result.getString("status") == "abandoned")
                    check(storage.edit().remove(key()).commit())
                    pending = null
                    form = null
                    notice = "Unaccepted change cancelled. A late request cannot apply it."
                    refresh()
                }
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun dismiss(request: KeySetup) {
        if (busy || pending != null) return
        val client = api ?: return
        val generation = epoch
        busy = true
        scope.launch {
            try {
                client.request(
                    "/v1/agents/${request.agentId}/environment/${request.id}/dismiss",
                    "POST",
                    JSONObject(),
                )
                if (generation == epoch) refresh()
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun back(): Boolean {
        if (busy) return true
        if (review != null) {
            review = null
            return true
        }
        if (form != null) {
            form = null
            return true
        }
        return false
    }
}
