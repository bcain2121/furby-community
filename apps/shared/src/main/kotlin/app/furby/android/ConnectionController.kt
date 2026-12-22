package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

class ConnectionController(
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
        context.getSharedPreferences("connection-drafts", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var polling: Job? = null
    private var operationId: String? = null
    var connections by mutableStateOf<List<ConnectionInfo>>(emptyList())
        private set

    var revision by mutableStateOf(0)
        private set

    var companionId by mutableStateOf<String?>(null)
        private set

    var selectedId by mutableStateOf<String?>(null)
        private set

    private var retainedDetail by mutableStateOf<ConnectionInfo?>(null)
    val selected
        get() =
            connections.find { it.id == selectedId }
                ?: retainedDetail?.takeIf { it.id == selectedId }

    var view by mutableStateOf("list")
        private set

    var draftName by mutableStateOf("")
        private set

    var draftJson by mutableStateOf("")
        private set

    var editingId by mutableStateOf<String?>(null)
        private set

    var toolModes by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    var resourceUris by mutableStateOf<Set<String>>(emptySet())
        private set

    var resourceMode by mutableStateOf("direct")
        private set

    var review by mutableStateOf<ConnectionChange?>(null)
        private set

    var pending by mutableStateOf<ConnectionChange?>(null)
        private set

    var operation by mutableStateOf<ConnectionOperation?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var inputSending by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun key(kind: String, id: String = installation ?: "") =
        "$kind:$id" + (cardId?.let { ":card:$it" } ?: "")

    fun bind(client: FurbyApi?, id: String?, forgetLocal: Boolean = true) {
        if (api === client && installation == id) return
        val old = installation
        val oldApi = api
        val active = operation?.takeIf { it.active }?.id
        epoch++
        serial++
        polling?.cancel()
        api = client
        installation = id
        loading = false
        busy = false
        inputSending = false
        review = null
        if (old != id || client == null) {
            connections = emptyList()
            companionId = null
            selectedId = null
            retainedDetail = null
            view = "list"
            draftName = ""
            draftJson = ""
            toolModes = emptyMap()
            resourceUris = emptySet()
            operation = null
            error = null
            notice = null
        }
        if (client == null && old != null && forgetLocal) {
            val edit = storage.edit()
            storage.all.keys
                .filter { it.endsWith(":" + old + (cardId?.let { c -> ":card:$c" } ?: "")) }
                .forEach { edit.remove(it) }
            edit.commit()
            if (active != null && oldApi != null)
                scope.launch {
                    try {
                        oldApi.request("/v1/connection-operations/$active/cancel", "POST")
                    } catch (_: Exception) {}
                }
        }
        blocked = false
        pending =
            id?.let { storage.getString(key("pending"), null) }
                ?.let {
                    try {
                        ConnectionChange.from(it)
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "Connection recovery data cannot be read. New changes are locked until its receipt is reviewed."
                        null
                    }
                }
        operationId = id?.let { storage.getString(key("operation"), null) }
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.fromFurby && e.status == 401) {
            denied("This phone no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "Connections could not be checked."
    }

    fun enter() {
        refresh()
        if (operationId != null) observe()
    }

    fun refresh() {
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        if (!blocked) error = null
        val target = selectedId
        scope.launch {
            try {
                val result = client.request("/v1/connections")
                val detail =
                    if (
                        target != null &&
                            result.getJSONArray("connections").items(ConnectionInfo::from).none {
                                it.id == target
                            }
                    )
                        ConnectionInfo.from(client.request("/v1/connections/$target"))
                    else null
                if (generation != epoch || request != serial) return@launch
                applyCatalog(result)
                if (selectedId == target) retainedDetail = detail
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    private fun applyCatalog(j: JSONObject) {
        revision = j.getInt("revision")
        companionId = j.getString("companionId")
        connections = j.getJSONArray("connections").items(ConnectionInfo::from)
    }

    fun select(id: String) {
        if (busy || inputSending || pending != null) return
        selectedId = id
        view = "detail"
        review = null
        notice = null
    }

    fun edit(add: Boolean = false, import: Boolean = false) {
        if (busy || pending != null || blocked) return
        editingId = if (add || import) null else selectedId
        view = if (import) "import" else "edit"
        review = null
        val saved =
            storage.getString(key("draft-" + (editingId ?: view)), null)?.let {
                try {
                    JSONObject(it)
                } catch (_: Exception) {
                    null
                }
            }
        draftName = saved?.optString("name") ?: if (add || import) "" else selected?.name.orEmpty()
        draftJson =
            saved?.optString("config")
                ?: if (add || import) "" else selected?.config?.toString(2).orEmpty()
    }

    fun connectComposio() {
        if (loading || busy || pending != null || blocked) return
        val existing = connections.firstOrNull {
            it.status != "removed" &&
                it.config.optString("url") == "https://connect.composio.dev/mcp"
        }
        if (existing != null) {
            select(existing.id)
            return
        }
        edit(add = true)
        editFields(
            "Composio",
            JSONObject()
                .put("type", "http")
                .put("url", "https://connect.composio.dev/mcp")
                .put("exposure", "direct")
                .toString(),
        )
        prepare("save")
    }

    fun editFields(name: String = draftName, json: String = draftJson) {
        if (busy || pending != null || blocked) return
        if (protectedAuthInput(name) || protectedAuthInput(json)) {
            error =
                "Use the protected sign-in form for authorization URLs. Credential values do not belong in saved configuration."
            return
        }
        draftName = name
        draftJson = json
        storage
            .edit()
            .putString(
                key("draft-" + (editingId ?: view)),
                JSONObject().put("name", name).put("config", json).toString(),
            )
            .apply()
    }

    fun access() {
        if (busy || pending != null || blocked) return
        val value = selected ?: return
        val manifest =
            value.operation?.takeIf { it.kind == "discover" && it.status == "connected" }?.manifest
                ?: return
        val saved =
            storage.getString(key("access-" + value.id), null)?.let {
                try {
                    JSONObject(it)
                } catch (_: Exception) {
                    null
                }
            } ?: value.access
        toolModes =
            saved
                ?.getJSONArray("tools")
                ?.items { it.getString("key") to it.getString("mode") }
                ?.toMap()
                .orEmpty()
        resourceUris =
            saved
                ?.getJSONArray("resources")
                ?.let { a -> (0 until a.length()).map { a.getString(it) }.toSet() }
                .orEmpty()
        resourceMode = saved?.optString("resourceMode", "direct") ?: "direct"
        view = "access"
        review = null
        if (manifest.optJSONArray("tools") == null)
            error = "Discovery is unavailable. Reconnect and discover again."
    }

    private fun saveAccess() {
        val id = selectedId ?: return
        storage
            .edit()
            .putString(
                key("access-" + id),
                JSONObject()
                    .put(
                        "tools",
                        JSONArray().apply {
                            toolModes.forEach { (key, mode) ->
                                put(JSONObject().put("key", key).put("mode", mode))
                            }
                        },
                    )
                    .put("resources", JSONArray(resourceUris.toList()))
                    .put("resourceMode", resourceMode)
                    .toString(),
            )
            .apply()
    }

    fun toggleTool(key: String) {
        if (!busy) {
            toolModes =
                if (toolModes.containsKey(key)) toolModes - key else toolModes + (key to "direct")
            saveAccess()
        }
    }

    fun toolMode(key: String, mode: String) {
        if (!busy && key in toolModes && mode in listOf("direct", "codemode", "deferred")) {
            toolModes = toolModes + (key to mode)
            saveAccess()
        }
    }

    fun toggleResource(uri: String) {
        if (!busy) {
            resourceUris = if (uri in resourceUris) resourceUris - uri else resourceUris + uri
            saveAccess()
        }
    }

    fun resourceMode(mode: String) {
        if (!busy && mode in listOf("direct", "codemode", "deferred")) {
            resourceMode = mode
            saveAccess()
        }
    }

    fun clearAccess() {
        toolModes = emptyMap()
        resourceUris = emptySet()
        saveAccess()
    }

    fun prepare(kind: String) {
        if (busy || pending != null || blocked || inputSending) return
        val client = api ?: return
        val generation = epoch
        val target = selectedId
        val originalView = view
        busy = true
        error = null
        scope.launch {
            try {
                val fresh = client.request("/v1/connections")
                val detail =
                    if (
                        target != null &&
                            fresh.getJSONArray("connections").items(ConnectionInfo::from).none {
                                it.id == target
                            }
                    )
                        ConnectionInfo.from(client.request("/v1/connections/$target"))
                    else null
                if (generation != epoch) return@launch
                applyCatalog(fresh)
                if (selectedId == target) retainedDetail = detail
                val value = selected
                val mutation =
                    when (kind) {
                        "save",
                        "import" -> {
                            val entries =
                                if (kind == "import") {
                                    val raw = JSONObject(draftJson).getJSONObject("mcpServers")
                                    JSONArray().apply {
                                        raw.keys().forEach { name ->
                                            put(
                                                JSONObject()
                                                    .put("name", name)
                                                    .put("config", raw.getJSONObject(name))
                                            )
                                        }
                                    }
                                } else
                                    JSONArray()
                                        .put(
                                            JSONObject()
                                                .put("name", draftName.trim())
                                                .put("config", JSONObject(draftJson))
                                        )
                            val normalized =
                                client.request(
                                    "/v1/connections/validate",
                                    "POST",
                                    JSONObject()
                                        .put("revision", revision)
                                        .put("requestKey", UUID.randomUUID().toString())
                                        .put("entries", entries),
                                )
                            if (generation != epoch) return@launch
                            if (kind == "save" && editingId != null) {
                                val entry = normalized.getJSONArray("entries").getJSONObject(0)
                                val body =
                                    JSONObject()
                                        .put("revision", revision)
                                        .put("requestKey", normalized.getString("requestKey"))
                                        .put("name", entry.getString("name"))
                                        .put("config", entry.getJSONObject("config"))
                                ConnectionChange(
                                    "PATCH",
                                    "/v1/connections/$editingId",
                                    body.toString(),
                                    "Save inactive connection",
                                    editingId,
                                    kind,
                                )
                            } else
                                ConnectionChange(
                                    "POST",
                                    cardId?.let { "/v1/chat-connection-requests/$it/save" }
                                        ?: "/v1/connections",
                                    normalized.toString(),
                                    "Save inactive connections",
                                    null,
                                    kind,
                                )
                        }
                        "access" -> {
                            val current =
                                value ?: throw IllegalStateException("Connection unavailable")
                            val op =
                                current.operation?.takeIf {
                                    it.kind == "discover" && it.status == "connected"
                                }
                                    ?: throw IllegalStateException(
                                        "Run a fresh discovery before reviewing access"
                                    )
                            val body =
                                JSONObject()
                                    .put("revision", revision)
                                    .put("requestKey", UUID.randomUUID().toString())
                                    .put("companionId", companionId)
                                    .put("discoveryId", op.id)
                                    .put(
                                        "tools",
                                        JSONArray().apply {
                                            toolModes.forEach { (key, mode) ->
                                                put(JSONObject().put("key", key).put("mode", mode))
                                            }
                                        },
                                    )
                                    .put("resources", JSONArray(resourceUris.toList()))
                                    .put("resourceMode", resourceMode)
                            ConnectionChange(
                                "PUT",
                                "/v1/connections/${current.id}/access",
                                body.toString(),
                                "Approve exact owner access",
                                current.id,
                                kind,
                            )
                        }
                        "discover",
                        "login",
                        "logout" -> {
                            val current =
                                value ?: throw IllegalStateException("Connection unavailable")
                            ConnectionChange(
                                "POST",
                                "/v1/connections/${current.id}/operations",
                                JSONObject()
                                    .put("revision", current.revision)
                                    .put("kind", kind)
                                    .put("requestKey", UUID.randomUUID().toString())
                                    .toString(),
                                if (kind == "discover") "Start bounded native discovery"
                                else "Start native $kind",
                                current.id,
                                kind,
                            )
                        }
                        else -> {
                            require(kind in listOf("disable", "remove"))
                            val current =
                                value ?: throw IllegalStateException("Connection unavailable")
                            ConnectionChange(
                                "POST",
                                "/v1/connections/${current.id}/actions",
                                JSONObject()
                                    .put("revision", revision)
                                    .put("action", kind)
                                    .put("requestKey", UUID.randomUUID().toString())
                                    .toString(),
                                if (kind == "disable") "Disable connection access"
                                else "Remove connection",
                                current.id,
                                kind,
                            )
                        }
                    }
                if (
                    generation != epoch ||
                        selectedId != target && originalView !in listOf("edit", "import")
                )
                    return@launch
                review = mutation
                view = "review"
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun confirm() {
        if (busy || blocked || pending != null) return
        val value = review ?: return
        try {
            check(storage.edit().putString(key("pending"), value.json()).commit()) {
                "Could not retain this reviewed change for recovery"
            }
            pending = value
            review = null
            submit(value)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun retry() {
        if (!busy && !blocked) pending?.let(::submit)
    }

    private fun submit(value: ConnectionChange) {
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        notice = null
        scope.launch {
            try {
                val result = client.request(value.path, value.method, JSONObject(value.body))
                if (generation != epoch) return@launch
                if (value.kind in listOf("discover", "login", "logout")) {
                    val op = ConnectionOperation.from(result)
                    require(op.connectionId == value.connectionId) {
                        "Connection operation scope changed"
                    }
                    check(
                        storage
                            .edit()
                            .putString(key("operation"), op.id)
                            .remove(key("pending"))
                            .commit()
                    ) {
                        "Operation started, but its local receipt needs recovery"
                    }
                    operationId = op.id
                    operation = op
                    view = "operation"
                    observe()
                } else {
                    val edit = storage.edit().remove(key("pending"))
                    if (value.kind in listOf("save", "import"))
                        edit.remove(
                            key(
                                "draft-" +
                                    (value.connectionId
                                        ?: if (value.kind == "import") "import" else "edit")
                            )
                        )
                    if (value.kind == "access") edit.remove(key("access-" + value.connectionId))
                    check(edit.commit()) { "Change accepted, but its local receipt needs recovery" }
                    val rows = result.getJSONArray("connections").items(ConnectionInfo::from)
                    selectedId = value.connectionId ?: rows.firstOrNull()?.id
                    retainedDetail = rows.find { it.id == selectedId }
                    view = "detail"
                    notice =
                        "Saved · catalog revision ${result.getInt("acceptedRevision")}. Chat history is retained."
                    refresh()
                }
                pending = null
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.status in listOf(400, 403, 404, 409, 422, 429) &&
                            storage.edit().remove(key("pending")).commit()
                    ) {
                        pending = null
                        view =
                            if (value.kind in listOf("save", "import"))
                                if (value.kind == "import") "import" else "edit"
                            else if (value.kind == "access") "access" else "detail"
                        refresh()
                    }
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun observe() {
        val client = api ?: return
        val id = operationId ?: return
        val generation = epoch
        polling?.cancel()
        polling = scope.launch {
            try {
                do {
                    val next =
                        ConnectionOperation.from(client.request("/v1/connection-operations/$id"))
                    if (generation != epoch || operationId != id) return@launch
                    require(next.id == id) { "Connection operation changed" }
                    operation = next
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

    fun openOperation() {
        operation?.let {
            selectedId = it.connectionId
            view = "operation"
            observe()
        }
    }

    fun closeOperation() {
        if (busy || inputSending) return
        if (operation?.active != true) {
            operationId = null
            operation = null
            storage.edit().remove(key("operation")).commit()
        }
        view = "detail"
    }

    fun input(value: String) {
        val client = api ?: return
        val op = operation ?: return
        val prompt = op.prompt ?: return
        if (busy || inputSending) return
        val generation = epoch
        inputSending = true
        polling?.cancel()
        scope.launch {
            try {
                client.request(
                    "/v1/connection-operations/${op.id}/input",
                    "POST",
                    JSONObject().put("promptId", prompt.id).put("value", value),
                )
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) {
                    inputSending = false
                    observe()
                }
            }
        }
    }

    fun cancel() {
        val client = api ?: return
        val id = operationId ?: return
        if (busy) return
        val generation = epoch
        busy = true
        polling?.cancel()
        scope.launch {
            try {
                val result =
                    ConnectionOperation.from(
                        client.request("/v1/connection-operations/$id/cancel", "POST")
                    )
                if (generation == epoch) operation = result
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

    fun browserUnavailable() {
        error =
            "No browser could open this sign-in. Continue with a supported browser or cancel the bounded operation."
    }

    fun back(): Boolean {
        if (busy || inputSending) return true
        return when (view) {
            "review" -> {
                val kind = review?.kind
                review = null
                view =
                    when (kind) {
                        "save" -> "edit"
                        "import" -> "import"
                        "access" -> "access"
                        else -> "detail"
                    }
                true
            }
            "edit",
            "import",
            "access" -> {
                view = if (selectedId == null) "list" else "detail"
                true
            }
            "operation" -> {
                view = if (selectedId == null) "list" else "detail"
                true
            }
            "detail" -> {
                selectedId = null
                view = "list"
                true
            }
            else -> false
        }
    }
}
