package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
internal fun ConnectionsScreen(vm: FurbyViewModel) {
    if ("connections-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Connections", vm::back)
            Text("Update the server to manage app-local native MCP connections.", color = Stone)
        }
        return
    }
    val context = LocalPlatformContext.current
    ConnectionContent(
        vm.connections,
        vm.state.companion,
        vm::back,
        open = { url ->
            val uri = PlatformUri.parse(url)
            if (
                uri.scheme == "https" ||
                    uri.scheme == "http" && uri.host in listOf("127.0.0.1", "localhost", "[::1]")
            )
                try {
                    context.openUrl(uri.toString())
                } catch (_: Exception) {
                    vm.connections.browserUnavailable()
                }
        },
        gmail =
            if ("gmail-auth-v1" in vm.state.features) {
                { vm.openScreen("gmail") }
            } else null,
    )
}

@Composable
internal fun ConnectionContent(
    c: ConnectionController,
    companion: Agent?,
    back: () -> Unit,
    open: (String) -> Unit,
    gmail: (() -> Unit)? = null,
) {
    ScrollPage { ConnectionPanel(c, companion, back, open, gmail) }
}

@Composable
internal fun ConnectionPanel(
    c: ConnectionController,
    companion: Agent?,
    back: () -> Unit,
    open: (String) -> Unit,
    gmail: (() -> Unit)? = null,
    inline: Boolean = false,
    hideManagedComposio: Boolean = false,
) {
    ProtectPrivateSettings()
    var advanced by
        remember(c.view, c.editingId) {
            mutableStateOf(
                c.view == "import" ||
                    runCatching { JSONObject(c.draftJson).has("command") }.getOrDefault(false)
            )
        }
    var callback by
        remember(c.view, c.operation?.id, c.operation?.prompt?.id) { mutableStateOf("") }
    val selected = c.selected
    val op = c.operation
    val review = c.review
    key(c.view, c.selectedId, c.editingId) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (!inline)
                BackTitle(if (c.view == "review") "Review connection" else "Connections", back)
            if (!inline)
                Text("Connect once. Review access.", style = MaterialTheme.typography.headlineSmall)
            Text("Sign in on this device, then choose what your Companion can use.", color = Stone)
            c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            c.notice?.let { Text(it, color = Sage) }
            if (c.loading || c.busy || c.inputSending)
                LinearProgressIndicator(
                    Modifier.fillMaxWidth(),
                    color = Apricot,
                    trackColor = Graphite,
                )
            c.pending?.let { pending ->
                SoftCard {
                    Text("Change needs a receipt", style = MaterialTheme.typography.titleMedium)
                    Text(pending.label)
                    Text(pending.connectionId ?: "Explicit connection import", color = Stone)
                    Text(
                        "This exact reviewed request is kept. Reconnecting does not send it again.",
                        color = Stone,
                    )
                    Primary("Recover connection change", !c.busy && !c.blocked, c::retry)
                }
            }
            if (op?.active == true && c.view != "operation")
                TextButton(onClick = c::openOperation) {
                    Text(
                        "Continue ${op.kind} · " +
                            (c.connections.find { it.id == op.connectionId }?.name
                                ?: op.connectionId)
                    )
                }
            when (c.view) {
                "edit",
                "import" -> {
                    Text(
                        if (c.view == "import") "Import native Pi configuration"
                        else if (c.editingId == null) "Add a connection"
                        else "Edit saved connection",
                        style = MaterialTheme.typography.titleLarge,
                    )
                    if (c.view != "import")
                        OutlinedTextField(
                            c.draftName,
                            { c.editFields(name = it) },
                            label = { Text("Connection name") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !c.busy && c.pending == null,
                        )
                    Text(
                        if (c.view == "import")
                            "Paste a native mcpServers object. Imported commands are data until you explicitly start discovery."
                        else
                            "Use a native HTTPS URL or advanced stdio configuration. Save is inactive; it does not connect or execute a command.",
                        color = Stone,
                    )
                    if (advanced)
                        OutlinedTextField(
                            c.draftJson,
                            { c.editFields(json = it) },
                            label = {
                                Text(
                                    if (c.view == "import") "Pi mcpServers JSON"
                                    else "Native Pi server JSON"
                                )
                            },
                            minLines = 5,
                            maxLines = 12,
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !c.busy && c.pending == null,
                        )
                    else
                        OutlinedTextField(
                            runCatching { JSONObject(c.draftJson).optString("url") }
                                .getOrDefault(""),
                            { value ->
                                val config = runCatching {
                                    JSONObject(c.draftJson)
                                }
                                    .getOrElse { JSONObject().put("type", "http") }
                                c.editFields(json = config.put("url", value).toString())
                            },
                            label = { Text("Service URL (HTTPS MCP)") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            enabled = !c.busy && c.pending == null,
                        )
                    if (c.view != "import")
                        TextButton(onClick = { advanced = !advanced }) {
                            Text(if (advanced) "Use service URL" else "Advanced configuration")
                        }
                    Text(
                        "Use environment references in credential fields. Do not put keys, passwords or callback URLs in command arguments or configuration. Referenced environment values are configured privately on the server.",
                        color = Stone,
                    )
                    Primary(
                        "Validate and review configuration",
                        !c.busy && c.pending == null && !c.blocked && c.draftJson.isNotBlank(),
                    ) {
                        c.prepare(if (c.view == "import") "import" else "save")
                    }
                }
                "review" ->
                    if (review != null) {
                        Text(review.label, style = MaterialTheme.typography.titleLarge)
                        selected?.let { ConnectionSummary(it) }
                        Text("Exact proposed request", style = MaterialTheme.typography.titleMedium)
                        Text(
                            JSONObject(review.body).toString(2),
                            style = MaterialTheme.typography.bodySmall,
                        )
                        when (review.kind) {
                            "save",
                            "import" ->
                                Text(
                                    "Saves these explicit configurations inactive and clears replaced access. No process, transport, login or tool is started.",
                                    color = Stone,
                                )
                            "discover" ->
                                Text(
                                    "Starts the configured transport in a bounded native worker for up to 30 seconds. A local command runs with the server user’s OS permissions and inherited environment. Remote servers receive configured credentials. This lists metadata only and sends no model request.",
                                    color = Stone,
                                )
                            "login",
                            "logout" ->
                                Text(
                                    "This account operation suspends standing access. A fresh discovery and owner access review are required afterward. Login is bounded to five minutes; cancellation cannot undo an exchange already completed. Local logout does not revoke the remote provider account.",
                                    color = Stone,
                                )
                            "access" ->
                                Text(
                                    "Only ${companion?.name?:"the main Companion"}, in an owner interactive coding session, may use these exact tools/URIs and exposure modes. Minions, delegated threads, peers and schedules do not inherit native MCP. Tool hints are metadata, not a security guarantee.",
                                    color = Stone,
                                )
                            else ->
                                Text(
                                    "Prevents future calls and stops this connection’s control worker. History is retained. An in-flight remote effect may already have happened.",
                                    color = Stone,
                                )
                        }
                        selected?.config?.optJSONObject("auth")?.optionalText("provider")?.let {
                            Text(
                                "Provider credential forwarding: this sends the $it model-provider credential to this configured server.",
                                color = Apricot,
                            )
                        }
                        val expected = JSONObject(review.body).getInt("revision")
                        val current =
                            if (review.kind in listOf("discover", "login", "logout"))
                                selected?.revision
                            else c.revision
                        if (current != expected)
                            Text(
                                "Saved connections changed. Go back, compare the current settings and review again.",
                                color = Apricot,
                            )
                        Text("Not applied yet", color = Apricot)
                        Primary(
                            "Confirm connection change",
                            !c.busy && !c.blocked && c.pending == null && current == expected,
                            c::confirm,
                        )
                        TextButton(onClick = { c.back() }, enabled = !c.busy) {
                            Text("Keep editing")
                        }
                    }
                "access" ->
                    if (selected != null) {
                        Text(
                            "Review ${selected.name} access",
                            style = MaterialTheme.typography.titleLarge,
                        )
                        companion?.let {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Avatar(it.look, 48.dp)
                                Column {
                                    Text(it.name)
                                    Text("Owner interactive coding only", color = Stone)
                                }
                            }
                        }
                        Text(
                            "Native MCP is unavailable to Minions, work threads and background purposes. Saving account details does not grant any identity access.",
                            color = Stone,
                        )
                        val manifest = selected.operation?.manifest
                        for (tool in
                            manifest?.optJSONArray("tools")?.items { it }.orEmpty()) SoftCard {
                            val key = tool.getString("key")
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(key in c.toolModes, { c.toggleTool(key) })
                                Column(Modifier.weight(1f)) {
                                    Text(key, style = MaterialTheme.typography.titleMedium)
                                    Text(tool.getString("description"), color = Stone)
                                }
                            }
                            if (key in c.toolModes)
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    for (mode in
                                        listOf("direct", "codemode", "deferred")) FilterChip(
                                        c.toolModes[key] == mode,
                                        { c.toolMode(key, mode) },
                                        label = { Text(mode) },
                                    )
                                }
                            var schema by remember(selected.id, key) { mutableStateOf(false) }
                            TextButton(onClick = { schema = !schema }) {
                                Text(
                                    if (schema) "Hide exact declaration"
                                    else "Inspect exact declaration"
                                )
                            }
                            if (schema)
                                Text(
                                    tool.getJSONObject("declaration").toString(2),
                                    style = MaterialTheme.typography.bodySmall,
                                )
                        }
                        Text(
                            "Concrete resource reads",
                            style = MaterialTheme.typography.titleMedium,
                        )
                        for (resource in
                            manifest?.optJSONArray("resources")?.items { it }.orEmpty()) {
                            val uri = resource.getString("uri")
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Checkbox(uri in c.resourceUris, { c.toggleResource(uri) })
                                Column(Modifier.weight(1f)) {
                                    Text(resource.getString("name"))
                                    Text(uri, color = Stone)
                                }
                            }
                        }
                        if (c.resourceUris.isNotEmpty())
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                for (mode in listOf("direct", "codemode", "deferred")) FilterChip(
                                    c.resourceMode == mode,
                                    { c.resourceMode(mode) },
                                    label = { Text(mode) },
                                )
                            }
                        if ((manifest?.optJSONArray("templates")?.length() ?: 0) > 0)
                            Text(
                                "Resource templates were discovered. Unbounded template reads are not enabled; approve exact listed URIs.",
                                color = Stone,
                            )
                        Primary(
                            "Review selected access",
                            !c.busy && c.pending == null && !c.blocked,
                        ) {
                            c.prepare("access")
                        }
                        TextButton(onClick = c::clearAccess, enabled = !c.busy) {
                            Text("Clear access selection")
                        }
                    }
                "operation" ->
                    if (op != null) {
                        Text(
                            (c.connections.find { it.id == op.connectionId }?.name
                                ?: op.connectionId) + " · " + op.kind,
                            style = MaterialTheme.typography.titleLarge,
                        )
                        Text(
                            op.status,
                            color =
                                if (op.status in listOf("connected", "succeeded")) Sage else Stone,
                        )
                        op.reason?.let { Text(it.replace('-', ' '), color = Stone) }
                        if (op.active) {
                            Text(
                                "This is a bounded native control worker. Closing the screen only checks status later; it does not start another operation.",
                                color = Stone,
                            )
                            op.url?.let { url ->
                                Text("Sign in at " + PlatformUri.parse(url).host, color = Stone)
                                Primary("Open connection sign-in", !c.busy) { open(url) }
                            }
                            op.prompt?.let { prompt ->
                                OutlinedTextField(
                                    callback,
                                    { callback = it },
                                    label = { Text("Complete connection callback URL") },
                                    singleLine = true,
                                    visualTransformation = PasswordVisualTransformation(),
                                    keyboardOptions =
                                        KeyboardOptions(
                                            autoCorrectEnabled = false,
                                            keyboardType = KeyboardType.Password,
                                        ),
                                    modifier = Modifier.fillMaxWidth(),
                                    enabled = !c.inputSending,
                                )
                                Text(
                                    "Paste the full final callback URL, including state. It is sent privately to this exact worker, never to chat.",
                                    color = Stone,
                                )
                                Primary(
                                    "Submit connection callback",
                                    callback.isNotBlank() && !c.inputSending,
                                ) {
                                    val value = callback
                                    callback = ""
                                    c.input(value)
                                }
                            }
                            TextButton(onClick = c::observe, enabled = !c.busy) {
                                Text("Check operation status")
                            }
                            TextButton(onClick = c::cancel, enabled = !c.busy && !c.inputSending) {
                                Text("Cancel connection operation")
                            }
                        } else {
                            if (op.kind == "discover" && op.status == "connected")
                                Text(
                                    "This discovery connected and closed its transport. ${op.manifest?.getJSONArray("tools")?.length()?:0} tools and ${op.manifest?.getJSONArray("resources")?.length()?:0} concrete resources were listed. Access still needs a separate review.",
                                    color = Stone,
                                )
                            else
                                Text(
                                    "Check the connection’s saved state. Cancelled or uncertain account operations may already have changed credentials; they are never restarted automatically.",
                                    color = Stone,
                                )
                            Primary("Return to connection", !c.busy, c::closeOperation)
                        }
                    }
                "detail" ->
                    if (selected != null) {
                        ConnectionSummary(selected)
                        if (selected.status != "removed") {
                            ActionRow(
                                "Edit configuration",
                                "Saved changes require renewed access",
                            ) {
                                c.edit()
                            }
                            ActionRow(
                                "Reconnect and discover",
                                "Fresh bounded transport test · no model",
                            ) {
                                c.prepare("discover")
                            }
                            if (
                                selected.operation?.kind == "discover" &&
                                    selected.operation.status == "connected"
                            )
                                ActionRow(
                                    "Review tools & access",
                                    "Exact schemas, resources and exposure",
                                ) {
                                    c.access()
                                }
                            val oauth =
                                selected.config.has("url") &&
                                    !selected.config.has("auth") &&
                                    selected.config
                                        .optJSONObject("headers")
                                        ?.keys()
                                        ?.asSequence()
                                        ?.none { it.equals("Authorization", true) } != false
                            if (oauth) {
                                ActionRow("Sign in", "Bounded native Pi OAuth") {
                                    c.prepare("login")
                                }
                                TextButton(onClick = { c.prepare("logout") }, enabled = !c.busy) {
                                    Text("Review local sign-out")
                                }
                            } else
                                Text(
                                    "This connection uses stdio, static header references or provider forwarding. Browser OAuth is not available for that configuration.",
                                    color = Stone,
                                )
                            TextButton(onClick = { c.prepare("disable") }, enabled = !c.busy) {
                                Text("Review disabling access")
                            }
                            TextButton(onClick = { c.prepare("remove") }, enabled = !c.busy) {
                                Text("Review removing connection")
                            }
                        } else
                            Text(
                                "Removed. Its history and receipts are retained; it cannot start or expose tools.",
                                color = Stone,
                            )
                        TextButton(onClick = c::refresh, enabled = !c.busy) {
                            Text("Refresh connection")
                        }
                    } else {
                        Text("Refresh to inspect this connection’s current state.", color = Stone)
                        TextButton(onClick = c::refresh) { Text("Refresh connections") }
                    }
                else -> {
                    gmail?.let {
                        ActionRow("Gmail", "Existing Google app · protected account sign-in", it)
                    }
                    if (!hideManagedComposio)
                        SoftCard {
                            Text("Connect more apps", style = MaterialTheme.typography.titleMedium)
                            Text(
                                "Composio provides app search and sign-in links through one connection. You approve each account on your device.",
                                color = Stone,
                            )
                            Primary(
                                "Connect Composio",
                                !c.loading && !c.busy && c.pending == null && !c.blocked,
                                c::connectComposio,
                            )
                            TextButton(
                                onClick = {
                                    open("https://docs.composio.dev/docs/composio-connect")
                                }
                            ) {
                                Text("About Composio Connect")
                            }
                        }
                    Primary("Add a connection", !c.busy && c.pending == null && !c.blocked) {
                        c.edit(add = true)
                    }
                    TextButton(
                        onClick = { c.edit(import = true) },
                        enabled = !c.busy && c.pending == null && !c.blocked,
                    ) {
                        Text("Import explicit Pi JSON")
                    }
                    if (
                        c.connections.none {
                            !hideManagedComposio ||
                                it.config.optString("url") != "https://connect.composio.dev/mcp"
                        } && !c.loading
                    )
                        SoftCard {
                            Text("No connections yet", style = MaterialTheme.typography.titleLarge)
                            Text(
                                "Add a trusted native MCP endpoint or server command. Nothing is imported from shared or project configuration.",
                                color = Stone,
                            )
                        }
                    for (connection in
                        c.connections.filter {
                            !hideManagedComposio ||
                                it.config.optString("url") != "https://connect.composio.dev/mcp"
                        }) ActionRow(
                        connection.name,
                        "${connection.status} · last control: ${connection.operation?.status?:"not tested"}",
                    ) {
                        c.select(connection.id)
                    }
                    TextButton(onClick = c::refresh, enabled = !c.loading && !c.busy) {
                        Text("Refresh connections")
                    }
                }
            }
        }
    }
}

@Composable
private fun ConnectionSummary(value: ConnectionInfo) {
    SoftCard {
        Text(value.name, style = MaterialTheme.typography.titleLarge)
        Text("${value.status} · revision ${value.revision}", color = Stone)
        Text(
            if (value.config.has("url")) value.config.getString("url")
            else "Server executable: " + value.config.optString("command"),
            color = Stone,
        )
        Text(
            "Owner tool grants: ${value.access?.optJSONArray("tools")?.length()?:0} · resource URIs: ${value.access?.optJSONArray("resources")?.length()?:0}",
            color = Stone,
        )
        value.operation?.let {
            Text(
                "Last ${it.kind}: ${it.status}. A completed discovery is a recorded check, not a permanent live connection.",
                color = Stone,
            )
        }
        var config by remember(value.id, value.revision) { mutableStateOf(false) }
        TextButton(onClick = { config = !config }) {
            Text(if (config) "Hide saved configuration" else "Inspect saved configuration")
        }
        if (config) Text(value.config.toString(2), style = MaterialTheme.typography.bodySmall)
    }
}
