package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/** A Minion's exact request for one more capability, decided only in Companion chat. */
@Composable
internal fun TaskCapabilityCard(
    c: TaskCapabilityController,
    post: ChatCardPost,
    identity: (String) -> String,
) {
    val listed = remember(post.value.toString()) { TaskCapabilityRequest.parse(post.value) }
    if (listed == null || listed.id != post.referenceId) {
        UnsupportedChatCard(
            "Permission",
            "This permission request uses a kind of access this version of Furby cannot show safely. " +
                "Update Furby to review it. Nothing was approved.",
        )
        return
    }
    val request = c.current(listed)
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(request.id, request.status) {
        while (request.status == "pending") {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    val saved = request.id in c.pending
    LaunchedEffect(c, request.id, saved) { if (saved) c.reconcile(request.id) }
    val enabled = c.canDecide(request, post.threadId, now)
    val declinable = c.canDecide(request, post.threadId, now, "decline")
    val name = identity(request.agentId)
    val waiting = request.status == "pending" && request.expiresAt > now
    FurbyCardShell(
        badge = "Permission",
        title = "$name needs access to continue",
        subtitle = "Task · " + capabilitySourceText(request.source),
        statusPill =
            when {
                saved -> "Checking…"
                waiting -> "Approval needed"
                else -> capabilityStatusText(request, now)
            },
        awaitingInput = waiting && !saved,
        cardKey = "capability:" + request.id,
    ) {
        CapabilityResourceText(request.resource, identity)
        if (request.resource is CapabilityOwnerOperation) {
            LaunchedEffect(c, request.id, request.revision, request.reviewHash, waiting) {
                if (waiting) c.loadOwnerReview(request)
            }
            val review = c.ownerReviews[request.id]?.takeIf { it.matches(request) }
            when {
                review != null -> OwnerOperationDetails(review.payload)
                c.ownerReviewErrors[request.id] != null -> {
                    Text(
                        c.ownerReviewErrors.getValue(request.id),
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    if (waiting)
                        TextButton(onClick = { c.loadOwnerReview(request) }) {
                            Text("Load full operation again")
                        }
                }
                waiting -> Text("Loading the full operation…", color = Stone)
            }
        }
        Text(
            "Reason given: " + request.reason,
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        if (waiting)
            Text(
                "Expires in " +
                    capabilityRemaining(request.expiresAt - now) +
                    ". " +
                    capabilityApprovalScope(request, identity),
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        else Text(capabilityStatusText(request, now), style = MaterialTheme.typography.bodyMedium)
        Text(
            "Request revision ${request.revision} · review ${request.reviewHash.take(12)}",
            color = Stone,
            style = MaterialTheme.typography.labelSmall,
        )
        capabilityResumeText(request)?.let {
            Text(it, color = Stone, style = MaterialTheme.typography.bodySmall)
        }
        when {
            saved -> {
                Text("Checking your saved decision…", color = Stone)
                TextButton(onClick = { c.recover(request.id) }, enabled = c.busy == null) {
                    Text("Check saved decision")
                }
            }
            waiting && request.companionThreadId != post.threadId ->
                Text("Open Companion chat to decide.", color = Stone)
            waiting ->
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    ChoiceOptionRow(
                        "A",
                        if (request.resource is CapabilityOwnerOperation) "Approve and run once"
                        else "Approve",
                        enabled,
                    ) {
                        c.decide(request, post.threadId, "approve")
                    }
                    ChoiceOptionRow("B", "Decline", declinable) {
                        c.decide(request, post.threadId, "decline")
                    }
                }
        }
        if (c.blocked)
            Text(
                "A saved decision cannot be read. Decisions are locked until it is checked.",
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
            )
        c.errors[request.id]?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

@Composable
internal fun UnsupportedChatCard(badge: String, text: String) {
    FurbyCardShell(badge = badge, title = "Update needed", statusPill = "Not supported") {
        Text(text, color = Stone, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
private fun CapabilityResourceText(resource: CapabilityResource, identity: (String) -> String) {
    when (resource) {
        is CapabilityIntegrationGrant -> {
            Text("Connected app · ${resource.toolkit}", style = MaterialTheme.typography.bodyMedium)
            Text(
                "Account ${resource.accountId}. Use this connected account for this task.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        is CapabilityWorkspaceGrant -> {
            Text(resource.path, style = MaterialTheme.typography.bodyMedium)
            Text(
                (if (resource.scope == "directory") "Folder and its contents" else "This file") +
                    " in " +
                    identity(resource.resourceAgentId) +
                    "'s workspace · " +
                    resource.operations.joinToString(", ") +
                    " · up to " +
                    capabilityBytes(resource.maxBytes),
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        is CapabilityEnvironmentKey -> {
            Text(
                "Saved service key · version ${resource.entryRevision}",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                "Shares a key that is already saved. Key values are only entered in protected key setup, never in chat.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        is CapabilityOwnerOperation -> {
            Text(
                "One owner operation · " +
                    when (resource.operationKind) {
                        "shell" -> "shell command"
                        "host-read" -> "read a file on this computer"
                        "host-edit" -> "edit a file on this computer"
                        "host-write" -> "write a file on this computer"
                        else -> "MCP tool call"
                    },
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                "Approving allows this one exact operation only, not standing access.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        is CapabilityExtensionGrant -> {
            Text(
                "Extension · version ${resource.extensionRevision}",
                style = MaterialTheme.typography.bodyMedium,
            )
            Text(
                "Tools: " + resource.tools.joinToString(", "),
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

internal fun capabilitySourceText(source: CapabilitySource) =
    when (source.kind) {
        "schedule" -> "started by a schedule"
        "watch" -> "started by a watch"
        else -> "started by you"
    }

/** What approving actually allows: one run, or standing access until it is removed. */
internal fun capabilityApprovalScope(request: TaskCapabilityRequest, identity: (String) -> String) =
    if (request.resource is CapabilityOwnerOperation)
        "Approving runs this exact operation once; it is not standing access. The same task then continues."
    else
        "Approving gives ${identity(request.agentId)} this access until you remove it or the " +
            "access it comes from ends, not only for this task. The same task then continues."

internal fun capabilityStatusText(request: TaskCapabilityRequest, now: Long) =
    if (request.resource is CapabilityOwnerOperation)
        when (request.status) {
            "approved",
            "applying" -> "Approved · running once"
            "uncertain" -> "Approved · operation result is being checked"
            "granted",
            "resuming",
            "resumed" -> "Operation completed"
            else -> capabilityGrantStatusText(request, now)
        }
    else capabilityGrantStatusText(request, now)

private fun capabilityGrantStatusText(request: TaskCapabilityRequest, now: Long) =
    when (request.status) {
        "pending" -> if (request.expiresAt <= now) "Request expired" else "Approval needed"
        "approved",
        "applying" -> "Approved · applying access"
        "uncertain" -> "Approved · access result is being checked"
        "granted",
        "resuming",
        "resumed" -> "Access approved"
        "denied" -> "Declined"
        "expired" -> "Request expired"
        // An expiry or change after an effect never hides its durable receipt.
        "cancelled" ->
            if (request.receiptId != null) "Cancelled after access was applied"
            else "Request cancelled"
        "failed" -> "Operation failed · not retried"
        else ->
            if (request.receiptId != null) "Request changed after access was applied"
            else "Request changed · nothing applied"
    }

internal fun capabilityResumeText(request: TaskCapabilityRequest) =
    when {
        request.status == "pending" -> null
        request.resumeStatus == "resumed" -> "The same task has continued."
        request.resumeStatus == "pending" -> "The same task is continuing…"
        request.status in listOf("expired", "cancelled", "stale") ->
            if (request.receiptId != null) "The same task will not continue from this request."
            else "Nothing was granted."
        request.status in listOf("granted", "denied", "failed") ->
            "The same task has not continued from this request."
        else -> null
    }?.let { text -> request.receiptId?.let { "$text Outcome receipt $it." } ?: text }

private fun capabilityRemaining(ms: Long): String {
    val seconds = (ms / 1000).coerceAtLeast(0)
    return if (seconds >= 3600) "${seconds / 3600} h ${seconds % 3600 / 60} min"
    else "%d:%02d".format(seconds / 60, seconds % 60)
}

private fun capabilityBytes(bytes: Int) =
    if (bytes >= 1024) "${bytes / 1024} KB per file" else "$bytes bytes per file"
