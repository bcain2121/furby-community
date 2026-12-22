package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay

internal data class ChatStatusAction(
    val id: String,
    val priority: Int,
    val message: String,
    val label: String?,
    val enabled: Boolean = true,
    val error: Boolean = false,
    val action: () -> Unit = {},
)

internal fun prioritizedChatActions(items: List<ChatStatusAction>) =
    items
        .distinctBy { it.id }
        .sortedWith(compareBy<ChatStatusAction> { it.priority }.thenBy { it.id })

/** Recovery has one visible primary action; all other current actions remain inspectable. */
@Composable
internal fun ChatStatusStrip(items: List<ChatStatusAction>, scopeKey: String) {
    val ordered = prioritizedChatActions(items)
    if (ordered.isEmpty()) return
    val primary = ordered.first()
    var details by rememberSaveable(scopeKey) { mutableStateOf(false) }
    Surface(
        color = Graphite,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        shape = MaterialTheme.shapes.medium,
    ) {
        Row(
            Modifier.padding(start = 12.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                primary.message,
                Modifier.weight(1f).padding(vertical = 8.dp),
                color = if (primary.error) MaterialTheme.colorScheme.error else Stone,
                style = MaterialTheme.typography.bodySmall,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            primary.label?.let {
                TextButton(onClick = primary.action, enabled = primary.enabled) { Text(it) }
            }
            TextButton(onClick = { details = true }, modifier = Modifier.heightIn(min = 48.dp)) {
                Text("Details" + (if (ordered.size > 1) " (${ordered.size})" else ""))
            }
        }
    }
    if (details)
        AlertDialog(
            onDismissRequest = { details = false },
            title = { Text("Chat status and actions") },
            text = {
                androidx.compose.foundation.lazy.LazyColumn(
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    items(ordered.size, key = { ordered[it].id }) { index ->
                        val item = ordered[index]
                        Column {
                            Text(
                                item.message,
                                color = if (item.error) MaterialTheme.colorScheme.error else Ivory,
                            )
                            item.label?.let {
                                TextButton(
                                    onClick = {
                                        details = false
                                        item.action()
                                    },
                                    enabled = item.enabled,
                                ) {
                                    Text(it)
                                }
                            }
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { details = false }) { Text("Close") } },
        )
}

@Composable
internal fun ChatRecoveryStrip(vm: FurbyViewModel, agent: Agent, thread: String) {
    val s = vm.state
    var clock by remember(s.retryAt) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(s.retryAt) {
        while (s.retryAt != null && clock < s.retryAt) {
            delay(1000)
            clock = System.currentTimeMillis()
        }
    }
    val items = buildList {
        if (s.pendingSend && !s.busy)
            add(
                ChatStatusAction(
                    "pending-send",
                    100,
                    "Still checking whether your message arrived. Retry checks your saved message.",
                    "Retry",
                    agent.status == "active",
                    true,
                ) {
                    vm.send(true)
                }
            )
        vm.runRetries.pendingFor(thread).firstOrNull()?.let { id ->
            val retry = vm.runRetries.view(id)
            add(
                ChatStatusAction(
                    "run-retry",
                    100,
                    if (retry.busy) "Checking a saved retry…"
                    else
                        "A retry needs checking. Its saved request will be checked before more work starts.",
                    "Check retry",
                    !retry.busy && !vm.runRetries.blocked,
                    true,
                ) {
                    vm.runRetries.check(id)
                }
            )
        }
        if (vm.chatInteractions.threadId == thread) {
            if (vm.chatInteractions.pending != null && !vm.chatInteractions.busy)
                add(
                    ChatStatusAction(
                        "chat-pending",
                        100,
                        "Your choice is saved. Check that Furby received it.",
                        "Retry",
                        !vm.chatInteractions.busy,
                        true,
                        vm.chatInteractions::retry,
                    )
                )
            vm.chatInteractions.error?.let {
                add(
                    ChatStatusAction(
                        "chat-error",
                        200,
                        it,
                        "Refresh",
                        !vm.chatInteractions.busy,
                        true,
                    ) {
                        vm.chatInteractions.refresh()
                    }
                )
            }
        }
        if (vm.chatStops.threadId == thread) {
            if (vm.chatStops.pending != null)
                add(
                    ChatStatusAction(
                        "stop-pending",
                        100,
                        vm.chatStops.error ?: "The stop request needs confirmation.",
                        "Retry",
                        !vm.chatStops.busy,
                        true,
                        vm.chatStops::retry,
                    )
                )
            else
                vm.chatStops.error?.let {
                    add(ChatStatusAction("stop-error", 200, it, null, error = true))
                }
        }
        if (agent.status != "active")
            add(
                ChatStatusAction(
                    "agent-inactive",
                    110,
                    "${agent.name} is ${agent.status}. History and your unsent draft are retained.",
                    "Profile",
                ) {
                    vm.openProfile(agent.id)
                }
            )
        if ("environment-v1" in s.features)
            vm.environment.requests
                .firstOrNull {
                    it.threadId == thread || agent.role == "companion" && s.taskId == null
                }
                ?.let { request ->
                    add(
                        ChatStatusAction(
                            "key-setup",
                            120,
                            "${request.label} needs a service key. Set it up securely here.",
                            "Set up",
                        ) {
                            vm.openKeySetup(request)
                        }
                    )
                }
        s.error?.let { error ->
            add(
                ChatStatusAction(
                    "operation-error",
                    if (s.connection == "Reconnecting") 300 else 200,
                    error,
                    if (s.errorNeedsReconnect) "Reconnect" else "Dismiss",
                    error = true,
                ) {
                    if (s.errorNeedsReconnect) vm.reconnect() else vm.clearError()
                }
            )
        }
        if (vm.messageCards.threadId == thread)
            vm.messageCards.error?.let {
                add(
                    ChatStatusAction(
                        "draft-error",
                        200,
                        it,
                        "Refresh",
                        error = true,
                        action = vm.messageCards::refresh,
                    )
                )
            }
        if (vm.ruleDraftCards.threadId == thread)
            vm.ruleDraftCards.error?.let {
                add(
                    ChatStatusAction("proposal-error", 200, it, "Refresh", error = true) {
                        vm.ruleDraftCards.refresh()
                    }
                )
            }
        if (s.connection == "Reconnecting") {
            val seconds = s.retryAt?.let { ((it - clock).coerceAtLeast(0) + 999) / 1000 } ?: 0
            add(
                ChatStatusAction(
                    "connection",
                    300,
                    if (seconds > 0)
                        "Reconnecting in ${seconds}s. Accepted work stays on your server."
                    else "Reconnecting… Accepted work stays on your server.",
                    "Connection",
                ) {
                    vm.openScreen("connection")
                }
            )
        }
        if (vm.composerFiles.pending == null)
            vm.composerFiles.error?.let {
                add(
                    ChatStatusAction(
                        "attachment-error",
                        200,
                        it,
                        "Dismiss",
                        error = true,
                        action = vm.composerFiles::clearError,
                    )
                )
            }
        if (vm.voice.draft == null)
            vm.voice.error?.let {
                add(
                    ChatStatusAction(
                        "microphone-error",
                        200,
                        it,
                        "Dismiss",
                        error = true,
                        action = vm.voice::clearError,
                    )
                )
            }
    }
    ChatStatusStrip(items, thread)
}
