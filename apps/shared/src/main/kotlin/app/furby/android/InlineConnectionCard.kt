package app.furby.android

import androidx.compose.material3.*
import androidx.compose.runtime.*

@Composable
internal fun InlineConnectionCard(vm: FurbyViewModel, post: ChatCardPost) {
    InlineConnectionContent(
        vm.inlineServices.connection(post.referenceId),
        post.value,
        vm.state.companion,
    )
}

@Composable
internal fun InlineConnectionContent(
    session: InlineConnectionSession,
    request: org.json.JSONObject,
    companion: Agent?,
) {
    val c = session.controller
    val context = LocalPlatformContext.current
    val open: (String) -> Unit = { url ->
        val uri = PlatformUri.parse(url)
        if (
            uri.scheme == "https" ||
                uri.scheme == "http" && uri.host in listOf("localhost", "127.0.0.1", "[::1]")
        )
            try {
                context.openUrl(url)
            } catch (_: Exception) {
                c.browserUnavailable()
            }
    }
    SoftCard {
        Text(
            "Connection · " + request.getString("name"),
            style = MaterialTheme.typography.titleMedium,
        )
        Text(request.getString("purpose"), color = Stone)
        if (!session.expanded)
            TextButton(
                onClick = {
                    session.expanded = true
                    c.enter()
                }
            ) {
                Text(
                    if (request.optionalText("connectionId") == null) "Set up here"
                    else "Review connection"
                )
            }
        else {
            LaunchedEffect(c.loading, request.optionalText("connectionId")) {
                if (!c.loading && c.view == "list")
                    request.optionalText("connectionId")?.let { c.select(it) }
            }
            if (c.view == "list") {
                if (c.loading) Text("Loading saved connections…", color = Stone)
                c.error?.let { Text(it, color = WarmError) }
                TextButton(
                    onClick = {
                        c.edit(add = true)
                        c.editFields(
                            request.getString("name"),
                            request.getJSONObject("config").toString(2),
                        )
                    },
                    enabled = !c.loading && !c.busy && c.pending == null && !c.blocked,
                ) {
                    Text("Edit proposed configuration")
                }
            } else ConnectionPanel(c, companion, {}, open, inline = true)
            if (!c.busy && !c.inputSending && c.pending == null)
                TextButton(onClick = { session.expanded = false }) { Text("Keep in chat") }
        }
    }
}
