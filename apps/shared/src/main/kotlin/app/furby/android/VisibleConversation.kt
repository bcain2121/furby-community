package app.furby.android

/**
 * Process-local visibility only. No presence data or notification content is sent to the server.
 */
data class VisibleConversation(
    val installation: String,
    val thread: String,
    val runs: Set<String>,
    val drafts: Set<String>,
    val actions: Set<String> = emptySet(),
) {
    fun includes(source: NoticeSource) =
        source.matchesConversation(thread) &&
            when (source.targetKind) {
                "choice",
                "composio-action",
                "directory" -> "${source.targetKind}:${source.targetId}" in actions
                "run" -> source.id in runs
                "gmail-draft" -> source.id in drafts
                else -> false
            }
}

internal object ConversationVisibility {
    @Volatile private var resumed = false
    @Volatile private var conversation: VisibleConversation? = null

    fun resumed(value: Boolean) {
        resumed = value
    }

    fun show(value: VisibleConversation) {
        conversation = value
    }

    fun hide(value: VisibleConversation) {
        if (conversation === value) conversation = null
    }

    fun snapshot() = if (resumed) conversation else null
}
