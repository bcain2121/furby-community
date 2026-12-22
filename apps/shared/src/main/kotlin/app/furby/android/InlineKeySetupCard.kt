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
internal fun InlineKeySetupCard(
    session: InlineKeySession,
    request: KeySetup,
    identity: (String) -> String,
) {
    val c = session.controller
    val form = c.form
    var secret by remember(form?.id) { mutableStateOf("") }
    DisposableEffect(form?.id) { onDispose { secret = "" } }
    LaunchedEffect(request.status) { if (request.status != "pending") secret = "" }
    if (session.expanded && form != null && request.status == "pending") ProtectPrivateSettings()
    SoftCard {
        Text(
            if (request.status == "fulfilled") "Key ready · ${request.label}"
            else if (request.status == "dismissed") "Key setup dismissed"
            else "Service key · ${request.label}",
            style = MaterialTheme.typography.titleMedium,
            color = if (request.status == "fulfilled") Sage else Ivory,
        )
        Text(
            "For " + identity(request.agentId),
            style = MaterialTheme.typography.labelMedium,
            color = Stone,
        )
        if (request.status == "pending" || session.expanded) {
            Text(request.purpose)
            Text(request.name, color = Stone, style = MaterialTheme.typography.bodySmall)
        }
        if (request.status == "pending") {
            if (!session.expanded)
                TextButton(
                    onClick = {
                        session.expanded = true
                        c.enter(request.agentId)
                    }
                ) {
                    Text("Set up securely")
                }
            else {
                if (c.busy || c.loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                c.notice?.let { Text(it, color = Sage) }
                if (c.pending != null && !c.busy) {
                    Text("Your saved change needs checking.", color = Stone)
                    TextButton(onClick = c::recover) { Text("Check saved change") }
                    TextButton(onClick = c::abandon) { Text("Cancel unaccepted change") }
                }
                if (c.review != null) {
                    val review = c.review!!
                    Text(
                        "Share ${request.name} with ${identity(request.agentId)}?",
                        style = MaterialTheme.typography.titleSmall,
                    )
                    Text(
                        "The Companion keeps the source key. Other Minions do not receive access.",
                        color = Stone,
                    )
                    Row {
                        TextButton(onClick = c::confirm, enabled = !c.busy) { Text("Share key") }
                        TextButton(onClick = { c.back() }, enabled = !c.busy) { Text("Cancel") }
                    }
                } else if (form != null) {
                    Text(
                        "Held by the Companion; shared only with ${identity(request.agentId)} when needed.",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    OutlinedTextField(
                        secret,
                        { secret = it },
                        label = { Text("API key or secret value") },
                        singleLine = true,
                        visualTransformation = PasswordVisualTransformation(),
                        keyboardOptions =
                            KeyboardOptions(
                                keyboardType = KeyboardType.Password,
                                autoCorrectEnabled = false,
                            ),
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !c.busy,
                    )
                    Text(
                        "Sent directly to protected storage. Never added to the conversation.",
                        color = Stone,
                        style = MaterialTheme.typography.bodySmall,
                    )
                    TextButton(
                        onClick = {
                            val value = secret
                            secret = ""
                            c.save(form.name, form.label, value)
                        },
                        enabled =
                            !c.busy &&
                                !c.blocked &&
                                secret.isNotBlank() &&
                                secret.toByteArray().size <= 8192,
                    ) {
                        Text("Save key")
                    }
                    TextButton(
                        onClick = {
                            secret = ""
                            c.back()
                        },
                        enabled = !c.busy && c.pending == null,
                    ) {
                        Text("Cancel")
                    }
                } else if (!c.loading && c.pending == null) {
                    val existing = (c.entries + c.ownerChoices).find { it.name == request.name }
                    val ready =
                        existing != null &&
                            (request.agentId == c.ownerId || request.agentId in existing.sharedWith)
                    if (ready)
                        Text(
                            "${identity(request.agentId)} already has this key. Check this request to confirm.",
                            color = Sage,
                        )
                    else if (existing != null)
                        TextButton(
                            onClick = { c.prepare(existing, "share", request.agentId) },
                            enabled = !c.blocked && !c.busy,
                        ) {
                            Text("Use saved Companion key")
                        }
                    else
                        TextButton(onClick = { c.add(request) }, enabled = !c.blocked && !c.busy) {
                            Text("Enter key securely")
                        }
                    TextButton(onClick = { c.dismiss(request) }, enabled = !c.busy && !c.blocked) {
                        Text("Not now")
                    }
                }
                if (form == null && c.pending == null && c.review == null)
                    TextButton(onClick = { session.expanded = false }) { Text("Collapse") }
            }
        } else
            TextButton(onClick = { session.expanded = !session.expanded }) {
                Text(if (session.expanded) "Less" else "Details")
            }
    }
}
