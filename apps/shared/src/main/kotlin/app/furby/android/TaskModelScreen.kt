package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

@Composable
internal fun TaskModelScreen(vm: FurbyViewModel) {
    vm.state.task
        ?.schedule
        ?.takeIf { it.managedModel }
        ?.let { scheduled ->
            ScrollPage {
                BackTitle("Scheduled intelligence", vm::back)
                Text(
                    "This schedule continues its own work thread. Edit and review its future intelligence in the schedule.",
                    color = Stone,
                )
                Primary("Open schedule") { vm.openSchedule(scheduled.scheduleId) }
            }
            return
        }
    if ("task-model-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Task model", vm::back)
            Text("Update the server to change a thread’s future model settings.", color = Stone)
        }
        return
    }
    TaskModelContent(vm.taskIntelligence, vm::back)
}

@Composable
internal fun TaskModelContent(c: TaskModelController, back: () -> Unit) {
    var query by rememberSaveable(c.task?.id) { mutableStateOf("") }
    ScrollPage {
        BackTitle(if (c.review) "Review task model" else "Task model", back)
        c.task?.let { Text(it.title, style = MaterialTheme.typography.titleLarge) }
        c.agent?.let { agent ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Avatar(agent.look, 48.dp)
                Column {
                    Text(agent.name, style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Executor · identity default stays the same",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        }
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Sage) }
        if (c.loading) Text("Checking this thread’s saved choice…", color = Stone)
        c.pending?.let { saved ->
            SoftCard {
                Text(
                    "Saved task change needs a receipt",
                    style = MaterialTheme.typography.titleMedium,
                )
                Text(
                    "Thread: ${saved.draft.taskId}",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                TaskModelDraftSummary(saved.draft)
                Text(
                    "This exact request is kept. Reconnecting does not submit it again.",
                    color = Stone,
                )
                Primary("Retry task model change", !c.busy && !c.blocked, c::retry)
            }
        }
        val d = c.draft
        val agent = c.agent
        val selection = c.selection
        if (d != null && agent != null && selection != null && c.pending == null) {
            val enabled = !c.loading && !c.busy && !c.blocked
            if (c.review) {
                TaskModelDraftSummary(d)
                if (d.mode == "default")
                    Text(
                        "${agent.name}’s current default: ${agent.model} · ${agent.thinking}. The default in effect at the next admission will apply.",
                        color = Stone,
                    )
                if (d.mode == "resume")
                    selection.route?.let {
                        Text(
                            "Saved thread choice: ${it.model} · ${it.thinking}. Checked against executor policy revision ${d.policyRevision}.",
                            color = Stone,
                        )
                    }
                Text(
                    "Based on thread-setting revision ${d.revision}. This saves a future choice only. Accepted messages keep their model and limits; history is retained.",
                    color = Stone,
                )
                Text("Not saved yet", color = Stone)
                Primary("Confirm task model", enabled, c::confirm)
                TextButton(onClick = { c.back() }, enabled = !c.busy) { Text("Go back and edit") }
            } else {
                SoftCard {
                    Text(
                        "Saved future choice · revision ${selection.revision}",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    when (selection.mode) {
                        "pin" -> {
                            Text("Owner pin: ${selection.modelPin?:"executor default model"}")
                            Text(
                                "Thinking: ${selection.thinkingPin?:"executor default thinking"}",
                                color = Stone,
                            )
                        }
                        "automatic" ->
                            selection.route?.let {
                                Text("Thread choice: ${it.model} · ${it.thinking}")
                            }
                        else -> Text("Executor default: ${agent.model} · ${agent.thinking}")
                    }
                    selection.route?.let {
                        Text(
                            "Underlying thread choice: ${it.model} · ${it.thinking}",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
                c.task?.modelBudget?.let {
                    SoftCard {
                        Text("Latest accepted run", style = MaterialTheme.typography.titleMedium)
                        RunModelBudgetContent(it)
                    }
                }
                Text(
                    "For future messages in this thread",
                    style = MaterialTheme.typography.titleMedium,
                )
                Text(
                    "A pin takes priority over the thread’s automatic choice. It cannot add tools, change memory or raise the executor’s run limits.",
                    color = Stone,
                )
                for ((mode, label) in
                    listOf("default" to "Use executor default", "pin" to "Pin a model") +
                        (if (selection.route != null) listOf("resume" to "Resume thread choice")
                        else emptyList())) Row(verticalAlignment = Alignment.CenterVertically) {
                    RadioButton(
                        d.mode == mode,
                        { c.edit { it.copy(mode = mode) } },
                        enabled = enabled,
                        modifier = Modifier.semantics { contentDescription = label },
                    )
                    Text(label, Modifier.weight(1f))
                }
                if (d.mode == "default")
                    Text(
                        "Removes this thread’s pin and automatic choice. Uses ${agent.name}’s default on each future admission. Saving starts no work.",
                        color = Stone,
                    )
                if (d.mode == "resume")
                    Text(
                        "Removes only the owner pin and retains the saved automatic choice. The current executor policy must still allow it.",
                        color = Stone,
                    )
                if (d.mode == "pin") {
                    OutlinedTextField(
                        query,
                        { query = it },
                        label = { Text("Find a task model") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    val available =
                        c.models.filter {
                            it.taskCompatible &&
                                it.thinking.isNotEmpty() &&
                                (query.isBlank() || (it.id + " " + it.name).contains(query, true))
                        }
                    for (model in available) SoftCard {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            RadioButton(
                                d.model == model.id,
                                {
                                    c.edit {
                                        it.copy(
                                            model = model.id,
                                            thinking =
                                                if (it.thinking in model.thinking) it.thinking
                                                else model.thinking.first(),
                                        )
                                    }
                                },
                                enabled = enabled,
                                modifier =
                                    Modifier.semantics { contentDescription = "Pin ${model.name}" },
                            )
                            Column(Modifier.weight(1f)) {
                                Text(model.name, style = MaterialTheme.typography.titleMedium)
                                Text(
                                    model.id,
                                    color = Stone,
                                    style = MaterialTheme.typography.bodySmall,
                                )
                            }
                        }
                        if (d.model == model.id)
                            for (levels in model.thinking.chunked(3)) Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                for (level in levels) FilterChip(
                                    d.thinking == level,
                                    { c.edit { it.copy(thinking = level) } },
                                    label = { Text(level) },
                                    enabled = enabled,
                                )
                            }
                    }
                    if (c.models.none { it.id == d.model && it.taskCompatible })
                        Text("Draft model unavailable: ${d.model}", color = Apricot)
                }
                c.policy?.let {
                    Text(
                        "Current executor limits · policy revision ${it.revision}: ${it.seconds}s · ${it.tools} tools · ${it.providerCalls} provider calls. Context window & token capacity follow the selected model.",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                d.problem(c.models, c.policy, selection)?.let { Text(it, color = Apricot) }
                if (c.conflict) {
                    Text(
                        "Saved settings or the automatic policy changed. Your draft is kept; compare the saved values above.",
                        color = Apricot,
                    )
                    TextButton(onClick = { c.prepare(compare = true) }, enabled = enabled) {
                        Text("Review my draft with current settings")
                    }
                }
                Primary(
                    "Review task model",
                    enabled && !c.conflict && d.problem(c.models, c.policy, selection) == null,
                ) {
                    c.prepare()
                }
                TextButton(onClick = c::discard, enabled = enabled) {
                    Text("Use saved task settings")
                }
                TextButton(onClick = c::refresh, enabled = !c.busy) { Text("Refresh task model") }
            }
        } else if (!c.loading && c.pending == null)
            TextButton(onClick = c::refresh, enabled = !c.busy) { Text("Refresh task model") }
    }
}

@Composable
private fun TaskModelDraftSummary(d: TaskModelDraft) {
    Text(
        when (d.mode) {
            "pin" -> "Owner task pin"
            "resume" -> "Resume approved thread choice"
            else -> "Use executor default"
        },
        style = MaterialTheme.typography.titleMedium,
    )
    if (d.mode == "pin") {
        Text(d.model)
        Text("Thinking: ${d.thinking}", color = Stone)
    }
}
