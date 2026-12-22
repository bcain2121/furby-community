package app.furby.android

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.graphicsLayer

/** A read-only view of the saved assignment. It never creates a second task lifecycle. */
internal data class SavedWorkPresentation(
    val handoff: String,
    val state: String,
    val delivery: String?,
    val attribution: String,
    val working: Boolean,
    val needsOwnerInput: Boolean,
)

internal fun savedWorkPresentation(
    task: WorkTask,
    requester: Agent?,
    worker: Agent?,
    needsApproval: Boolean = false,
    progress: String? = null,
): SavedWorkPresentation {
    val from = requester?.name ?: "Saved requester"
    val to = worker?.name ?: "Saved worker"
    val pendingAnswer =
        task.displayStatus == "waiting" &&
            task.pendingQuestion?.let {
                it.selected == null
            } == true
    val waitingForOwner =
        task.active && (needsApproval || pendingAnswer || task.displayStatus == "reply_blocked")
    val working = task.displayStatus == "running" && !waitingForOwner
    val state =
        when {
            pendingAnswer -> "Needs your answer"
            waitingForOwner -> "Needs your approval"
            else ->
                when (task.displayStatus) {
                    "queued" -> "Waiting to start"
                    "running" -> progress?.takeIf { it.isNotBlank() } ?: "Working…"
                    "waiting" -> "Waiting for a reply"
                    "cancel_requested" -> "Stopping…"
                    "completed" -> "Finished"
                    "cancelled" -> "Stopped"
                    "interrupted" -> "Couldn’t finish · interrupted"
                    "expired" -> "Couldn’t finish in time"
                    "failed" -> "Couldn’t finish"
                    else -> "Saved work"
                }
        }
    val delivery =
        when {
            task.watch?.quiet == true -> "Saved quietly"
            task.watch?.failed == true -> "Check saved for review"
            task.peer != null ->
                when (task.peer.replyStatus) {
                    "delivered" -> "Reply delivered to $from"
                    "queued" -> "Reply saved · returning to $from"
                    "pending",
                    "saved" -> if (task.active) null else "Reply saved · waiting for $from"
                    "failed" -> "Reply saved · $from couldn’t finish"
                    "blocked" -> "Reply permission needed"
                    else -> null
                }
            task.active -> null
            else ->
                when (task.reportStatus) {
                    "pending" -> "Result saved · waiting for $from"
                    "queued" -> "$from is bringing the result back"
                    "delivered" -> "Result brought back by $from"
                    "failed" -> "Result saved · $from couldn’t bring it back"
                    else -> "Saved work available"
                }
        }
    return SavedWorkPresentation(
        if (task.delegatorId == task.executorId) "$to’s work" else "$from asked $to",
        state,
        delivery,
        when {
            task.delegatorId == task.executorId -> "Work by $to"
            task.peer != null -> "$to’s reply to $from"
            else -> "$to’s work · brought back by $from"
        },
        working,
        waitingForOwner,
    )
}

/**
 * Only live events observed in the current visible chat can offer a transition. Claims survive
 * lazy-row disposal, scrolling and reposts, but are never saved or sent to the server.
 */
internal class ChatWorkTransitions(private val clock: () -> Long = System::currentTimeMillis) {
    private val observed = linkedMapOf<String, Long?>()
    private var replayThrough: Long? = null

    fun beginStream(boundary: Long?) {
        clearPending()
        replayThrough = boundary
    }

    fun offer(key: String, sequence: Long) {
        val boundary = replayThrough ?: return
        if (sequence <= boundary || key in observed) return
        observed[key] = clock()
        while (observed.size > 256) observed.remove(observed.keys.first())
    }

    fun claim(key: String): Boolean {
        val at = observed[key] ?: return false
        observed[key] = null
        return clock() - at in 0..5000
    }

    private fun clearPending() {
        observed.keys.toList().forEach { observed[it] = null }
    }

    fun reset() {
        observed.clear()
        replayThrough = null
    }
}

internal val LocalChatRowVisible = staticCompositionLocalOf { true }

/** Lazy prefetch must not keep decorative working motion running outside the viewport. */
@Composable
internal fun ChatVisibleRow(
    viewport: ChatViewportState,
    key: String,
    content: @Composable () -> Unit,
) {
    val visible by
        remember(viewport.list, key) {
            derivedStateOf {
                val layout = viewport.list.layoutInfo
                layout.visibleItemsInfo.any {
                    it.key == key &&
                        it.offset < layout.viewportEndOffset &&
                        it.offset + it.size > layout.viewportStartOffset
                }
            }
        }
    CompositionLocalProvider(
        LocalChatRowVisible provides visible,
        LocalCompanionMotion provides (LocalCompanionMotion.current && visible),
        content = content,
    )
}

/** Fade pixels only: the saved row's height, key and scroll anchor never animate. */
@Composable
internal fun LiveWorkTransition(
    transitions: ChatWorkTransitions,
    key: String,
    result: Boolean = false,
    content: @Composable () -> Unit,
) {
    val opacity = remember(key) { Animatable(1f) }
    val visible = LocalChatRowVisible.current
    val motion = LocalCompanionMotion.current
    LaunchedEffect(transitions, key, visible, motion) {
        if (!visible) {
            opacity.snapTo(1f)
        } else if (transitions.claim(key) && motion) {
            opacity.snapTo(.25f)
            opacity.animateTo(1f, tween(if (result) 150 else 220))
        } else {
            opacity.snapTo(1f)
        }
    }
    Box(Modifier.graphicsLayer { alpha = opacity.value }) { content() }
}
