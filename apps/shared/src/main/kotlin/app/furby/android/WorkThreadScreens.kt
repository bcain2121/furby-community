package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import org.json.JSONObject

private fun workStatus(status: String) =
    when (status) {
        "queued" -> "Queued"
        "running" -> "Working"
        "cancel_requested" -> "Stopping…"
        "completed" -> "Finished"
        "cancelled" -> "Stopped"
        "interrupted" -> "Interrupted"
        "failed" -> "Couldn’t finish"
        else -> status
    }

private fun peerStatus(status: String) =
    when (status) {
        "waiting" -> "Waiting for a peer reply"
        "reply_blocked" -> "Reply permission needed"
        "expired" -> "Time limit reached"
        else -> workStatus(status)
    }

private fun reportStatus(task: WorkTask) =
    if (task.watch?.quiet == true) "Saved quietly · no owner interruption"
    else if (task.watch?.failed == true) "Analysis failed · saved for review"
    else if (task.peer != null)
        when (task.peer.replyStatus) {
            "delivered" -> "Reply delivered"
            "queued" -> "Reply saved · receiving thread queued"
            "pending",
            "saved" -> "Reply saved · waiting for delivery"
            "failed" -> "Reply saved · receiving run couldn’t finish"
            "blocked" -> "A separate reply direction is required"
            else -> "Uses only the approved shared context"
        }
    else
        when (task.reportStatus) {
            "pending" -> "Saved · waiting to report back"
            "queued" -> "Saved · reporting back"
            "delivered" -> "Reported back"
            "failed" -> "Result saved · report couldn’t finish"
            else -> if (task.active) "Result returns to the main chat" else "Saved result available"
        }

@Composable
internal fun WorkTaskCard(vm: FurbyViewModel, task: WorkTask) {
    val agent = vm.state.agents.find { it.id == task.executorId }
    SoftCard(
        onClick = { vm.openTask(task.id) },
        modifier = selectedWorkspaceItem(vm.state.taskId == task.id),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            agent?.let { Avatar(it.look, 44.dp) }
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                Text(
                    task.title,
                    style = MaterialTheme.typography.titleMedium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    (agent?.name ?: "Saved worker") +
                        " · " +
                        savedWorkPresentation(task, null, null).state,
                    color = if (task.active) Sage else Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            Text("→", color = Apricot)
        }
        Text(reportStatus(task), color = Stone, style = MaterialTheme.typography.bodySmall)
        task.schedule?.let {
            Text(
                "Scheduled work · " +
                    if (it.contextPolicy == "continue") "continued thread" else "fresh thread",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

@Composable
internal fun WorkThreadScreen(vm: FurbyViewModel) {
    val s = vm.state
    val task = s.task
    var details by rememberSaveable(s.taskId) { mutableStateOf(false) }
    Column(Modifier.fillMaxSize()) {
        BackTitle(task?.title ?: "Work thread", vm::back)
        if (task == null) {
            Text("Loading saved work thread…", Modifier.padding(20.dp), color = Stone)
            return@Column
        }
        val executor = s.agents.find { it.id == task.executorId }
        val delegator = s.agents.find { it.id == task.delegatorId }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            executor?.let { Avatar(it.look, 44.dp) }
            Column(Modifier.weight(1f).padding(start = 12.dp)) {
                Text(
                    (executor?.name ?: "Saved worker") +
                        " · " +
                        savedWorkPresentation(task, null, null).state,
                    style = MaterialTheme.typography.titleMedium,
                )
                Text(reportStatus(task), style = MaterialTheme.typography.bodySmall, color = Stone)
            }
            if (task.active)
                TextButton(
                    onClick = vm::stopTask,
                    enabled = !s.busy && task.status != "cancel_requested",
                ) {
                    Text("Stop")
                }
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            TextButton(onClick = { details = true }) { Text("Details") }
            task.latestRunId?.let { runId ->
                TextButton(onClick = { vm.openRun(runId) }) { Text("Tool calls") }
            }
            TextButton(onClick = vm::openCoordination) { Text("Coordination") }
            TextButton(onClick = vm::returnToMainChat) {
                Text(if (task.peer != null) "Requesting chat" else "Main chat")
            }
        }
        HorizontalDivider(color = Graphite)
        Box(Modifier.weight(1f)) { ChatScreen(vm) }
        if (details)
            AlertDialog(
                onDismissRequest = { details = false },
                title = { Text("Work thread details") },
                text = {
                    Column(
                        Modifier.heightIn(max = 500.dp).verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(task.title, style = MaterialTheme.typography.titleMedium)
                        Text(
                            "Assigned by " +
                                (delegator?.name ?: "Companion") +
                                " · worked on by " +
                                (executor?.name ?: "saved worker")
                        )
                        Text(task.brief)
                        if (task.briefTruncated) Text("Loading full brief…", color = Stone)
                        Text(
                            "Requested model: " +
                                (task.requestedModel ?: "Chosen when work starts"),
                            color = Stone,
                        )
                        Text(
                            "Effective model: " + (task.effectiveModel ?: "Not started"),
                            color = Stone,
                        )
                        task.modelReason?.let { Text(it, color = Stone) }
                        if (task.modelBudget == null && task.peer == null)
                            Text(
                                if (task.modelPin != null) "Task model is pinned"
                                else "This older run did not record a model-policy snapshot",
                                color = Stone,
                            )
                        task.modelBudget?.let { RunModelBudgetContent(it) }
                        if (task.schedule?.managedModel == true)
                            TextButton(
                                onClick = {
                                    details = false
                                    vm.openSchedule(task.schedule.scheduleId)
                                }
                            ) {
                                Text("Edit schedule intelligence")
                            }
                        else if (
                            task.peer == null && task.watch == null && "task-model-v1" in s.features
                        )
                            TextButton(
                                onClick = {
                                    details = false
                                    vm.openTaskModel()
                                }
                            ) {
                                Text("Change future task model")
                            }
                        task.watch?.let { watch ->
                            TextButton(
                                onClick = {
                                    details = false
                                    vm.openWatch(watch.watchId)
                                }
                            ) {
                                Text("Inspect reviewed source rule")
                            }
                            Text(
                                "This watch has only its structured decision tool. No shell, mailbox, memory-write or peer authority is inherited.",
                                color = Stone,
                            )
                        }
                        task.schedule?.let { schedule ->
                            TextButton(
                                onClick = {
                                    details = false
                                    vm.openSchedule(schedule.scheduleId)
                                }
                            ) {
                                Text("Inspect schedule and occurrences")
                            }
                        }
                        val time =
                            if (task.maxSeconds % 60 == 0) "${task.maxSeconds/60} minutes"
                            else "${task.maxSeconds} seconds"
                        Text(
                            "Limits: " + time + " · " + task.maxToolCalls + " tool calls",
                            color = Stone,
                        )
                        Text(
                            if (task.watch != null)
                                "The reviewed source, model and usage limits belong to this original analysis. To change future work, edit and review its source rule. Saved observations and outcomes remain attached to this thread."
                            else if (task.peer != null)
                                "Peer work can inspect permitted directions, ask a permitted peer and read selected exact text-file versions. Private memory, soul, library, shell and connectors are excluded. Time is bounded from acceptance and includes queue and reply waits."
                            else
                                "Tools follow this identity’s current permissions. File access uses approved workspace grants.",
                            color = Stone,
                        )
                        if (
                            task.peer == null &&
                                task.watch == null &&
                                "workspace-access" in s.features
                        )
                            TextButton(
                                onClick = {
                                    details = false
                                    vm.openScreen("access")
                                }
                            ) {
                                Text("View tool permissions")
                            }
                        task.latestRunId?.let { id ->
                            TextButton(
                                onClick = {
                                    details = false
                                    vm.openRun(id)
                                }
                            ) {
                                Text("Open latest run")
                            }
                        }
                    }
                },
                confirmButton = { TextButton(onClick = { details = false }) { Text("Done") } },
            )
    }
}

@Composable
internal fun CoordinationScreen(vm: FurbyViewModel) {
    val s = vm.state
    var shared by remember { mutableStateOf<JSONObject?>(null) }
    ScrollPage {
        BackTitle("Coordination", vm::back)
        Text(s.task?.title ?: "Work thread", style = MaterialTheme.typography.titleLarge)
        Text(
            if (s.task?.peer != null)
                "Saved peer requests and replies. Each direction checks its own permission."
            else "See how the assignment and saved result move between chats.",
            color = Stone,
        )
        if (s.coordination.isEmpty()) Text("Loading saved updates…", color = Stone)
        for (message in s.coordination.reversed()) SoftCard {
            val sender = s.agents.find { it.id == message.senderId }
            val recipient = s.agents.find { it.id == message.recipientId }
            Row(verticalAlignment = Alignment.CenterVertically) {
                sender?.let {
                    Avatar(it.look, 32.dp)
                    Spacer(Modifier.width(10.dp))
                }
                Column {
                    Text(
                        (sender?.name ?: "Owner") +
                            if (message.channel == "peer") " · peer work"
                            else if (message.kind == "assignment") " · main chat"
                            else " · work thread",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        "→ " +
                            (recipient?.name ?: "recipient") +
                            if (message.channel == "peer") " · approved direction"
                            else if (message.kind == "assignment") " · work thread"
                            else " · main chat",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
            Text(
                if (message.channel == "peer")
                    (if (message.kind == "assignment") "Request · " else "Reply · ") +
                        peerStatus(message.status)
                else if (message.kind == "assignment") "Assignment accepted"
                else "Result · " + message.status,
                color = Stone,
            )
            if (message.kind == "assignment") {
                val data =
                    if (message.channel == "peer")
                        runCatching { JSONObject(message.content) }.getOrNull()
                    else null
                MessageBody(data?.optionalText("instruction") ?: message.content)
                data?.optJSONObject("approvedContext")?.let { context ->
                    TextButton(onClick = { shared = context }) { Text("Shared context") }
                }
            } else {
                val data = runCatching { JSONObject(message.content) }.getOrNull()
                MessageBody(
                    data?.optString("output")?.takeIf { it.isNotBlank() }
                        ?: data?.optionalText("error")
                        ?: "No text result was saved."
                )
                if (data?.optBoolean("outputTruncated") == true)
                    Text(
                        "Result preview · open the source run for the complete saved result",
                        color = Stone,
                    )
                message.sourceRunId?.let { id ->
                    TextButton(onClick = { vm.openRun(id) }) { Text("Open saved source run") }
                }
                message.returnRunId?.let { id ->
                    TextButton(onClick = { vm.openRun(id) }) {
                        Text(
                            if (message.channel == "peer") "Open receiving run"
                            else "Open return run"
                        )
                    }
                }
            }
        }
        if (s.nextCoordinationBefore != null)
            TextButton(onClick = { vm.loadCoordination(true) }) { Text("Earlier updates") }
    }
    shared?.let { context ->
        AlertDialog(
            onDismissRequest = { shared = null },
            title = { Text("Approved shared context") },
            text = {
                Column(
                    Modifier.heightIn(max = 500.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        if (context.optString("sourceKind") == "task-brief") "Bound task brief"
                        else "Current owner request",
                        color = Stone,
                    )
                    Text(context.optString("brief"))
                    context.optionalText("ownerNote")?.let {
                        Text("Owner note", color = Stone)
                        Text(it)
                    }
                    val files = context.optJSONArray("files")
                    if (files != null)
                        for (index in 0 until files.length()) {
                            val file = files.getJSONObject(index)
                            Text(
                                file.getString("name") + " · revision " + file.getInt("revision"),
                                color = Stone,
                            )
                        }
                    Text(
                        "Private identity memory, soul, chats and tools are not shared by this peer request.",
                        color = Stone,
                    )
                }
            },
            confirmButton = { TextButton(onClick = { shared = null }) { Text("Done") } },
        )
    }
}
