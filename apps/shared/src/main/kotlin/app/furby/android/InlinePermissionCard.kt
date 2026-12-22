package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/** The same exact-request controller handles inline choices, durable retries and revocation. */
@Composable
internal fun InlinePermissionCard(
    c: DirectoryAccessController,
    request: DirectoryRequest,
    name: String,
) {
    val current = if (request.status != "pending") request else c.outcomes[request.id] ?: request
    if (current.status != "pending") {
        InlinePermissionOutcome(current, name)
        return
    }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(request.id) {
        while (true) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    val pending = c.pending?.optString("id") == request.id
    PermissionCardContent(
        request,
        name,
        !c.busy && !c.blocked && c.pending == null && now < request.expiresAt,
        pending,
        c.busy,
        c.error,
        { c.decideFor(request.id, it) },
        c::retry,
    )
}

@Composable
internal fun InlinePermissionOutcome(request: DirectoryRequest, name: String) {
    val positive = request.status !in listOf("denied", "expired")
    val status =
        when (request.status) {
            "denied" -> "Not allowed this time"
            "expired" -> "Permission request expired"
            else ->
                when (request.decision ?: request.status) {
                    "once" -> "Allowed once"
                    "always" -> "Always allow saved"
                    else -> "Permission decision saved"
                }
        }
    FurbyCardShell(
        badge = "Permission",
        title = "$name · ${request.tool}",
        compactReceipt = status,
        receiptPositive = positive,
        receiptContentDescription = "$name · file permission",
        cardKey = "perm-outcome:" + request.id,
    ) {
        request.targets.forEach { Text(it.path, style = MaterialTheme.typography.bodySmall) }
        request.command?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = Stone) }
        Text(
            "This saved decision cannot dispatch another action.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
    }
}

@Composable
internal fun PermissionCardContent(
    request: DirectoryRequest,
    name: String,
    enabled: Boolean,
    pending: Boolean,
    busy: Boolean,
    error: String?,
    choose: (String) -> Unit,
    retry: () -> Unit,
) {
    val allowStanding = request.allowsStandingGrant
    FurbyCardShell(
        badge = "Permission",
        title = "$name needs permission",
        subtitle = "${request.tool} · outside the Furby install folder",
        statusPill = if (pending) "Checking…" else "Approval needed",
        awaitingInput = !pending,
        cardKey = "perm:" + request.id,
    ) {
        for (target in request.targets) {
            Text(target.path, style = MaterialTheme.typography.bodyMedium)
            Text(
                if (target.scope == "directory") "Folder and its contents" else "This file",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        request.command?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        Text(
            if (allowStanding)
                "Allow once covers this waiting call. Always allow keeps access to these paths for $name."
            else
                "Allow once covers this waiting call. Standing Always allow access cannot be saved for the root folder.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        if (pending) {
            Text("Checking your saved decision…", color = Stone)
            TextButton(onClick = retry, enabled = !busy) { Text("Check saved choice") }
        } else
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                ChoiceOptionRow("A", "Allow once", enabled) { choose("once") }
                if (allowStanding) {
                    ChoiceOptionRow("B", "Always allow", enabled) { choose("always") }
                    ChoiceOptionRow("C", "Not this time", enabled) { choose("deny") }
                } else {
                    ChoiceOptionRow("B", "Not this time", enabled) { choose("deny") }
                }
            }
        error?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

@Composable
internal fun InlinePermissionReceipt(c: DirectoryAccessController) {
    FurbyCardShell(
        badge = "Permission",
        title = "Permission choice needs checking",
        awaitingInput = true,
    ) {
        Text(
            "Check the same saved decision. This will not restart work or approve a different request.",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        TextButton(onClick = c::retry, enabled = !c.busy && !c.blocked) {
            Text("Check saved choice")
        }
    }
}
