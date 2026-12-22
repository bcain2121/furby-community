package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

@Composable
internal fun ScheduleScreen(vm: FurbyViewModel) {
    if ("schedules-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Schedules", vm::back)
            Text("Reconnect to a server with schedule support.", color = Stone)
        }
        return
    }
    ScheduleContent(vm.schedules, vm::back, vm::openTask, vm::openRun)
}

@Composable
internal fun ScheduleContent(
    c: ScheduleController,
    back: () -> Unit,
    onTask: (String) -> Unit = {},
    onRun: (String) -> Unit = {},
) {
    val enabled = !c.busy && !c.loading && c.pending == null && !c.blocked
    key(c.page, c.scopeAgent, c.selectedId, if (c.page == "review") c.review?.id else null) {
        ScrollPage {
            BackTitle(
                when (c.page) {
                    "editor" -> "Schedule a task"
                    "review" -> "Review schedule"
                    "detail" -> c.saved?.fields?.title ?: "Schedule"
                    else -> "Schedules"
                },
                back,
            )
            c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            c.notice?.let { Text(it, color = Sage) }
            c.pending?.let { request ->
                SoftCard {
                    Text(
                        "Saved command needs its receipt",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(request.getString("title"))
                    Text("${request.getString("op")} · exact request retained", color = Stone)
                    Text(
                        "Reconnecting does not submit this again. Recovering checks the same command, not a new occurrence.",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    Primary("Recover schedule command", !c.busy && !c.blocked, c::recover)
                }
            }
            if (c.loading) Text("Checking saved schedule and run history…", color = Stone)
            when (c.page) {
                "list" -> {
                    val scoped = c.agents.find { it.id == c.scopeAgent }
                    Text(
                        scoped?.let { "Scheduled work for ${it.name}" }
                            ?: "Scheduled work across your Companion and Minions",
                        color = Stone,
                    )
                    Primary(
                        "Schedule a task",
                        enabled &&
                            !c.catalogLoading &&
                            c.agents.any {
                                it.status != "archived" &&
                                    (it.id == c.scopeAgent ||
                                        c.scopeAgent == null && it.role == "companion")
                            },
                        c::newDraft,
                    )
                    if (c.listLoading) Text("Loading schedules…", color = Stone)
                    else if (c.items.isEmpty())
                        EmptyPanel(
                            "Nothing scheduled",
                            if (scoped?.status == "archived")
                                "This Minion is archived. Its schedule history remains here; restore the identity before creating new work."
                            else
                                "Set a time for a task. You’ll review who does the work and where its result returns before activating it.",
                        )
                    for (item in c.items) SoftCard(onClick = { c.open(item.id) }) {
                        val agent = c.agents.find { it.id == item.executorId }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            agent?.let { Avatar(it.look, 44.dp) }
                            Column(Modifier.weight(1f)) {
                                Text(
                                    item.title,
                                    style = MaterialTheme.typography.titleMedium,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    "${agent?.name?:"Executor"} · ${scheduleStatus(item.status)}",
                                    color = if (item.status == "active") Sage else Stone,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                            Text("→", color = Apricot)
                        }
                        if (agent?.status != "active" && agent != null)
                            Text(
                                "${agent.name} is ${agent.status} · new starts are held",
                                color = Apricot,
                            )
                        item.nextAt?.let {
                            Text(
                                "Next · " + scheduleWhen(it, java.time.ZoneId.systemDefault().id),
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        item.lastStatus?.let {
                            Text(
                                "Last occurrence · " + scheduleStatus(it),
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                        item.blockReason?.let { Text(it, color = Apricot) }
                    }
                    if (c.next != null)
                        TextButton(onClick = { c.refresh(true) }, enabled = !c.listLoading) {
                            Text("Earlier schedules")
                        }
                    TextButton(
                        onClick = {
                            c.refresh()
                            c.loadCatalog()
                        },
                        enabled = !c.busy,
                    ) {
                        Text("Refresh schedules")
                    }
                }
                "editor" -> ScheduleEditorContent(c)
                "review" -> ScheduleReviewContent(c)
                else ->
                    c.saved?.let { record ->
                        val agent = c.agents.find { it.id == record.fields.executorId }
                        val companion = c.agents.firstOrNull { it.role == "companion" }
                        ScheduleIdentity(agent)
                        Text(
                            scheduleStatus(record.status),
                            color = if (record.status == "active") Sage else Stone,
                            style = MaterialTheme.typography.titleMedium,
                        )
                        if (agent?.status != "active" && agent != null)
                            Text(
                                "${agent.name} is ${agent.status}. Resume the identity before starting scheduled work.",
                                color = Apricot,
                            )
                        record.blockReason?.let { Text(it, color = Apricot) }
                        SchedulePlan(
                            record.fields,
                            agent?.name ?: "Executor",
                            companion?.name ?: "Companion",
                        )
                        Text(
                            "Next · " + scheduleWhen(record.nextAt, record.fields.zone),
                            color = Stone,
                        )
                        if (record.status !in listOf("archived", "completed"))
                            Primary(
                                if (record.status == "paused") "Review and resume"
                                else "Review activation",
                                enabled && agent?.status == "active",
                                c::prepare,
                            )
                        if (record.status != "archived")
                            TextButton(onClick = c::editSaved, enabled = enabled) {
                                Text("Edit schedule")
                            }
                        record.taskId?.let {
                            TextButton(onClick = { onTask(it) }) { Text("Open latest work thread") }
                        }
                        if (record.status in listOf("active", "paused", "needs_review"))
                            TextButton(
                                onClick = { c.ask("pause") },
                                enabled = enabled && record.status != "paused",
                            ) {
                                Text("Pause future starts")
                            }
                        if (record.status in listOf("active", "paused", "completed"))
                            TextButton(
                                onClick = { c.ask("run-now") },
                                enabled = enabled && agent?.status == "active",
                            ) {
                                Text("Run now once")
                            }
                        if (record.status != "archived") {
                            TextButton(onClick = { c.ask("stop") }, enabled = enabled) {
                                Text("Stop current or queued work")
                            }
                            TextButton(onClick = { c.ask("archive") }, enabled = enabled) {
                                Text("Archive schedule")
                            }
                        }
                        Text("Run history", style = MaterialTheme.typography.titleLarge)
                        if (c.history.isEmpty() && !c.loading)
                            Text(
                                "No occurrences yet. Saving and reviewing a draft do not run it.",
                                color = Stone,
                            )
                        for (occurrence in c.history) SoftCard {
                            Text(
                                scheduleStatus(occurrence.status),
                                style = MaterialTheme.typography.titleMedium,
                            )
                            Text(scheduleWhen(occurrence.at, record.fields.zone), color = Stone)
                            Text(
                                "${if(occurrence.trigger=="manual")"Explicit Run now"else"Scheduled"} · definition ${occurrence.definitionRevision}",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                            if (occurrence.coalesced || occurrence.skippedEarlier)
                                Text(
                                    "Missed window began ${scheduleWhen(occurrence.fromAt,record.fields.zone)}. ${if(occurrence.coalesced)"Combined into one occurrence."else"Earlier occurrences skipped."}",
                                    color = Stone,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            Text(
                                "Owner delivery · " +
                                    when (occurrence.delivery) {
                                        "delivered" -> "Reported back"
                                        "pending" -> "Saved, waiting to report"
                                        "queued" -> "Reporting back"
                                        "failed" -> "Result saved; report could not finish"
                                        "quiet" -> "Saved quietly · nothing to report"
                                        else ->
                                            if (occurrence.status == "skipped") "No work dispatched"
                                            else "No return receipt yet"
                                    },
                                color = Stone,
                            )
                            occurrence.model?.let {
                                Text(
                                    "$it · ${occurrence.thinking?:"thinking not recorded"}",
                                    color = Stone,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                            occurrence.reason?.let { Text(it, color = Apricot) }
                            occurrence.taskId?.let {
                                TextButton(onClick = { onTask(it) }) { Text("Inspect work thread") }
                            }
                            (occurrence.executionRunId ?: occurrence.runId)?.let {
                                TextButton(onClick = { onRun(it) }) { Text("Inspect execution") }
                            }
                        }
                        if (c.historyNext != null)
                            TextButton(onClick = c::older, enabled = !c.loading) {
                                Text("Earlier occurrences")
                            }
                        TextButton(onClick = { c.updated() }, enabled = !c.busy) {
                            Text("Refresh schedule")
                        }
                    }
                        ?: run {
                            if (!c.loading)
                                Text(
                                    "Reopen a saved schedule to inspect its history.",
                                    color = Stone,
                                )
                        }
            }
        }
    }
    c.confirmation?.let { action ->
        val record = c.saved ?: return@let
        AlertDialog(
            onDismissRequest = c::dismissConfirmation,
            title = {
                Text(
                    when (action) {
                        "pause" -> "Pause future starts?"
                        "stop" -> "Stop this schedule’s work?"
                        "archive" -> "Archive this schedule?"
                        else -> "Run this task once now?"
                    }
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(record.fields.title)
                    Text(c.agents.find { it.id == record.fields.executorId }?.name ?: "Executor")
                    Text(
                        when (action) {
                            "pause" ->
                                "Queued automatic occurrences will wait. Running work continues. Resume requires reviewing the current timing and permissions."
                            "stop" ->
                                "Stops current and queued work belonging to this schedule. Future timing is unchanged. Completed effects and saved results are retained."
                            "archive" ->
                                "Future starts end and history is retained. Current work must finish or be stopped first."
                            else ->
                                "Starts one occurrence of this approved definition within current permissions and limits. Future timing is unchanged. Run now is rejected while this schedule has unfinished work; finish or stop it first."
                        }
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = c::confirm, enabled = enabled) {
                    Text(
                        when (action) {
                            "pause" -> "Pause future starts"
                            "stop" -> "Stop this work"
                            "archive" -> "Archive schedule"
                            else -> "Run once now"
                        }
                    )
                }
            },
            dismissButton = { TextButton(onClick = c::dismissConfirmation) { Text("Cancel") } },
        )
    }
}

@Composable
internal fun ScheduleIdentity(agent: Agent?) {
    agent?.let {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Avatar(it.look, 52.dp)
            Column {
                Text(it.name, style = MaterialTheme.typography.titleMedium)
                Text(
                    if (it.role == "minion") "Minion · scheduled executor"
                    else "Main Companion · scheduled executor",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
    }
}

@Composable
internal fun SchedulePlan(f: ScheduleFields, executor: String, companion: String) {
    val locale = platformLocale()
    SoftCard {
        Text(f.title, style = MaterialTheme.typography.titleMedium)
        Text(f.brief)
        val t = f.timing
        Text(
            when (t.getString("kind")) {
                "once" -> "Once · " + scheduleWhen(t.getString("at"), f.zone)
                "interval" ->
                    "Every ${t.getLong("intervalSeconds")} seconds · first ${scheduleWhen(t.getString("anchorAt"),f.zone)}"
                else ->
                    "${t.getString("localTime")} · " +
                        t.getJSONArray("weekdays").let { a ->
                            (0 until a.length())
                                .map {
                                    java.time.DayOfWeek.of(a.getInt(it))
                                        .getDisplayName(java.time.format.TextStyle.SHORT, locale)
                                }
                                .joinToString(", ")
                        } +
                        " · ${f.zone}"
            },
            color = Stone,
        )
        Text(
            if (f.contextPolicy == "fresh") "A fresh work thread for each occurrence"
            else "Continue this schedule’s own work thread",
            color = Stone,
        )
        Text(
            if (f.returnTo == "executor") "Results return in $executor’s main chat"
            else "$companion brings back the result",
            color = Stone,
        )
    }
}

@Composable
internal fun ScheduleReviewContent(
    c: ScheduleController,
    inline: Boolean = false,
    close: () -> Unit = { c.back() },
) {
    val r = c.review
    if (r == null) {
        Text("Recovering the saved review…", color = Stone)
        TextButton(onClick = c::prepare, enabled = !c.busy && !c.loading) {
            Text("Review current plan")
        }
        return
    }
    var now by remember(r.id) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(r.id) {
        while (true) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    val executor = c.agents.find { it.id == r.schedule.fields.executorId }
    ScheduleIdentity(executor)
    SchedulePlan(
        r.schedule.fields,
        executor?.name ?: "Executor",
        c.agents.firstOrNull { it.role == "companion" }?.name ?: "Companion",
    )
    SoftCard {
        Text("What will happen", style = MaterialTheme.typography.titleMedium)
        for (at in r.preview) Text(scheduleWhen(at, r.schedule.fields.zone))
        r.overdue?.let {
            Text(
                "Overdue window · " + scheduleWhen(it.getString("fromAt"), r.schedule.fields.zone),
                color = Apricot,
            )
            Text(
                if (it.getString("decision") == "skip") "This missed window will be skipped."
                else "One occurrence will cover the missed window.",
                color = Stone,
            )
        }
        if (r.queued > 0)
            Text(
                "${r.queued} queued occurrence(s). " +
                    if (r.replacesQueued)
                        "Unstarted work with changed authority will be replaced under this review."
                    else "Existing queued work will resume within this plan.",
                color = Stone,
            )
        Text(
            "Only one occurrence works at a time. ${if(r.schedule.fields.catchUp=="coalesce")"Missed occurrences combine into the latest due work."else"Overdue occurrences are skipped, with a ${r.schedule.fields.graceSeconds}-second grace for ordinary polling delay."}",
            color = Stone,
        )
        Text(
            "Calendar gaps are skipped; repeated local times use their first match. Failures are saved without automatic execution retries. The next natural recurrence remains scheduled.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
    var limits by remember(r.id) { mutableStateOf(!inline) }
    if (inline)
        TextButton(onClick = { limits = !limits }) {
            Text(if (limits) "Hide permissions & limits" else "Permissions & limits")
        }
    if (limits)
        SoftCard {
            Text("Reviewed model & per-run limits", style = MaterialTheme.typography.titleMedium)
            Text("${r.model} · ${r.thinking}")
            Text(
                "${r.seconds}s · ${r.tools} tool calls · ${r.calls} provider calls · context & tokens managed by model",
                color = Stone,
            )
            Text(
                "These are per-run bounds, not a monetary or total schedule spending cap.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            for (capability in r.capabilities) Text(
                "• $capability",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            for (grant in r.grants) Text(
                "Workspace ${grant.getString("path")} · ${grant.getJSONArray("operations")}",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            for (peer in r.peers) Text(
                "Peer direction → " +
                    (c.agents.find { it.id == peer.getString("recipientId") }?.name
                        ?: peer.getString("recipientId")) +
                    " · " +
                    peer.getString("purpose"),
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    Text(
        "Activation enables this definition until paused, edited, archived or held for review after an authority change. It does not send email. App results stay saved even when owner delivery is delayed.",
        color = Stone,
    )
    Text(
        "Saved results use your notification settings.",
        color = Stone,
        style = MaterialTheme.typography.bodySmall,
    )
    val stale = c.saved?.revision != r.schedule.revision
    val expired = now >= r.expiresAt || r.legacy
    if (stale || expired)
        Text(
            if (stale) "The saved revision changed. Review the current plan."
            else "This review expired or predates activation. Review the current plan again.",
            color = Apricot,
        )
    else
        Text(
            (if (r.schedule.status == "draft") "Not activated"
            else
                "Current schedule: ${scheduleStatus(r.schedule.status)} · refreshed review not applied") +
                " · review expires in ${((r.expiresAt-now)/1000).coerceAtLeast(0)}s",
            color = Stone,
        )
    Primary(
        when (r.schedule.status) {
            "paused" -> "Resume scheduled work"
            "active" -> "Apply reviewed plan"
            else -> "Activate schedule"
        },
        !c.busy &&
            !c.loading &&
            c.pending == null &&
            !c.blocked &&
            !stale &&
            !expired &&
            executor?.status == "active",
    ) {
        c.activateExact(r.id)
    }
    TextButton(onClick = c::prepare, enabled = !c.busy && !c.loading && c.pending == null) {
        Text("Review current plan again")
    }
    TextButton(onClick = close, enabled = !c.busy) {
        Text(
            if (inline) "Close review"
            else if (r.schedule.status == "draft") "Keep inactive draft" else "Return to schedule"
        )
    }
}
