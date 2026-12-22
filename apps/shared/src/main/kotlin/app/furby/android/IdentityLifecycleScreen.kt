package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

private data class LifecycleReview(val action: String, val state: AgentLifecycle)

@Composable
internal fun IdentityLifecycleScreen(vm: FurbyViewModel) {
    val s = vm.state
    val selected = s.profile ?: return
    val life =
        s.lifecycle?.takeIf { it.agent.id == selected.id && it.agent.revision == selected.revision }
    var review by remember(selected.id) { mutableStateOf<LifecycleReview?>(null) }
    var includeQueued by remember { mutableStateOf(false) }
    ScrollPage {
        BackTitle("Work & lifecycle", vm::back)
        Avatar(selected.look, 72.dp)
        Text(selected.name, style = MaterialTheme.typography.headlineMedium)
        Text(
            if (selected.role == "companion") "Main Companion" else "Minion · " + selected.status,
            color = Stone,
        )
        if (life == null) Text("Loading saved work…", color = Stone)
        else {
            SoftCard {
                Text("Current work", style = MaterialTheme.typography.titleMedium)
                Text(
                    "${life.running} running · ${life.stopping} stopping · ${life.queued} queued",
                    color = Stone,
                )
                Text(
                    "Stopping work can still settle an operation already dispatched. Its receipt stays in Run details.",
                    color = Stone,
                )
            }
            if (life.running + life.queued + life.stopping > 0)
                OutlinedButton(
                    onClick = {
                        includeQueued = false
                        review = LifecycleReview("stop", life)
                    },
                    enabled = !s.busy,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                ) {
                    Text("Stop work…")
                }
            if (selected.role == "minion") {
                val action =
                    when (selected.status) {
                        "active" -> "pause"
                        "paused" -> "resume"
                        else -> "restore"
                    }
                Button(
                    onClick = { review = LifecycleReview(action, life) },
                    enabled = !s.busy,
                    modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
                ) {
                    Text(
                        when (action) {
                            "pause" -> "Pause Minion…"
                            "resume" -> "Resume Minion…"
                            else -> "Restore Minion…"
                        }
                    )
                }
                if (selected.status != "archived")
                    TextButton(
                        onClick = { review = LifecycleReview("archive", life) },
                        enabled = !s.busy,
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) {
                        Text("Archive Minion…")
                    }
                Text(
                    "Pausing holds queued work. Archiving cancels that queue, requests a stop and keeps history, learning and appearance. Restore returns the Minion paused.",
                    color = Stone,
                )
                MinionDeletionControl(vm.minionDeletion, listOf(selected))
            }
        }
        TextButton(
            onClick = vm::loadLifecycle,
            enabled = !s.busy,
            modifier = Modifier.heightIn(min = 48.dp),
        ) {
            Text("Refresh work state")
        }
    }
    review?.let { frozen ->
        val target = frozen.state.agent
        val changed = selected.revision != target.revision
        val title =
            when (frozen.action) {
                "pause" -> "Pause ${target.name}?"
                "resume" -> "Resume ${target.name}?"
                "restore" -> "Restore ${target.name}?"
                "archive" -> "Archive ${target.name}?"
                else -> "Stop ${target.name}’s work?"
            }
        AlertDialog(
            onDismissRequest = { review = null },
            title = { Text(title) },
            text = {
                Column(
                    Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        when (frozen.action) {
                            "pause" ->
                                "New work and queued starts are held. Tool access is suspended. Current work may finish; Stop work is a separate control."
                            "resume" ->
                                "Queued work may start using its saved configuration and current permissions."
                            "restore" ->
                                "The profile, history, learning and look remain intact. The Minion returns paused; Resume is a separate step. Cancelled work stays cancelled."
                            "archive" ->
                                "Queued work is cancelled and current work receives a stop request. Already dispatched operations may finish and keep their receipts. The profile, history, learning, files and look are retained."
                            else ->
                                "Stops work active when the server accepts this request. Already dispatched operations may finish; review their receipts. Identity status stays ${target.status}."
                        }
                    )
                    Text(
                        "At review: ${frozen.state.running} running · ${frozen.state.stopping} stopping · ${frozen.state.queued} queued",
                        color = Stone,
                    )
                    if (frozen.action == "stop")
                        Row(
                            Modifier.fillMaxWidth()
                                .toggleable(
                                    value = includeQueued,
                                    role = Role.Checkbox,
                                    onValueChange = { includeQueued = it },
                                )
                                .padding(vertical = 8.dp)
                        ) {
                            Checkbox(checked = includeQueued, onCheckedChange = null)
                            Text(
                                "Also cancel work queued when this request is accepted",
                                Modifier.weight(1f).padding(start = 8.dp),
                            )
                        }
                    if (changed)
                        Text(
                            "This identity changed. Close this review and refresh before continuing.",
                            color = MaterialTheme.colorScheme.error,
                        )
                }
            },
            confirmButton = {
                TextButton(
                    enabled =
                        !changed &&
                            !s.busy &&
                            (frozen.action != "stop" ||
                                includeQueued ||
                                frozen.state.running + frozen.state.stopping > 0),
                    onClick = {
                        review = null
                        if (frozen.action == "stop") vm.stopIdentity(target, includeQueued)
                        else
                            vm.setLifecycle(
                                target,
                                when (frozen.action) {
                                    "pause",
                                    "restore" -> "paused"
                                    "resume" -> "active"
                                    else -> "archived"
                                },
                            )
                    },
                ) {
                    Text(
                        when (frozen.action) {
                            "pause" -> "Pause"
                            "resume" -> "Resume"
                            "restore" -> "Restore paused"
                            "archive" -> "Archive"
                            else -> "Request stop"
                        }
                    )
                }
            },
            dismissButton = { TextButton(onClick = { review = null }) { Text("Keep as is") } },
        )
    }
}
