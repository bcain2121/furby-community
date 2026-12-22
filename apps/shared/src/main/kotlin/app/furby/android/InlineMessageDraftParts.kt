@file:OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)

package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

@Composable
internal fun InlineDraftMessage(d: GmailDraftRecord, preview: Boolean = false) {
    Text(d.content.displayTitle, style = MaterialTheme.typography.titleMedium)
    if (d.content.contextSummary.isNotBlank())
        Text(d.content.contextSummary, style = MaterialTheme.typography.bodySmall, color = Stone)
    if (d.content.account.isNotBlank())
        Text("From · " + d.content.account, style = MaterialTheme.typography.bodySmall, color = Stone)
    Text("To · " + d.content.to.joinToString(", "), style = MaterialTheme.typography.bodySmall)
    if (d.content.cc.isNotEmpty())
        Text("Cc · " + d.content.cc.joinToString(", "), style = MaterialTheme.typography.bodySmall)
    if (d.content.bcc.isNotEmpty())
        Text(
            "Bcc · " + d.content.bcc.joinToString(", "),
            style = MaterialTheme.typography.bodySmall,
        )
    HorizontalDivider(color = Graphite)
    SelectionContainer {
        Text(
            d.content.body,
            maxLines = if (preview) 10 else Int.MAX_VALUE,
            overflow = TextOverflow.Ellipsis,
        )
    }
    for (file in d.files) Text(
        file.name + " · version " + file.revision + " · " + fileSize(file.bytes),
        style = MaterialTheme.typography.bodySmall,
        color = Stone,
    )
}

@Composable
internal fun InlineDraftReview(
    c: GmailDraftController,
    r: GmailMessageReview,
    enabled: Boolean,
    edit: () -> Unit,
    send: (String) -> Unit,
    close: () -> Unit,
) {
    var now by remember(r.id) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(r.id) {
        while (now < r.expiresAt) {
            delay(1000)
            now = System.currentTimeMillis()
        }
    }
    val expired = now >= r.expiresAt
    Text("Ready for your approval", style = MaterialTheme.typography.titleMedium)
    InlineDraftMessage(r.draft)
    Text(
        if (r.draft.content.delivery == "agent")
            "Ready for agent to send on ${r.draft.content.displayChannel} · saved version " +
                r.draft.revision
        else "Ready to send through Gmail · saved version " + r.draft.revision,
        style = MaterialTheme.typography.bodySmall,
        color = Stone,
    )
    if (expired) {
        Text("This review expired. Open it again before sending.", color = Apricot)
        TextButton(onClick = { c.open(r.draft.id, true, r.draft.revision) }, enabled = enabled) {
            Text("Review again")
        }
    }
    val haptics = LocalAppHaptics.current
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(
            onClick = {
                haptics.confirm()
                send(r.id)
            },
            enabled = enabled && !expired,
        ) {
            Text(if (r.draft.content.delivery == "agent") "Approve & send" else "Send email")
        }
        TextButton(onClick = edit, enabled = enabled) { Text("Edit") }
        TextButton(onClick = close, enabled = enabled) { Text("Close") }
    }
}

@Composable
internal fun InlineDraftReceipt(
    c: GmailDraftController,
    a: GmailMessageAction,
    d: GmailDraftRecord,
    enabled: Boolean,
    edit: () -> Unit,
) {
    var details by remember(a.id) { mutableStateOf(false) }
    Text(
        when (a.status) {
            "preparing" -> "Preparing approved message…"
            "dispatching" ->
                if (d.content.delivery == "agent") "Sending on ${d.content.displayChannel}…"
                else "Sending…"
            "accepted" -> "Sent · ${d.content.displayChannel} accepted"
            "confirmed" -> "Sent · verified"
            "failed" -> "Not sent"
            else -> "Delivery needs checking"
        },
        style = MaterialTheme.typography.titleMedium,
        color = if (a.status == "uncertain") Apricot else Sage,
    )
    Text(d.content.displayTitle)
    if (a.status == "uncertain")
        Text(
            "This message may already have been sent. Checking delivery will not send it again.",
            color = Stone,
        )
    if (a.status == "failed")
        Text(
            "This attempt was not accepted. Edit the message and review it again before sending.",
            color = Stone,
        )
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton(onClick = { details = !details }) {
            Text(if (details) "Hide details" else "Details")
        }
        if (a.status == "uncertain")
            TextButton(onClick = c::verify, enabled = enabled && c.check?.active != true) {
                Text("Check delivery")
            }
        if (a.active || c.check?.active == true)
            TextButton(onClick = c::observe, enabled = !c.busy) { Text("Check delivery") }
        if (a.status == "failed" && d.status == "pending")
            TextButton(onClick = edit, enabled = enabled) { Text("Edit message") }
    }
    if (details) {
        InlineDraftMessage(c.actionDraft ?: d)
        a.messageId?.let {
            Text(
                "${d.content.displayChannel} receipt · " + it,
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        }
        a.confirmedAt?.let {
            Text("Verified · " + it, style = MaterialTheme.typography.bodySmall, color = Stone)
        }
        a.checkReason?.let { Text(it.replace('-', ' '), color = Stone) }
    }
}

@Composable
internal fun InlineDraftFiles(c: GmailDraftController, enabled: Boolean) {
    var limit by remember { mutableIntStateOf(5) }
    Text("Choose saved attachments", style = MaterialTheme.typography.titleMedium)
    Text(
        "Choose up to five saved files, totaling at most 6 MiB.",
        color = Stone,
        style = MaterialTheme.typography.bodySmall,
    )
    for (file in c.files.take(limit)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Column(Modifier.weight(1f)) {
                Text(file.name)
                Text(
                    "Version " + file.revision + " · " + fileSize(file.bytes),
                    color = Stone,
                    style = MaterialTheme.typography.bodySmall,
                )
            }
            val selected = file.id in c.editor?.attachments.orEmpty()
            TextButton(
                onClick = { c.toggleFile(file.id) },
                enabled =
                    enabled &&
                        (selected || file.available && c.editor?.attachments.orEmpty().size < 5),
            ) {
                Text(if (selected) "Remove" else "Attach")
            }
        }
    }
    if (c.files.size > limit) TextButton(onClick = { limit += 5 }) { Text("Show more files") }
    else if (c.filesNext != null)
        TextButton(
            onClick = {
                c.pickFiles(true)
                limit += 5
            },
            enabled = enabled,
        ) {
            Text("More saved files")
        }
    Button(onClick = { c.back() }, enabled = enabled) { Text("Done choosing files") }
}
