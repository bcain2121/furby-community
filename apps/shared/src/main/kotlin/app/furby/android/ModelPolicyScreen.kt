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
internal fun ModelPolicyScreen(vm: FurbyViewModel) {
    if ("model-policy-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Models & thinking", vm::back)
            Text(
                "This server does not support the reviewed model controls yet. Update the server before changing these settings.",
                color = Stone,
            )
        }
        return
    }
    ModelPolicyContent(
        vm.intelligence,
        vm.state.companion?.name ?: "Your Companion",
        providers =
            if ("providers-v1" in vm.state.features) {
                { vm.openScreen("providers") }
            } else null,
        back = vm::back,
    )
}

@Composable
internal fun ModelPolicyContent(
    c: ModelPolicyController,
    companionName: String,
    providers: (() -> Unit)? = null,
    back: () -> Unit,
) {
    val agent = c.agent ?: return
    val d = c.draft
    var query by rememberSaveable(agent.id, d?.kind) { mutableStateOf("") }
    ScrollPage {
        BackTitle(if (c.review) "Review model settings" else "Models & thinking", back)
        providers?.let {
            TextButton(onClick = it, enabled = !c.busy) { Text("Provider setup · installation") }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Avatar(agent.look, 52.dp)
            Column {
                Text(agent.name, style = MaterialTheme.typography.titleLarge)
                Text(
                    if (agent.role == "companion") "Your main companion"
                    else "Minion · its own defaults",
                    color = Stone,
                )
            }
        }
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Sage) }
        c.pending?.let { pending ->
            SoftCard {
                Text("Saved change needs a receipt", style = MaterialTheme.typography.titleMedium)
                Text(
                    "This exact change is kept on your device. Reconnecting does not send it again.",
                    color = Stone,
                )
                Text(
                    "Identity: ${pending.draft.agentId}",
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                )
                ModelDraftSummary(pending.draft)
                Primary("Retry saved change", !c.busy && !c.blocked, c::retry)
            }
        }
        if (c.loading) Text("Checking configured models and saved settings…", color = Stone)
        if (!c.review && c.pending == null)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(
                    c.kind == "default",
                    { c.enter(agent, "default") },
                    label = { Text("Default") },
                    enabled = !c.busy,
                )
                FilterChip(
                    c.kind == "policy",
                    { c.enter(agent, "policy") },
                    label = { Text("Task intelligence") },
                    enabled = !c.busy,
                )
            }
        if (d == null && !c.loading)
            TextButton(onClick = { c.refresh() }, enabled = !c.busy) {
                Text("Refresh models and settings")
            }
        if (d != null && c.pending == null) {
            val editable = !c.busy && !c.loading && !c.blocked
            if (c.review) {
                Text(
                    if (d.kind == "default") "${agent.name}’s future default"
                    else "${agent.name}’s task policy",
                    style = MaterialTheme.typography.titleMedium,
                )
                ModelDraftSummary(d)
                Text(
                    "Based on saved revision ${d.revision}. Accepted runs keep their recorded model and limits. History, memory and permissions stay with this identity.",
                    color = Stone,
                )
                if (d.kind == "policy") ModelPolicyExplanation(companionName)
                Text("Not saved yet", color = Stone)
                Primary("Confirm model settings", editable, c::confirm)
                TextButton(onClick = { c.back() }, enabled = !c.busy) { Text("Go back and edit") }
            } else {
                SoftCard {
                    Text(
                        "Saved now · revision ${c.currentRevision?:"loading"}",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    if (d.kind == "default") {
                        Text(agent.model)
                        Text("Thinking: ${agent.thinking}", color = Stone)
                    } else c.policy?.let { ModelDraftSummary(ModelDraft.policy(it)) }
                }
                if (c.conflict) {
                    Text(
                        "Your draft uses revision ${d.revision}. Compare it with the saved settings above.",
                        color = Apricot,
                    )
                    TextButton(onClick = { c.prepare(compare = true) }, enabled = editable) {
                        Text("Review my draft with the current revision")
                    }
                }
                if (d.kind == "default") {
                    Text("${agent.name}’s default", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Used for new conversations and work without a task choice. Existing history stays here.",
                        color = Stone,
                    )
                } else {
                    Text(
                        "Choose intelligence for work",
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Text(
                        "Allow $companionName to choose from this list when assigning a task to ${agent.name}.",
                        color = Stone,
                    )
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text("Automatic task choices", Modifier.weight(1f))
                        Switch(
                            d.automatic,
                            { value -> c.edit { it.copy(automatic = value) } },
                            enabled = editable,
                            modifier =
                                Modifier.semantics {
                                    contentDescription = "Automatic task choices for ${agent.name}"
                                },
                        )
                    }
                    ModelPolicyExplanation(companionName)
                }
                OutlinedTextField(
                    query,
                    { query = it },
                    label = { Text("Find a configured model") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                val visible =
                    c.models.filter {
                        query.isBlank() || (it.id + " " + it.name).contains(query, true)
                    }
                if (c.models.isEmpty() && !c.loading)
                    Text(
                        "No models are available. Check the server’s Pi sign-in and refresh.",
                        color = Stone,
                    )
                for (model in visible) {
                    val selected =
                        if (d.kind == "default") d.model == model.id else model.id in d.allowed
                    val eligible =
                        model.thinking.isNotEmpty() && (d.kind == "default" || model.taskCompatible)
                    SoftCard {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            if (d.kind == "default")
                                RadioButton(
                                    selected,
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
                                    enabled = editable && eligible,
                                    modifier =
                                        Modifier.semantics {
                                            contentDescription = "Use ${model.name} as the default"
                                        },
                                )
                            else
                                Checkbox(
                                    selected,
                                    { value ->
                                        c.edit {
                                            it.copy(
                                                allowed =
                                                    if (value)
                                                        it.allowed +
                                                            (model.id to
                                                                listOf(model.thinking.first()))
                                                    else it.allowed - model.id
                                            )
                                        }
                                    },
                                    enabled = editable && eligible,
                                    modifier =
                                        Modifier.semantics {
                                            contentDescription =
                                                "Allow ${model.name} for task choices"
                                        },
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
                        if (!eligible)
                            Text(
                                "Available for chat only, or thinking support is unknown.",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        if (d.kind == "default" && eligible && !model.taskCompatible)
                            Text(
                                "This model can be used in chat. It is unavailable for delegated task runs.",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        if (selected && eligible) {
                            Text(
                                if (d.kind == "default") "Thinking" else "Allowed thinking levels",
                                color = Stone,
                            )
                            for (row in model.thinking.chunked(3)) Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                for (level in row) FilterChip(
                                    if (d.kind == "default") d.thinking == level
                                    else level in d.allowed[model.id].orEmpty(),
                                    {
                                        c.edit {
                                            if (it.kind == "default") it.copy(thinking = level)
                                            else {
                                                val levels = it.allowed[model.id].orEmpty()
                                                val next =
                                                    if (level in levels) levels - level
                                                    else levels + level
                                                it.copy(
                                                    allowed =
                                                        if (next.isEmpty()) it.allowed - model.id
                                                        else it.allowed + (model.id to next)
                                                )
                                            }
                                        }
                                    },
                                    label = { Text(level) },
                                    enabled = editable,
                                )
                            }
                        }
                    }
                }
                if (d.kind == "default" && c.models.none { it.id == d.model })
                    Text(
                        "Draft model is unavailable: ${d.model}. Choose a configured model to save.",
                        color = Apricot,
                    )
                if (d.kind == "policy") {
                    val missing = d.allowed.filterKeys { id -> c.models.none { it.id == id } }
                    for ((id, levels) in missing) SoftCard {
                        Text("Unavailable: $id")
                        Text(levels.joinToString(), color = Stone)
                        TextButton(
                            onClick = { c.edit { it.copy(allowed = it.allowed - id) } },
                            enabled = editable,
                        ) {
                            Text("Remove unavailable choice")
                        }
                    }
                    Text("Limits for each task run", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "These also bound pinned and default task runs. Task-specific time and tool limits may be lower. Changing them affects future admissions; queued automatic work is checked again before it starts.",
                        color = Stone,
                    )
                    OutlinedTextField(
                        d.seconds,
                        { value -> c.edit { it.copy(seconds = value.take(8)) } },
                        label = { Text("Seconds · 30–7200") },
                        singleLine = true,
                        enabled = editable,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        d.tools,
                        { value -> c.edit { it.copy(tools = value.take(8)) } },
                        label = { Text("Tool calls · 1–200") },
                        singleLine = true,
                        enabled = editable,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        d.providerCalls,
                        { value -> c.edit { it.copy(providerCalls = value.take(8)) } },
                        label = { Text("Provider calls · 1–200") },
                        singleLine = true,
                        enabled = editable,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        "Context window, compaction and token capacity follow the selected model automatically. Time and call bounds prevent runaway loops.",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                d.problem(c.models)?.let { Text(it, color = Apricot) }
                Primary(
                    "Review model settings",
                    editable && !c.conflict && d.problem(c.models) == null,
                ) {
                    c.prepare()
                }
                TextButton(onClick = c::discard, enabled = editable) { Text("Use saved settings") }
                TextButton(onClick = { c.refresh() }, enabled = !c.busy) {
                    Text("Refresh models and settings")
                }
            }
        }
    }
}

@Composable
private fun ModelPolicyExplanation(companionName: String) {
    Text(
        "Your task pin takes priority, then $companionName’s approved task choice, then the executor’s default. An automatic choice cannot add tools or change another identity’s memory.",
        color = Stone,
        style = MaterialTheme.typography.bodySmall,
    )
}

@Composable
private fun ModelDraftSummary(d: ModelDraft) {
    if (d.kind == "default") {
        Text(d.model)
        Text("Thinking: ${d.thinking}", color = Stone)
    } else {
        Text(
            if (d.automatic) "Automatic choices on" else "Automatic choices off",
            color = if (d.automatic) Sage else Stone,
        )
        if (d.allowed.isEmpty()) Text("No automatic models allowed", color = Stone)
        d.allowed.forEach { (id, levels) ->
            Text(id + " · " + levels.joinToString(), style = MaterialTheme.typography.bodySmall)
        }
        Text(
            "${d.seconds}s · ${d.tools} tools · ${d.providerCalls} provider calls",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        Text(
            "Context window & token capacity managed by model",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
}

@Composable
internal fun RunModelBudgetContent(b: RunModelBudget) {
    Text("Intelligence: ${b.mode} · policy revision ${b.revision}", color = Stone)
    Text(
        "Thinking: requested ${b.requestedThinking} · effective ${b.effectiveThinking?:"not started"}",
        color = Stone,
    )
    Text(
        "${b.callsUsed}/${b.callsLimit} provider calls · ${b.outputUsed} output tokens used",
        color = Stone,
    )
    Text(
        "${b.seconds}s · ${b.tools} tools · context managed by model",
        color = Stone,
    )
    if (b.uncertain > 0)
        Text(
            "${b.uncertain} provider call(s) awaiting a reliable receipt.",
            color = Apricot,
        )
}
