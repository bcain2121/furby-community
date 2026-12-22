package app.furby.android

import org.json.JSONObject

internal data class FurbyState(
    val connected: Boolean = false,
    val connecting: Boolean = false,
    val busy: Boolean = false,
    val loadingAccess: Boolean = false,
    val error: String? = null,
    val connection: String = "Not connected",
    val retryAt: Long? = null,
    val errorNeedsReconnect: Boolean = false,
    val executionMode: ServerExecutionMode = ServerExecutionMode.Live,
    val pairingCode: String? = null,
    val agents: List<Agent> = emptyList(),
    val runs: List<Run> = emptyList(),
    val messages: List<Message> = emptyList(),
    val memories: List<JSONObject> = emptyList(),
    val cursor: Long = 0,
    val route: NavigationEntry = NavigationEntry(),
    val draft: String = "",
    val pendingSend: Boolean = false,
    val sendEcho: SendEcho? = null,
    val tools: Map<String, List<String>> = emptyMap(),
    val progress: Map<String, String> = emptyMap(),
    val nextBefore: String? = null,
    val historyLoading: Boolean = false,
    val viewingEarlier: Boolean = false,
    val tasks: List<WorkTask> = emptyList(),
    val coordination: List<Coordination> = emptyList(),
    val nextTasksBefore: String? = null,
    val nextCoordinationBefore: String? = null,
    val grants: List<WorkspaceGrant> = emptyList(),
    val pendingAccess: Boolean = false,
    val effects: Map<String, List<FileEffect>> = emptyMap(),
    val features: Set<String> = emptySet(),
    val lifecycle: AgentLifecycle? = null,
    val memoryQuery: String = "",
    val memoryKind: String = "all",
    val memoryOrigin: String? = null,
    val memoryNext: String? = null,
    val memoryEarlier: Boolean = false,
    val memoryLoading: Boolean = false,
    val memoryCurrent: JSONObject? = null,
    val voiceReady: Boolean = false,
    val voiceInDraft: Boolean = false,
    val actionAnchorKey: String? = null,
    val actionAnchorThreadId: String? = null,
    val replyingTo: Message? = null,
    val replyingToThreadId: String? = null,
    val pendingDeleteMessage: Message? = null,
    val deletingMessageId: String? = null,
    val highlightedMessageId: String? = null,
) {
    // Read-only views of the route. A detail page's ID is null away from that page.
    val screen: String
        get() = route.destination.page.wire

    val rootTab: String
        get() = route.root.name

    val localTab: String
        get() = route.local.name

    val minionId: String?
        get() = route.minionId?.value

    val taskId: String?
        get() = route.taskId?.value

    val profileId: String?
        get() = route.profileId?.value

    val runId: String?
        get() = (route.destination as? AppDestination.Run)?.id?.value

    val artifactVersionId: String?
        get() = (route.destination as? AppDestination.Artifact)?.versionId?.value

    val searchScope: String?
        get() = (route.destination as? AppDestination.Search)?.scope?.value

    val noticeGroupId: String?
        get() = (route.destination as? AppDestination.Notices)?.groupId?.value

    val messageAnchorId: String?
        get() = route.anchor?.messageId?.value

    val messageAnchorThreadId: String?
        get() = route.anchor?.threadId?.value

    val companion
        get() = agents.firstOrNull { it.kind == IdentityKind.MainCompanion }

    val task
        get() = tasks.find { it.id == taskId }

    val recipient
        get() =
            when {
                taskId != null -> agents.find { it.id == task?.executorId }
                minionId != null ->
                    agents.find { it.id == minionId && it.kind == IdentityKind.Minion }
                else -> companion
            }

    val chatThreadId
        get() = if (taskId != null) task?.threadId else recipient?.mainThreadId

    val profile
        get() = if (profileId != null) agents.find { it.id == profileId } else recipient
}
