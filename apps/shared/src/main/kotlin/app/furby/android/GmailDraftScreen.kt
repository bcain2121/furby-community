package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import java.text.DateFormat
import java.util.Date
import kotlinx.coroutines.delay

@Composable
internal fun GmailDraftScreen(vm: FurbyViewModel) {
    if ("gmail-drafts-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Drafts & approvals", vm::back)
            Text("Update the server to save and review message proposals.")
        }
        return
    }
    GmailDraftContent(
        vm.gmailDrafts,
        vm::back,
        { id -> vm.state.agents.find { it.id == id }?.name ?: "Saved identity" },
        vm.gmail.catalog?.accounts?.singleOrNull().orEmpty(),
        vm::openDraftSource,
    )
}

@Composable
internal fun GmailDraftContent(
    c: GmailDraftController,
    back: () -> Unit,
    name: (String) -> String,
    defaultAccount: String = "",
    openSource: ((GmailDraftRecord) -> Unit)? = null,
) {
    var compare by remember(c.saved?.id, c.saved?.revision) { mutableStateOf(false) }
    var dismiss by remember(c.saved?.id) { mutableStateOf(false) }
    val editable = !c.busy && !c.loading && c.pending == null && !c.blocked
    ScrollPage {
        BackTitle(
            when {
                c.picking -> "Choose exact files"
                c.action != null -> "Message receipt"
                c.review != null -> "Review message"
                c.editor != null -> "Message draft"
                else -> "Drafts & approvals"
            },
            back,
        )
        c.saved?.let { draft ->
            if (openSource != null)
                TextButton(onClick = { openSource(draft) }) { Text("Open source conversation") }
        }
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Sage) }
        if (c.busy || c.loading)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.pending?.let {
            SoftCard {
                Text("Request needs its receipt", style = MaterialTheme.typography.titleMedium)
                Text(
                    "The exact ${it.getString("op")} request is retained. Reconnecting never repeats it automatically.",
                    color = Stone,
                )
                Primary("Recover exact request", !c.busy && !c.blocked, c::recover)
            }
        }
        when {
            c.picking -> {
                Text(
                    "Choose up to five saved versions, totaling at most 6 MiB. Newer versions will not replace these attachments.",
                    color = Stone,
                )
                for (file in c.files) SoftCard {
                    Text(file.name, style = MaterialTheme.typography.titleMedium)
                    Text(
                        name(file.agentId) +
                            " · version ${file.revision} · " +
                            fileSize(file.bytes),
                        color = Stone,
                    )
                    Text(file.availability, color = Stone)
                    TextButton(
                        onClick = { c.toggleFile(file.id) },
                        enabled =
                            editable &&
                                file.available &&
                                (file.id in c.editor?.attachments.orEmpty() ||
                                    c.editor?.attachments.orEmpty().size < 5),
                    ) {
                        Text(
                            if (file.id in c.editor?.attachments.orEmpty()) "Remove attachment"
                            else "Attach this version"
                        )
                    }
                }
                if (c.filesNext != null)
                    TextButton(onClick = { c.pickFiles(true) }) { Text("More saved files") }
                Primary("Done choosing files", !c.busy) { c.back() }
            }
            c.action != null -> {
                val action = c.action!!
                val chLabel = (c.actionDraft ?: c.saved)?.content?.displayChannel ?: "Gmail"
                val agentDelivery = (c.actionDraft ?: c.saved)?.content?.delivery == "agent"
                Text(
                    when (action.status) {
                        "preparing" -> "Checking the approved message"
                        "dispatching" ->
                            if (agentDelivery) "Agent is sending on $chLabel"
                            else "Sending this approved message"
                        "accepted" -> "$chLabel accepted the message"
                        "confirmed" -> "Verified in Sent"
                        "failed" -> "Message was not sent"
                        else -> "Send outcome is uncertain"
                    },
                    style = MaterialTheme.typography.headlineSmall,
                )
                Text(
                    when (action.status) {
                        "preparing" -> "The worker has not been permitted to send yet."
                        "dispatching" ->
                            "Stopping now cannot undo a request that may already have reached Gmail."
                        "accepted" ->
                            "Gmail returned a message ID. You can separately verify the exact saved message in Sent."
                        "confirmed" ->
                            "The approved account, recipients, subject, body and attachments matched a message in Sent. Gmail's assigned transport headers are retained separately."
                        "failed" ->
                            "This attempt is retained. Edit and save a new revision before making another approval."
                        else ->
                            "This message may already have been sent. It stays locked. Verification only reads Gmail; it never sends again."
                    },
                    color = Stone,
                )
                Text(
                    "Account · ${action.account}\nSaved revision · ${action.revision}",
                    color = Stone,
                )
                action.messageId?.let {
                    Text("Gmail message ID · $it", style = MaterialTheme.typography.bodySmall)
                }
                action.reason?.let {
                    Text("Original attempt · " + it.replace('-', ' '), color = Stone)
                }
                action.confirmedAt?.let { Text("Exact match verified · $it", color = Sage) }
                action.checkedAt?.let {
                    Text("Latest verification · $it", color = Stone)
                    action.checkReason?.let { reason ->
                        Text(reason.replace('-', ' '), color = Apricot)
                    }
                }
                c.actionDraft?.let { GmailExactMessage(it, name) }
                if (action.active || c.check?.active == true) {
                    Primary(if (agentDelivery) "Stop send" else "Stop Gmail worker", !c.busy, c::cancel)
                } else if (!agentDelivery) {
                    Primary("Verify exact message in Sent", editable, c::verify)
                }
                TextButton(onClick = c::observe, enabled = !c.busy) { Text("Refresh receipt") }
                TextButton(onClick = back, enabled = !c.busy) { Text("Return to saved draft") }
            }
            c.review != null -> {
                val r = c.review!!
                var clock by remember(r.id) { mutableLongStateOf(System.currentTimeMillis()) }
                LaunchedEffect(r.id) {
                    while (true) {
                        delay(1000)
                        clock = System.currentTimeMillis()
                    }
                }
                Text("Ready for your say-so", style = MaterialTheme.typography.headlineSmall)
                Text(
                    if (r.draft.content.delivery == "agent")
                        "This exact message will be handed to its agent once to send on ${r.draft.content.displayChannel}. Review the recipient and body below before approving."
                    else
                        "This exact message will be sent once through your approved Gmail account. Review the To, CC and BCC recipients below before approving.",
                    color = Stone,
                )
                GmailExactMessage(r.draft, name)
                Text(
                    "Approval expires · " + DateFormat.getTimeInstance().format(Date(r.expiresAt)),
                    color = if (clock >= r.expiresAt) Apricot else Stone,
                )
                Text(
                    if (r.draft.content.delivery == "agent")
                        "Executor · Agent on ${r.draft.content.displayChannel}, approved by you"
                    else "Executor · Gmail connector, approved by you",
                    color = Stone,
                )
                Text(
                    "Approving this message does not give its author a standing Gmail permission.",
                    color = Stone,
                )
                Primary(
                    "Approve and send this message",
                    editable && clock < r.expiresAt,
                    c::approve,
                )
                TextButton(onClick = back, enabled = !c.busy) {
                    Text("Return to draft without sending")
                }
            }
            c.editor != null -> {
                val e = c.editor!!
                val saved = c.saved
                val canEdit = editable && (saved == null || saved.status == "pending")
                Text(
                    if (saved == null) "A little draft, for your review"
                    else "Revision ${saved.revision} · ${saved.status}",
                    style = MaterialTheme.typography.headlineSmall,
                )
                saved?.let {
                    Text(
                        (if (it.sourceKind == "agent") "Prepared by " else "Prepared by you for ") +
                            name(it.agentId),
                        color = Stone,
                    )
                }
                Text(
                    "Edits stay on this device until you save. Saving and reviewing do not send.",
                    color = Stone,
                )
                if (saved == null || saved.status in listOf("pending", "dismissed"))
                    Text("Not sent", color = Sage)
                GmailDraftEditorFields(c, canEdit)
                if (e.delivery != "agent")
                    TextButton(onClick = { c.pickFiles() }, enabled = canEdit) {
                        Text("Choose saved attachments")
                    }
                if (c.conflict) {
                    Text(
                        "Furby's saved revision changed. Your local edits are retained.",
                        color = Apricot,
                    )
                    TextButton(onClick = { compare = true }) { Text("Compare with saved revision") }
                    if (compare && saved != null) {
                        GmailExactMessage(saved, name)
                        TextButton(onClick = c::keepEdits, enabled = canEdit) {
                            Text("Keep my edits on this saved revision")
                        }
                    }
                }
                Primary("Save draft", canEdit && !c.conflict, c::save)
                if (saved != null) {
                    val attempted = c.history.any { it.revision == saved.revision }
                    if (attempted && saved.status == "pending")
                        Text(
                            "This revision already has an attempt. Save a new revision and review again.",
                            color = Stone,
                        )
                    Primary(
                        "Review saved message",
                        canEdit && !c.changed && !c.conflict && !attempted,
                        c::prepare,
                    )
                    TextButton(onClick = { c.open(saved.id) }, enabled = !c.busy) {
                        Text("Refresh saved draft")
                    }
                    TextButton(onClick = c::useSaved, enabled = canEdit) {
                        Text("Use saved content and discard local edits")
                    }
                    TextButton(onClick = { dismiss = true }, enabled = canEdit) {
                        Text("Dismiss saved draft")
                    }
                }
                if (c.history.isNotEmpty()) {
                    Text("Action history", style = MaterialTheme.typography.titleMedium)
                    for (receipt in c.history) ActionRow(
                        "Revision ${receipt.revision} · " + receipt.status.replace('-', ' '),
                        receipt.account,
                    ) {
                        c.showAction(receipt)
                    }
                    if (c.historyNext != null)
                        TextButton(onClick = { c.loadHistory(true) }) { Text("Earlier actions") }
                }
            }
            else -> {
                Text(
                    "Proposals, with you in charge",
                    style = MaterialTheme.typography.headlineSmall,
                )
                Text(
                    "Messages prepared by " +
                        (c.scopeAgent?.let(name) ?: "your Companion and Minions") +
                        ". Each keeps its author, conversation and exact saved revisions.",
                    color = Stone,
                )
                Primary("New email draft", editable) { c.newDraft(defaultAccount) }
                if (c.items.isEmpty() && !c.loading)
                    EmptyPanel(
                        "No drafts yet",
                        "Ask your Companion or a Minion to prepare an email, or write one here.",
                    )
                for (item in c.items) SoftCard(onClick = { c.open(item.id) }) {
                    Text("Gmail · " + item.subject, style = MaterialTheme.typography.titleMedium)
                    Text(
                        name(item.agentId) + " · revision ${item.revision} · ${item.status}",
                        color = Stone,
                    )
                    Text(
                        "To · " + item.to.joinToString(", "),
                        style = MaterialTheme.typography.bodySmall,
                        color = Stone,
                    )
                    Text(item.excerpt, maxLines = 3)
                }
                if (c.next != null)
                    TextButton(onClick = { c.refresh(true) }, enabled = !c.loading) {
                        Text("Earlier drafts")
                    }
                TextButton(onClick = { c.refresh() }, enabled = !c.loading) {
                    Text("Refresh drafts")
                }
            }
        }
    }
    if (dismiss)
        AlertDialog(
            onDismissRequest = { dismiss = false },
            title = { Text("Dismiss this saved draft?") },
            text = { Text("It stays in your history. No message will be sent.") },
            confirmButton = {
                TextButton(
                    onClick = {
                        dismiss = false
                        c.dismiss()
                    }
                ) {
                    Text("Dismiss draft")
                }
            },
            dismissButton = { TextButton(onClick = { dismiss = false }) { Text("Keep draft") } },
        )
}

@Composable
private fun GmailExactMessage(d: GmailDraftRecord, name: (String) -> String) {
    SoftCard {
        Text(d.content.displayTitle, style = MaterialTheme.typography.titleLarge)
        if (d.content.contextSummary.isNotBlank())
            Text(d.content.contextSummary, color = Stone)
        Text(
            (if (d.sourceKind == "agent") "Prepared by " else "Prepared by you for ") +
                name(d.agentId) +
                " · saved revision ${d.revision}",
            color = Stone,
        )
        if (d.content.account.isNotBlank()) Text("From · " + d.content.account)
        Text("To · " + d.content.to.joinToString(", "))
        if (d.content.cc.isNotEmpty()) Text("Cc · " + d.content.cc.joinToString(", "))
        if (d.content.bcc.isNotEmpty()) Text("Bcc · " + d.content.bcc.joinToString(", "))
        HorizontalDivider(color = Graphite)
        Text(d.content.body)
        for (file in d.files) {
            Text(file.name + " · version ${file.revision} · " + fileSize(file.bytes))
            Text(
                "SHA-256 · " + file.sha256,
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        }
    }
}
