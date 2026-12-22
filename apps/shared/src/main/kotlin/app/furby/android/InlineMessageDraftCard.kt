@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/** A canonical draft stays in this timeline row through editing, review and delivery. */
@Composable
internal fun InlineMessageDraftCard(
    session: InlineDraftSession,
    card: MessageDraftCard,
    presentation: String,
    name: (String) -> String,
    agentScope: String?,
    connectionGeneration: Int = 0,
    connected: Boolean = true,
) {
    val c = session.controller
    LaunchedEffect(card.draft, card.action, connectionGeneration, presentation) {
        c.present(card.draft, card.action, agentScope)
        if (session.presentation != null && session.mode != DraftCardMode.Preview)
            session.presentation = presentation
        if (session.presentation == null && (c.changed || c.pending != null)) {
            session.presentation = presentation
            session.mode =
                when (c.pending?.optString("op")) {
                    "approve",
                    "check" -> DraftCardMode.Receipt
                    "review" -> DraftCardMode.Review
                    else -> DraftCardMode.Edit
                }
        }
    }
    LaunchedEffect(
        session.reviewAfterRevision,
        c.busy,
        c.loading,
        c.pending,
        c.saved?.revision,
        c.changed,
        c.conflict,
        c.error,
    ) {
        val target = session.reviewAfterRevision
        if (target != null && !c.busy && !c.loading && c.pending == null) {
            if (c.error != null || c.conflict) session.reviewAfterRevision = null
            else if (c.saved?.revision == target && !c.changed) {
                session.reviewAfterRevision = null
                session.mode = DraftCardMode.Review
                c.prepare()
            }
        }
    }
    val saved = c.saved?.takeIf { it.revision >= card.draft.revision } ?: card.draft
    val action =
        c.action?.takeIf { it.revision == saved.revision }
            ?: card.action?.takeIf { it.revision == saved.revision }
    val active = session.presentation == presentation
    val mode = if (active) session.mode else DraftCardMode.Preview
    val ready = !c.busy && !c.loading && !c.blocked && c.pending == null
    FurbyCardShell(
        badge = saved.content.displayChannel,
        author = "Prepared by " + name(saved.agentId),
        statusPill = if (saved.status == "pending" && action == null) "Draft" else null,
        awaitingInput = saved.status == "pending" && action == null,
        cardKey = presentation,
    ) {
        if (c.busy || c.loading)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.error?.let { Text(it, color = WarmError, style = MaterialTheme.typography.bodySmall) }
        if (!connected)
            Text(
                "Reconnecting · your local edits are kept",
                color = Stone,
                style = MaterialTheme.typography.bodySmall,
            )
        c.pending?.let {
            Text("Your saved request needs checking", color = Stone)
            TextButton(
                onClick = {
                    session.presentation = presentation
                    c.recover()
                },
                enabled = !c.busy && !c.blocked && connected,
            ) {
                Text("Check saved action")
            }
        }
        when {
            action != null && mode != DraftCardMode.Edit && mode != DraftCardMode.Decline -> {
                InlineDraftReceipt(c, action, saved, ready && connected) {
                    session.show(presentation, DraftCardMode.Edit)
                    c.open(saved.id)
                }
            }
            active && mode == DraftCardMode.Receipt -> {
                Text(saved.content.displayTitle, style = MaterialTheme.typography.titleMedium)
                Text(
                    if (c.pending != null || c.busy) "Waiting for the delivery result…"
                    else "Delivery needs checking",
                    color = Stone,
                )
                if (ready)
                    TextButton(
                        onClick = { c.open(saved.id, restoreActionId = saved.actionId) },
                        enabled = connected,
                    ) {
                        Text("Check delivery")
                    }
            }
            active && c.picking -> InlineDraftFiles(c, ready)
            active && mode == DraftCardMode.Edit -> {
                Text("Edit message", style = MaterialTheme.typography.titleMedium)
                GmailDraftEditorFields(c, ready && saved.status == "pending", compact = true)
                if (saved.content.delivery != "agent")
                    TextButton(onClick = { c.pickFiles() }, enabled = ready) {
                        Text("Choose saved attachments")
                    }
                if (c.conflict) {
                    Text(
                        "This draft changed on another device. Your edits are kept.",
                        color = Apricot,
                    )
                    var compare by remember(saved.id, saved.revision) { mutableStateOf(false) }
                    TextButton(onClick = { compare = !compare }) {
                        Text(if (compare) "Hide saved version" else "Compare saved version")
                    }
                    if (compare) InlineDraftMessage(saved)
                    TextButton(onClick = c::keepEdits, enabled = ready) {
                        Text("Keep my edits on this version")
                    }
                    TextButton(onClick = c::useSaved, enabled = ready) { Text("Use saved version") }
                }
                Text(
                    "Changes stay on this device until you choose Done. Nothing is sent.",
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(onClick = session::done, enabled = ready && !c.conflict && connected) {
                        Text("Done")
                    }
                    TextButton(
                        onClick = { session.show(presentation, DraftCardMode.Preview) },
                        enabled = ready,
                    ) {
                        Text("Keep editing later")
                    }
                }
            }
            active && mode == DraftCardMode.Review -> {
                val review = c.review
                if (review != null)
                    InlineDraftReview(
                        c,
                        review,
                        ready && connected,
                        edit = { session.show(presentation, DraftCardMode.Edit) },
                        send = { id ->
                            c.approveExact(id)
                            if (c.pending?.optString("op") == "approve")
                                session.mode = DraftCardMode.Receipt
                        },
                        close = {
                            c.editReviewed()
                            session.show(presentation, DraftCardMode.Preview)
                        },
                    )
                else {
                    Text(saved.content.displayTitle, style = MaterialTheme.typography.titleMedium)
                    if (c.busy || c.loading)
                        Text("Preparing this saved message for your approval…", color = Stone)
                    else if (c.changed) {
                        Text(
                            "Your unfinished edits are kept. Finish editing before sending.",
                            color = Stone,
                        )
                        TextButton(
                            onClick = { session.show(presentation, DraftCardMode.Edit) },
                            enabled = ready,
                        ) {
                            Text("Continue editing")
                        }
                    } else
                        TextButton(
                            onClick = { c.open(saved.id, true) },
                            enabled = ready && connected,
                        ) {
                            Text("Review current version")
                        }
                    TextButton(
                        onClick = { session.show(presentation, DraftCardMode.Preview) },
                        enabled = ready,
                    ) {
                        Text("Close review")
                    }
                }
            }
            active && mode == DraftCardMode.Decline -> {
                Text("Decline this draft?", style = MaterialTheme.typography.titleMedium)
                Text(saved.content.displayTitle)
                Text("It stays in history. No message will be sent.", color = Stone)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Button(
                        onClick = {
                            c.dismiss()
                            session.mode = DraftCardMode.Preview
                        },
                        enabled = ready && connected,
                    ) {
                        Text("Decline draft")
                    }
                    TextButton(
                        onClick = { session.show(presentation, DraftCardMode.Preview) },
                        enabled = ready,
                    ) {
                        Text("Keep draft")
                    }
                }
            }
            else -> {
                var details by remember(saved.id) { mutableStateOf(false) }
                if (saved.status == "pending" || details) InlineDraftMessage(saved, preview = true)
                else Text(saved.content.displayTitle, style = MaterialTheme.typography.titleMedium)
                if (saved.status != "pending")
                    TextButton(onClick = { details = !details }) {
                        Text(if (details) "Hide details" else "Details")
                    }
                Text(
                    when (saved.status) {
                        "dismissed" -> "Declined · not sent"
                        "locked" -> "Delivery needs checking"
                        else -> if (c.changed) "Unfinished edits on this device" else "Not sent"
                    },
                    color = Stone,
                    style = MaterialTheme.typography.labelMedium,
                )
                if (saved.status == "pending") {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(
                            onClick = {
                                session.show(presentation, DraftCardMode.Edit)
                                c.open(saved.id)
                            },
                            enabled = ready,
                        ) {
                            Text("Edit")
                        }
                        Button(
                            onClick = {
                                session.show(presentation, DraftCardMode.Review)
                                c.open(saved.id, true, saved.revision)
                            },
                            enabled = ready && connected && !c.changed && !c.conflict,
                        ) {
                            Text("Review & send")
                        }
                        TextButton(
                            onClick = { session.show(presentation, DraftCardMode.Decline) },
                            enabled = ready,
                        ) {
                            Text("Decline")
                        }
                    }
                } else if (saved.status == "locked" && saved.actionId != null) {
                    TextButton(
                        onClick = {
                            session.show(presentation, DraftCardMode.Receipt)
                            c.open(saved.id, restoreActionId = saved.actionId)
                        },
                        enabled = ready && connected,
                    ) {
                        Text("Check delivery")
                    }
                }
            }
        }
    }
}
