package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

private fun directoryId(value: String) = value.also {
    require(it.length == 36 && UUID.fromString(it).toString() == it.lowercase())
}

data class DirectoryTarget(val path: String, val scope: String) {
    companion object {
        fun from(j: JSONObject) =
            DirectoryTarget(
                j.getString("path"),
                j.getString("scope").also { require(it in listOf("file", "directory")) },
            )
    }
}

data class DirectoryRequest(
    val id: String,
    val runId: String,
    val agentId: String,
    val threadId: String,
    val tool: String,
    val targets: List<DirectoryTarget>,
    val expiresAt: Long,
    val command: String?,
    val status: String = "pending",
    val decision: String? = null,
) {
    companion object {
        fun from(j: JSONObject) =
            DirectoryRequest(
                directoryId(j.getString("id")),
                directoryId(j.getString("runId")),
                directoryId(j.getString("agentId")),
                directoryId(j.getString("threadId")),
                j.getString("tool"),
                j.getJSONArray("targets").items(DirectoryTarget::from),
                j.getLong("expiresAt"),
                j.optionalText("command"),
                j.optString("status", "pending").also {
                    require(
                        it in setOf("pending", "once", "always", "denied", "consumed", "expired")
                    )
                },
                j.optionalText("decision")?.also { require(it in setOf("once", "always", "deny")) },
            )
    }
}

internal fun isFilesystemRootPath(path: String): Boolean =
    path == "/" || Regex("^[A-Za-z]:[\\\\/]?$").matches(path)

val DirectoryRequest.allowsStandingGrant: Boolean
    get() = targets.none { isFilesystemRootPath(it.path) }

data class DirectoryGrant(
    val id: String,
    val agentId: String,
    val path: String,
    val scope: String,
) {
    companion object {
        fun from(j: JSONObject) =
            DirectoryGrant(
                directoryId(j.getString("id")),
                directoryId(j.getString("agentId")),
                j.getString("path"),
                j.getString("scope").also { require(it in listOf("file", "directory")) },
            )
    }
}

/** Decisions never restart work. Recovery retries only the exact saved decision and key. */
class DirectoryAccessController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("directory-decisions", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var autoReconciledKey: String? = null
    var installRoot by mutableStateOf("")
        private set

    var requests by mutableStateOf<List<DirectoryRequest>>(emptyList())
        private set

    var outcomes by mutableStateOf<Map<String, DirectoryRequest>>(emptyMap())
        private set

    var grants by mutableStateOf<List<DirectoryGrant>>(emptyList())
        private set

    var reviewId by mutableStateOf<String?>(null)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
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

    private fun key(id: String) = "pending:$id"

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        val old = installation
        epoch++
        serial++
        autoReconciledKey = null
        api = client
        installation = id
        busy = false
        loading = false
        requests = emptyList()
        outcomes = emptyMap()
        grants = emptyList()
        installRoot = ""
        error = null
        notice = null
        if (client == null && old != null) storage.edit().remove(key(old)).commit()
        blocked = false
        pending =
            id?.let { storage.getString(key(it), null) }
                ?.let {
                    try {
                        JSONObject(it).also { p ->
                            directoryId(p.getString("id"))
                            directoryId(p.getString("requestKey"))
                            require(p.getString("choice") in listOf("once", "always", "deny"))
                            val fields = listOf("threadId", "agentId", "runId")
                            require(fields.none(p::has) || fields.all(p::has))
                            for (field in fields) if (p.has(field)) directoryId(p.getString(field))
                        }
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "The saved decision cannot be read. Further decisions are locked until its local recovery data is checked."
                        null
                    }
                }
        if (old != id) reviewId = null
    }

    fun refresh() {
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        scope.launch {
            try {
                val value = client.request("/v1/directory-access")
                if (generation != epoch || request != serial) return@launch
                require(
                    value.getString("guard") == "best-effort-tool-policy" &&
                        value.getString("installationId") == installation
                )
                val next = value.getJSONArray("requests").items(DirectoryRequest::from)
                require(next.size <= 8)
                installRoot = value.getString("installRoot")
                requests = next
                grants = value.getJSONArray("grants").items(DirectoryGrant::from)
                val saved = pending
                val savedKey = saved?.optString("requestKey")
                if (
                    saved != null &&
                        !busy &&
                        !blocked &&
                        !savedKey.isNullOrBlank() &&
                        savedKey != autoReconciledKey
                ) {
                    autoReconciledKey = savedKey
                    submit(saved)
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun review(id: String?) {
        reviewId = id
        notice = null
        if (!blocked) error = null
        refresh()
    }

    fun decide(choice: String) {
        reviewId?.let { decideFor(it, choice) }
    }

    fun decideFor(requestId: String, choice: String) {
        if (busy || pending != null || blocked || choice !in listOf("once", "always", "deny"))
            return
        val target = requests.find { it.id == requestId } ?: return
        val id = installation ?: return
        if (target.expiresAt <= System.currentTimeMillis()) {
            error = "This request expired. Refresh to check current work."
            refresh()
            return
        }
        if (choice == "always" && !target.allowsStandingGrant) {
            error =
                "The entire filesystem cannot be a standing grant. Use Allow once for this exact call."
            return
        }
        val value =
            JSONObject()
                .put("id", target.id)
                .put("choice", choice)
                .put("requestKey", UUID.randomUUID().toString())
                .put("threadId", target.threadId)
                .put("agentId", target.agentId)
                .put("runId", target.runId)
        if (!storage.edit().putString(key(id), value.toString()).commit()) {
            error = "Could not save this decision for a safe retry."
            return
        }
        pending = value
        submit(value)
    }

    fun retry() {
        if (!busy) pending?.let(::submit)
    }

    private fun submit(value: JSONObject) {
        val client = api ?: return
        val id = installation ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val result =
                    client.request(
                        "/v1/directory-access/requests/${value.getString("id")}/decision",
                        "POST",
                        JSONObject()
                            .put("choice", value.getString("choice"))
                            .put("requestKey", value.getString("requestKey")),
                    )
                if (generation != epoch) return@launch
                require(
                    result.getString("id") == value.getString("id") &&
                        result.getString("status") in
                            listOf("once", "always", "denied", "consumed", "expired")
                )
                val outcome =
                    if (result.has("targets")) DirectoryRequest.from(result)
                    else
                        requests
                            .find { it.id == value.getString("id") }
                            ?.copy(
                                status = result.getString("status"),
                                decision = value.getString("choice"),
                            )
                if (outcome != null) {
                    if (value.has("runId"))
                        require(
                            outcome.runId == value.getString("runId") &&
                                outcome.threadId == value.getString("threadId") &&
                                outcome.agentId == value.getString("agentId")
                        )
                    outcomes = (outcomes + (outcome.id to outcome)).toList().takeLast(128).toMap()
                }
                check(storage.edit().remove(key(id)).commit())
                pending = null
                reviewId = null
                notice =
                    when (result.getString("status")) {
                        "expired" -> "This request ended before dispatch."
                        "denied" -> "Not this time. This attempt was blocked."
                        else -> "Decision saved. Furby will recheck the paths before continuing."
                    }
                refresh()
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (e is ApiFailure && e.status == 409) {
                        storage.edit().remove(key(id)).commit()
                        pending = null
                        reviewId = null
                        val stillWaiting = requests.any { it.id == value.optString("id") }
                        if (e.fromFurby && stillWaiting && !e.message.isNullOrBlank()) {
                            error = e.message
                        } else {
                            notice =
                                e.message?.takeIf { e.fromFurby && it.isNotBlank() }
                                    ?: "This request is no longer waiting. Refresh to see current work."
                        }
                        refresh()
                    } else if (
                        e is ApiFailure && e.fromFurby && e.status in listOf(400, 404, 422)
                    ) {
                        storage.edit().remove(key(id)).commit()
                        pending = null
                        reviewId = null
                        error =
                            e.message?.takeIf { it.isNotBlank() }
                                ?: "Could not apply this permission choice."
                        refresh()
                    } else fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun revoke(grant: DirectoryGrant) {
        if (busy || pending != null || blocked) return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                client.request(
                    "/v1/directory-access/grants/${grant.id}/revoke",
                    "POST",
                    JSONObject().put("requestKey", UUID.randomUUID().toString()),
                )
                if (generation == epoch) {
                    notice =
                        "Standing access removed. An operation already dispatched may still finish."
                    refresh()
                }
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun back(): Boolean {
        if (busy) return true
        if (reviewId != null) {
            reviewId = null
            return true
        }
        return false
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) denied("Pair this phone again to review access")
        else
            error =
                "Could not confirm access. Refresh or retry the saved decision; work will not be restarted."
    }
}
