package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import org.json.JSONObject

@Composable
internal fun WatchScreen(vm: FurbyViewModel) {
    if ("watch-analysis-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Proactive help", vm::back)
            Text("Reconnect to an updated server before setting up source checks.", color = Stone)
        }
        return
    }
    WatchContent(
        vm.watches,
        vm::back,
        vm::openTask,
        { id ->
            vm.openGmailDrafts()
            vm.openWatchDraft(id)
        },
        { vm.openScreen("gmail") },
    )
}

private fun watchStatus(value: String) =
    when (value) {
        "needs_review" -> "Needs review"
        "admitted" -> "Queued / working"
        "attention" -> "Update ready"
        "quiet" -> "No interruption needed"
        "withheld" -> "Withheld"
        "gap" -> "Source gap needs review"
        else -> value.replace('_', ' ').replaceFirstChar { it.uppercase() }
    }

private fun watchReason(value: String) =
    when (value) {
        "cursor-expired" ->
            "The source no longer provides Furby's saved history. Review a new starting point before checking again."
        "rate-limited" -> "The source asked Furby to wait before checking again."
        "source-unavailable" -> "The source is unavailable. Furby will retry after its saved delay."
        "account-unavailable",
        "wrong-account" ->
            "The approved account is unavailable or changed. Check its connection and review this rule."
        "invalid-source",
        "source-changed",
        "source-too-large" ->
            "The source response could not be accepted. Saved progress is retained; review this check before continuing."
        else -> value
    }

private fun watchReceiptKind(value: String) =
    when (value) {
        "baseline" -> "Starting point saved"
        "history" -> "Checked for new items"
        "observation" -> "Source result saved"
        "retry" -> "Retry scheduled"
        "gap" -> "Coverage gap recorded"
        "hold" -> "Check held for review"
        "rebaseline" -> "New starting point approved"
        else -> value
    }

private fun watchReceiptReason(value: String) =
    when (value) {
        "cursor-expired" -> "Saved history was no longer available."
        "rate-limited" -> "The source requested a delay."
        "source-unavailable" -> "The source could not be reached."
        else -> value
    }

private fun watchTime(value: String?) =
    value?.let {
        runCatching {
                java.time.Instant.parse(it)
                    .atZone(java.time.ZoneId.systemDefault())
                    .format(java.time.format.DateTimeFormatter.ofPattern("MMM d, h:mm a"))
            }
            .getOrDefault(it)
    } ?: "Not recorded"

@Composable
internal fun WatchContent(
    c: WatchController,
    back: () -> Unit,
    onTask: (String) -> Unit = {},
    onDraft: (String) -> Unit = {},
    onGmail: () -> Unit = {},
) {
    val enabled = !c.busy && !c.loading && c.pending == null && !c.blocked
    key(c.page, c.selectedId, c.scopeAgent) {
        ScrollPage {
            BackTitle(
                when (c.page) {
                    "editor" -> "Set up a source check"
                    "review" -> "Review this check"
                    "detail" -> c.saved?.title ?: "Source check"
                    else -> "Proactive help"
                },
                back,
            )
            c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            c.notice?.let { Text(it, color = Sage) }
            if (c.intakeEnabled == false)
                Text(
                    "Watching is disabled on this installation. You can prepare and inspect rules; activation remains blocked.",
                    color = Apricot,
                    style = MaterialTheme.typography.bodySmall,
                )
            c.pending?.let {
                SoftCard {
                    Text(
                        "This exact command needs its receipt",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        "Reconnecting does not submit it again. Recovery uses its original request key.",
                        color = Stone,
                    )
                    Primary("Recover source-check command", !c.busy && !c.blocked, c::recover)
                }
            }
            if (c.loading) Text("Checking saved source and work…", color = Stone)
            when (c.page) {
                "list" -> {
                    val agent = c.agents.find { it.id == c.scopeAgent }
                    Text(
                        agent?.let { "Source checks for ${it.name}" }
                            ?: "Your Companion and optional Minions can watch an explicitly reviewed source.",
                        color = Stone,
                    )
                    Primary(
                        "Add a source check",
                        enabled &&
                            !c.catalogLoading &&
                            c.agents.any {
                                it.status != "archived" &&
                                    (c.scopeAgent == null && it.role == "companion" ||
                                        it.id == c.scopeAgent)
                            },
                        c::newDraft,
                    )
                    if (c.listLoading) Text("Loading source checks…", color = Stone)
                    else if (c.items.isEmpty())
                        EmptyPanel(
                            "Nothing watching yet",
                            "Prepare a rule here. Connecting Gmail or creating a Minion does not start a check.",
                        )
                    for (record in c.items) SoftCard(onClick = { c.open(record.id) }) {
                        WatchIdentity(c, record.executorId)
                        Text(record.title, style = MaterialTheme.typography.titleMedium)
                        Text(
                            watchStatus(record.status),
                            color = if (record.status == "active") Sage else Stone,
                        )
                        Text(
                            record.fields.getJSONObject("source").getString("account"),
                            style = MaterialTheme.typography.bodySmall,
                            color = Stone,
                        )
                        record.reason?.let { Text(watchReason(it), color = Apricot) }
                        if (record.nextAt != null)
                            Text(
                                "Next eligibility · " + watchTime(record.nextAt),
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                    }
                    if (c.next != null)
                        TextButton(onClick = { c.refresh(true) }, enabled = !c.listLoading) {
                            Text("Earlier source checks")
                        }
                    TextButton(
                        onClick = {
                            c.refresh()
                            c.loadCatalog()
                        },
                        enabled = !c.busy,
                    ) {
                        Text("Refresh source checks")
                    }
                }
                "editor" -> WatchEditorContent(c, enabled, onGmail)
                "review" ->
                    c.review?.let { r ->
                        var now by remember(r.id) { mutableLongStateOf(System.currentTimeMillis()) }
                        LaunchedEffect(r.id) {
                            while (true) {
                                delay(1000)
                                now = System.currentTimeMillis()
                            }
                        }
                        WatchIdentity(c, r.watch.executorId)
                        Text("Reviewed executor · ${r.executorName}", color = Stone)
                        WatchPlan(r.watch.fields, c)
                        Text(
                            "Return to · " +
                                (c.agents.find { it.id == r.returnAgentId }?.name ?: "Companion"),
                            color = Stone,
                        )
                        for (line in r.capabilities) Text(
                            "• $line",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                        r.analysis?.let { a ->
                            SoftCard {
                                Text(
                                    "Reviewed effective limits",
                                    style = MaterialTheme.typography.titleMedium,
                                )
                                WatchBudget(a)
                                Text(
                                    "${a.getInt("pending")} saved observations awaiting admission · ${r.queued} queued · ${r.running} running",
                                    color = Stone,
                                )
                                Text(
                                    "Installation: up to ${a.getInt("installationPerHour")} admissions/hour and ${a.getInt("installationPerDay")} per rolling day, spaced at least ${a.getInt("spacingSeconds")} seconds apart.",
                                    color = Stone,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                        if (r.replacesQueued)
                            Text(
                                "This approval withholds older queued analysis whose authority or baseline is being replaced. It does not rerun those observations.",
                                color = Apricot,
                            )
                        r.gap?.let { gap ->
                            SoftCard {
                                Text(
                                    "Unrecovered interval",
                                    style = MaterialTheme.typography.titleMedium,
                                    color = Apricot,
                                )
                                Text("Since · " + watchTime(gap.optionalText("since")))
                                Text(watchReason(gap.getString("reason")))
                                Text(
                                    "The interval before a new successful baseline will not be backfilled. This is an explicit new start.",
                                    color = Apricot,
                                )
                            }
                        }
                        Text(
                            if (r.start == "continue")
                                "Continue the saved cursor and unchanged pending work."
                            else
                                "Only messages after the first successful baseline are observed. Existing mail is not backfilled.",
                            color = Stone,
                        )
                        r.blockedReason?.let { Text(it, color = Apricot) }
                        Text(
                            "Review expires · " +
                                watchTime(java.time.Instant.ofEpochMilli(r.expiresAt).toString()),
                            color = Stone,
                        )
                        Primary(
                            if (r.start == "new-baseline") "Approve new baseline and activate"
                            else "Approve and activate this check",
                            enabled &&
                                r.enabled &&
                                r.expiresAt > now &&
                                c.saved?.revision == r.watch.revision,
                            c::activate,
                        )
                        TextButton(onClick = c::editSaved, enabled = enabled) {
                            Text("Edit the rule")
                        }
                    } ?: Text("Reload the saved review before activating.", color = Stone)
                else ->
                    c.saved?.let { record ->
                        WatchIdentity(c, record.executorId)
                        Text(
                            watchStatus(record.status),
                            style = MaterialTheme.typography.titleMedium,
                            color = if (record.status == "active") Sage else Stone,
                        )
                        WatchPlan(record.fields, c)
                        if (record.gapSince != null)
                            SoftCard {
                                Text(
                                    "Coverage needs review",
                                    style = MaterialTheme.typography.titleMedium,
                                    color = Apricot,
                                )
                                Text(
                                    "Furby cannot confirm complete source coverage since " +
                                        watchTime(record.gapSince) +
                                        ". Saved observations are retained. Checking restarts only after you review and approve its new starting point.",
                                    color = Stone,
                                )
                            }
                        if (record.phase == "awaiting-baseline")
                            Text(
                                "Waiting for a successful baseline. No claim of watching before that point.",
                                color = Stone,
                            )
                        record.reason?.let { Text(watchReason(it), color = Apricot) }
                        Text(
                            "Last successful source check · " + watchTime(record.lastCheckedAt),
                            color = Stone,
                        )
                        Text("Next eligibility · " + watchTime(record.nextAt), color = Stone)
                        Text(
                            "${record.pending} pending reads · ${record.observed} recorded observations · ${c.analysisPending} awaiting analysis",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                        c.waitingReason?.let { Text(it, color = Stone) }
                        if (record.status != "archived") {
                            Primary(
                                if (record.gapSince != null) "Review a new starting point"
                                else if (record.status == "paused") "Review and resume"
                                else "Review activation",
                                enabled,
                            ) {
                                c.prepare()
                            }
                            TextButton(onClick = c::editSaved, enabled = enabled) {
                                Text("Edit source and permissions")
                            }
                        }
                        if (record.status == "active")
                            TextButton(onClick = { c.ask("pause") }, enabled = enabled) {
                                Text("Pause future checks")
                            }
                        if (record.status != "archived") {
                            if (
                                c.outcomes.any {
                                    it.getString("status") == "admitted" &&
                                        it.getString("runStatus") in listOf("queued", "running")
                                }
                            )
                                TextButton(onClick = { c.ask("stop") }, enabled = enabled) {
                                    Text("Stop current and queued analysis")
                                }
                            if (record.approvedReviewId != null)
                                TextButton(onClick = { c.ask("revoke") }, enabled = enabled) {
                                    Text("Revoke this rule’s authority")
                                }
                            TextButton(onClick = { c.ask("archive") }, enabled = enabled) {
                                Text("Archive and retain history")
                            }
                        }
                        if (
                            record.status in listOf("paused", "needs_review") &&
                                record.baselineAt != null &&
                                record.gapSince == null
                        )
                            TextButton(onClick = { c.prepare("new-baseline") }, enabled = enabled) {
                                Text("Review an explicit new baseline")
                            }
                        Text("Saved analysis", style = MaterialTheme.typography.titleLarge)
                        if (c.outcomes.isEmpty() && !c.loading)
                            Text(
                                if (record.operation == "record")
                                    "Read/record rules do not call a model."
                                else
                                    "No analysis admitted yet. Only new matching observations can start work.",
                                color = Stone,
                            )
                        for (work in c.outcomes) SoftCard {
                            val status = work.getString("status")
                            work.optionalText("executorId")?.let { id -> WatchIdentity(c, id) }
                            Text(
                                if (status == "admitted") watchStatus(work.getString("runStatus"))
                                else watchStatus(status),
                                style = MaterialTheme.typography.titleMedium,
                            )
                            Text(
                                watchTime(work.getString("createdAt")),
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                            val decision = work.optJSONObject("decision")
                            if (status in listOf("quiet", "attention"))
                                decision?.let {
                                    Text(
                                        it.optionalText("reason")
                                            ?: it.optionalText("summary")
                                            ?: "Saved outcome"
                                    )
                                }
                            if (status == "admitted" && decision != null)
                                Text(
                                    "Decision saved; the run must finish before it becomes an owner result.",
                                    color = Stone,
                                )
                            work.optionalText("reason")?.let { Text(it, color = Apricot) }
                            if (work.optInt("accountedTokens", 0) > 0)
                                Text(
                                    "Output tokens · ${work.getInt("accountedTokens")} used",
                                    color = Stone,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            TextButton(onClick = { onTask(work.getString("taskId")) }) {
                                Text("Inspect original work thread")
                            }
                            work.optionalText("draftId")?.let { id ->
                                TextButton(onClick = { onDraft(id) }) {
                                    Text("Review saved reply draft")
                                }
                            }
                        }
                        if (c.outcomesNext != null)
                            TextButton(onClick = c::older, enabled = !c.loading) {
                                Text("Earlier analysis")
                            }
                        WatchSourceHistory(c)
                        TextButton(onClick = { c.updated() }, enabled = !c.busy) {
                            Text("Refresh this check")
                        }
                    }
                        ?: run {
                            if (!c.loading)
                                Text("Open a saved source check to inspect it.", color = Stone)
                        }
            }
        }
    }
    c.confirmation?.let { action ->
        AlertDialog(
            onDismissRequest = c::dismissConfirmation,
            title = {
                Text(
                    when (action) {
                        "pause" -> "Pause future checks?"
                        "stop" -> "Stop current analysis?"
                        "revoke" -> "Revoke this rule?"
                        else -> "Archive this check?"
                    }
                )
            },
            text = {
                Text(
                    when (action) {
                        "pause" ->
                            "Future source reads and analysis starts pause. Running analysis may finish under its existing permission. Resume requires a new review."
                        "stop" ->
                            "Current and queued analysis stops. Future source timing remains unchanged. Previously completed work and saved results remain."
                        "revoke" ->
                            "Future authority ends and pending work is withheld. Saved observations and completed work remain available for inspection."
                        else ->
                            "New source reads and analysis end. This rule’s source and work history are retained."
                    }
                )
            },
            confirmButton = {
                TextButton(onClick = c::confirm, enabled = enabled) {
                    Text(
                        when (action) {
                            "pause" -> "Pause"
                            "stop" -> "Stop analysis"
                            "revoke" -> "Revoke authority"
                            else -> "Archive"
                        }
                    )
                }
            },
            dismissButton = { TextButton(onClick = c::dismissConfirmation) { Text("Cancel") } },
        )
    }
}

@Composable
private fun WatchIdentity(c: WatchController, id: String) {
    c.agents
        .find { it.id == id }
        ?.let { agent ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Avatar(agent.look, 36.dp)
                Column {
                    Text(agent.name, style = MaterialTheme.typography.titleMedium)
                    Text(
                        if (agent.role == "companion") "Companion"
                        else "Minion · reports through your Companion",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }
}

@Composable
internal fun WatchPlan(fields: JSONObject, c: WatchController) {
    val source = fields.getJSONObject("source")
    SoftCard {
        Text("Gmail · " + source.getString("account"), style = MaterialTheme.typography.titleMedium)
        Text(if (source.getString("labelId") == "INBOX") "Inbox" else source.getString("labelId"))
        source.optionalText("sender")?.let { Text("Exact sender · $it") }
        source.optionalText("subjectContains")?.let { Text("Subject contains · $it") }
        Text(
            if (source.getBoolean("includeBody")) "Matching supported plain text is included."
            else "Metadata only · bodies stay withheld.",
            color = Stone,
        )
        Text("Source cadence · every ${fields.getInt("cadenceMinutes")} minutes", color = Stone)
        Text(
            when (fields.getString("operation")) {
                "record" -> "Read and save observations only"
                "prepare" -> "Analyze, decide whether to interrupt, and prepare local reply drafts"
                else -> "Analyze and decide whether an owner update is useful"
            }
        )
        fields.optJSONObject("analysis")?.let {
            Text(it.getString("brief"))
            Text("${it.getString("model")} · ${it.getString("thinking")} thinking", color = Stone)
        }
        c.agents
            .firstOrNull { it.role == "companion" }
            ?.let {
                Text(
                    "Useful results return through ${it.name}. Quiet findings stay inspectable here.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
    }
}

@Composable
private fun WatchBudget(a: JSONObject) {
    Text(
        "${a.getInt("maxSeconds")} seconds · ${a.getInt("maxToolCalls")} decision calls · ${a.getInt("maxProviderCalls")} provider requests per analysis",
        color = Stone,
    )
    Text(
        "Rule: ${a.getInt("perHour")}/hour · ${a.getInt("perDay")}/rolling day · context & token capacity managed by model",
        color = Stone,
        style = MaterialTheme.typography.bodySmall,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WatchChoice(
    label: String,
    value: String,
    options: List<Pair<String, String>>,
    enabled: Boolean,
    inline: Boolean = false,
    onChoose: (String) -> Unit,
) {
    if (inline) {
        Text(label, style = MaterialTheme.typography.labelLarge)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for ((id, title) in options) FilterChip(
                value == id,
                { onChoose(id) },
                label = { Text(title) },
                enabled = enabled,
            )
        }
        return
    }
    var open by remember(label, value) { mutableStateOf(false) }
    Box {
        TextButton(onClick = { open = true }, enabled = enabled) {
            Text(label + " · " + (options.firstOrNull { it.first == value }?.second ?: value))
        }
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            modifier = Modifier.heightIn(max = 320.dp),
        ) {
            for ((id, title) in options) DropdownMenuItem(
                text = { Text(title) },
                onClick = {
                    open = false
                    onChoose(id)
                },
            )
        }
    }
}

@Composable
internal fun WatchEditorContent(
    c: WatchController,
    enabled: Boolean,
    onGmail: () -> Unit = {},
    inline: Boolean = false,
) {
    val e = c.editor ?: return
    val canEdit = enabled
    var advanced by remember(e.id, e.origin) { mutableStateOf(false) }
    var sourceDetails by remember(e.id) { mutableStateOf(!inline) }
    if (c.conflict)
        SoftCard {
            Text("Saved elsewhere", color = Apricot)
            Text(
                "Saved revision ${c.saved?.revision} differs from your retained draft at ${e.revision}. Compare before retargeting."
            )
            c.saved?.let { WatchPlan(it.fields, c) }
            TextButton(onClick = c::useSaved, enabled = canEdit) { Text("Use saved rule") }
            TextButton(onClick = c::keepEdits, enabled = canEdit) {
                Text("Keep my edits against this revision")
            }
        }
    WatchIdentity(c, e.text("executor"))
    if (c.scopeAgent == null)
        WatchChoice(
            "Executor",
            e.text("executor"),
            c.agents.filter { it.status != "archived" }.map { it.id to it.name },
            canEdit,
            inline,
        ) {
            c.edit("executor", it)
        }
    OutlinedTextField(
        e.text("title"),
        { c.edit("title", it) },
        label = { Text("Name this check") },
        modifier = Modifier.fillMaxWidth(),
        enabled = canEdit,
        singleLine = true,
    )
    if (inline)
        TextButton(onClick = { sourceDetails = !sourceDetails }) {
            Text(if (sourceDetails) "Hide source & permissions" else "Source & permissions")
        }
    if (sourceDetails) {
        OutlinedTextField(
            e.text("account"),
            { c.edit("account", it) },
            label = { Text("Exact connected Gmail account") },
            modifier = Modifier.fillMaxWidth(),
            enabled = canEdit,
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Email),
        )
        if (!inline)
            TextButton(onClick = onGmail, enabled = !c.busy) { Text("Gmail account setup") }
        OutlinedTextField(
            e.text("label"),
            { c.edit("label", it) },
            label = { Text("Gmail label ID · INBOX for Inbox") },
            modifier = Modifier.fillMaxWidth(),
            enabled = canEdit,
            singleLine = true,
        )
        OutlinedTextField(
            e.text("sender"),
            { c.edit("sender", it) },
            label = { Text("Only this sender · optional") },
            modifier = Modifier.fillMaxWidth(),
            enabled = canEdit,
            singleLine = true,
        )
        OutlinedTextField(
            e.text("subject"),
            { c.edit("subject", it) },
            label = { Text("Subject contains · optional") },
            modifier = Modifier.fillMaxWidth(),
            enabled = canEdit,
        )
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("Read matching plain text", Modifier.weight(1f))
            Switch(
                checked = e.flag("body"),
                onCheckedChange = { c.edit("body", it) },
                enabled = canEdit,
            )
        }
    }
    WatchChoice(
        "Source cadence",
        e.text("cadence"),
        listOf(5, 15, 30, 60, 180, 360).map { it.toString() to "Every $it minutes" },
        canEdit,
        inline,
    ) {
        c.edit("cadence", it)
    }
    WatchChoice(
        "May do",
        e.text("operation"),
        listOf(
            "record" to "Read / save only",
            "analyze" to "Decide when an update is useful",
            "prepare" to "Also prepare local reply drafts",
        ),
        canEdit,
        inline,
    ) {
        c.edit("operation", it)
    }
    if (e.text("operation") != "record") {
        OutlinedTextField(
            e.text("brief"),
            { c.edit("brief", it) },
            label = { Text("Which findings need your attention?") },
            modifier = Modifier.fillMaxWidth(),
            minLines = 3,
            enabled = canEdit,
        )
        WatchChoice(
            "Model",
            e.text("model"),
            c.models.filter { it.taskCompatible }.map { it.id to it.name },
            canEdit && !c.catalogLoading,
            inline,
        ) { id ->
            c.edit("model", id)
            c.models.find { it.id == id }?.thinking?.firstOrNull()?.let { c.edit("thinking", it) }
        }
        WatchChoice(
            "Thinking",
            e.text("thinking"),
            c.models.find { it.id == e.text("model") }?.thinking?.map { it to it } ?: emptyList(),
            canEdit,
            inline,
        ) {
            c.edit("thinking", it)
        }
        TextButton(onClick = { advanced = !advanced }) {
            Text(if (advanced) "Hide usage limits" else "Usage limits")
        }
        if (advanced) {
            val labels =
                mapOf(
                    "maxSeconds" to "Seconds per analysis",
                    "maxToolCalls" to "Decision calls per analysis",
                    "maxProviderCalls" to "Provider requests per analysis",
                    "perHour" to "Analyses per hour",
                    "perDay" to "Analyses per rolling day",
                )
            for ((key, label) in labels) OutlinedTextField(
                e.text(key),
                { c.edit(key, it) },
                label = { Text(label) },
                modifier = Modifier.fillMaxWidth(),
                enabled = canEdit,
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
            )
        }
        if (e.text("operation") == "prepare")
            Text(
                "Replies use this account and the observed sender. Local preparation grants no sending, CC/BCC, attachments or arbitrary recipient changes.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
    }
    e.problem()?.let { Text(it, color = Stone, style = MaterialTheme.typography.bodySmall) }
    Primary("Save inactive rule", canEdit && !c.conflict && e.problem() == null) { c.save() }
    Primary("Save and review", canEdit && !c.conflict && e.problem() == null) { c.save(true) }
    Text(
        "Saving starts no source read or model request. Activation requires its exact review.",
        color = Stone,
        style = MaterialTheme.typography.bodySmall,
    )
}

@Composable
internal fun WatchSourceHistory(c: WatchController) {
    var open by remember(c.selectedId) { mutableStateOf(false) }
    TextButton(onClick = { open = !open }) {
        Text(if (open) "Hide source activity" else "Inspect source activity")
    }
    if (!open) return
    val receipts = c.source.receipts
    val observations = c.source.observations
    Text("Source receipts", style = MaterialTheme.typography.titleMedium)
    Text(
        "These are saved reads and decisions. Browsing them does not run a new check. Historical receipts describe what happened then; current rule status is shown above.",
        color = Stone,
        style = MaterialTheme.typography.bodySmall,
    )
    receipts.error?.let { Text(it, color = Apricot) }
    if (receipts.loading) Text("Loading saved receipts…", color = Stone)
    if (receipts.loaded && receipts.items.isEmpty())
        Text("No source receipts saved yet.", color = Stone)
    for (receipt in receipts.items) SoftCard {
        Text(watchReceiptKind(receipt.kind), style = MaterialTheme.typography.titleMedium)
        Text(
            watchTime(receipt.createdAt),
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        Text(
            "Definition ${receipt.definitionRevision} · approval ${receipt.approvalEpoch}",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        if (receipt.count > 0) Text("${receipt.count} source item(s)", color = Stone)
        receipt.candidateId?.let {
            Text("Source item · $it", color = Stone, style = MaterialTheme.typography.bodySmall)
        }
        receipt.reason?.let { Text("Recorded reason · " + watchReceiptReason(it), color = Stone) }
    }
    if (receipts.next != null)
        TextButton(onClick = receipts::older, enabled = !receipts.loading) {
            Text("Earlier source receipts")
        }
    TextButton(onClick = receipts::newest, enabled = !receipts.loading) {
        Text(
            if (receipts.updatesAvailable) "New activity · Show newest receipts"
            else "Show newest source receipts"
        )
    }
    if (receipts.trimmed)
        Text(
            "Showing the last 100 loaded receipts. Newest starts again with recent activity.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    Text("Saved observations", style = MaterialTheme.typography.titleMedium)
    observations.error?.let { Text(it, color = Apricot) }
    if (observations.loading) Text("Loading saved observations…", color = Stone)
    if (observations.loaded && observations.items.isEmpty())
        Text("No source observations saved yet.", color = Stone)
    for (item in observations.items) key(item.candidateId) {
        SoftCard {
            var showBody by remember(c.selectedId, item.candidateId) { mutableStateOf(false) }
            Text(watchStatus(item.status), style = MaterialTheme.typography.titleMedium)
            Text(
                "Discovered · " + watchTime(item.createdAt),
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            item.observedAt?.let {
                Text(
                    "Read · " + watchTime(it),
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Text(
                "Source · " + item.candidateId,
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            item.observation?.let { observation ->
                Text(watchStatus(observation.getString("disposition")))
                observation.optionalText("subject")?.let { Text(it) }
                observation.optionalText("sender")?.let { Text(it, color = Stone) }
                observation.optJSONObject("body")?.let { body ->
                    Text("Body · " + watchStatus(body.getString("status")), color = Stone)
                    body.optionalText("text")?.let { text ->
                        TextButton(onClick = { showBody = !showBody }) {
                            Text(
                                if (showBody) "Hide saved message text"
                                else "Show saved message text"
                            )
                        }
                        if (showBody) Text(text)
                    }
                }
            }
            Text(
                "Definition ${item.definitionRevision} · intake approval ${item.intakeEpoch} · read approval ${item.observedEpoch?:"not read"}",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
    if (observations.next != null)
        TextButton(onClick = observations::older, enabled = !observations.loading) {
            Text("Earlier source observations")
        }
    TextButton(onClick = observations::newest, enabled = !observations.loading) {
        Text(
            if (observations.updatesAvailable) "New activity · Show newest observations"
            else "Show newest source observations"
        )
    }
    if (observations.trimmed)
        Text(
            "Showing the last 100 loaded observations. Newest starts again with recent activity.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
}
