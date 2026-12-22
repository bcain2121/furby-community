package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import org.json.JSONObject

@Composable
internal fun InlineIntegrationCard(
    session: InlineIntegrationSession,
    post: ChatCardPost,
    identity: (String) -> String,
) {
    val c = session.controller
    val data = post.value
    val context = LocalPlatformContext.current
    val open: (String) -> Unit = { url ->
        val uri = PlatformUri.parse(url)
        if (uri.scheme == "https" && uri.userInfo == null) context.openUrl(url)
    }
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current
    DisposableEffect(lifecycle, c) {
        val observer =
            androidx.lifecycle.LifecycleEventObserver { _, event ->
                if (event == androidx.lifecycle.Lifecycle.Event.ON_RESUME) c.resumed()
            }
        lifecycle.lifecycle.addObserver(observer)
        onDispose { lifecycle.lifecycle.removeObserver(observer) }
    }
    val operation = data.getJSONObject("operation")
    val apps = data.optJSONArray("apps")?.items { it }.orEmpty()
    // A search with no app to choose has nothing to manage here, whatever its status.
    val nothingToManage =
        operation.getString("action") == "search" && apps.isEmpty() && c.app == null
    val needsSignIn =
        operation.getString("action") == "connect" &&
            data.getString("status") == "succeeded" &&
            c.authUrl == null
    val recoveryVisible =
        c.pending != null || c.review != null || c.error != null || c.authUrl != null
    val showControls = session.expanded && !nothingToManage || recoveryVisible
    val routine =
        data.getString("status") == "succeeded" &&
            !session.loading &&
            !c.catalogLoading &&
            !c.busy &&
            session.error == null &&
            !nothingToManage
    if (!showControls && !needsSignIn && routine) {
        ChatActivityLink(
            "App connection · " + identity(data.getString("agentId")),
            status = if (data.getString("status") == "running") "Checking…" else null,
            description = "Manage app connection for " + identity(data.getString("agentId")),
        ) {
            session.expanded = true
            c.enter()
        }
        session.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        return
    }
    SoftCard(modifier = Modifier.widthIn(max = 650.dp)) {
        Text("App connection", style = MaterialTheme.typography.titleMedium)
        Text(
            "Requested by " + identity(data.getString("agentId")),
            color = Stone,
            style = MaterialTheme.typography.labelMedium,
        )
        val operation = data.getJSONObject("operation")
        val result = data.optJSONObject("data")
        val action = operation.getString("action")
        Text(
            when {
                data.getString("status") == "running" -> "Checking connection…"
                data.getString("status") == "uncertain" ->
                    result?.optionalText("error")?.takeIf { it.isNotBlank() }
                        ?: "Check account status before trying again."
                action == "grant" ->
                    if (operation.getBoolean("enabled"))
                        "Account access shared with " + identity(operation.getString("agentId"))
                    else "Account access removed"
                action == "connect" -> "Continue sign-in, then check the account here."
                nothingToManage -> "No matching apps were found."
                else -> "Choose an app to connect or manage its access."
            },
            color = Stone,
        )
        session.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (action == "connect" && data.getString("status") == "succeeded" && c.authUrl == null)
            TextButton(
                onClick = { session.signIn(post.threadId, post.referenceId, open) },
                enabled = !session.loading,
            ) {
                Text("Continue sign-in")
            }
        if (data.getString("status") == "running" && !c.busy)
            LinearProgressIndicator(Modifier.fillMaxWidth())
        if (!showControls) {
            if (!nothingToManage)
                TextButton(
                    onClick = {
                        session.expanded = true
                        c.enter()
                    }
                ) {
                    Text("Manage here")
                }
        } else {
            c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
            if (c.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (c.pending != null && !c.busy)
                TextButton(onClick = c::retry) { Text("Check saved request") }
            if (c.review != null) {
                Text("Disconnect this account?", style = MaterialTheme.typography.titleSmall)
                Text(c.review!!.optString("accountId"), color = Stone)
                TextButton(onClick = c::approve, enabled = !c.busy) { Text("Disconnect") }
                TextButton(onClick = c::cancelReview) { Text("Cancel") }
            }
            if (c.app == null) {
                for (app in apps) TextButton(
                    onClick = { c.openChatApp(app) },
                    enabled = !c.busy && c.pending == null,
                ) {
                    Text(app.getString("name"))
                }
            } else {
                IntegrationAppContent(c, open, true)
                TextButton(onClick = c::cancelInline, enabled = !c.busy && c.pending == null) {
                    Text("Choose another app")
                }
            }
            if (!c.busy && c.pending == null)
                TextButton(onClick = { session.expanded = false }) { Text("Done") }
        }
    }
}
