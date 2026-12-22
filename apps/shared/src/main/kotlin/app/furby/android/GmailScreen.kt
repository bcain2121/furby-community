package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation

@Composable
internal fun GmailScreen(vm: FurbyViewModel) {
    val context = LocalPlatformContext.current
    if ("gmail-auth-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Gmail", vm::back)
            Text("Update the server for protected Google sign-in.", color = Stone)
        }
        return
    }
    GmailContent(
        vm.gmail,
        vm::back,
        { raw ->
            val uri = PlatformUri.parse(raw)
            if (uri.scheme == "https" && uri.host == "accounts.google.com")
                try {
                    context.openUrl(uri.toString())
                } catch (_: Exception) {
                    vm.gmail.browserUnavailable()
                }
        },
        if ("gmail-drafts-v1" in vm.state.features) ({ vm.openGmailDrafts() }) else null,
    )
}

@Composable
internal fun GmailContent(
    c: GmailController,
    back: () -> Unit,
    open: (String) -> Unit,
    drafts: (() -> Unit)? = null,
) {
    ProtectPrivateSettings()
    var callback by remember(c.setup?.id, c.setup?.promptId) { mutableStateOf("") }
    val setup = c.setup
    val review = c.review
    val catalog = c.catalog
    key(setup?.id, review != null) {
        ScrollPage {
            BackTitle(if (review != null) "Review Google sign-in" else "Gmail", back)
            Text("Your account, one connection", style = MaterialTheme.typography.headlineSmall)
            Text(
                "Gmail belongs to this Furby installation. Signing in does not grant Minions access or send a message.",
                color = Stone,
            )
            if (drafts != null && setup?.active != true && review == null)
                ActionRow("Drafts & approvals", "Return to saved message proposals", drafts)
            c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            c.notice?.let { Text(it, color = Sage) }
            if (c.loading || c.busy || c.inputSending)
                LinearProgressIndicator(
                    Modifier.fillMaxWidth(),
                    color = Apricot,
                    trackColor = Graphite,
                )
            c.pending?.let {
                SoftCard {
                    Text("Sign-in needs a receipt", style = MaterialTheme.typography.titleMedium)
                    Text(it.getString("account"))
                    Text(
                        "This exact reviewed request is retained. Reconnecting does not start another sign-in.",
                        color = Stone,
                    )
                    Primary("Recover Google sign-in", !c.busy && !c.blocked, c::retry)
                }
            }
            when {
                review != null -> {
                    SoftCard {
                        Text(
                            review.getString("account"),
                            style = MaterialTheme.typography.titleLarge,
                        )
                        Text(
                            "Existing Google app · Gmail read-only and send permissions",
                            color = Stone,
                        )
                    }
                    Text(
                        "Google will ask you to approve access for this account. Choose the same account in the browser. Furby verifies its identity before saving a compatible Gmail CLI credential on the server.",
                        color = Stone,
                    )
                    Text(
                        "This sign-in lasts up to five minutes. On the phone, the final localhost page may not load: copy its complete address into the protected field here. Never send the callback through chat.",
                        color = Stone,
                    )
                    Text("Not started yet", color = Apricot)
                    Primary("Start Google sign-in", !c.busy && !c.blocked, c::confirm)
                    TextButton(onClick = { c.back() }, enabled = !c.busy) {
                        Text("Keep current connection")
                    }
                }
                setup != null -> {
                    SoftCard {
                        Text(setup.account, style = MaterialTheme.typography.titleLarge)
                        Text(setup.status, color = if (setup.status == "succeeded") Sage else Stone)
                    }
                    setup.reason?.let { Text(it.replace('-', ' '), color = Stone) }
                    if (setup.active) {
                        setup.url?.let { url ->
                            Primary("Open Google sign-in", !c.busy && !c.inputSending) { open(url) }
                        }
                        if (setup.promptId != null) {
                            OutlinedTextField(
                                callback,
                                { callback = it },
                                label = { Text("Complete Google callback URL") },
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
                                "Use the complete final URL from this Google sign-in, including state. It goes privately to the same worker, never to a model.",
                                color = Stone,
                            )
                            Primary(
                                "Submit Google callback",
                                callback.isNotBlank() && !c.inputSending,
                            ) {
                                val value = callback
                                callback = ""
                                c.input(value)
                            }
                        }
                        TextButton(onClick = c::observe, enabled = !c.busy) {
                            Text("Check Google sign-in")
                        }
                        TextButton(onClick = c::cancel, enabled = !c.busy && !c.inputSending) {
                            Text("Cancel Google sign-in")
                        }
                    } else {
                        Text(
                            if (setup.status == "succeeded")
                                "Google verified the selected account and saved its Gmail credential on the server. This device receives no token. Sending still requires a separate exact-message approval."
                            else
                                "No sign-in is restarted automatically. A cancelled or uncertain exchange may already have changed credentials; check the account state before starting another.",
                            color = Stone,
                        )
                        Primary("Return to Gmail", !c.busy, c::dismiss)
                    }
                }
                else -> {
                    SoftCard {
                        Text("Gmail CLI", style = MaterialTheme.typography.titleMedium)
                        Text(
                            if (catalog?.installed == true) "Installed · ${catalog.version}"
                            else "Not available",
                            color = Stone,
                        )
                        Text(
                            if (catalog?.configured == true) "Existing Google client configured"
                            else "Google client needs setup on the server",
                            color = Stone,
                        )
                        catalog?.problem?.let { Text(it, color = Apricot) }
                    }
                    for (address in catalog?.accounts.orEmpty()) SoftCard {
                        Text(address, style = MaterialTheme.typography.titleMedium)
                        Text(
                            "Local credential configured. This is not a live account/scopes test.",
                            color = Stone,
                        )
                    }
                    if (catalog != null && catalog.accounts.isEmpty())
                        Text("No Gmail account authorized yet.", color = Stone)
                    OutlinedTextField(
                        c.account,
                        c::account,
                        label = { Text("Google account email") },
                        singleLine = true,
                        keyboardOptions =
                            KeyboardOptions(
                                autoCorrectEnabled = false,
                                keyboardType = KeyboardType.Email,
                            ),
                        modifier = Modifier.fillMaxWidth(),
                        enabled = !c.busy && c.pending == null && !c.blocked,
                    )
                    for (address in catalog?.suggestions.orEmpty()) TextButton(
                        onClick = { c.account(address) },
                        enabled = !c.busy && c.pending == null && !c.blocked,
                    ) {
                        Text("Use $address")
                    }
                    Text(
                        "Suggestions come from local Drive account names. Their tokens and permissions are not copied to Gmail.",
                        color = Stone,
                    )
                    Primary(
                        "Review Google sign-in",
                        !c.busy &&
                            c.pending == null &&
                            !c.blocked &&
                            catalog?.configured == true &&
                            catalog.installed &&
                            catalog.problem == null &&
                            c.account.isNotBlank(),
                        c::prepare,
                    )
                    TextButton(onClick = c::refresh, enabled = !c.loading && !c.busy) {
                        Text("Refresh Gmail setup")
                    }
                }
            }
        }
    }
}
