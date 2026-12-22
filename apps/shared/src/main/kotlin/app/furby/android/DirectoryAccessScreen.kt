package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import kotlinx.coroutines.delay

@Composable
internal fun DirectoryAccessScreen(vm: FurbyViewModel) {
    DirectoryAccessContent(vm.directoryAccess, vm::back) { id ->
        vm.state.agents.find { it.id == id }?.name ?: "Companion"
    }
}

@Composable
internal fun DirectoryAccessContent(
    c: DirectoryAccessController,
    back: () -> Unit,
    name: (String) -> String,
) {
    var clock by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(c.reviewId) {
        while (true) {
            clock = System.currentTimeMillis()
            delay(1000)
        }
    }
    val request = c.requests.find { it.id == c.reviewId }
    ScrollPage {
        BackTitle(if (c.reviewId != null) "Review outside access" else "File access", back)
        if (c.loading || c.busy)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Sage) }
        if (c.pending != null)
            SoftCard {
                Text("Decision needs a receipt", style = MaterialTheme.typography.titleMedium)
                Text(
                    "Retry checks the same saved decision. It cannot start another run.",
                    color = Stone,
                )
                Primary("Retry saved decision", !c.busy, c::retry)
            }
        if (c.reviewId != null) {
            if (request == null)
                Text(
                    if (c.loading) "Checking the current request…"
                    else "This request is no longer waiting. Return to see current work.",
                    color = Stone,
                )
            else {
                val allowStanding = request.allowsStandingGrant
                Text(
                    name(request.agentId) + " needs your say-so",
                    style = MaterialTheme.typography.titleLarge,
                )
                Text("Tool · " + request.tool, color = Stone)
                Text(
                    "Outside the Furby install folder",
                    style = MaterialTheme.typography.labelLarge,
                )
                for (target in request.targets) SoftCard {
                    Text(target.path)
                    Text(
                        if (target.scope == "directory") "Folder and its contents"
                        else "This exact file path",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
                request.command?.let {
                    SoftCard {
                        Text("Requested command", style = MaterialTheme.typography.labelLarge)
                        Text(it, style = MaterialTheme.typography.bodySmall)
                    }
                }
                Text(
                    if (allowStanding)
                        "Allow once covers only this waiting call. Always allow keeps access to the paths shown above for " +
                            name(request.agentId) +
                            "; you can remove it in File access. It does not give Minions additional tools."
                    else
                        "Allow once covers only this waiting call. Standing Always allow access cannot be saved for the root folder.",
                    color = Stone,
                )
                val enabled =
                    !c.busy && !c.blocked && c.pending == null && clock < request.expiresAt
                Primary("Allow once", enabled) { c.decide("once") }
                if (allowStanding) {
                    OutlinedButton(
                        onClick = { c.decide("always") },
                        enabled = enabled,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Always allow")
                    }
                }
                TextButton(onClick = { c.decide("deny") }, enabled = enabled) {
                    Text("Not this time")
                }
                if (clock >= request.expiresAt)
                    Text("This request expired. Refresh to check current work.", color = Apricot)
            }
        } else {
            Text("Furby’s workspace", style = MaterialTheme.typography.titleLarge)
            Text(c.installRoot.ifEmpty { "Checking install folder…" })
            Text(
                "Your Companion can edit inside this folder. Outside access needs your approval. Minions keep their own narrower permissions.",
                color = Stone,
            )
            if (c.requests.isNotEmpty())
                Text("Waiting for you", style = MaterialTheme.typography.titleMedium)
            for (item in c.requests) ActionRow(
                name(item.agentId) + " · " + item.tool,
                item.targets.firstOrNull()?.path.orEmpty(),
            ) {
                c.review(item.id)
            }
            Text("Always allowed", style = MaterialTheme.typography.titleMedium)
            if (c.grants.isEmpty() && !c.loading)
                Text("No standing outside permissions.", color = Stone)
            for (grant in c.grants) SoftCard {
                Text(grant.path)
                Text(
                    name(grant.agentId) +
                        " · " +
                        if (grant.scope == "directory") "Folder and its contents" else "Exact file",
                    color = Stone,
                )
                TextButton(
                    onClick = { c.revoke(grant) },
                    enabled = !c.busy && !c.blocked && c.pending == null,
                ) {
                    Text("Remove access")
                }
            }
            Text(
                "This extension checks tool calls and recognizable paths. It is not an operating-system sandbox for arbitrary scripts or external services.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        TextButton(onClick = c::refresh, enabled = !c.busy) { Text("Refresh file access") }
    }
}
