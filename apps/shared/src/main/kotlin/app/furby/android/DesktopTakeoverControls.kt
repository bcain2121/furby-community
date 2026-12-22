package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics

/**
 * Opt-in inline controls for handing the agent's desktop to the person and back.
 *
 * Not wired into production. The server contract is pending. The model holds
 * no tokens, URLs or credentials, and never replays or authorises anything by
 * itself. It calls the host only from the three explicit user intents below,
 * at most once per state change.
 *
 * Flow: Available -> Preparing -> InControl -> Ending -> Paused -> Resuming -> Available.
 * An uncertain outcome (disconnect, callback failure) lands in
 * Paused(request, closed = false). Resume is offered only after the host confirms,
 * for that same request, that the server closed the desktop session. Every outcome
 * names the request it answers, so a late reply never moves a newer session.
 * A lost Resume answer is different: closure was already confirmed, so it lands
 * in ResumeUnknown(request). There, only the same request's agentResumed or
 * resumeRefused moves it on. Closure reports are ignored, so Resume is never
 * offered twice for one outcome. Hosts pass only server-authenticated replies.
 */
sealed interface DesktopTakeoverState {
    data object Available : DesktopTakeoverState

    data class Preparing(val request: Long) : DesktopTakeoverState

    data class InControl(val request: Long) : DesktopTakeoverState

    data class Ending(val request: Long) : DesktopTakeoverState

    /** [closed] is true only after the server confirmed closure for [request]. */
    data class Paused(val request: Long, val closed: Boolean) : DesktopTakeoverState

    data class Resuming(val request: Long) : DesktopTakeoverState

    /** The Resume reply for [request] was lost. Only its authoritative answer moves this. */
    data class ResumeUnknown(val request: Long) : DesktopTakeoverState
}

/**
 * Host callbacks. Each receives a request number that is unique for this model's
 * lifetime, never a credential. A model always starts Available, so numbers
 * never restart within one model. Hosts that recreate the model must drop
 * outcomes for the old one.
 */
class DesktopTakeoverCallbacks(
    val takeControl: (request: Long) -> Unit,
    val done: (request: Long) -> Unit,
    val resumeAgent: (request: Long) -> Unit,
)

class DesktopTakeoverModel(private val callbacks: DesktopTakeoverCallbacks) {
    private val lock = Any()
    private var nextRequest = 0L
    private var current by mutableStateOf<DesktopTakeoverState>(DesktopTakeoverState.Available)

    val state: DesktopTakeoverState
        get() = synchronized(lock) { current }

    // ---- User intents: the only paths that call the host. ----

    /** Returns true if the host was asked. Repeat taps while pending return false. */
    fun takeControl(): Boolean =
        intent(
            { it is DesktopTakeoverState.Available },
            { DesktopTakeoverState.Preparing(it) },
            callbacks.takeControl,
        )

    fun done(): Boolean =
        intent(
            { it is DesktopTakeoverState.InControl },
            { DesktopTakeoverState.Ending(it) },
            callbacks.done,
        )

    fun resumeAgent(): Boolean =
        intent(
            { it is DesktopTakeoverState.Paused && it.closed },
            { DesktopTakeoverState.Resuming(it) },
            callbacks.resumeAgent,
        )

    // ---- Host outcomes: only move state, never call the host. Stale requests are ignored. ----

    fun controlGranted(request: Long) =
        outcome { s ->
            if (s is DesktopTakeoverState.Preparing && s.request == request)
                DesktopTakeoverState.InControl(request)
            else null
        }

    /** The server refused before anything changed, so the agent keeps the desktop. */
    fun controlRefused(request: Long) =
        outcome { s ->
            if (s is DesktopTakeoverState.Preparing && s.request == request)
                DesktopTakeoverState.Available
            else null
        }

    /** The server confirmed the person's session closed. The agent stays paused until Resume. */
    fun sessionClosed(request: Long) =
        outcome { s ->
            if (s is DesktopTakeoverState.Ending && s.request == request)
                DesktopTakeoverState.Paused(request, closed = true)
            else null
        }

    /** A later server confirmation, for the same request, after an uncertain outcome. */
    fun closureConfirmed(request: Long) =
        outcome { s ->
            if (s is DesktopTakeoverState.Paused && !s.closed && s.request == request)
                DesktopTakeoverState.Paused(request, closed = true)
            else null
        }

    fun agentResumed(request: Long) =
        outcome { s ->
            if (resumeRequest(s) == request)
                DesktopTakeoverState.Available
            else null
        }

    /** The server answered that resume did not happen. Closure is still confirmed. */
    fun resumeRefused(request: Long) =
        outcome { s ->
            if (resumeRequest(s) == request) DesktopTakeoverState.Paused(request, closed = true)
            else null
        }

    /** Transport lost for [request]; the outcome is unknown. Never auto-retry. */
    fun disconnected(request: Long) =
        outcome { s ->
            if (activeRequest(s) == request) uncertain(s, request) else null
        }

    /** Reconnect and background never act. They exist so hosts can call them unconditionally. */
    fun reconnected() = Unit

    fun backgrounded() = Unit

    private fun intent(
        allowed: (DesktopTakeoverState) -> Boolean,
        next: (Long) -> DesktopTakeoverState,
        call: (Long) -> Unit,
    ): Boolean {
        val request =
            synchronized(lock) {
                if (!allowed(current)) return false
                (++nextRequest).also { current = next(it) }
            }
        try {
            call(request)
        } catch (_: Exception) {
            // The host may or may not have sent anything. Treat it as uncertain.
            synchronized(lock) {
                if (activeRequest(current) == request) current = uncertain(current, request)
            }
        }
        return true
    }

    private fun outcome(change: (DesktopTakeoverState) -> DesktopTakeoverState?) {
        synchronized(lock) { change(current)?.let { current = it } }
    }

    /** Unknown outcome: a lost Resume answer stays distinct from unknown closure. */
    private fun uncertain(s: DesktopTakeoverState, request: Long): DesktopTakeoverState =
        if (s is DesktopTakeoverState.Resuming) DesktopTakeoverState.ResumeUnknown(request)
        else DesktopTakeoverState.Paused(request, closed = false)

    private fun resumeRequest(s: DesktopTakeoverState): Long? =
        when (s) {
            is DesktopTakeoverState.Resuming -> s.request
            is DesktopTakeoverState.ResumeUnknown -> s.request
            else -> null
        }

    /** The request a disconnect can still affect: pending or in control. */
    private fun activeRequest(s: DesktopTakeoverState): Long? =
        when (s) {
            is DesktopTakeoverState.Preparing -> s.request
            is DesktopTakeoverState.InControl -> s.request
            is DesktopTakeoverState.Ending -> s.request
            is DesktopTakeoverState.Resuming -> s.request
            else -> null
        }
}

enum class DesktopTakeoverAction {
    TakeControl,
    Done,
    ResumeAgent,
}

/** What the card shows. [action] null means no button; [busy] shows it disabled. */
data class DesktopTakeoverPresentation(
    val status: String,
    val action: DesktopTakeoverAction?,
    val label: String?,
    val busy: Boolean,
)

fun desktopTakeoverPresentation(state: DesktopTakeoverState): DesktopTakeoverPresentation =
    when (state) {
        DesktopTakeoverState.Available ->
            DesktopTakeoverPresentation(
                "You can take control of the desktop.",
                DesktopTakeoverAction.TakeControl,
                "Take Control",
                false,
            )
        is DesktopTakeoverState.Preparing ->
            DesktopTakeoverPresentation(
                "Getting the desktop ready…",
                DesktopTakeoverAction.TakeControl,
                "Take Control",
                true,
            )
        is DesktopTakeoverState.InControl ->
            DesktopTakeoverPresentation(
                "You're in control of the desktop.",
                DesktopTakeoverAction.Done,
                "Done",
                false,
            )
        is DesktopTakeoverState.Ending ->
            DesktopTakeoverPresentation(
                "Closing your session…",
                DesktopTakeoverAction.Done,
                "Done",
                true,
            )
        is DesktopTakeoverState.Paused ->
            if (state.closed)
                DesktopTakeoverPresentation(
                    "Your desktop session is closed. The agent waits for you.",
                    DesktopTakeoverAction.ResumeAgent,
                    "Resume Agent",
                    false,
                )
            else
                // Cause-neutral: a failed Take, an uncertain Done, the viewer closing without Done and
                // a lost connection all land here. Names the one way forward the card offers.
                DesktopTakeoverPresentation(
                    "Your desktop session may still be open. Use Check status to confirm it's closed; Resume Agent appears once it is.",
                    null,
                    null,
                    false,
                )
        is DesktopTakeoverState.Resuming ->
            DesktopTakeoverPresentation(
                "Resuming the agent…",
                DesktopTakeoverAction.ResumeAgent,
                "Resume Agent",
                true,
            )
        is DesktopTakeoverState.ResumeUnknown ->
            DesktopTakeoverPresentation(
                // Any failed Resume lands here, not only a lost connection, and nothing is read
                // until the person asks. Names the one way forward the card offers.
                "The agent may have resumed, but it wasn't confirmed. Use Check status to find out.",
                null,
                null,
                false,
            )
    }

/** Inline chat-card body. Rendering reads state only. Taps are the only actions. */
@Composable
internal fun DesktopTakeoverControls(model: DesktopTakeoverModel, modifier: Modifier = Modifier) {
    val p = desktopTakeoverPresentation(model.state)
    SoftCard(modifier = modifier) {
        Text(
            "Desktop",
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.semantics { heading() },
        )
        Text(
            p.status,
            color = if (p.action == null) WarmError else Stone,
            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
        )
        if (p.action != null && p.label != null)
            TextButton(
                onClick = {
                    when (p.action) {
                        DesktopTakeoverAction.TakeControl -> model.takeControl()
                        DesktopTakeoverAction.Done -> model.done()
                        DesktopTakeoverAction.ResumeAgent -> model.resumeAgent()
                    }
                },
                enabled = !p.busy,
            ) {
                Text(p.label)
            }
    }
}
