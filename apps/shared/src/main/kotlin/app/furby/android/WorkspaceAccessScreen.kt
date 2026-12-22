package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import org.json.JSONArray
import org.json.JSONObject

private fun expiryLabel(value: Long?) =
    value?.let {
        DateTimeFormatter.ofPattern("MMM d, h:mm a")
            .withZone(ZoneId.systemDefault())
            .format(Instant.ofEpochMilli(it))
    } ?: "Until revoked"

@Composable
internal fun WorkspaceAccessScreen(vm: FurbyViewModel) {
    val s = vm.state
    val agent = s.profile ?: return
    var source by rememberSaveable(agent.id) { mutableStateOf(agent.id) }
    var path by rememberSaveable(agent.id) { mutableStateOf(".") }
    var scope by rememberSaveable(agent.id) { mutableStateOf("directory") }
    var read by rememberSaveable(agent.id) { mutableStateOf(true) }
    var list by rememberSaveable(agent.id) { mutableStateOf(true) }
    var write by rememberSaveable(agent.id) { mutableStateOf(false) }
    var maxBytes by rememberSaveable(agent.id) { mutableIntStateOf(131072) }
    var hours by rememberSaveable(agent.id) { mutableIntStateOf(0) }
    var expiry by rememberSaveable(agent.id) { mutableStateOf<Long?>(null) }
    var delegates by rememberSaveable(agent.id) { mutableStateOf(arrayListOf<String>()) }
    var review by remember { mutableStateOf(false) }
    var revoke by remember { mutableStateOf<WorkspaceGrant?>(null) }
    var chooseSource by remember { mutableStateOf(false) }
    var history by rememberSaveable(agent.id) { mutableStateOf(false) }
    val operations =
        listOfNotNull(
            if (list && scope == "directory") "list" else null,
            if (read) "read" else null,
            if (write) "write" else null,
        )
    val owner = s.agents.find { it.id == source }
    val grants = s.grants.filter { it.agentId == agent.id && (history || it.status == "active") }
    ScrollPage {
        BackTitle(agent.name + "’s access", vm::back)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Avatar(agent.look, 58.dp)
            Spacer(Modifier.width(14.dp))
            Column {
                Text(agent.name, style = MaterialTheme.typography.titleLarge)
                Text(
                    if (agent.role == "companion") "Main Companion"
                    else "Minion · reports to " + s.companion?.name,
                    color = Stone,
                )
            }
        }
        Text("Workspace files", style = MaterialTheme.typography.titleMedium)
        if (agent.status == "paused")
            Text("Paused · saved access takes effect when this Minion resumes", color = Stone)
        Text(
            if (agent.role == "minion")
                "Choose the files and operations " +
                    agent.name +
                    " may use. " +
                    s.companion?.name +
                    " can allocate narrower access within these limits."
            else "Choose file access and which Minions may receive a narrower grant.",
            color = Stone,
        )
        if (grants.isEmpty()) Text("No active workspace access", color = Stone)
        for (grant in grants) SoftCard {
            Text(
                (if (grant.scope == "file") "File · " else "Folder · ") +
                    (s.agents.find { it.id == grant.resourceAgentId }?.name ?: "Workspace") +
                    " / " +
                    (if (grant.path == ".") "Entire workspace" else grant.path),
                style = MaterialTheme.typography.titleMedium,
            )
            Text(grant.operations.joinToString(" · ") + " · " + grant.status, color = Stone)
            Text(
                (grant.maxBytes / 1024).toString() +
                    " KiB per file · " +
                    expiryLabel(grant.expiresAt),
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            if (grant.delegableTo.isNotEmpty())
                Text(
                    "May delegate to " +
                        grant.delegableTo
                            .mapNotNull { id -> s.agents.find { it.id == id }?.name }
                            .joinToString(),
                    color = Stone,
                )
            if (grant.status != "revoked")
                TextButton(onClick = { revoke = grant }) { Text("Revoke access") }
        }
        TextButton(onClick = { history = !history }) {
            Text(if (history) "Hide inactive access" else "Show access history")
        }
        HorizontalDivider(color = Graphite)
        Text("Choose allowed files", style = MaterialTheme.typography.titleLarge)
        OutlinedButton(onClick = { chooseSource = true }, modifier = Modifier.fillMaxWidth()) {
            Text("Workspace · " + (owner?.name ?: "Choose"))
        }
        Row {
            for ((value, label) in
                listOf("directory" to "Folder", "file" to "One file")) FilterChip(
                scope == value,
                { scope = value },
                label = { Text(label) },
                modifier = Modifier.padding(end = 8.dp),
            )
        }
        OutlinedTextField(
            path,
            { path = it },
            Modifier.fillMaxWidth(),
            label = { Text(if (scope == "directory") "Folder path" else "File path") },
            supportingText = { Text("Use . for this workspace, or a relative path inside it.") },
            singleLine = true,
        )
        if (scope == "directory") AccessChoice("List folder contents", list) { list = it }
        AccessChoice("Read text files", read) { read = it }
        AccessChoice("Create or change text files", write) { write = it }
        Text("File limit", style = MaterialTheme.typography.titleMedium)
        Row {
            for (size in listOf(32768, 131072)) FilterChip(
                maxBytes == size,
                { maxBytes = size },
                label = { Text("${size/1024} KiB") },
                modifier = Modifier.padding(end = 8.dp),
            )
        }
        Text("Expires", style = MaterialTheme.typography.titleMedium)
        FlowRow {
            for ((value, label) in
                listOf(0 to "Until revoked", 1 to "1 hour", 24 to "24 hours")) FilterChip(
                hours == value,
                {
                    hours = value
                    expiry = if (value == 0) null else System.currentTimeMillis() + value * 3600000L
                },
                label = { Text(label) },
                modifier = Modifier.padding(end = 6.dp),
            )
        }
        if (agent.role == "companion") {
            Text("May delegate to", style = MaterialTheme.typography.titleMedium)
            for (minion in
                s.agents.filter { it.role == "minion" && it.status == "active" }) AccessChoice(
                minion.name,
                minion.id in delegates,
            ) { checked ->
                delegates = ArrayList(if (checked) delegates + minion.id else delegates - minion.id)
            }
        }
        Text(
            "Memory stays separate. Service connections and shell access are configured separately when available.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        if (s.pendingAccess)
            TextButton(onClick = { vm.saveAccess(null, true) }, enabled = !s.busy) {
                Text("Retry saved access change")
            }
        Button(
            onClick = { review = true },
            enabled =
                operations.isNotEmpty() &&
                    path.isNotBlank() &&
                    !s.busy &&
                    agent.status != "archived",
            modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp),
        ) {
            Text("Review access")
        }
    }
    if (chooseSource)
        AlertDialog(
            onDismissRequest = { chooseSource = false },
            title = { Text("Choose workspace") },
            text = {
                Column(Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState())) {
                    for (candidate in s.agents.filter { it.status != "archived" }) TextButton(
                        onClick = {
                            source = candidate.id
                            chooseSource = false
                        }
                    ) {
                        Text(
                            candidate.name +
                                if (candidate.id == agent.id) " · own workspace" else ""
                        )
                    }
                }
            },
            confirmButton = { TextButton(onClick = { chooseSource = false }) { Text("Cancel") } },
        )
    if (review)
        AlertDialog(
            onDismissRequest = { review = false },
            title = { Text("Review workspace access") },
            text = {
                Column(
                    Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        agent.name +
                            " may " +
                            operations.joinToString() +
                            " in " +
                            (owner?.name ?: "the selected workspace") +
                            " / " +
                            path
                    )
                    Text(
                        if (scope == "file") "Scope: one file" else "Scope: folder and its contents"
                    )
                    Text("${maxBytes/1024} KiB per file · " + expiryLabel(expiry))
                    if (agent.role == "companion" && delegates.isNotEmpty())
                        Text(
                            "May delegate within these limits to " +
                                delegates
                                    .mapNotNull { id -> s.agents.find { it.id == id }?.name }
                                    .joinToString()
                        )
                }
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val body =
                            JSONObject()
                                .put("agentId", agent.id)
                                .put("resourceAgentId", source)
                                .put("path", path.trim())
                                .put("scope", scope)
                                .put("operations", JSONArray(operations))
                                .put("maxBytes", maxBytes)
                                .put("expiresAt", expiry ?: JSONObject.NULL)
                                .put(
                                    "delegableTo",
                                    JSONArray(
                                        if (agent.role == "companion") delegates
                                        else emptyList<String>()
                                    ),
                                )
                        review = false
                        vm.saveAccess(body)
                    }
                ) {
                    Text("Save access")
                }
            },
            dismissButton = { TextButton(onClick = { review = false }) { Text("Keep editing") } },
        )
    revoke?.let { grant ->
        AlertDialog(
            onDismissRequest = { revoke = null },
            title = { Text("Revoke this access?") },
            text = {
                Text(
                    "Future file calls will stop. An already dispatched write may finish and keeps its saved receipt."
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        revoke = null
                        vm.revokeAccess(grant)
                    }
                ) {
                    Text("Revoke access")
                }
            },
            dismissButton = { TextButton(onClick = { revoke = null }) { Text("Keep access") } },
        )
    }
}

@Composable
private fun AccessChoice(label: String, selected: Boolean, change: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 48.dp)
            .toggleable(selected, role = Role.Checkbox, onValueChange = change),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(selected, null)
        Text(label)
    }
}
