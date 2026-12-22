package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

/**
 * Companion review of a standing hand-off from a schedule or watch to a Minion. Reviewing never
 * activates; activation needs the current unexpired review and applies to future runs only.
 */
@Composable
internal fun TriggerHandoffCard(c: TriggerHandoffController, post: ChatCardPost) {
    val listed = remember(post.value.toString()) { TriggerHandoff.parse(post.value) }
    if (listed == null || listed.id != post.referenceId) {
        UnsupportedChatCard(
            "Standing task",
            "This standing-task review needs a newer version of Furby. Nothing was activated.",
        )
        return
    }
    val h = c.current(listed)
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(h.id, h.latestReview?.id) {
        while (h.latestReview != null) {
            now = System.currentTimeMillis()
            delay(1000)
        }
    }
    val saved = h.id in c.pending
    LaunchedEffect(c, h.id, saved) { if (saved) c.reconcile(h.id) }
    val review = c.activeReview(h, now)
    val thread = post.threadId
    FurbyCardShell(
        badge = "Standing task",
        title = h.title,
        subtitle = (if (h.sourceKind == "watch") "Watch" else "Schedule") + " → " + h.executorName,
        statusPill =
            if (saved) "Checking…"
            else
                when (h.status) {
                    "active" -> "Active"
                    "paused" -> "Paused"
                    "archived" -> "Archived"
                    else -> if (review != null) "Ready to activate" else "Review needed"
                },
        awaitingInput = !saved && h.status in listOf("draft", "needs_review"),
        cardKey = "handoff:" + h.id,
    ) {
        Text(h.triggerSummary, style = MaterialTheme.typography.bodyMedium)
        Text(h.brief, style = MaterialTheme.typography.bodySmall)
        h.targetArtifact?.let {
            Text(
                "Writes ${it.filename} (${it.mimeType}) · revision ${it.latestRevision} · up to " +
                    it.maxBytes +
                    " bytes",
                style = MaterialTheme.typography.bodySmall,
            )
            Text(
                "Artifact ${it.artifactId} · ${it.slot}",
                color = Stone,
                style = MaterialTheme.typography.labelSmall,
            )
        } ?: Text("No output file", color = Stone, style = MaterialTheme.typography.bodySmall)
        Text(
            "Model " +
                (review?.effectiveModel ?: h.modelPin ?: "default") +
                " · thinking " +
                (review?.effectiveThinking ?: h.thinkingPin ?: "default") +
                " · up to ${h.maxSeconds} s and ${h.maxToolCalls} tool calls per run",
            color = Stone,
            style = MaterialTheme.typography.bodySmall,
        )
        h.reason?.let {
            Text("Reason given: $it", color = Stone, style = MaterialTheme.typography.bodySmall)
        }
        if (review != null) {
            Text(
                if (review.startMode == "future-only") "Starts with the next new trigger only."
                else "Starts at its next scheduled time.",
                style = MaterialTheme.typography.bodySmall,
            )
            Text(review.budgetSummary, color = Stone, style = MaterialTheme.typography.bodySmall)
            review.coexistenceWarning?.let {
                Text(
                    it,
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            if (review.grantedCapabilities.isNotEmpty())
                Text(
                    "Already allowed: " + review.grantedCapabilities.joinToString(", "),
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            if (review.missingCapabilities.isNotEmpty())
                Text(
                    "Not allowed yet, asked in this chat when needed: " +
                        review.missingCapabilities.joinToString(", "),
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            Text(
                "Review ${review.reviewHash.take(12)} · revision ${review.handoffRevision} · expires in " +
                    ((review.expiresAt - now) / 1000).coerceAtLeast(0) / 60 +
                    " min",
                color = Stone,
                style = MaterialTheme.typography.labelSmall,
            )
        } else if (h.status in listOf("draft", "needs_review", "paused"))
            Text(
                "Not active. Reviewing shows the exact plan; nothing starts until you activate it.",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        when {
            saved -> {
                Text("Checking your saved change…", color = Stone)
                TextButton(onClick = { c.recover(h.id) }, enabled = c.busy == null) {
                    Text("Check saved change")
                }
            }
            h.companionThreadId != thread ->
                if (h.status != "archived") Text("Open Companion chat to change it.", color = Stone)
            else ->
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    val changeable = h.status in listOf("draft", "needs_review", "paused")
                    if (review != null && changeable)
                        Button(
                            onClick = { c.activate(h, thread) },
                            enabled = c.canActivate(h, thread, now),
                        ) {
                            Text("Activate for future runs")
                        }
                    else if (
                        c.canReview(h, thread) ||
                            h.status in listOf("draft", "needs_review", "paused")
                    )
                        OutlinedButton(
                            onClick = { c.review(h, thread) },
                            enabled = c.canReview(h, thread),
                        ) {
                            Text("Review plan")
                        }
                    if (h.status == "active")
                        OutlinedButton(
                            onClick = { c.pause(h, thread) },
                            enabled = c.canPause(h, thread),
                        ) {
                            Text("Pause")
                        }
                    if (h.status in listOf("draft", "needs_review", "paused"))
                        TextButton(
                            onClick = { c.archive(h, thread) },
                            enabled = c.canArchive(h, thread),
                        ) {
                            Text("Archive")
                        }
                }
        }
        if (c.blocked)
            Text(
                "A saved change cannot be read. Changes are locked until it is checked.",
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
            )
        c.errors[h.id]?.let {
            Text(
                it,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}
