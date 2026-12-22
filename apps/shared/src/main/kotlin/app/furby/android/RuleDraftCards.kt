package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import org.json.JSONObject

/** Reference to a canonical rule, with original preparation and current owner-visible status. */
data class RuleDraftCard(
    val id: String,
    val kind: String,
    val ruleId: String,
    val title: String,
    val executorId: String,
    val status: String,
    val revision: Int,
    val preparedRevision: Int,
    val sourceAgentId: String,
    val sourceThreadId: String,
    val sourceRunId: String?,
    val createdAt: String,
) {
    companion object {
        fun from(j: JSONObject): RuleDraftCard {
            val kind = j.getString("kind")
            require(kind in listOf("watch", "schedule"))
            val status = j.getString("status")
            require(
                status in
                    listOf(
                        "draft",
                        "active",
                        "paused",
                        "needs_review",
                        "gap",
                        "completed",
                        "archived",
                    )
            )
            require(
                j.getInt("revision") > 0 &&
                    j.getInt("preparedRevision") > 0 &&
                    j.getString("title").length in 1..160
            )
            java.time.Instant.parse(j.getString("createdAt"))
            return RuleDraftCard(
                watchUuid(j.getString("id")),
                kind,
                watchUuid(j.getString("ruleId")),
                j.getString("title"),
                watchUuid(j.getString("executorId")),
                status,
                j.getInt("revision"),
                j.getInt("preparedRevision"),
                watchUuid(j.getString("sourceAgentId")),
                watchUuid(j.getString("sourceThreadId")),
                j.optionalText("sourceRunId")?.let(::watchUuid),
                j.getString("createdAt"),
            )
        }
    }
}

class RuleDraftCards(private val scope: CoroutineScope, private val denied: (String) -> Unit) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var sourceAgents: Set<String> = emptySet()
    var enabled by mutableStateOf(false)
        private set

    var threadId by mutableStateOf<String?>(null)
        private set

    var items by mutableStateOf<List<RuleDraftCard>>(emptyList())
        private set

    var next by mutableStateOf<String?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    fun bind(client: FurbyApi?, id: String?, supported: Boolean = false) {
        if (api === client && installation == id && enabled == supported) return
        epoch++
        serial++
        api = client
        installation = id
        enabled = supported
        threadId = null
        items = emptyList()
        next = null
        loading = false
        error = null
    }

    fun enter(thread: String, owners: Set<String> = emptySet()) {
        watchUuid(thread)
        owners.forEach(::watchUuid)
        if (threadId == thread && sourceAgents == owners) return
        serial++
        threadId = thread
        sourceAgents = owners
        items = emptyList()
        next = null
        error = null
        loading = false
        refresh()
    }

    fun refresh(older: Boolean = false) {
        val client = api ?: return
        if (!enabled) return
        val thread = threadId ?: return
        val before = if (older) next ?: return else null
        val sources = sourceAgents
        val generation = epoch
        val request = ++serial
        loading = true
        scope.launch {
            try {
                val page =
                    client.request(
                        "/v1/threads/$thread/rule-drafts" +
                            listOfNotNull(
                                    before?.let { "before=$it" },
                                    if (sources.isNotEmpty()) "ownerView=true" else null,
                                )
                                .joinToString("&")
                                .let { if (it.isEmpty()) "" else "?" + it }
                    )
                require(page.getString("threadId") == thread)
                val values = page.getJSONArray("drafts").items(RuleDraftCard::from)
                require(
                    values.size <= 20 &&
                        values.all { it.sourceThreadId == thread || it.sourceAgentId in sources } &&
                        values.map { it.id }.distinct().size == values.size
                )
                val cursor = page.optionalText("nextBefore")?.let(::watchUuid)
                require(cursor != before || cursor == null)
                if (generation != epoch || request != serial || threadId != thread) return@launch
                val updated = if (older) (items + values).distinctBy { it.id } else values
                require(updated.size <= 1024)
                items = updated
                next = cursor
                error = null
            } catch (e: Exception) {
                if (generation == epoch && request == serial && e !is CancellationException) {
                    if (e is ApiFailure && e.fromFurby && e.status == 401)
                        denied("This phone no longer has access. Pair again to reconnect.")
                    else
                        error =
                            "Prepared work could not be refreshed. Saved rules remain available in Activity."
                }
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }
}

@Composable
internal fun RuleDraftCardContent(
    card: RuleDraftCard,
    executor: Agent?,
    commands: CheckCardController? = null,
    open: (String, String) -> Unit,
) {
    val latest = commands?.updated?.get(card.ruleId)?.takeIf { it.revision >= card.revision }
    val shown =
        if (latest != null)
            card.copy(
                title = latest.title,
                status = latest.status,
                revision = latest.revision,
                executorId = latest.executorId,
            )
        else card
    SoftCard {
        Text(shown.title, style = MaterialTheme.typography.titleMedium)
        Text(
            (if (shown.kind == "watch") "Source check" else "Scheduled work") +
                " · " +
                (executor?.name ?: "Saved executor"),
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        Text(
            when (shown.status) {
                "draft" -> "Ready for review · not active"
                "needs_review" -> "Needs review"
                else -> shown.status.replaceFirstChar { it.uppercase() }
            },
            color = if (shown.status == "active") Sage else Stone,
        )
        if (shown.status == "draft" && shown.revision != shown.preparedRevision)
            Text(
                "Settings updated · review before starting",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        if (shown.kind == "watch" && commands?.enabled == true) {
            val pending = commands.pending?.takeIf { it.optString("id") == shown.ruleId }
            val available = !commands.busy && !commands.blocked && commands.pending == null
            commands.review
                ?.takeIf { it.watch.id == shown.ruleId }
                ?.let { InlineCheckReview(it, commands) }
            if (commands.errorWatch == shown.ruleId || commands.blocked)
                commands.error?.let {
                    Text(it, color = WarmError, style = MaterialTheme.typography.bodySmall)
                }
            if (pending != null) {
                Text("This check action needs its saved receipt.", color = Stone)
                TextButton(
                    onClick = commands::recover,
                    enabled = !commands.busy && !commands.blocked,
                ) {
                    Text("Recover check action")
                }
            } else
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    when (shown.status) {
                        "active" ->
                            TextButton(
                                onClick = { commands.control(shown, "pause") },
                                enabled = available,
                            ) {
                                Text("Pause")
                            }
                        "paused" -> {
                            TextButton(
                                onClick = { commands.control(shown, "resume") },
                                enabled = available,
                            ) {
                                Text("Resume")
                            }
                            TextButton(onClick = { commands.prepare(shown) }, enabled = available) {
                                Text("Review")
                            }
                        }
                        "draft",
                        "needs_review",
                        "gap" ->
                            TextButton(onClick = { commands.prepare(shown) }, enabled = available) {
                                Text("Review & start")
                            }
                    }
                    TextButton(onClick = { open(shown.kind, shown.ruleId) }) { Text("Details") }
                }
        } else
            TextButton(onClick = { open(shown.kind, shown.ruleId) }) {
                Text(if (shown.kind == "watch") "Inspect source check" else "Inspect schedule")
            }
    }
}

@Composable
private fun InlineCheckReview(review: WatchReview, commands: CheckCardController) {
    InlineCheckReviewContent(
        review,
        !commands.busy && commands.pending == null && !commands.blocked,
        { commands.approve(review.watch.id, review.id) },
        commands::dismissReview,
    )
}

@Composable
internal fun InlineCheckReviewContent(
    review: WatchReview,
    enabled: Boolean,
    approve: () -> Unit,
    cancel: () -> Unit,
    refresh: (() -> Unit)? = null,
) {
    var expanded by remember(review.id) { mutableStateOf(false) }
    var now by remember(review.id) { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(review.id) {
        while (now < review.expiresAt) {
            delay(1000)
            now = System.currentTimeMillis()
        }
    }
    val fields = review.watch.fields
    val source = fields.getJSONObject("source")
    Column(verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
        Text("Review this check", style = MaterialTheme.typography.titleMedium)
        Text(source.getString("account") + " · " + source.getString("labelId"))
        Text(
            "Every " +
                fields.getInt("cadenceMinutes") +
                " minutes · " +
                when (fields.getString("operation")) {
                    "prepare" -> "Important updates and unsent reply drafts"
                    "analyze" -> "Important updates"
                    else -> "Read and save only"
                }
        )
        Text("Executor · " + review.executorName, color = Stone)
        if (review.start != "continue")
            Text(
                "Starts with new messages after a fresh baseline. Existing mail is not backfilled.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        TextButton(onClick = { expanded = !expanded }) {
            Text(if (expanded) "Hide exact permissions" else "Exact permissions & limits")
        }
        if (expanded) {
            source.optionalText("sender")?.let { Text("Sender · " + it) }
            source
                .optionalText("subjectContains")
                ?.takeIf { it.isNotBlank() }
                ?.let { Text("Subject contains · " + it) }
            Text(
                if (source.getBoolean("includeBody")) "Reads matching supported plain text"
                else "Metadata only"
            )
            fields.optJSONObject("analysis")?.let { definition ->
                val a = review.analysis ?: definition
                Text(definition.getString("brief"))
                Text(
                    definition.getString("model") +
                        " · " +
                        definition.getString("thinking") +
                        " thinking",
                    color = Stone,
                )
                Text(
                    a.getInt("maxSeconds").toString() +
                        " seconds · " +
                        a.getInt("maxToolCalls") +
                        " decision calls · " +
                        a.getInt("maxProviderCalls") +
                        " provider requests per analysis",
                    color = Stone,
                )
                Text(
                    a.getInt("perHour").toString() +
                        "/hour · " +
                        a.getInt("perDay") +
                        "/rolling day · context & token capacity managed by model",
                    color = Stone,
                )
            }
            review.capabilities.forEach {
                Text(it, color = Stone, style = MaterialTheme.typography.bodySmall)
            }
            review.gap?.let {
                Text("Unrecovered interval · " + it.optString("reason"), color = WarmError)
            }
            if (review.replacesQueued)
                Text("Replaces queued analysis under the previous settings", color = Stone)
        }
        Text(
            "Email sending is separate and always needs approval of the exact message.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        review.blockedReason?.let { Text(it, color = WarmError) }
        val expired = review.expiresAt <= now
        if (expired) Text("Review expired. Review this check again.", color = WarmError)
        if (expired && refresh != null)
            TextButton(onClick = refresh, enabled = enabled) { Text("Refresh review") }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = approve, enabled = enabled && review.enabled && !expired) {
                Text("Approve and start")
            }
            TextButton(onClick = cancel, enabled = enabled) { Text("Cancel") }
        }
    }
}
