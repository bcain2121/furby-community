package app.furby.android

/**
 * Presentation scope is narrower than backend ownership; it never supplies execution-safety proof.
 */
internal fun runRetryScopeAllowed(state: FurbyState, run: Run): Boolean {
    if (run.origin != "owner" || run.taskId != null || state.taskId != null) return false
    val target =
        state.agents.find { it.id == run.agentId && it.mainThreadId == run.threadId }
            ?: return false
    val current = state.recipient ?: return false
    if (state.chatThreadId != current.mainThreadId) return false
    return current.id == target.id ||
        current.role == "companion" && target.role == "minion" && target.parentId == current.id
}

/**
 * Only run metadata changes. The current conversation, composer, anchors and reading mode survive.
 */
internal fun stateAfterAcceptedRetry(state: FurbyState, originalId: String, run: Run) =
    state.copy(
        runs =
            state.runs
                .filterNot { it.id == run.id }
                .map {
                    if (it.id == originalId)
                        it.copy(
                            recovery =
                                RunRecovery(
                                    "already-retried",
                                    it.recovery?.classification ?: "none",
                                    "A retry of this saved message is already accepted.",
                                    run.id,
                                )
                        )
                    else it
                } + run
    )

/** Resolve the exact authorized child into the requested chat without navigation or a write. */
internal suspend fun readRetryInConversation(
    api: FurbyApi,
    retry: Run,
    thread: String,
): ChatCardPost {
    require(retry.retryOf != null && retry.origin == "owner" && retry.taskId == null)
    val value =
        api.request("/v1/chat-actions/resolve?kind=run&id=" + retry.id + "&threadId=" + thread)
    require(
        value.getString("threadId") == thread &&
            value.getJSONObject("source").getString("id") == retry.id &&
            value.getJSONObject("source").getString("kind") == "run"
    )
    val card = ChatCardPost.from(value.getJSONObject("card"))
    require(card.threadId == thread && card.kind == "run-result" && card.referenceId == retry.id)
    val saved = Run.from(card.value)
    require(
        saved.id == retry.id &&
            saved.retryOf == retry.retryOf &&
            saved.agentId == retry.agentId &&
            saved.threadId == retry.threadId &&
            saved.origin == "owner" &&
            saved.taskId == null
    )
    return card
}
