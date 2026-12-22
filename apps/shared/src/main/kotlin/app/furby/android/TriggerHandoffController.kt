package app.furby.android

import androidx.compose.runtime.*
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/* Client reading of t5p's frozen TriggerHandoffPolicy card value and its review routes. */

internal const val TRIGGER_HANDOFF_FEATURE = "trigger-handoff-v1"

private fun handoffId(value: String) = value.also {
    require(it.length == 36 && UUID.fromString(it).toString() == it.lowercase())
}

private fun nonNegative(value: Int) = value.also { require(it >= 0) }

private fun positive(value: Int) = value.also { require(it >= 1) }

private val WATCH_MODES = listOf("handoff-only", "replace-analysis", "coexist")

private fun JSONObject.watchMode() =
    if (isNull("watchMode")) null else getString("watchMode").also { require(it in WATCH_MODES) }

private fun JSONObject.textOrNull(name: String) = if (isNull(name)) null else getString(name)

data class HandoffArtifact(
    val artifactId: String,
    val filename: String,
    val mimeType: String,
    val latestRevision: Int,
    val slot: String,
    val maxBytes: Int,
) {
    companion object {
        fun from(j: JSONObject) =
            HandoffArtifact(
                handoffId(j.getString("artifactId")),
                j.getString("filename").also { require(it.isNotBlank()) },
                j.getString("mimeType").also { require(it.isNotBlank()) },
                positive(j.getInt("latestRevision")),
                j.getString("slot").also { require(it.isNotBlank()) },
                j.getInt("maxBytes").also { require(it > 0) },
            )
    }
}

data class HandoffReview(
    val id: String,
    val handoffRevision: Int,
    val reviewHash: String,
    val expiresAt: Long,
    val startMode: String,
    val watchMode: String?,
    val coexistenceWarning: String?,
    val effectiveModel: String,
    val effectiveThinking: String,
    val grantedCapabilities: List<String>,
    val missingCapabilities: List<String>,
    val budgetSummary: String,
) {
    companion object {
        fun from(j: JSONObject) =
            HandoffReview(
                handoffId(j.getString("id")),
                positive(j.getInt("handoffRevision")),
                j.getString("reviewHash").also { require(Regex("^[a-f0-9]{64}$").matches(it)) },
                Instant.parse(j.getString("expiresAt")).toEpochMilli(),
                j.getString("startMode").also { require(it in listOf("future-only", "scheduled")) },
                j.watchMode(),
                j.textOrNull("coexistenceWarning"),
                j.getString("effectiveModel"),
                j.getString("effectiveThinking"),
                j.getJSONArray("grantedCapabilities").strings(),
                j.getJSONArray("missingCapabilities").strings(),
                j.getString("budgetSummary"),
            )
    }
}

data class TriggerHandoff(
    val id: String,
    val sourceKind: String,
    val sourceId: String,
    val sourceRevision: Int,
    val revision: Int,
    val status: String,
    val title: String,
    val brief: String,
    val executorId: String,
    val executorName: String,
    val companionThreadId: String,
    val triggerSummary: String,
    val watchMode: String?,
    val targetArtifact: HandoffArtifact?,
    val modelPin: String?,
    val thinkingPin: String?,
    val maxSeconds: Int,
    val maxToolCalls: Int,
    val reason: String?,
    val latestReview: HandoffReview?,
    val updatedAt: Instant,
) {
    companion object {
        /** Throws for anything malformed or unknown; callers show it as unsupported. */
        fun from(j: JSONObject): TriggerHandoff {
            require(j.getString("kind") == "trigger-handoff-draft")
            nonNegative(j.getInt("approvalEpoch"))
            Instant.parse(j.getString("createdAt"))
            return TriggerHandoff(
                handoffId(j.getString("id")),
                j.getString("sourceKind").also { require(it in listOf("schedule", "watch")) },
                handoffId(j.getString("sourceId")),
                positive(j.getInt("sourceRevision")),
                positive(j.getInt("revision")),
                j.getString("status").also {
                    require(it in listOf("draft", "active", "paused", "needs_review", "archived"))
                },
                j.getString("title"),
                j.getString("brief"),
                handoffId(j.getString("executorId")),
                j.getString("executorName"),
                handoffId(j.getString("companionThreadId")),
                j.getString("triggerSummary"),
                j.watchMode(),
                if (j.isNull("targetArtifact")) null
                else HandoffArtifact.from(j.getJSONObject("targetArtifact")),
                j.textOrNull("modelPin"),
                j.textOrNull("thinkingPin"),
                j.getInt("maxSeconds").also { require(it > 0) },
                j.getInt("maxToolCalls").also { require(it > 0) },
                j.textOrNull("reason"),
                if (j.isNull("latestReview")) null
                else HandoffReview.from(j.getJSONObject("latestReview")),
                Instant.parse(j.getString("updatedAt")),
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
 * Owner review, activation, pause and archive of a standing trigger handoff. Each change is saved
 * with its request key before it is sent, so retries and restarts replay the same change.
 */
class TriggerHandoffController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("trigger-handoff-changes", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private val reconciled = HashSet<String>()

    var supported by mutableStateOf(false)
        private set

    var outcomes by mutableStateOf<Map<String, TriggerHandoff>>(emptyMap())
        private set

    var pending by mutableStateOf<Map<String, JSONObject>>(emptyMap())
        private set

    var busy by mutableStateOf<String?>(null)
        private set

    var errors by mutableStateOf<Map<String, String>>(emptyMap())
        private set

    var blocked by mutableStateOf(false)
        private set

    private fun prefix() = "pending:$installation:"

    fun bind(client: FurbyApi?, id: String?, enabled: Boolean = false) {
        if (api === client && installation == id && supported == enabled) return
        epoch++
        api = client
        installation = id
        supported = enabled && client != null && id != null
        outcomes = emptyMap()
        errors = emptyMap()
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
                            require(key == prefix() + handoffId(p.getString("id")))
                            require(
                                p.getString("op") in
                                    listOf("reviews", "activate", "pause", "archive")
                            )
                            handoffId(p.getJSONObject("body").getString("requestKey"))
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

    private fun observed(handoff: TriggerHandoff) {
        val known = outcomes[handoff.id]
        if (known == null || !known.updatedAt.isAfter(handoff.updatedAt))
            outcomes = (outcomes + (handoff.id to handoff)).toList().takeLast(128).toMap()
    }

    fun current(card: TriggerHandoff): TriggerHandoff {
        val known = outcomes[card.id] ?: return card
        return if (known.updatedAt.isAfter(card.updatedAt)) known else card
    }

    private fun ready(h: TriggerHandoff, threadId: String) =
        supported && !blocked && busy == null && h.id !in pending && h.companionThreadId == threadId

    /** A review that is current for this exact revision and still unexpired. */
    fun activeReview(h: TriggerHandoff, now: Long) =
        h.latestReview?.takeIf { it.handoffRevision == h.revision && it.expiresAt > now }

    fun canReview(h: TriggerHandoff, threadId: String) =
        ready(h, threadId) && h.status in listOf("draft", "needs_review", "paused")

    fun canActivate(h: TriggerHandoff, threadId: String, now: Long) =
        canReview(h, threadId) && activeReview(h, now) != null

    fun canPause(h: TriggerHandoff, threadId: String) = ready(h, threadId) && h.status == "active"

    fun canArchive(h: TriggerHandoff, threadId: String) =
        ready(h, threadId) && h.status in listOf("draft", "needs_review", "paused")

    fun review(h: TriggerHandoff, threadId: String) {
        if (!canReview(h, threadId)) return
        val body = JSONObject().put("revision", h.revision)
        h.watchMode
            ?.takeIf { it in listOf("replace-analysis", "coexist") }
            ?.let {
                body.put("watchMode", it)
            }
        save(h, "reviews", body)
    }

    fun activate(h: TriggerHandoff, threadId: String) {
        val now = System.currentTimeMillis()
        if (!canActivate(h, threadId, now)) return
        save(h, "activate", JSONObject().put("reviewId", activeReview(h, now)!!.id))
    }

    fun pause(h: TriggerHandoff, threadId: String) {
        if (canPause(h, threadId)) save(h, "pause", JSONObject().put("revision", h.revision))
    }

    fun archive(h: TriggerHandoff, threadId: String) {
        if (canArchive(h, threadId)) save(h, "archive", JSONObject().put("revision", h.revision))
    }

    private fun save(h: TriggerHandoff, op: String, body: JSONObject) {
        val id = installation ?: return
        val value =
            JSONObject()
                .put("id", h.id)
                .put("op", op)
                .put("executorId", h.executorId)
                .put("body", body.put("requestKey", UUID.randomUUID().toString()))
        if (!storage.edit().putString("pending:$id:${h.id}", value.toString()).commit()) {
            setError(h.id, "Could not save this change for a safe retry.")
            return
        }
        pending = pending + (h.id to value)
        submit(value)
    }

    fun recover(handoffId: String) {
        if (busy == null && !blocked) pending[handoffId]?.let(::submit)
    }

    fun reconcile(handoffId: String) {
        val saved = pending[handoffId] ?: return
        if (reconciled.add(saved.getJSONObject("body").getString("requestKey"))) recover(handoffId)
    }

    fun reload(handoffId: String) {
        val client = api ?: return
        if (!supported) return
        val generation = epoch
        scope.launch {
            try {
                val handoff = TriggerHandoff.from(client.request("/v1/trigger-handoffs/$handoffId"))
                if (generation != epoch) return@launch
                require(handoff.id == handoffId)
                observed(handoff)
            } catch (e: Exception) {
                if (generation == epoch) fail(handoffId, e)
            }
        }
    }

    private fun clear(handoffId: String) {
        storage.edit().remove("pending:$installation:$handoffId").commit()
        pending = pending - handoffId
    }

    private fun submit(value: JSONObject) {
        val client = api ?: return
        val handoffId = value.getString("id")
        val op = value.getString("op")
        val generation = epoch
        busy = handoffId
        setError(handoffId, null)
        scope.launch {
            try {
                val result =
                    client.request(
                        "/v1/trigger-handoffs/$handoffId/$op",
                        "POST",
                        value.getJSONObject("body"),
                    )
                if (generation != epoch) return@launch
                result.getBoolean("replayed")
                val handoff = TriggerHandoff.from(result.getJSONObject("handoff"))
                require(
                    handoff.id == handoffId && handoff.executorId == value.getString("executorId")
                )
                if (op == "reviews") {
                    val review = HandoffReview.from(result.getJSONObject("review"))
                    require(review.id == handoff.latestReview?.id)
                }
                observed(handoff)
                clear(handoffId)
            } catch (e: Exception) {
                if (generation != epoch) return@launch
                if (e is ApiFailure && e.fromFurby && e.status in listOf(400, 404, 409, 410, 422)) {
                    clear(handoffId)
                    setError(
                        handoffId,
                        e.message?.takeIf { it.isNotBlank() }
                            ?: "This standing task changed. Review the current version.",
                    )
                    reload(handoffId)
                } else fail(handoffId, e)
            } finally {
                if (generation == epoch && busy == handoffId) busy = null
            }
        }
    }

    private fun fail(handoffId: String, e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) denied("Pair this phone again to review access")
        else
            setError(
                handoffId,
                if (handoffId in pending)
                    "Your change is saved but not confirmed. Check it again; nothing new is sent."
                else "Could not read this standing task. Nothing was activated.",
            )
    }
}
