package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

/** Shared fields for the standalone history editor and the in-conversation editor. */
@Composable
internal fun GmailDraftEditorFields(
    c: GmailDraftController,
    enabled: Boolean,
    compact: Boolean = false,
) {
    val e = c.editor ?: return
    val agentMode = e.delivery == "agent"
    val chatMode = e.format == "chat"
    var addresses by
        remember(e.draftId) {
            mutableStateOf((!compact && !chatMode) || e.cc.isNotEmpty() || e.bcc.isNotEmpty())
        }
    var from by remember(e.draftId) { mutableStateOf(!compact && (!agentMode || e.account.isNotBlank())) }
    if (from)
        OutlinedTextField(
            e.account,
            { v -> c.edit { it.copy(account = v.take(254)) } },
            label = {
                Text(if (agentMode) "From account / handle (optional)" else "From Gmail account")
            },
            singleLine = true,
            enabled = enabled,
            keyboardOptions =
                KeyboardOptions(
                    keyboardType = if (agentMode) KeyboardType.Text else KeyboardType.Email
                ),
            modifier = Modifier.fillMaxWidth(),
        )
    else if (!agentMode || e.account.isNotBlank())
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
                "From · " + e.account,
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
                modifier = Modifier.weight(1f),
            )
            TextButton(onClick = { from = true }, enabled = enabled) { Text("Change sender") }
        }
    else
        TextButton(onClick = { from = true }, enabled = enabled) { Text("Add sender / account") }
    for (kind in if (addresses) listOf("To", "Cc", "Bcc") else listOf("To")) {
        val value =
            when (kind) {
                "To" -> e.to
                "Cc" -> e.cc
                else -> e.bcc
            }
        OutlinedTextField(
            value,
            { v ->
                c.edit {
                    when (kind) {
                        "To" -> it.copy(to = v.take(2600))
                        "Cc" -> it.copy(cc = v.take(2600))
                        else -> it.copy(bcc = v.take(2600))
                    }
                }
            },
            label = { Text(if (kind == "To" && agentMode) "To (recipient)" else kind) },
            singleLine = true,
            enabled = enabled,
            keyboardOptions =
                KeyboardOptions(
                    keyboardType = if (agentMode) KeyboardType.Text else KeyboardType.Email
                ),
            modifier = Modifier.fillMaxWidth(),
        )
    }
    if (!addresses && !chatMode)
        TextButton(onClick = { addresses = true }, enabled = enabled) { Text("Cc / Bcc") }
    if (!chatMode || e.subject.isNotBlank())
        OutlinedTextField(
            e.subject,
            { v -> c.edit { it.copy(subject = v.take(200)) } },
            label = { Text("Subject") },
            enabled = enabled,
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
    // This editor deliberately keeps Enter as a newline, including on Mac.
    OutlinedTextField(
        e.body,
        { v -> c.edit { it.copy(body = v.take(32000)) } },
        label = { Text("Message") },
        enabled = enabled,
        minLines = 5,
        maxLines = 14,
        modifier = Modifier.fillMaxWidth(),
    )
    for (id in e.attachments) {
        val file = (c.saved?.files.orEmpty() + c.files).find { it.id == id }
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(file?.name ?: "Selected exact file version")
            Text(
                file?.let {
                    "Version " + it.revision + " · " + fileSize(it.bytes) + " · " + it.availability
                } ?: id,
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
            TextButton(onClick = { c.toggleFile(id) }, enabled = enabled) {
                Text("Remove this attachment")
            }
        }
    }
}
