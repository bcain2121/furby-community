package app.furby.android

import androidx.compose.runtime.*
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/*
 * Client reading of servers/shared/src/app/task-capability-contracts.ts (contract 4d6f2bd). Every
 * field is checked exactly; anything this version does not know is unsupported and never
 * approvable.
 */

internal const val TASK_CAPABILITY_FEATURE = "task-capability-requests-v1"

private fun capabilityId(value: String) = value.also {
    require(it.length == 36 && UUID.fromString(it).toString() == it.lowercase())
}

private fun capabilityDigest(value: String) = value.also {
    require(Regex("^[a-f0-9]{64}$").matches(it))
}

private fun capabilityRevision(value: Int) = value.also { require(it > 0) }

private fun shortText(value: String) = value.also { require(it.length in 1..200) }

/** The exact set of keys, so a resource never carries a scope this version cannot show. */
private fun JSONObject.exactly(vararg names: String) = also {
    require(keys().asSequence().toSet() == names.toSet())
}

sealed interface CapabilityResource {
    val driver: String

    companion object {
        fun from(j: JSONObject): CapabilityResource =
            when (j.getString("driver")) {
                "integration-grant" -> {
                    j.exactly(
                        "driver",
                        "connectionId",
                        "searchId",
                        "toolkit",
                        "accountId",
                        "enabled",
                    )
                    require(j.getBoolean("enabled"))
                    CapabilityIntegrationGrant(
                        capabilityId(j.getString("connectionId")),
                        capabilityId(j.getString("searchId")),
                        j.getString("toolkit").also {
                            require(Regex("^[a-z][a-z0-9_]{0,79}$").matches(it))
                        },
                        shortText(j.getString("accountId")),
                    )
                }
                "workspace-grant" -> {
                    j.exactly(
                        "driver",
                        "resourceAgentId",
                        "path",
                        "scope",
                        "operations",
                        "maxBytes",
                        "parentGrantId",
                    )
                    val operations = j.getJSONArray("operations").strings()
                    require(
                        operations.size in 1..3 &&
                            operations.distinct().size == operations.size &&
                            operations.all { it in listOf("read", "write", "list") }
                    )
                    CapabilityWorkspaceGrant(
                        capabilityId(j.getString("resourceAgentId")),
                        j.getString("path").also { require(it.length in 1..1024) },
                        j.getString("scope").also { require(it in listOf("file", "directory")) },
                        operations,
                        j.getInt("maxBytes").also { require(it in 1..131_072) },
                        if (j.isNull("parentGrantId")) null
                        else capabilityId(j.getString("parentGrantId")),
                    )
                }
                "environment-key" -> {
                    j.exactly("driver", "entryId", "entryRevision", "enabled")
                    require(j.getBoolean("enabled"))
                    CapabilityEnvironmentKey(
                        capabilityId(j.getString("entryId")),
                        capabilityRevision(j.getInt("entryRevision")),
                    )
                }
                "extension-grant" -> {
                    j.exactly("driver", "extensionId", "extensionRevision", "tools", "enabled")
                    require(j.getBoolean("enabled"))
                    val tools = j.getJSONArray("tools").strings()
                    require(tools.size in 1..32 && tools.all { it.length in 1..128 })
                    CapabilityExtensionGrant(
                        capabilityId(j.getString("extensionId")),
                        capabilityRevision(j.getInt("extensionRevision")),
                        tools,
                    )
                }
                "owner-tool-operation" -> {
                    j.exactly(
                        "driver",
                        "operationId",
                        "operationRevision",
                        "operationHash",
                        "operationKind",
                        "reviewRef",
                    )
                    CapabilityOwnerOperation(
                        capabilityId(j.getString("operationId")),
                        capabilityRevision(j.getInt("operationRevision")),
                        capabilityDigest(j.getString("operationHash")),
                        j.getString("operationKind").also {
                            require(
                                it in listOf("shell", "host-read", "host-edit", "host-write", "mcp")
                            )
                        },
                        capabilityId(j.getString("reviewRef")),
                    )
                }
                else -> throw IllegalArgumentException("Unsupported capability driver")
            }
    }
}

data class CapabilityIntegrationGrant(
    val connectionId: String,
    val searchId: String,
    val toolkit: String,
    val accountId: String,
) : CapabilityResource {
    override val driver = "integration-grant"
}

data class CapabilityWorkspaceGrant(
    val resourceAgentId: String,
    val path: String,
    val scope: String,
    val operations: List<String>,
    val maxBytes: Int,
    val parentGrantId: String?,
) : CapabilityResource {
    override val driver = "workspace-grant"
}

data class CapabilityEnvironmentKey(val entryId: String, val entryRevision: Int) :
    CapabilityResource {
    override val driver = "environment-key"
}

data class CapabilityExtensionGrant(
    val extensionId: String,
    val extensionRevision: Int,
    val tools: List<String>,
) : CapabilityResource {
    override val driver = "extension-grant"
}

/**
 * One exact owner operation. Its id and hash alone are not approval evidence: approving needs the
 * full canonical operation, fetched and matched, which this version cannot read yet.
 */
data class CapabilityOwnerOperation(
    val operationId: String,
    val operationRevision: Int,
    val operationHash: String,
    val operationKind: String,
    val reviewRef: String,
) : CapabilityResource {
    override val driver = "owner-tool-operation"
}

data class CapabilitySource(val kind: String, val id: String, val revision: Int) {
    companion object {
        fun from(j: JSONObject) =
            CapabilitySource(
                    j.exactly("kind", "id", "revision", "eventId", "installationId")
                        .getString("kind")
                        .also { require(it in listOf("owner", "schedule", "watch")) },
                    shortText(j.getString("id")),
                    capabilityRevision(j.getInt("revision")),
                )
                .also {
                    require(j.getString("eventId").length in 1..512)
                    capabilityId(j.getString("installationId"))
                }
    }
}

internal val CAPABILITY_STATUSES =
    listOf(
        "pending",
        "approved",
        "applying",
        "uncertain",
        "granted",
        "resuming",
        "resumed",
        "denied",
        "expired",
        "cancelled",
        "stale",
        "failed",
    )

data class TaskCapabilityRequest(
    val id: String,
    val taskId: String,
    val threadId: String,
    val companionThreadId: String,
    val agentId: String,
    val runId: String,
    val source: CapabilitySource,
    val resource: CapabilityResource,
    val reason: String,
    val expiresAt: Long,
    val revision: Int,
    val reviewHash: String,
    val status: String,
    val resumeStatus: String,
    val continuationRunId: String?,
    val updatedAt: Instant,
    /** The bound outcome receipt, present once a driver applied or definitively failed. */
    val receiptId: String?,
) {
    companion object {
        /** Throws for anything malformed or unknown; callers show it as unsupported. */
        fun from(j: JSONObject): TaskCapabilityRequest {
            require(j.getString("kind") == "capability-request")
            val binding = j.getJSONObject("binding")
            val taskId = capabilityId(j.getString("taskId"))
            val threadId = capabilityId(j.getString("threadId"))
            require(
                capabilityId(binding.getString("taskId")) == taskId &&
                    capabilityId(binding.getString("threadId")) == threadId
            )
            capabilityId(binding.getString("executorId"))
            capabilityId(binding.getString("latestRunId"))
            capabilityRevision(binding.getInt("fence"))
            capabilityDigest(j.getString("argsHash"))
            val receipt =
                if (j.isNull("grantReceipt")) null
                else
                    j.getJSONObject("grantReceipt")
                        .exactly("operationKey", "resourceHash", "receiptId")
                        .also {
                            capabilityId(it.getString("operationKey"))
                            capabilityDigest(it.getString("resourceHash"))
                        }
                        .getString("receiptId")
                        .let(::shortText)
            Instant.parse(j.getString("createdAt"))
            return TaskCapabilityRequest(
                capabilityId(j.getString("id")),
                taskId,
                threadId,
                capabilityId(j.getString("companionThreadId")),
                capabilityId(j.getString("agentId")),
                capabilityId(binding.getString("runId")),
                CapabilitySource.from(binding.getJSONObject("source")),
                CapabilityResource.from(j.getJSONObject("resource")),
                j.getString("reason").also { require(it.length in 1..1000) },
                Instant.parse(j.getString("expiresAt")).toEpochMilli(),
                capabilityRevision(j.getInt("revision")),
                capabilityDigest(j.getString("reviewHash")),
                j.getString("status").also { require(it in CAPABILITY_STATUSES) },
                j.getString("resumeStatus").also {
                    require(it in listOf("blocked", "pending", "resumed"))
                },
                if (j.isNull("continuationRunId")) null
                else capabilityId(j.getString("continuationRunId")),
                Instant.parse(j.getString("updatedAt")),
                receipt,
            )
        }

        fun parse(j: JSONObject) =
            try {
                from(j)
            } catch (_: Exception) {
                null
            }
    }
}

/**
 * Owner decisions on exact task capability requests. A decision is saved with its request key
 * before it is sent, so a repeated tap, a reconnect or a restart re-sends the identical decision
 * and never a new one.
 */
class TaskCapabilityController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("task-capability-decisions", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private val reconciled = HashSet<String>()

    var supported by mutableStateOf(false)
        private set

    /** The newest server copy this controller has read for each request. */
    var outcomes by mutableStateOf<Map<String, TaskCapabilityRequest>>(emptyMap())
        private set

    var pending by mutableStateOf<Map<String, JSONObject>>(emptyMap())
        private set

    var busy by mutableStateOf<String?>(null)
        private set

    var errors by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    var blocked by mutableStateOf(false)
        private set

    /** Verified full owner-operation reviews, each for one exact request revision. */
    var ownerReviews by mutableStateOf<Map<String, OwnerOperationReview>>(emptyMap())
        private set

    var ownerReviewErrors by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    private val ownerLoading = HashSet<String>()

    private fun prefix() = "pending:$installation:"

    fun bind(client: FurbyApi?, id: String?, enabled: Boolean = false) {
        if (api === client && installation == id && supported == enabled) return
        epoch++
        api = client
        installation = id
        supported = enabled && client != null && id != null
        outcomes = emptyMap()
        errors = emptyMap()
        ownerReviews = emptyMap()
        ownerReviewErrors = emptyMap()
        ownerLoading.clear()
        busy = null
        blocked = false
        reconciled.clear()
        pending =
            if (id == null) emptyMap()
            else
                storage.all
                    .filterKeys { it.startsWith(prefix()) }
                    .mapNotNull { (key, raw) ->
                        try {
                            val p = JSONObject(raw as String)
                            require(key == prefix() + capabilityId(p.getString("id")))
                            require(p.getString("decision") in listOf("approve", "decline"))
                            capabilityId(p.getString("requestKey"))
                            capabilityRevision(p.getInt("revision"))
                            capabilityDigest(p.getString("reviewHash"))
                            p.getString("id") to p
                        } catch (_: Exception) {
                            blocked = true
                            null
                        }
                    }
                    .toMap()
    }

    private fun setError(id: String, message: String?) {
        errors = if (message == null) errors - id else errors + (id to message)
    }

    private fun observed(request: TaskCapabilityRequest) {
        val known = outcomes[request.id]
        if (known == null || !known.updatedAt.isAfter(request.updatedAt))
            outcomes = (outcomes + (request.id to request)).toList().takeLast(128).toMap()
    }

    /** The newer of the listed card and the latest copy read here. */
    fun current(card: TaskCapabilityRequest): TaskCapabilityRequest {
        val known = outcomes[card.id] ?: return card
        return if (known.updatedAt.isAfter(card.updatedAt)) known else card
    }

    /**
     * Declining is always exact; approving an owner operation needs its matched canonical review.
     */
    fun canDecide(
        request: TaskCapabilityRequest,
        threadId: String,
        now: Long,
        decision: String = "approve",
    ) =
        supported &&
            !blocked &&
            busy == null &&
            request.id !in pending &&
            request.status == "pending" &&
            (decision == "decline" ||
                request.resource !is CapabilityOwnerOperation ||
                ownerReviews[request.id]?.matches(request) == true) &&
            request.companionThreadId == threadId &&
            request.expiresAt > now

    fun decide(request: TaskCapabilityRequest, threadId: String, decision: String) {
        require(decision in listOf("approve", "decline"))
        val id = installation ?: return
        if (!canDecide(request, threadId, System.currentTimeMillis(), decision)) {
            if (request.expiresAt <= System.currentTimeMillis()) {
                setError(request.id, "This request expired. Nothing was approved.")
                reload(request.id)
            }
            return
        }
        val value =
            JSONObject()
                .put("id", request.id)
                .put("decision", decision)
                .put("revision", request.revision)
                .put("reviewHash", request.reviewHash)
                .put("requestKey", UUID.randomUUID().toString())
                .put("taskId", request.taskId)
                .put("agentId", request.agentId)
        if (!storage.edit().putString("pending:$id:${request.id}", value.toString()).commit()) {
            setError(request.id, "Could not save this decision for a safe retry.")
            return
        }
        pending = pending + (request.id to value)
        submit(value)
    }

    /** Sends the saved decision again with the same request key; the server replays it. */
    fun recover(requestId: String) {
        if (busy == null && !blocked) pending[requestId]?.let(::submit)
    }

    /** One automatic check of a saved decision per session, for a restart or reconnect. */
    fun reconcile(requestId: String) {
        val saved = pending[requestId] ?: return
        if (reconciled.add(saved.getString("requestKey"))) recover(requestId)
    }

    /**
     * Reads the full canonical owner operation for this exact request revision. A review from an
     * earlier pairing or revision is discarded; any failure leaves Approve off.
     */
    fun loadOwnerReview(request: TaskCapabilityRequest) {
        val client = api ?: return
        val op = request.resource as? CapabilityOwnerOperation ?: return
        if (!supported || ownerReviews[request.id]?.matches(request) == true) return
        val key = request.id + ":" + request.revision + ":" + request.reviewHash
        if (!ownerLoading.add(key)) return
        val generation = epoch
        ownerReviewErrors = ownerReviewErrors - request.id
        scope.launch {
            try {
                val value =
                    client.request(
                        "/v1/owner-tool-operations/${op.operationId}/review" +
                            "?requestId=${request.id}&reviewRef=${op.reviewRef}"
                    )
                if (generation != epoch) return@launch
                val review = OwnerOperationReview.verify(value, request)
                ownerReviews = (ownerReviews + (request.id to review)).toList().takeLast(32).toMap()
            } catch (e: Exception) {
                if (generation != epoch || e is CancellationException) return@launch
                if (e is ApiFailure && e.status == 401)
                    denied("Pair this phone again to review access")
                ownerReviews = ownerReviews - request.id
                ownerReviewErrors =
                    ownerReviewErrors +
                        (request.id to
                            "Could not load and verify the full operation. Approve stays off.")
            } finally {
                if (generation == epoch) ownerLoading.remove(key)
            }
        }
    }

    fun reload(requestId: String) {
        val client = api ?: return
        if (!supported) return
        val generation = epoch
        scope.launch {
            try {
                val value = client.request("/v1/task-capability-requests/$requestId")
                if (generation != epoch) return@launch
                val request = TaskCapabilityRequest.from(value)
                require(request.id == requestId)
                observed(request)
            } catch (e: Exception) {
                if (generation == epoch) fail(requestId, e)
            }
        }
    }

    private fun clear(requestId: String) {
        storage.edit().remove("pending:$installation:$requestId").commit()
        pending = pending - requestId
    }

    private fun submit(value: JSONObject) {
        val client = api ?: return
        val requestId = value.getString("id")
        val generation = epoch
        busy = requestId
        setError(requestId, null)
        scope.launch {
            try {
                val result =
                    client.request(
                        "/v1/task-capability-requests/$requestId/decision",
                        "POST",
                        JSONObject()
                            .put("decision", value.getString("decision"))
                            .put("revision", value.getInt("revision"))
                            .put("requestKey", value.getString("requestKey"))
                            .put("reviewHash", value.getString("reviewHash")),
                    )
                if (generation != epoch) return@launch
                result.exactly("request", "accepted")
                result.getBoolean("accepted")
                val request = TaskCapabilityRequest.from(result.getJSONObject("request"))
                require(
                    request.id == requestId &&
                        request.taskId == value.getString("taskId") &&
                        request.agentId == value.getString("agentId")
                )
                observed(request)
                clear(requestId)
            } catch (e: Exception) {
                if (generation != epoch) return@launch
                if (e is ApiFailure && e.fromFurby && e.status in listOf(400, 404, 409, 410, 422)) {
                    // The request changed or ended; this saved decision can never apply.
                    clear(requestId)
                    setError(
                        requestId,
                        e.message?.takeIf { it.isNotBlank() }
                            ?: "This request changed. Review the current request.",
                    )
                    reload(requestId)
                } else fail(requestId, e)
            } finally {
                if (generation == epoch && busy == requestId) busy = null
            }
        }
    }

    private fun fail(requestId: String, e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) denied("Pair this phone again to review access")
        else
            setError(
                requestId,
                if (requestId in pending)
                    "Your decision is saved but not confirmed. Check it again; nothing new is sent."
                else "Could not read this request. Nothing was approved.",
            )
    }
}
