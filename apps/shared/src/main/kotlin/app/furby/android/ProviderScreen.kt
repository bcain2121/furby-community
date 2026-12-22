package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation

@Composable
internal fun ProviderScreen(vm: FurbyViewModel) {
    if ("providers-v1" !in vm.state.features) {
        ScrollPage {
            BackTitle("Provider setup", vm::back)
            Text(
                "Update the server to manage its native Pi model-provider sign-ins.",
                color = Stone,
            )
        }
        return
    }
    val context = LocalPlatformContext.current
    ProviderContent(vm.providers, vm::back) { raw ->
        val uri = PlatformUri.parse(raw)
        if (uri.scheme == "https" && uri.host != null)
            try {
                context.openUrl(uri.toString())
            } catch (_: Exception) {
                vm.providers.browserUnavailable()
            }
    }
}

@Composable
internal fun ProviderContent(c: ProviderController, back: () -> Unit, open: (String) -> Unit) {
    ProtectPrivateSettings()
    var query by rememberSaveable { mutableStateOf("") }
    // Deliberately not saveable: credentials and callbacks never enter preferences or saved
    // navigation.
    var input by remember(c.setup?.prompt?.id) { mutableStateOf("") }
    val setup = c.setup
    val provider = c.selected
    val review = c.review
    ScrollPage {
        BackTitle(if (review != null) "Review provider setup" else "Provider setup", back)
        Text("One setup, every identity", style = MaterialTheme.typography.headlineSmall)
        Text(
            "Model providers belong to this Furby installation. Your Companion and Minions keep their own model choices, memories and tool permissions.",
            color = Stone,
        )
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        c.notice?.let { Text(it, color = Sage) }
        if (c.loading || c.busy || c.inputSending)
            LinearProgressIndicator(Modifier.fillMaxWidth(), color = Apricot, trackColor = Graphite)
        c.pending?.let { pending ->
            SoftCard {
                Text("Setup needs a receipt", style = MaterialTheme.typography.titleMedium)
                Text(
                    "${pending.name} · ${pending.operation} · ${pending.method?:"stored credential"}"
                )
                Text(
                    "This reviewed request is kept. Reconnecting does not start it again.",
                    color = Stone,
                )
                Primary("Recover reviewed setup", !c.busy && !c.blocked, c::retry)
            }
        }
        if (review != null) {
            SoftCard {
                Text(review.name, style = MaterialTheme.typography.titleLarge)
                Text(review.providerId, color = Stone)
                Text(
                    if (review.operation == "logout") "Remove this provider’s stored Pi credential"
                    else
                        "Native Pi sign-in · " +
                            if (review.method == "oauth") "Browser or device code" else "API key"
                )
            }
            Text(
                "This changes shared authentication on this server and can affect every Furby identity and other Pi apps using that store, including current model requests.",
                color = Stone,
            )
            if (review.operation == "logout")
                Text(
                    "This removes the local stored credential. It does not revoke access at the provider or remove environment/runtime configuration.",
                    color = Stone,
                )
            else
                Text(
                    "Enter secrets only in the protected setup form. Keys and callback URLs are sent to the native worker, never to chat or model prompts. Setup expires after five minutes.",
                    color = Stone,
                )
            if (
                provider?.source in
                    listOf("runtime", "environment", "models_json_key", "models_json_command")
            )
                Text(
                    "This provider also has ${provider?.source?.replace('_',' ')} authentication. That configuration can take priority over a newly stored sign-in.",
                    color = Apricot,
                )
            Text("Not started yet", color = Apricot)
            Primary("Confirm provider setup", !c.busy && !c.blocked, c::confirm)
            TextButton(onClick = { c.back() }, enabled = !c.busy) { Text("Keep current setup") }
        } else if (setup != null) {
            SoftCard {
                Text(
                    c.providers.find { it.id == setup.providerId }?.name ?: setup.providerId,
                    style = MaterialTheme.typography.titleLarge,
                )
                Text(
                    "${setup.operation} · ${setup.status}",
                    color = if (setup.status == "succeeded") Sage else Stone,
                )
            }
            if (setup.active) {
                Text(
                    "This setup continues for a bounded time while you use the browser. Returning here only checks its status.",
                    color = Stone,
                )
                setup.url?.let { url ->
                    Text(
                        "Sign in at " + (PlatformUri.parse(url).host ?: "the provider"),
                        color = Stone,
                    )
                    setup.code?.let { Text(it, style = MaterialTheme.typography.headlineMedium) }
                    Primary("Open provider sign-in", !c.busy) { open(url) }
                }
                setup.prompt?.let { prompt ->
                    Text(prompt.message, style = MaterialTheme.typography.titleMedium)
                    if (prompt.type == "select")
                        for ((id, label) in prompt.options) TextButton(
                            onClick = { c.input(id) },
                            enabled = !c.busy && !c.inputSending,
                        ) {
                            Text(label)
                        }
                    else {
                        if (prompt.type == "manual_code")
                            Text(
                                "If the browser cannot reach this server’s callback, copy the complete final URL from its address bar, including code and state, and paste it here. Do not paste it into chat.",
                                color = Stone,
                            )
                        OutlinedTextField(
                            input,
                            { input = it },
                            label = {
                                Text(
                                    if (prompt.type == "manual_code") "Complete callback URL"
                                    else if (prompt.type == "secret") "Secret value"
                                    else "Setup value"
                                )
                            },
                            modifier = Modifier.fillMaxWidth(),
                            singleLine = true,
                            visualTransformation =
                                if (prompt.type in listOf("secret", "manual_code"))
                                    PasswordVisualTransformation()
                                else VisualTransformation.None,
                            keyboardOptions =
                                KeyboardOptions(
                                    autoCorrectEnabled = false,
                                    keyboardType =
                                        if (prompt.type in listOf("secret", "manual_code"))
                                            KeyboardType.Password
                                        else KeyboardType.Text,
                                ),
                            enabled = !c.busy && !c.inputSending,
                        )
                        Primary(
                            "Submit this setup step",
                            input.isNotBlank() && !c.busy && !c.inputSending,
                        ) {
                            val value = input
                            input = ""
                            c.input(value)
                        }
                    }
                }
                TextButton(onClick = c::observe, enabled = !c.busy && !c.inputSending) {
                    Text("Check setup status")
                }
                TextButton(onClick = c::cancel, enabled = !c.busy && !c.inputSending) {
                    Text("Cancel provider setup")
                }
            } else {
                if (setup.reason == "unsupported-method")
                    Text(
                        "This browser method cannot supply the required state, PKCE and callback checks. Use a supported device-code method or configure this provider through Pi on the server.",
                        color = Apricot,
                    )
                Text(
                    when (setup.status) {
                        "succeeded" ->
                            "Pi completed this operation. Check configuration and available models; completion is not an inference/network test."
                        "uncertain" ->
                            "Setup ended without a confirmed outcome. A credential may already have been saved or removed. Check configuration before starting another setup."
                        "cancelled" ->
                            "Setup was cancelled. A provider exchange already completed cannot be undone; check the stored status."
                        else ->
                            "Setup expired. It will not restart automatically. Check configuration before beginning again."
                    },
                    color = Stone,
                )
                if (setup.refreshNeeded)
                    Text(
                        "Credentials changed, but the local provider snapshot needs a refresh.",
                        color = Apricot,
                    )
                Primary("Close setup result", !c.busy, c::dismiss)
            }
        } else if (c.pendingTest != null) {
            SoftCard {
                Text("Model test needs a receipt", style = MaterialTheme.typography.titleMedium)
                Text(c.pendingTest!!.getString("model"))
                Text(
                    "Recover the same reviewed request. This checks the original receipt without repeating inference.",
                    color = Stone,
                )
                Primary("Recover model test", !c.busy && !c.blocked, c::retryTest)
            }
        } else if (c.testResult != null) {
            val result = c.testResult!!
            SoftCard {
                Text("Model connection test", style = MaterialTheme.typography.titleLarge)
                Text(result.model)
                Text(result.status, color = if (result.status == "succeeded") Sage else Stone)
            }
            if (result.status == "running") {
                Text(
                    "One bounded request is running. Chat and memory are not part of this test.",
                    color = Stone,
                )
                TextButton(onClick = c::observeTest, enabled = !c.busy) { Text("Check model test") }
                TextButton(onClick = c::cancelTest, enabled = !c.busy) { Text("Stop model test") }
            } else {
                Text(
                    if (result.status == "succeeded")
                        "The provider returned a model response. Reported usage: ${result.inputTokens} input and ${result.outputTokens} output tokens."
                    else
                        "No bounded successful result was confirmed. The provider may already have consumed allowance. Recovering this receipt never sends another request.",
                    color = Stone,
                )
                Primary("Close model test", !c.busy, c::dismissTest)
            }
        } else if (c.testPicking) {
            Text(
                if (c.testReview) "Review model connection test" else "Choose a test model",
                style = MaterialTheme.typography.titleLarge,
            )
            if (c.testReview) {
                Text(c.testModel ?: "", style = MaterialTheme.typography.titleMedium)
                Text(
                    "One fixed request: “Reply only READY.” No conversation, memory, attachments or tools are sent. Up to 16 output tokens, 30 seconds and no automatic retry. Provider usage charges or subscription allowance may apply.",
                    color = Stone,
                )
                Text("No request sent yet", color = Apricot)
                Primary("Send one model test", !c.busy && !c.blocked, c::confirmTest)
                TextButton(onClick = { c.back() }, enabled = !c.busy) { Text("Keep editing test") }
            } else {
                for (model in c.testModels) Row {
                    RadioButton(
                        c.testModel == model.id,
                        { c.chooseTestModel(model.id) },
                        modifier =
                            Modifier.semantics { contentDescription = "Test using ${model.id}" },
                    )
                    Column {
                        Text(model.name)
                        Text(model.id, color = Stone)
                    }
                }
                if (c.testModels.isEmpty())
                    Text(
                        "No configured physical chat model is available for this provider. Check its sign-in and reload configuration first.",
                        color = Stone,
                    )
                Primary("Review model test", c.testModel != null && !c.busy, c::reviewTest)
            }
        } else if (provider != null && c.pending == null) {
            SoftCard {
                Text(provider.name, style = MaterialTheme.typography.titleLarge)
                Text(provider.id, color = Stone)
                Text(
                    if (provider.configured) "Authentication configured"
                    else "Authentication not configured",
                    color = if (provider.configured) Sage else Stone,
                )
                Text(
                    "Source: ${provider.source?.replace('_',' ')?:"none"} · stored: ${provider.storedType?:"none"}",
                    color = Stone,
                )
                Text("Catalog chat models: ${provider.models}", color = Stone)
            }
            Text(
                "Configured status is presence, not proof that credentials are valid or the provider is reachable.",
                color = Stone,
            )
            for (method in provider.methods) Primary(
                if (method == "oauth") "Review browser sign-in" else "Review API key setup",
                !c.busy && !c.blocked,
            ) {
                c.prepare("login", method)
            }
            if (provider.methods.isEmpty())
                Text(
                    "This provider has no interactive native Pi login. Configure its supported ambient credentials on the server, then reload configuration.",
                    color = Stone,
                )
            if (provider.storedType != null)
                TextButton(onClick = { c.prepare("logout") }, enabled = !c.busy && !c.blocked) {
                    Text("Review removing stored sign-in")
                }
            TextButton(onClick = c::checkConfiguration, enabled = !c.busy) {
                Text("Reload provider configuration")
            }
            TextButton(onClick = c::chooseTest, enabled = !c.busy && !c.blocked) {
                Text("Test a model connection")
            }
        } else if (c.pending == null) {
            OutlinedTextField(
                query,
                { query = it },
                label = { Text("Find a model provider") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )
            for (item in
                c.providers.filter { (it.id + " " + it.name).contains(query, true) }) ActionRow(
                item.name,
                if (item.configured) "Configured · ${item.models} catalog chat models"
                else "Set up · ${item.models} catalog chat models",
            ) {
                c.select(item.id)
            }
            if (!c.loading && c.providers.isEmpty())
                Text(
                    "Provider metadata is unavailable. Refresh to check the server.",
                    color = Stone,
                )
            TextButton(onClick = c::refresh, enabled = !c.loading && !c.busy) {
                Text("Refresh provider list")
            }
        }
    }
}
