package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.LocalDate

@Composable
internal fun DebugHistoryScreen(vm: FurbyViewModel) {
    val c = vm.debugHistory
    var exportPath by rememberSaveable { mutableStateOf<String?>(null) }
    val destination =
        rememberSavePicker("application/x-ndjson") { uri ->
            val path = exportPath
            if (uri != null && path != null) c.save(uri, path)
            exportPath = null
        }
    DebugHistoryContent(c, vm.state.agents, vm::back, vm::openRun) { file ->
        exportPath = file.absolutePath
        destination.launch("furby-debug-${LocalDate.now()}.jsonl")
    }
}

@Composable
internal fun DebugHistoryContent(
    c: DebugHistoryController,
    agents: List<Agent>,
    back: () -> Unit,
    openRun: (String) -> Unit,
    save: (java.io.File) -> Unit,
) {
    var scopeMenu by remember { mutableStateOf(false) }
    val entry = c.selected
    val local = c.selectedPhone
    Column(Modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
            BackTitle("Debug history", back)
        }
        if (c.loading || c.phoneLoading || c.checking || c.exporting || c.saving)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.error?.let {
            Text(it, Modifier.padding(horizontal = 16.dp), color = MaterialTheme.colorScheme.error)
        }
        c.notice?.let {
            Text(
                it,
                Modifier.padding(horizontal = 16.dp),
                color = Sage,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (entry != null || local != null)
            ScrollPage {
                Text(
                    entry?.agentName ?: local!!.agentName,
                    style = MaterialTheme.typography.titleLarge,
                )
                Text(
                    (entry?.kind ?: local!!.kind) +
                        " · " +
                        (entry?.status
                            ?: if (local!!.accepted) "gateway accepted"
                            else local.latest?.state ?: "recorded"),
                    color = Stone,
                )
                Text(
                    entry?.at ?: local!!.createdAt,
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                SelectionContainer { Text(entry?.text ?: local!!.text) }
                Text(
                    "Request · " + (entry?.requestKey ?: local?.requestKey ?: "legacy input"),
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                Text(
                    "Thread · " + (entry?.threadId ?: local!!.threadId),
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                val task = entry?.raw?.optionalText("taskId") ?: local?.taskId
                task?.let {
                    Text("Task · $it", color = Stone, style = MaterialTheme.typography.bodySmall)
                }
                val files =
                    entry?.raw?.optJSONArray("attachmentVersionIds")?.let { a ->
                        (0 until a.length()).map { a.getString(it) }
                    } ?: local?.attachmentIds.orEmpty()
                for (file in files) Text(
                    "File version · $file",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                (entry?.raw?.optionalText("voiceSourceId") ?: local?.voiceId)?.let {
                    Text(
                        "Voice source · $it",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                if (entry != null) {
                    val original = entry.raw.getString("agentNameAtSend")
                    if (original != entry.agentName)
                        Text(
                            "Recipient at send · $original",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    c.observedAt?.let {
                        Text(
                            "Status checked · $it",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
                val run = entry?.runId ?: local?.runId
                run?.let { Primary("Open saved run") { openRun(it) } }
                if (entry != null) {
                    entry.raw.optionalText("requestedModel")?.let {
                        Text(
                            "Requested model · $it",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    entry.raw.optionalText("effectiveModel")?.let {
                        Text(
                            "Used model · $it",
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    entry.raw.optionalText("error")?.let {
                        Text(it, color = MaterialTheme.colorScheme.error)
                    }
                    for (target in entry.raw.getJSONArray("targets").items { it }) TextButton(
                        onClick = { openRun(target.getString("id")) }
                    ) {
                        Text(target.getString("status") + " · " + target.getString("id"))
                    }
                }
                if (local != null) {
                    if (!local.accepted)
                        Primary("Check gateway acceptance", !c.checking) {
                            c.checkAcceptance(local)
                        }
                    for (target in local.targets) TextButton(onClick = { openRun(target) }) {
                        Text("Target run · $target")
                    }
                    Text("Transport attempts", style = MaterialTheme.typography.titleMedium)
                    if (local.confirmedAt != null)
                        Text(
                            "Canonical acceptance checked · " + local.confirmedAt,
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                    for (attempt in local.attempts) SoftCard {
                        Text(
                            attempt.state.replace('-', ' '),
                            style = MaterialTheme.typography.titleMedium,
                        )
                        Text(
                            attempt.startedAt,
                            color = Stone,
                            style = MaterialTheme.typography.bodySmall,
                        )
                        attempt.httpStatus?.let { Text("HTTP $it", color = Stone) }
                        attempt.errorKind?.let { Text(it, color = Stone) }
                        if (attempt.state == "unconfirmed")
                            Text(
                                "No receipt was retained for this attempt. This does not prove the gateway rejected the request.",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                    }
                }
            }
        else {
            Row(
                Modifier.padding(horizontal = 16.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(
                    c.tab == "server",
                    { c.chooseTab("server") },
                    label = { Text("Server inputs") },
                )
                FilterChip(
                    c.tab == "phone",
                    { c.chooseTab("phone") },
                    label = { Text("Device attempts") },
                )
                Box {
                    TextButton(
                        onClick = { scopeMenu = true },
                        enabled = !c.exporting && !c.saving,
                    ) {
                        Text(
                            if (c.agentId == null) "Everyone"
                            else agents.find { it.id == c.agentId }?.name ?: "This identity",
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    DropdownMenu(scopeMenu, { scopeMenu = false }) {
                        DropdownMenuItem(
                            text = { Text("Everyone") },
                            onClick = {
                                scopeMenu = false
                                c.enter(null, c.tab == "phone")
                            },
                        )
                        for (agent in agents) DropdownMenuItem(
                            text = { Text(agent.name) },
                            onClick = {
                                scopeMenu = false
                                c.enter(agent.id, c.tab == "phone")
                            },
                        )
                    }
                }
            }
            LazyColumn(
                Modifier.weight(1f).fillMaxWidth(),
                contentPadding = PaddingValues(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item {
                    Text(
                        if (c.tab == "phone")
                            "Attempts recorded on this device since the logging update. Gateway acceptance and a lost reply are different states."
                        else
                            "Saved owner messages, guidance and Stop commands. Earlier unrecorded Stop text cannot be recovered.",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                if (c.tab == "server") {
                    if (!c.supported)
                        item {
                            Text(
                                "This gateway needs an update for the unified history view. Device attempts remain available.",
                                color = Stone,
                            )
                        }
                    else if (c.entries.isEmpty() && !c.loading)
                        item { Text("No saved inputs on this page.", color = Stone) }
                    items(c.entries, key = { it.id }) { item ->
                        SoftCard(onClick = { c.inspect(item) }) {
                            Text(
                                item.agentName + " · " + item.kind,
                                style = MaterialTheme.typography.labelLarge,
                            )
                            Text(item.text, maxLines = 3, overflow = TextOverflow.Ellipsis)
                            Text(
                                item.status + " · " + item.at,
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                } else {
                    if (c.phoneInputs.isEmpty() && !c.phoneLoading)
                        item { Text("No device attempts on this page.", color = Stone) }
                    items(c.phoneInputs, key = { it.row }) { item ->
                        SoftCard(onClick = { c.inspect(item) }) {
                            Text(
                                item.agentName + " · " + item.kind,
                                style = MaterialTheme.typography.labelLarge,
                            )
                            Text(item.text, maxLines = 3, overflow = TextOverflow.Ellipsis)
                            Text(
                                (if (item.accepted) "Gateway accepted"
                                else item.latest?.state ?: "Recorded") +
                                    " · " +
                                    item.attempts.size +
                                    " attempt(s)",
                                color = Stone,
                                style = MaterialTheme.typography.bodySmall,
                            )
                        }
                    }
                }
                item {
                    Row {
                        TextButton(onClick = c::latest, enabled = !c.loading && !c.phoneLoading) {
                            Text("Latest")
                        }
                        TextButton(
                            onClick = c::older,
                            enabled =
                                !c.loading &&
                                    !c.phoneLoading &&
                                    (if (c.tab == "phone") c.phoneNext != null else c.next != null),
                        ) {
                            Text("Earlier inputs")
                        }
                    }
                }
                item {
                    HorizontalDivider()
                    Text("Private export", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Includes private conversation text. Exports remain on this device until you choose a destination.",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    if (c.exporting) {
                        Text("Preparing · " + c.exportCount + " records", color = Stone)
                        TextButton(onClick = c::cancelExport) { Text("Cancel export") }
                    } else {
                        Primary("Prepare combined export", c.supported && !c.saving) {
                            c.prepareExport(true)
                        }
                        TextButton(onClick = { c.prepareExport(false) }, enabled = !c.saving) {
                            Text("Device attempts only")
                        }
                    }
                    c.prepared?.let { file ->
                        Primary("Save private export", !c.saving && !c.exporting) { save(file) }
                    }
                    TextButton(
                        onClick = { c.reviewClear = true },
                        enabled = !c.exporting && !c.saving,
                    ) {
                        Text("Clear device attempt history")
                    }
                }
            }
        }
    }
    if (c.reviewClear)
        AlertDialog(
            onDismissRequest = { c.reviewClear = false },
            title = { Text("Clear this device’s attempts?") },
            text = {
                Text(
                    "This removes local attempt records, including unconfirmed inputs that may not exist on the server. Accepted server history stays. Export first if you need these device records."
                )
            },
            confirmButton = {
                TextButton(onClick = c::clearPhone) { Text("Clear device history") }
            },
            dismissButton = {
                TextButton(onClick = { c.reviewClear = false }) { Text("Keep history") }
            },
        )
}
