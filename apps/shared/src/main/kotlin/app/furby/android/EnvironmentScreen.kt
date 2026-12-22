package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp

@Composable
internal fun EnvironmentScreen(vm: FurbyViewModel) {
    EnvironmentContent(vm.environment, vm.state.agents, vm::back)
}

@Composable
internal fun EnvironmentContent(c: EnvironmentController, agents: List<Agent>, back: () -> Unit) {
    val context = LocalPlatformContext.current
    val form = c.form
    // Service values never use rememberSaveable, preferences, navigation state or ordinary chat.
    var value by remember(form?.id, c.pending?.body?.optString("requestKey")) { mutableStateOf("") }
    var name by remember(form) { mutableStateOf(form?.name.orEmpty()) }
    var label by remember(form) { mutableStateOf(form?.label.orEmpty()) }
    if (form != null) ProtectPrivateSettings()
    DisposableEffect(form?.id) { onDispose { value = "" } }
    val target = agents.find { it.id == c.agentId }
    val owner = agents.find { it.id == c.ownerId }
    val root = c.agentId == c.ownerId
    fun identity(id: String?) = agents.find { it.id == id }?.name ?: "Companion"
    ScrollPage {
        BackTitle(if (form != null) "Protected key entry" else "API keys & environment", back)
        if (c.loading || c.busy)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Sage) }
        if (form != null) {
            Text(
                if (form.revision == 0) "Add a service key" else "Replace saved key",
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                if (form.agentId == c.ownerId) "Held by " + identity(c.ownerId)
                else "For " + identity(form.agentId) + " · also held by " + identity(c.ownerId),
                color = Stone,
            )
            Text(
                "The value goes directly to protected server storage. It is never added to chat, memory or debug logs.",
                color = Stone,
            )
            OutlinedTextField(
                name,
                { name = it },
                label = { Text("Environment variable") },
                singleLine = true,
                enabled = !c.busy && form.revision == 0 && c.pending == null,
                modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false),
            )
            OutlinedTextField(
                label,
                { label = it },
                label = { Text("Service label") },
                singleLine = true,
                enabled = !c.busy && c.pending == null,
                modifier = Modifier.fillMaxWidth(),
            )
            OutlinedTextField(
                value,
                { value = it },
                label = {
                    Text(if (form.revision == 0) "API key or secret value" else "New secret value")
                },
                singleLine = true,
                visualTransformation = PasswordVisualTransformation(),
                keyboardOptions =
                    KeyboardOptions(
                        keyboardType = KeyboardType.Password,
                        autoCorrectEnabled = false,
                    ),
                enabled = !c.busy,
                modifier = Modifier.fillMaxWidth(),
            )
            Text(
                "Saving does not grant new tools. Replacing a key updates its existing Minion access. Keys added through a Minion are automatically held by the Companion too.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
            Primary(
                "Save key",
                !c.busy &&
                    !c.blocked &&
                    name.matches(Regex("[A-Z][A-Z0-9_]{0,95}")) &&
                    label.isNotBlank() &&
                    label.length <= 120 &&
                    value.isNotBlank() &&
                    value.toByteArray().size <= 8192,
            ) {
                val secret = value
                value = ""
                c.save(name, label, secret)
            }
            if (c.pending != null)
                TextButton(
                    onClick = {
                        value = ""
                        c.abandon()
                    },
                    enabled = !c.busy,
                ) {
                    Text("Cancel unaccepted change")
                }
        } else if (c.review != null) {
            val review = c.review!!
            val entry = (c.entries + c.ownerChoices).find { it.id == review.entryId }
            Text(
                when (review.action) {
                    "share" -> "Share with " + identity(review.body.optionalText("agentId"))
                    "unshare" ->
                        "Remove " + identity(review.body.optionalText("agentId")) + "’s access"
                    else -> "Remove source key"
                },
                style = MaterialTheme.typography.titleLarge,
            )
            Text(entry?.label ?: "Saved service key")
            Text(entry?.name.orEmpty(), color = Stone)
            Text(
                if (review.action == "remove")
                    "The Companion and every Minion lose future access to this source key. A dispatched operation may already have used it."
                else
                    "The Companion keeps the source key. Minions receive only their own reviewed access; siblings do not inherit it.",
                color = Stone,
            )
            Primary("Confirm", !c.busy && !c.blocked, c::confirm)
        } else {
            Text(
                (target?.name ?: "This identity") + "’s service access",
                style = MaterialTheme.typography.titleLarge,
            )
            Text(
                if (root)
                    "The Companion holds all keys, including keys added through a Minion, and can share them downward."
                else
                    (owner?.name ?: "The Companion") +
                        " holds every key here too. Other Minions do not get access automatically.",
                color = Stone,
            )
            if (c.pending != null)
                SoftCard {
                    Text("Check the saved change", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Recover its receipt without storing or replaying a secret value.",
                        color = Stone,
                    )
                    Primary("Check receipt", !c.busy, c::recover)
                    TextButton(onClick = c::abandon, enabled = !c.busy) {
                        Text("Cancel unaccepted change")
                    }
                }
            if (c.requests.isNotEmpty())
                Text("Setup requests", style = MaterialTheme.typography.titleMedium)
            for (request in c.requests) SoftCard {
                Text(request.label, style = MaterialTheme.typography.titleMedium)
                Text(identity(request.agentId) + " · " + request.name, color = Stone)
                Text(request.purpose)
                val existing = (c.entries + c.ownerChoices).find { it.name == request.name }
                if (existing != null && request.agentId != c.ownerId)
                    Primary("Share saved key", !c.busy && c.pending == null && !c.blocked) {
                        c.prepare(existing, "share", request.agentId)
                    }
                else
                    Primary("Enter key securely", !c.busy && c.pending == null && !c.blocked) {
                        c.add(request)
                    }
                TextButton(
                    onClick = { c.dismiss(request) },
                    enabled = !c.busy && c.pending == null,
                ) {
                    Text("Not now")
                }
            }
            if (c.entries.isEmpty() && !c.loading)
                Text(
                    if (root) "No service keys saved." else "No keys shared with this Minion.",
                    color = Stone,
                )
            for (entry in c.entries) SoftCard {
                Text(entry.label, style = MaterialTheme.typography.titleMedium)
                Text(entry.name, color = Stone)
                Text("•••••••• · saved on server", style = MaterialTheme.typography.bodySmall)
                if (root) {
                    Text(
                        if (entry.sharedWith.isEmpty()) "Companion only"
                        else "Shared with " + entry.sharedWith.joinToString { identity(it) },
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    for (minion in
                        agents.filter {
                            it.role == "minion" && it.status != "archived"
                        }) TextButton(
                        onClick = {
                            c.prepare(
                                entry,
                                if (minion.id in entry.sharedWith) "unshare" else "share",
                                minion.id,
                            )
                        },
                        enabled =
                            !c.busy &&
                                c.pending == null &&
                                !c.blocked &&
                                (minion.status == "active" || minion.id in entry.sharedWith),
                    ) {
                        Text(
                            if (minion.id in entry.sharedWith) "Remove " + minion.name + "’s access"
                            else "Share with " + minion.name
                        )
                    }
                    TextButton(
                        onClick = { c.prepare(entry, "remove") },
                        enabled = !c.busy && c.pending == null && !c.blocked,
                    ) {
                        Text("Remove source key")
                    }
                } else
                    TextButton(
                        onClick = { c.prepare(entry, "unshare", c.agentId) },
                        enabled = !c.busy && c.pending == null && !c.blocked,
                    ) {
                        Text("Remove this Minion’s access")
                    }
                TextButton(
                    onClick = { c.replace(entry) },
                    enabled = !c.busy && c.pending == null && !c.blocked,
                ) {
                    Text("Replace key")
                }
            }
            if (!root)
                for (entry in
                    c.ownerChoices.filter { candidate ->
                        c.entries.none { it.id == candidate.id }
                    }) TextButton(
                    onClick = { c.prepare(entry, "share", c.agentId) },
                    enabled = !c.busy && c.pending == null && !c.blocked,
                ) {
                    Text("Use Companion key · " + entry.label)
                }
            Primary("Add a service key", !c.busy && !c.loading && c.pending == null && !c.blocked) {
                c.add()
            }
            if (!root)
                Text(
                    "Shared keys do not enable shell or MCP for a Minion. Only an implemented scoped service operation can consume them.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            TextButton(onClick = c::refresh, enabled = !c.busy) { Text("Refresh service access") }
        }
    }
}
