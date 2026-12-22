package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/*
 * Desktop takeover on browser-handoff cards, shared by the Mac and Android hosts.
 *
 * Off unless a host injects a [DesktopViewerHost]. Without one, every card and the legacy browser
 * handoff run exactly as before. There is no user flag and no server-controlled switch.
 *
 * With a host:
 * - one job owns each takeover, and a generation fence drops every stale reply;
 * - Take must answer ready before the host opens the viewer, once, with the one-use launch secret;
 * - control is granted only after Status answers connected;
 * - after Done, the viewer must be confirmed closed and Status must answer parked before Resume is
 *   offered;
 * - a lost reply is never retried. Any failed Resume, whatever its HTTP status, is unknown until
 *   the receipt for that same request answers, read when the person asks;
 * - everything is bound to the pairing, the chat and the host. The same handoff id in another chat
 *   never matches.
 */

/**
 * The platform's isolated desktop viewer.
 *
 * [open] receives only the one-use launch secret: no bearer token, URL token or API client. The
 * host consumes the secret synchronously, inside [open], and never logs or stores it. [closed] must
 * be called once, when the viewer has actually closed, from any thread. [close] asks an open viewer
 * to close; closure counts only through [closed].
 */
internal interface DesktopViewerHost {
    fun open(launch: DesktopLaunchSecret, closed: () -> Unit)

    fun openOwner(launch: DesktopLaunchSecret, closed: () -> Unit) = open(launch, closed, closed)

    /**
     * As [open], plus [done]: the viewer's own explicit Done control, for this open only. A host
     * without one keeps the default, and Done stays on the card. Closing is never Done.
     */
    fun open(launch: DesktopLaunchSecret, closed: () -> Unit, done: () -> Unit) = open(launch, closed)

    fun close()
}

/** One desktop session request, sent once. Tests replace it; hosts use [FurbyDesktopSessions]. */
internal fun interface DesktopSessionPort {
    suspend fun send(request: DesktopRequest): DesktopSessionState
}

/**
 * What a takeover is bound to: the pairing identity (opaque, never logged), the open chat, the
 * injected host and the current transport. A change of any of the first three ends authority.
 */
internal class DesktopBinding(
    val owner: String,
    val thread: String,
    val host: DesktopViewerHost,
    val port: DesktopSessionPort,
) {
    override fun toString() = "DesktopBinding"
}

/** The real transport: FurbyApi.desktopSession, with its hardened client and strict replies. */
internal class FurbyDesktopSessions(private val api: FurbyApi) : DesktopSessionPort {
    override suspend fun send(request: DesktopRequest) = api.desktopSession(request)
}

internal class DesktopHandoffCoordinator(
    private val scope: CoroutineScope,
    private val binding: () -> DesktopBinding?,
    private val legacyBusy: () -> Boolean,
    private val newId: () -> String = { UUID.randomUUID().toString() },
    private val closeWaitMs: Long = 10_000,
    private val reads: Int = 5,
    private val readGapMs: Long = 1_000,
    /** Take only: Status reads wait for Connected at most this long (monotonic), in-flight included. */
    private val takeWindowMs: Long = 15_000,
    /** Take only: at most max([reads], this) Status reads, [readGapMs] apart. */
    private val takeReads: Int = 15,
) {
    /** One takeover: its ids (chat + handoff + takeover), pairing, host, viewer and lost Resume. */
    private class Session(val ids: DesktopSessionIds, val owner: String, val host: DesktopViewerHost) {
        var opened = false
        val closed = CompletableDeferred<Unit>()
        /** Published only after control is granted. Earlier Done events are dropped at entry. */
        val granted = AtomicBoolean(false)
        var lostResume: Pair<Long, DesktopRequest>? = null
    }

    var model by mutableStateOf(newModel())
        private set

    /** The chat and handoff this coordinator owns, or null. */
    var owned by mutableStateOf<Pair<String, String>?>(null)
        private set

    var checking by mutableStateOf(false)
        private set

    /**
     * What the person's last Check status on a lost Resume found, when it settled nothing: no
     * final answer yet (exactly resuming), or no usable answer (a failed read or any other state). Memory only, cleared by the next check, a resolution, a
     * reset or a connection change. Never acted on: the person decides whether to check again.
     */
    var checkNote by mutableStateOf<String?>(null)
        private set

    private var session: Session? = null
    private var owner: Job? = null
    private var generation = 0
    /** A viewer from a dropped session that was asked to close but has not confirmed it yet. */
    private var lingering: CompletableDeferred<Unit>? = null
    /** Observable twin of [lingering]: true until that old viewer confirms closure. */
    private var lingeringOpen by mutableStateOf(false)

    /**
     * True while a takeover is owned or an old viewer is still closing. Blocks the legacy path.
     * Observable (snapshot state), so every reader recomposes when it changes.
     */
    val busy: Boolean
        get() = owned != null || lingeringOpen

    val blockedByLegacy: Boolean
        get() = session == null && legacyBusy()

    override fun toString() = "DesktopHandoffCoordinator"

    /** Tests only: waits for the current owner job, if any. */
    internal suspend fun idle() {
        while (true) owner?.takeIf { it.isActive }?.join() ?: return
    }

    private fun bound(s: Session): DesktopBinding? =
        binding()?.takeIf { it.owner == s.owner && it.thread == s.ids.chatId && it.host === s.host }

    private fun owns(s: Session, post: ChatCardPost) =
        s.ids.chatId == post.threadId && s.ids.handoffId == post.referenceId

    /** A reply for a session that was reset or released must never write anything. */
    private fun fenced(s: Session, g: Int) = g != generation || session !== s

    /** The session for this card, only while its pairing, chat and host are still bound. */
    private fun sessionFor(post: ChatCardPost): Session? =
        session?.takeIf { owns(it, post) && bound(it) != null }

    /**
     * True if this card shows the desktop controls. A takeover in progress or uncertain always
     * keeps its own card, even while unbound (then every action refuses), so it never falls
     * through to the legacy card. New Takes need a current binding.
     */
    fun handles(post: ChatCardPost): Boolean {
        // Routing reads observable state only, so the card's parent recomposes on every change.
        // Authority for actions is still checked on the session itself.
        owned?.let { return it.first == post.threadId && it.second == post.referenceId }
        if (lingeringOpen) return false
        val b = binding() ?: return false
        if (post.threadId != b.thread) return false
        return BrowserHandoffCardModel.from(post.value).state == BrowserHandoffState.Waiting &&
            ids(post, "00000000-0000-4000-8000-000000000000") != null
    }

    private fun ids(post: ChatCardPost, takeover: String) =
        runCatching { DesktopSessionIds.of(post.threadId, post.referenceId, takeover) }.getOrNull()

    private fun newModel() =
        DesktopTakeoverModel(
            DesktopTakeoverCallbacks(
                takeControl = { r -> start { s, g -> takeFlow(s, g, r) } },
                done = { r -> start { s, g -> doneFlow(s, g, r) } },
                resumeAgent = { r -> start { s, g -> resumeFlow(s, g, r) } },
            )
        )

    /** Runs one flow as the single owner. A missing session makes the model treat it as uncertain. */
    private fun start(flow: suspend (Session, Int) -> Unit) {
        val s = session ?: throw IllegalStateException("no desktop session")
        val g = generation
        owner = scope.launch { flow(s, g) }
    }

    // ---- Explicit person actions, each bound to the exact card. ----

    fun take(post: ChatCardPost): Boolean {
        val b = binding() ?: return false
        if (post.threadId != b.thread || session != null || lingering?.isCompleted == false) return false
        if (BrowserHandoffCardModel.from(post.value).state != BrowserHandoffState.Waiting) return false
        if (legacyBusy() || owner?.isActive == true || checking) return false
        if (model.state != DesktopTakeoverState.Available) return false
        val ids = ids(post, newId()) ?: return false
        val s = Session(ids, b.owner, b.host)
        session = s
        owned = post.threadId to post.referenceId
        if (!model.takeControl()) release(s)
        return true
    }

    fun done(post: ChatCardPost): Boolean {
        sessionFor(post) ?: return false
        if (checking) return false
        return model.done()
    }

    fun resume(post: ChatCardPost): Boolean {
        sessionFor(post) ?: return false
        if (checking) return false
        return model.resumeAgent()
    }

    /**
     * One read the person asked for. A lost Resume reads only the receipt for that same request.
     * An unconfirmed closure needs the viewer closed and Status parked. Nothing is ever re-sent.
     */
    fun checkStatus(post: ChatCardPost): Boolean {
        val s = sessionFor(post) ?: return false
        val b = bound(s) ?: return false
        if (owner?.isActive == true || checking) return false
        val g = generation
        when (val st = model.state) {
            is DesktopTakeoverState.ResumeUnknown -> {
                val lost = s.lostResume?.takeIf { it.first == st.request } ?: return false
                checkNote = null
                // Only that exact receipt settles it. A failed read is just a failed read: still
                // unknown, Resume is never re-sent and Status is never asked.
                readOnce(s, g, { b.port.send(lost.second.resumeReceipt()) }, { checkNote = ReceiptUnreadNote }) { v ->
                    when (v) {
                        DesktopSessionState.Resumed -> {
                            s.lostResume = null
                            // Cleared here, still matched: release fences the finally below, which
                            // would otherwise leave checking set and block the next Take.
                            checking = false
                            model.agentResumed(st.request)
                            release(s)
                        }
                        DesktopSessionState.Parked -> {
                            s.lostResume = null
                            model.resumeRefused(st.request)
                        }
                        // Resuming is not progress (it can stay there); nothing else is expected.
                        DesktopSessionState.Resuming -> checkNote = NoFinalAnswerNote
                        else -> checkNote = ReceiptUnreadNote
                    }
                }
            }
            is DesktopTakeoverState.Paused -> {
                if (st.closed) return false
                closeViewer(s)
                readOnce(s, g, {
                    if (s.opened && !s.closed.isCompleted) null
                    else b.port.send(DesktopRequest.of(DesktopAction.Status, s.ids, newId()))
                }) { v -> if (v == DesktopSessionState.Parked) model.closureConfirmed(st.request) }
            }
            else -> return false
        }
        return true
    }

    /**
     * Reads once. The answer is applied only if, after the read, the same generation, session and
     * binding still hold, even when the read itself ignored cancellation. [failed] is told, under
     * the same fence, that the read failed; it never reads again.
     */
    private fun <T : Any> readOnce(
        s: Session,
        g: Int,
        read: suspend () -> T?,
        failed: () -> Unit = {},
        apply: (T) -> Unit,
    ) {
        checking = true
        owner =
            scope.launch {
                try {
                    val v = read()
                    if (v != null && !fenced(s, g) && bound(s) != null) apply(v)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    // Still unknown. Nothing is retried.
                    if (!fenced(s, g) && bound(s) != null) failed()
                } finally {
                    if (!fenced(s, g)) checking = false
                }
            }
    }

    // ---- Disposal. ----

    /** Disconnect or pairing change: everything in flight is dropped and a fresh model starts. */
    fun reset() {
        generation++
        owner?.cancel()
        owner = null
        checking = false
        checkNote = null
        session?.let { s ->
            closeViewer(s)
            if (s.opened && !s.closed.isCompleted) linger(s.closed)
        }
        session = null
        owned = null
        model = newModel()
    }

    /**
     * Connection lost or rebuilt: in-flight replies are fenced off, the viewer is asked to close,
     * and an active request becomes uncertain. It is never retried.
     */
    fun connectionChanged() {
        val s = session ?: return
        generation++
        owner?.cancel()
        owner = null
        checking = false
        checkNote = null
        activeRequest(model.state)?.let(model::disconnected)
        closeViewer(s)
    }

    /**
     * The open chat changed. A takeover bound to another chat is no longer trusted: replies are
     * fenced, an active request becomes uncertain, and the viewer closes now.
     */
    fun chatEntered(thread: String) {
        val s = session ?: return
        if (s.ids.chatId != thread) connectionChanged()
    }

    private fun activeRequest(st: DesktopTakeoverState): Long? =
        when (st) {
            is DesktopTakeoverState.Preparing -> st.request
            is DesktopTakeoverState.InControl -> st.request
            is DesktopTakeoverState.Ending -> st.request
            is DesktopTakeoverState.Resuming -> st.request
            else -> null
        }

    private fun release(s: Session) {
        if (session !== s) return
        if (s.opened && !s.closed.isCompleted) linger(s.closed)
        session = null
        owned = null
    }

    /** Remembers an old viewer until it confirms closure; only that confirmation clears it. */
    private fun linger(closed: CompletableDeferred<Unit>) {
        lingering = closed
        lingeringOpen = true
        closed.invokeOnCompletion {
            scope.launch {
                if (lingering === closed) lingeringOpen = false
            }
        }
    }

    /**
     * Observable: true only while the person can act on this card now. An owned takeover needs
     * its pairing, chat and host still bound; a new Take needs a current binding and no old
     * viewer still closing. Unbound controls are shown disabled, never as working buttons.
     */
    fun canAct(post: ChatCardPost): Boolean {
        val o = owned
        val s = session
        if (o != null && s != null) return owns(s, post) && bound(s) != null
        if (lingeringOpen) return false
        val b = binding() ?: return false
        return post.threadId == b.thread
    }

    /** Asks the viewer to close, locally, whatever else happened. Closure counts only via closed(). */
    private fun closeViewer(s: Session) {
        if (s.opened && !s.closed.isCompleted)
            try {
                s.host.close()
            } catch (_: Exception) {}
    }

    /** Uncertain outcome for [r]: the viewer is closed locally and nothing is retried. */
    private fun lost(s: Session, r: Long) {
        model.disconnected(r)
        closeViewer(s)
    }

    /** The viewer closed by itself: while preparing or in control, the outcome is uncertain. */
    private fun viewerClosed(s: Session) {
        s.closed.complete(Unit)
        scope.launch {
            if (session !== s) return@launch
            when (val st = model.state) {
                is DesktopTakeoverState.Preparing -> model.disconnected(st.request)
                is DesktopTakeoverState.InControl -> model.disconnected(st.request)
                else -> Unit
            }
        }
    }

    /**
     * The viewer's explicit Done, for the exact session that opened it. It acts only while that
     * session is current (same generation), still bound (pairing, chat, host), its viewer not yet
     * closed, not checking, and in control. This is the only de-duplication: surfaces never consume
     * Done, so an early press is simply ignored and a later one still works. It never closes by
     * itself and never resumes.
     */
    private fun viewerDone(s: Session, g: Int) {
        // Entry guard, on the delivering thread: a Done delivered before the grant (even one whose
        // handler would only run after it) is dropped here, never queued.
        if (!s.granted.get()) return
        scope.launch {
            // Ignored, never queued: early (not in control yet), repeated, stale, or after the viewer closed.
            if (fenced(s, g) || bound(s) == null || checking || s.closed.isCompleted) return@launch
            if (model.state is DesktopTakeoverState.InControl) model.done()
        }
    }

    // ---- Flows. Each mutation is sent once; Status reads are reads, never re-sent mutations. ----

    private fun definitiveRefusal(e: Exception) =
        e is DesktopSessionUnavailable && e.status in 400..499 && e.status != 408

    private suspend fun statusUntil(s: Session, g: Int, want: DesktopSessionState): Boolean {
        repeat(reads) { i ->
            if (fenced(s, g)) return false
            val b = bound(s) ?: return false
            if (b.port.send(DesktopRequest.of(DesktopAction.Status, s.ids, newId())) == want) return true
            if (i < reads - 1) delay(readGapMs)
        }
        return false
    }

    /**
     * After Take: Status until Connected, within [takeWindowMs] of monotonic time from the first
     * read and at most max([reads], [takeReads]) reads. A reply arriving after the deadline is
     * never accepted (the in-flight read is cancelled). Ready keeps waiting; any other state, an
     * error, closure, fencing or unbinding ends the wait. Reads only: nothing is re-sent.
     */
    private suspend fun takeConnected(s: Session, g: Int): Boolean {
        val deadline = System.nanoTime() + takeWindowMs * 1_000_000
        fun leftMs() = (deadline - System.nanoTime()) / 1_000_000
        val count = maxOf(reads, takeReads)
        repeat(count) { i ->
            if (fenced(s, g) || s.closed.isCompleted) return false
            val b = bound(s) ?: return false
            val ms = leftMs()
            if (ms <= 0) return false
            val state =
                withTimeoutOrNull(ms) {
                    b.port.send(DesktopRequest.of(DesktopAction.Status, s.ids, newId()))
                } ?: return false
            if (deadline - System.nanoTime() <= 0) return false
            when (state) {
                DesktopSessionState.Connected -> return true
                DesktopSessionState.Ready -> Unit
                else -> return false
            }
            if (i < count - 1) {
                val gap = minOf(readGapMs, leftMs())
                if (gap <= 0) return false
                delay(gap)
            }
        }
        return false
    }

    private suspend fun takeFlow(s: Session, g: Int, r: Long) {
        val b = bound(s) ?: return lost(s, r)
        val take = desktopTake(s.ids, newId())
        try {
            val state =
                try {
                    b.port.send(take.request)
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // A definitive refusal of Take opens nothing; anything else may have applied.
                    if (!fenced(s, g)) {
                        if (definitiveRefusal(e)) {
                            model.controlRefused(r)
                            release(s)
                        } else lost(s, r)
                    }
                    return
                }
            if (fenced(s, g)) return
            if (state != DesktopSessionState.Ready || bound(s) == null || s.opened) return lost(s, r)
            s.opened = true
            try {
                s.host.open(take.launch, { viewerClosed(s) }, { viewerDone(s, g) })
            } catch (_: Exception) {
                // It may have opened partly: close it locally and stay uncertain.
                if (!fenced(s, g)) lost(s, r) else closeViewer(s)
                return
            }
        } finally {
            // Consumed by the host inside open, or never used: either way it is gone now.
            take.launch.discard()
        }
        val connected =
            try {
                takeConnected(s, g)
            } catch (e: CancellationException) {
                // A Status read cancelled on its own: still current, so stay uncertain and close.
                if (!fenced(s, g)) lost(s, r)
                throw e
            } catch (_: Exception) {
                false
            }
        if (fenced(s, g)) return
        if (connected && !s.closed.isCompleted && bound(s) != null) {
            model.controlGranted(r)
            if (model.state == DesktopTakeoverState.InControl(r)) s.granted.set(true)
        } else lost(s, r)
    }

    private suspend fun doneFlow(s: Session, g: Int, r: Long) {
        val b = bound(s) ?: return lost(s, r)
        val state =
            try {
                b.port.send(DesktopRequest.of(DesktopAction.Done, s.ids, newId()))
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (!fenced(s, g)) lost(s, r)
                return
            }
        if (fenced(s, g)) return
        if (state != DesktopSessionState.Closing && state != DesktopSessionState.Parked) return lost(s, r)
        closeViewer(s)
        val closed = withTimeoutOrNull(closeWaitMs) { s.closed.await() } != null
        val parked =
            closed &&
                try {
                    statusUntil(s, g, DesktopSessionState.Parked)
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    false
                }
        if (fenced(s, g)) return
        if (parked && bound(s) != null) model.sessionClosed(r) else lost(s, r)
    }

    private suspend fun resumeFlow(s: Session, g: Int, r: Long) {
        // Nothing was sent without a binding, so Resume did not happen.
        val b = bound(s) ?: return model.resumeRefused(r)
        val request = DesktopRequest.of(DesktopAction.Resume, s.ids, newId())
        // Recorded before sending, so a fenced or lost reply can still read its exact receipt.
        s.lostResume = r to request
        val state =
            try {
                b.port.send(request)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Any failure, whatever its HTTP status, leaves Resume unknown.
                if (!fenced(s, g)) model.disconnected(r)
                return
            }
        if (fenced(s, g)) return
        if (state != DesktopSessionState.Resumed) return model.disconnected(r)
        s.lostResume = null
        model.agentResumed(r)
        release(s)
    }
}

/** The desktop controls on a browser-handoff card, shown only under an injected host. */
@Composable
internal fun DesktopHandoffCard(c: DesktopHandoffCoordinator, post: ChatCardPost) {
    val p = desktopTakeoverPresentation(c.model.state)
    FurbyCardShell(
        badge = "Desktop",
        title = "Desktop needs your help",
        cardKey = "desktop-handoff:${post.referenceId}",
        awaitingInput = true,
    ) {
        Text(p.status, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        if (c.blockedByLegacy) Text("Finish the open browser step first.", color = Stone)
        val act = c.canAct(post)
        if (!act && c.owned != null)
            Text("Desktop unavailable right now. Its actions return when the connection is back.", color = Stone)
        val action = p.action
        if (action != null && p.label != null)
            Button(
                onClick = {
                    when (action) {
                        DesktopTakeoverAction.TakeControl -> c.take(post)
                        DesktopTakeoverAction.Done -> c.done(post)
                        DesktopTakeoverAction.ResumeAgent -> c.resume(post)
                    }
                },
                enabled = act && !p.busy && !c.checking && !c.blockedByLegacy,
            ) {
                Text(p.label)
            }
        else {
            val note = c.checkNote
            if (note != null && !c.checking && c.model.state is DesktopTakeoverState.ResumeUnknown)
                Text(note, color = Stone, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
            TextButton(onClick = { c.checkStatus(post) }, enabled = act && !c.checking) {
                Text(if (c.checking) "Checking…" else "Check status")
            }
        }
    }
}

/** A lost Resume's receipt answered exactly resuming: no final answer, and no claim of progress. */
internal const val NoFinalAnswerNote = "No final answer yet. Check again in a moment."

/** A lost Resume's receipt failed or answered anything unexpected: still unknown, nothing re-sent. */
internal const val ReceiptUnreadNote = "Couldn't check just now. Tap Check status to try again."
