package app.furby.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

/** One claimed viewer lease. [owner] is the pairing identity it was claimed under. */
internal class BrowserHandoffViewer(
    val transport: BrowserHandoffTransport,
    val owner: String,
    val id: String,
    val chatId: String,
    val viewerId: String,
    /** The server offers the read-only exact lease and frame check. */
    val exactCheck: Boolean = false,
    /** Trial only: opens this lease's one live run; null keeps the legacy viewer. */
    val live: (() -> LiveRunner?)? = null,
) {
    // Invalidate the transport synchronously on custody loss, before recomposition or Park.
    private var ended = false
    private var opened = false
    private var active: LiveRunner? = null

    @Synchronized fun openLive(): LiveRunner? {
        if (ended || opened) return null
        opened = true
        return live?.invoke().also { active = it }
    }

    @Synchronized fun endLive() {
        ended = true
        active?.close()
        active = null
    }
}

/**
 * Where the card's actions go right now; null while handoffs are unavailable. [owner] is the
 * pairing identity (installation and device credential), not the API object, so rebuilding the
 * client keeps authority and a new pairing never inherits it.
 */
internal class BrowserHandoffBinding(
    val owner: String,
    val generation: Int,
    val thread: String,
    val transport: BrowserHandoffTransport,
    val exactCheck: Boolean = false,
    /** Trial only, set solely with both features and the local opt-in: (chat, id, lease). */
    val live: ((String, String, String) -> LiveRunner?)? = null,
)

internal enum class BrowserHandoffStep {
    Take,
    Resume,
    Exit,
    Status,
}

/** Card states read after an exit that show no viewer can still be attached. */
private val settledStates =
    setOf(
        BrowserHandoffState.Paused,
        BrowserHandoffState.Resumed,
        BrowserHandoffState.Ended,
        BrowserHandoffState.Expired,
        BrowserHandoffState.BrowserLost,
    )

/**
 * Card and viewer state for browser handoffs. Leaving the viewer (Done, the back arrow, system
 * Back, a lost event stream or a rebuilt connection) only blanks it and parks the lease: it never
 * resumes the task or closes the browser. Resuming is a separate, explicit card action offered only
 * once the park is confirmed, by the park's own answer or by an exact card read begun after the
 * exit.
 */
internal class BrowserHandoffController(
    private val scope: CoroutineScope,
    private val binding: () -> BrowserHandoffBinding?,
    private val refresh: () -> Unit,
    private val show: (ChatCardPost) -> Unit = {},
    private val retryMs: Long = 2_000,
    /** True while the desktop takeover owns a handoff. Default never blocks: the legacy path. */
    private val blocked: () -> Boolean = { false },
) {
    var viewer by mutableStateOf<BrowserHandoffViewer?>(null)
        private set

    /** True while the desktop takeover owns a handoff: legacy actions are shown disabled. */
    val blockedByDesktop: Boolean
        get() = blocked()

    var pending by mutableStateOf<Pair<String, BrowserHandoffStep>?>(null)
        private set

    var error by mutableStateOf<Pair<String, String>?>(null)
        private set

    /** A viewer that was left but whose park is not confirmed yet. */
    var unconfirmedExit by mutableStateOf<BrowserHandoffViewer?>(null)
        private set

    /** The handoff whose park the server confirmed; its card may still be refreshing. */
    var parked by mutableStateOf<String?>(null)
        private set

    /** The handoff whose Resume the server accepted; its card may still be refreshing. */
    var resumed by mutableStateOf<String?>(null)
        private set

    /**
     * A handoff whose Resume was sent but whose answer never arrived, so the task may have resumed.
     * It is only ever settled by an exact card read, never by sending Resume again.
     */
    var uncertainResume by mutableStateOf<String?>(null)
        private set

    private var uncertainChat: String? = null
    private var following: Job? = null

    // Bumped by reset: answers to calls made before it never change anything after it.
    private var epoch = 0
    // Bumped whenever the connection is lost or rebuilt: a Take granted across it is not shown.
    private var connection = 0

    private fun live(b: BrowserHandoffBinding) =
        binding()?.let {
            it.owner == b.owner && it.generation == b.generation && it.thread == b.thread
        } == true

    fun take(post: ChatCardPost) = start(post, BrowserHandoffStep.Take)

    fun resume(post: ChatCardPost) = start(post, BrowserHandoffStep.Resume)

    private fun start(post: ChatCardPost, step: BrowserHandoffStep) {
        val b = binding() ?: return
        if (post.threadId != b.thread || pending != null || viewer != null || blocked()) return
        val id = post.referenceId
        val e = epoch
        val link = connection
        pending = id to step
        error = null
        scope.launch {
            try {
                if (step == BrowserHandoffStep.Resume) {
                    parseHandoffResume(b.transport.request(b.thread, id, "resume"))
                    if (e == epoch) {
                        resumed = id
                        read(b.transport, b.thread, id, e)
                    }
                } else {
                    val lease = parseHandoffTake(b.transport.request(b.thread, id, "take"))
                    if (e == epoch && link == connection && live(b)) {
                        if (unconfirmedExit?.id == id) unconfirmedExit = null
                        if (parked == id) parked = null
                        viewer =
                            BrowserHandoffViewer(
                                b.transport,
                                b.owner,
                                id,
                                b.thread,
                                lease,
                                b.exactCheck,
                                b.live?.let { open -> { open(b.thread, id, lease) } },
                            )
                    } else releaseLate(b, id, lease)
                }
            } catch (e2: CancellationException) {
                throw e2
            } catch (_: Exception) {
                if (e == epoch) {
                    if (step == BrowserHandoffStep.Resume) {
                        // The POST may have been applied: reconcile by reading, never re-sending.
                        uncertainResume = id
                        uncertainChat = b.thread
                        follow(b.transport, b.thread, id, e)
                    } else
                        error =
                            id to
                                "Can’t open this browser now. Check the task status and try again."
                }
            } finally {
                if (e == epoch) {
                    if (pending?.first == id && pending?.second == step) pending = null
                    refresh()
                }
            }
        }
    }

    /**
     * A Take granted after the chat, connection or pairing moved on: release exactly that late
     * lease, under the same pairing only. It never touches exit state or any newer lease.
     */
    private suspend fun releaseLate(b: BrowserHandoffBinding, id: String, lease: String) {
        val now = binding()?.takeIf { it.owner == b.owner } ?: return
        try {
            parseHandoffPark(now.transport.request(b.thread, id, "park", lease))
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            // The server's own lease expiry is the backstop; the card shows the real state.
        }
    }

    /** Done, the back arrow and system Back: blank, restore the unchanged chat, then park. */
    fun leave() {
        val left = viewer ?: return
        left.endLive()
        viewer = null
        park(left)
    }

    /** The event stream was lost or the connection rebuilt: leave exactly as Done does. */
    fun connectionChanged() {
        connection++
        leave()
    }

    /** Asks the server again to park a lease whose park was not confirmed, then reads the card. */
    fun checkExit() {
        val left = unconfirmedExit ?: return
        if (pending != null || viewer != null) return
        park(left)
    }

    /** Reads this card exactly, now, and shows that copy in the chat. */
    fun checkStatus(post: ChatCardPost) {
        val b = binding() ?: return
        if (post.threadId != b.thread || pending != null || viewer != null) return
        val id = post.referenceId
        val e = epoch
        pending = id to BrowserHandoffStep.Status
        scope.launch {
            try {
                read(b.transport, b.thread, id, e)
            } finally {
                if (e == epoch && pending?.first == id) pending = null
            }
        }
    }

    // Per handoff: reads run one at a time, in order; a request may join the one already running.
    private val readLocks = HashMap<String, kotlinx.coroutines.sync.Mutex>()
    private val readsRunning = HashMap<String, Deferred<BrowserHandoffState?>>()
    // The furthest state shown per handoff: resumed, then the other final states, never undone.
    private val settledShown = HashMap<String, BrowserHandoffState>()

    private fun rank(state: BrowserHandoffState?) =
        when (state) {
            BrowserHandoffState.Resumed -> 2
            BrowserHandoffState.Ended,
            BrowserHandoffState.Expired,
            BrowserHandoffState.BrowserLost -> 1
            else -> 0
        }

    /**
     * An exact card read. With [join], a read already running for this handoff answers instead of a
     * second one (Check status, the Resume follow-up and reconnect share it). Without, the read
     * begins only after any running one, so it reflects everything that happened before it.
     */
    private suspend fun read(
        transport: BrowserHandoffTransport,
        chat: String,
        id: String,
        e: Int,
        join: Boolean = true,
    ): BrowserHandoffState? {
        if (join)
            readsRunning[id]
                ?.takeIf { it.isActive }
                ?.let {
                    return it.await()
                }
        val lock = readLocks.getOrPut(id) { kotlinx.coroutines.sync.Mutex() }
        return lock.withLock {
            val running = scope.async { readOnce(transport, chat, id, e) }
            readsRunning[id] = running
            try {
                running.await()
            } finally {
                if (readsRunning[id] === running) readsRunning.remove(id)
            }
        }
    }

    /**
     * One exact card read, begun now. It shows the copy in the chat, and settles an uncertain exit
     * for this handoff when the server shows no viewer can still be attached.
     */
    private suspend fun readOnce(
        transport: BrowserHandoffTransport,
        chat: String,
        id: String,
        e: Int,
    ): BrowserHandoffState? {
        val post =
            try {
                parseHandoffCard(transport.card(chat, id), chat, id)
            } catch (e2: CancellationException) {
                throw e2
            } catch (_: Exception) {
                return null
            }
        if (e != epoch) return null
        val state = BrowserHandoffCardModel.from(post.value).state
        val furthest = settledShown[id]
        // A final state already shown is never undone by a copy that shows less.
        if (rank(furthest) > rank(state)) return furthest
        if (rank(state) > 0 && state != null) settledShown[id] = state
        if (state in settledStates && unconfirmedExit?.id == id && viewer == null) {
            unconfirmedExit = null
            parked = id
        }
        if (uncertainResume == id)
            when (state) {
                // Only a durable answer settles it: the original Resume may still commit while the
                // card reads paused, so paused is never taken as "it failed".
                BrowserHandoffState.Resumed -> {
                    uncertainResume = null
                    resumed = id
                }
                BrowserHandoffState.Expired,
                BrowserHandoffState.Ended,
                BrowserHandoffState.BrowserLost -> uncertainResume = null
                else -> {}
            }
        show(post)
        return state
    }

    /**
     * Keeps reading this card exactly, backing off, until the server shows a durable answer. It
     * only ever reads; Resume is never sent again.
     */
    private fun follow(transport: BrowserHandoffTransport, chat: String, id: String, e: Int) {
        following?.cancel()
        following = scope.launch {
            var wait = retryMs
            while (e == epoch && uncertainResume == id) {
                read(transport, chat, id, e)
                if (e != epoch || uncertainResume != id) break
                delay(wait)
                wait = (wait * 2).coerceAtMost(15_000)
            }
        }
    }

    /**
     * The connection is back: read again, exactly, any card whose Resume or exit is uncertain.
     * Nothing is sent but reads.
     */
    fun recheck() {
        val b = binding() ?: return
        val e = epoch
        val ids =
            listOfNotNull(
                    uncertainResume?.takeIf { uncertainChat == b.thread },
                    unconfirmedExit?.takeIf { it.owner == b.owner && it.chatId == b.thread }?.id,
                )
                .distinct()
        if (ids.isEmpty()) return
        scope.launch { ids.forEach { read(b.transport, b.thread, it, e) } }
    }

    private fun park(left: BrowserHandoffViewer) {
        val b = binding()
        if (b != null && b.owner != left.owner) {
            // A different pairing: this lease's authority is never carried over.
            unconfirmedExit = null
            error =
                left.id to
                    "Furby couldn’t confirm the browser returned to chat. Reopen it and choose " +
                        "Done before resuming."
            refresh()
            return
        }
        // The same pairing: its current route, or the lease's own while the chat reconnects.
        val transport = b?.transport ?: left.transport
        val e = epoch
        pending = left.id to BrowserHandoffStep.Exit
        error = null
        unconfirmedExit = left
        if (parked == left.id) parked = null
        scope.launch {
            try {
                val acknowledged =
                    try {
                        parseHandoffPark(
                            transport.request(left.chatId, left.id, "park", left.viewerId)
                        )
                        true
                    } catch (e2: CancellationException) {
                        throw e2
                    } catch (_: Exception) {
                        // Lost, refused or stale (409 when an earlier park already landed).
                        false
                    }
                if (e != epoch) return@launch
                // Begun only after the park's answer, so it reflects that park.
                val state = read(transport, left.chatId, left.id, e, join = false)
                if (
                    e == epoch &&
                        acknowledged &&
                        state == null &&
                        unconfirmedExit === left &&
                        viewer == null
                ) {
                    unconfirmedExit = null
                    parked = left.id
                }
            } finally {
                if (e == epoch) {
                    if (pending?.first == left.id && pending?.second == BrowserHandoffStep.Exit)
                        pending = null
                    refresh()
                }
            }
        }
    }

    fun reset() {
        epoch++
        connection++
        viewer?.endLive()
        viewer = null
        pending = null
        error = null
        unconfirmedExit = null
        parked = null
        resumed = null
        uncertainResume = null
        uncertainChat = null
        following?.cancel()
        following = null
        readsRunning.clear()
        settledShown.clear()
    }
}

@Composable
internal fun BrowserHandoffCard(vm: FurbyViewModel, post: ChatCardPost) =
    BrowserHandoffRoute(vm.desktopHandoffs, vm.browserHandoffs, post)

/**
 * The chat's handoff card route. Without a desktop takeover (no surface, no current readiness, no
 * owned session) this is exactly the legacy card.
 */
@Composable
internal fun BrowserHandoffRoute(
    desktop: DesktopHandoffCoordinator,
    legacy: BrowserHandoffController,
    post: ChatCardPost,
) {
    if (desktop.handles(post)) DesktopHandoffCard(desktop, post)
    else BrowserHandoffCardContent(legacy, post)
}

private val returnedTime =
    java.time.format.DateTimeFormatter.ofLocalizedTime(java.time.format.FormatStyle.SHORT)

@Composable
internal fun BrowserHandoffCardContent(c: BrowserHandoffController, post: ChatCardPost) {
    val id = post.referenceId
    val card = BrowserHandoffCardModel.from(post.value)
    val state = card.state
    val pending = c.pending?.takeIf { it.first == id }?.second
    val anyBusy = c.pending != null || c.viewer != null || c.blockedByDesktop
    val exiting = pending == BrowserHandoffStep.Exit
    val holding = state == BrowserHandoffState.Controlling || state == BrowserHandoffState.Paused
    val unconfirmed = holding && !exiting && c.unconfirmedExit?.id == id
    val parked =
        state == BrowserHandoffState.Controlling && !exiting && !unconfirmed && c.parked == id
    val resuming = state == BrowserHandoffState.Paused && !unconfirmed && c.resumed == id
    val resumeUnknown = c.uncertainResume == id && state != BrowserHandoffState.Resumed && !exiting
    val message =
        when {
            pending == BrowserHandoffStep.Resume -> "Resuming task…"
            resumeUnknown ->
                "Checking whether the task resumed. Furby won’t send Resume again; this card " +
                    "updates as soon as the server answers."
            exiting -> "Checking that the browser returned to chat…"
            unconfirmed ->
                "Furby couldn’t confirm the browser returned to chat. The task stays paused " +
                    "and can’t resume until that is confirmed."
            parked -> "Returned to chat. Updating the task status…"
            resuming -> "Resume accepted. Updating the card…"
            else ->
                when (state) {
                    BrowserHandoffState.Waiting ->
                        card.nextStep?.let {
                            "Take control, open ${it.place}, then tap Done and Resume task."
                        }
                            ?: card.host?.let {
                                "Furby paused on $it. Take control to finish this step privately."
                            }
                            ?: "Furby paused and needs you to finish a step in its browser."
                    BrowserHandoffState.Paused ->
                        "You’re back in chat. The task stays paused until you choose Resume " +
                            "task." +
                            when {
                                card.signIn ->
                                    " If the site still asks you to sign in, reopen the browser " +
                                        "first."
                                card.nextStep != null ->
                                    " If ${card.nextStep.place} isn’t open yet, reopen the " +
                                        "browser first."
                                else -> " If the step isn’t finished, reopen the browser first."
                            }
                    BrowserHandoffState.Controlling ->
                        "The browser is still open for you. Reopen it and choose Done before resuming."
                    BrowserHandoffState.Finishing -> "Furby is finishing the previous step."
                    BrowserHandoffState.Elsewhere ->
                        "Another paired device has the browser. Finish or resume there."
                    BrowserHandoffState.BrowserLost ->
                        "The browser closed before the task resumed. Ask Furby to try again."
                    BrowserHandoffState.Expired -> "The handoff expired. The task did not resume."
                    BrowserHandoffState.Ended -> "This task is no longer waiting for the browser."
                    BrowserHandoffState.Resumed ->
                        "Furby has the browser again and checks the page itself. Its reply in " +
                            "this chat says what it found; this receipt doesn’t confirm a sign-in."
                    null -> "This browser step can’t be shown in this version of Furby."
                }
        }
    val resumedCard = state == BrowserHandoffState.Resumed
    val receipt =
        if (!resumedCard) null
        else
            "Returned to Furby" +
                (card.returnedAt?.let {
                    " · " + returnedTime.format(it.atZone(java.time.ZoneId.systemDefault()))
                } ?: "")
    FurbyCardShell(
        badge = "Browser",
        title =
            when {
                resumedCard -> if (card.signIn) "Sign-in step" else "Browser step"
                card.signIn -> "Sign-in needed"
                // Advice only on cards still waiting on the person; ended ones stay generic.
                card.nextStep != null && (holding || state == BrowserHandoffState.Waiting) ->
                    card.nextStep.title
                else -> "Browser needs your help"
            },
        cardKey = "browser-handoff:$id",
        awaitingInput = holding || state == BrowserHandoffState.Waiting,
        statusPill =
            when (state) {
                BrowserHandoffState.Waiting -> "Your turn"
                BrowserHandoffState.Paused,
                BrowserHandoffState.Controlling -> "Task paused"
                else -> null
            },
        compactReceipt = receipt,
        // Handing the browser back is a fact, not a success: the site's result comes from Furby.
        receiptPositive = false,
        receiptContentDescription =
            receipt?.let { "$it. This doesn’t confirm what the site shows." },
    ) {
        Text(message, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        c.error
            ?.takeIf { it.first == id }
            ?.let { Text(it.second, color = MaterialTheme.colorScheme.error) }
        @Composable
        fun reopen() =
            TextButton(onClick = { c.take(post) }, enabled = !anyBusy) {
                Text(
                    if (pending == BrowserHandoffStep.Take) "Requesting control…"
                    else "Reopen browser"
                )
            }
        when {
            exiting -> {}
            resumeUnknown || pending == BrowserHandoffStep.Resume ->
                TextButton(onClick = { c.checkStatus(post) }, enabled = !anyBusy) {
                    Text(if (pending == BrowserHandoffStep.Status) "Checking…" else "Check status")
                }
            unconfirmed -> {
                Button(onClick = c::checkExit, enabled = !anyBusy) { Text("Check again") }
                reopen()
            }
            parked || resuming ->
                TextButton(onClick = { c.checkStatus(post) }, enabled = !anyBusy) {
                    Text(if (pending == BrowserHandoffStep.Status) "Checking…" else "Check status")
                }
            state == BrowserHandoffState.Waiting ->
                Button(onClick = { c.take(post) }, enabled = !anyBusy) {
                    Text(
                        if (pending == BrowserHandoffStep.Take) "Requesting control…"
                        else "Take control of the browser"
                    )
                }
            state == BrowserHandoffState.Paused -> {
                Button(onClick = { c.resume(post) }, enabled = !anyBusy) {
                    Text(
                        if (pending == BrowserHandoffStep.Resume) "Resuming task…"
                        else "Resume task"
                    )
                }
                reopen()
            }
            state == BrowserHandoffState.Controlling -> reopen()
        }
    }
}

internal const val BrowserHandoffPictureTag = "browser-handoff-picture"
internal const val BrowserHandoffTextTag = "browser-handoff-text"
internal const val BrowserHandoffDoneTag = "browser-handoff-done"

/** The exact picture on screen: input is only ever bound to this frame and origin. */
private class ShownPage(val image: ImageBitmap, val frameId: String, val origin: BrowserOrigin)

private suspend fun decodeHandoffFrame(bytes: ByteArray): ImageBitmap? =
    withContext(Dispatchers.Default) { decodeImage(bytes, 1200).asImageBitmap() }

private const val MaxZoom = 4f

private val activationKeys = setOf(Key.Enter, Key.NumPadEnter, Key.Spacebar, Key.DirectionCenter)

/**
 * A toolbar action bound to the picture on screen when it was pressed. While it is held, [hold]
 * keeps that picture on screen (no newer one replaces it), so a routine refresh never swallows the
 * press; if the picture still goes (blank, authority lost), the action is refused. Keyboard and
 * accessibility activation, which have no press, bind to the picture at activation.
 */
@Composable
private fun FrameButton(
    label: String,
    current: ShownPage?,
    enabled: Boolean,
    hold: (Boolean) -> Unit,
    send: (ShownPage?) -> Unit,
) {
    val latest by rememberUpdatedState(current)
    val holding by rememberUpdatedState(hold)
    val pressedOn = remember { arrayOfNulls<ShownPage>(1) }
    // [0]: a press is bound; [1]: an activation key is held down (key-repeat never rebinds);
    // [2]: a key press still holds the picture, until its click (which may follow key-up).
    val pressed = remember { booleanArrayOf(false, false, false) }
    // Which key press holds the picture: a late release never lets go of a newer press.
    val keyPress = remember { intArrayOf(0) }
    val scope = rememberCoroutineScope()
    fun releaseKey() {
        if (pressed[2]) {
            pressed[2] = false
            holding(false)
        }
    }
    /**
     * Focus left the button or the window while its key was down: the press is cancelled. Its
     * binding goes, only its own hold is released, and a later stray key-up sends nothing.
     */
    fun cancelKey() {
        if (!pressed[1] && !pressed[2]) return
        keyPress[0]++
        pressed[0] = false
        pressedOn[0] = null
        pressed[1] = false
        releaseKey()
    }
    val windowFocused = LocalWindowInfo.current.isWindowFocused
    LaunchedEffect(windowFocused) { if (!windowFocused) cancelKey() }
    DisposableEffect(Unit) { onDispose { releaseKey() } }
    TextButton(
        onClick = {
            val on = if (pressed[0]) pressedOn[0] else latest
            pressed[0] = false
            pressedOn[0] = null
            send(on)
            releaseKey()
        },
        modifier =
            Modifier.pointerInput(Unit) {
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        pressed[0] = true
                        pressedOn[0] = latest
                        holding(true)
                        try {
                            do {
                                val event = awaitPointerEvent(PointerEventPass.Initial)
                            } while (event.changes.any { it.pressed })
                        } finally {
                            holding(false)
                        }
                    }
                }
                .onFocusChanged { if (!it.hasFocus) cancelKey() }
                // Clicks from a physical key fire on key-up: bind to the picture at key-down.
                .onPreviewKeyEvent { event ->
                    if (event.key !in activationKeys) return@onPreviewKeyEvent false
                    if (event.type == KeyEventType.KeyDown && !pressed[1]) {
                        keyPress[0]++
                        pressed[1] = true
                        pressed[0] = true
                        pressedOn[0] = latest
                        if (!pressed[2]) {
                            pressed[2] = true
                            holding(true)
                        }
                    } else if (event.type == KeyEventType.KeyUp) {
                        // A key-up with no press here (it was cancelled, or went down
                        // elsewhere) is swallowed: it never becomes a click.
                        if (!pressed[1]) return@onPreviewKeyEvent true
                        pressed[1] = false
                        // The click follows; if none comes, let this press's picture go.
                        val mine = keyPress[0]
                        scope.launch {
                            delay(250)
                            if (keyPress[0] == mine && !pressed[1]) releaseKey()
                        }
                    }
                    false
                },
        enabled = enabled,
    ) {
        Text(label)
    }
}

/** Network trouble or a busy server: the last picture may stay, without control, for a moment. */
private fun transientMiss(e: Exception) =
    e is java.io.IOException &&
        (e !is ApiFailure || e.status >= 500 || e.status == 408 || e.status == 429)

/**
 * The private task-browser viewer. It shows only a picture whose origin the server verified, names
 * that origin's host beside it, and binds every input to that exact picture. Typed text lives only
 * while the same page is on screen; any blank or origin change clears it.
 *
 * Touch: a tap clicks; a one-finger drag scrolls the page, or moves the picture while zoomed; two
 * fingers zoom and move it. Zoom in and Fit do the same with a mouse or keyboard.
 *
 * The page comes first: it takes the available width, the controls stay in one compact bar, and the
 * typing field and extra keys appear only when asked for. While a finger or key is down the picture
 * on screen stays put, so a routine refresh never swallows the press.
 */
@Composable
internal fun BrowserHandoffScreen(
    viewer: BrowserHandoffViewer,
    done: () -> Unit,
    decode: suspend (ByteArray) -> ImageBitmap? = ::decodeHandoffFrame,
    pollMs: Long = 850,
    staleMs: Long = 10_000,
) {
    // The opted-in live trial has its own viewer; everyone else keeps this one unchanged.
    val live = viewer.live
    if (live != null) {
        // One live view per lease: a new lease never inherits another's state or run.
        key(viewer) { LiveBrowserView(viewer::openLive, done) }
        return
    }
    // Screenshots stay allowed here, but the app switcher keeps no picture of this screen.
    SuppressRecentsSnapshot()
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val focused = LocalWindowInfo.current.isWindowFocused
    val active by rememberUpdatedState(focused)
    var page by remember(viewer) { mutableStateOf<ShownPage?>(null) }
    val wake = remember(viewer) { Channel<Unit>(Channel.CONFLATED) }
    // The picture the typed text belongs to; refresh pauses while text is waiting to be sent.
    var typedOn by remember(viewer) { mutableStateOf<ShownPage?>(null) }
    // The last confirmed picture, shown as it was but untouchable: after an input until the
    // server shows the result, or across a brief network miss within the freshness window.
    var held by remember(viewer) { mutableStateOf<ImageBitmap?>(null) }
    // How far an unzoomed drag moved the picture: it follows the finger until the next picture.
    var drag by remember(viewer) { mutableFloatStateOf(0f) }
    var keyboard by remember(viewer) { mutableStateOf(false) }
    var keys by remember(viewer) { mutableStateOf(false) }
    // Fingers or keys pressed on the picture on screen: no newer picture replaces it meanwhile.
    val holds = remember(viewer) { intArrayOf(0) }
    fun hold(on: Boolean) {
        holds[0] = maxOf(0, holds[0] + if (on) 1 else -1)
        if (!on && holds[0] == 0) wake.trySend(Unit)
    }
    var text by remember(viewer) { mutableStateOf("") }
    var reveal by remember(viewer) { mutableStateOf(false) }
    var busy by remember(viewer) { mutableStateOf(false) }
    var error by remember(viewer) { mutableStateOf<String?>(null) }
    var notice by remember(viewer) { mutableStateOf<String?>(null) }
    var epoch by remember(viewer) { mutableIntStateOf(0) }
    var scale by remember(viewer) { mutableFloatStateOf(1f) }
    var offset by remember(viewer) { mutableStateOf(Offset.Zero) }
    var box by remember(viewer) { mutableStateOf(IntSize.Zero) }
    // The origin of the last picture, kept while an input holds the page off screen.
    var origin by remember(viewer) { mutableStateOf<BrowserOrigin?>(null) }
    // Monotonic time of the last picture the server verified; a page older than [staleMs] goes.
    val freshAt = remember(viewer) { longArrayOf(0L) }
    fun fit() {
        scale = 1f
        offset = Offset.Zero
    }
    fun blank() {
        epoch++
        page = null
        held = null
        drag = 0f
        origin = null
        text = ""
        typedOn = null
        reveal = false
    }
    fun exit() {
        blank()
        done()
    }
    /** Zooms by [zoom] about [centroid] and moves by [pan], keeping the page filling the frame. */
    fun transform(centroid: Offset, pan: Offset, zoom: Float) {
        val next = (scale * zoom).coerceIn(1f, MaxZoom)
        val moved = (offset - centroid) * (next / scale) + centroid + pan
        scale = next
        offset =
            Offset(
                moved.x.coerceIn(box.width * (1 - next), 0f),
                moved.y.coerceIn(box.height * (1 - next), 0f),
            )
    }
    // Covered by another window, the notification shade or a system dialog: blank at once.
    LaunchedEffect(viewer, focused) { if (!focused) blank() }
    // A draft bound to the picture on screen: no new pictures are minted (the server keeps only
    // the last eight), so the one typed on stays valid while the user types slowly.
    fun draftHeld() = text.isNotEmpty() && typedOn != null && typedOn === page
    /**
     * While a draft waits: the server's read-only exact check that this viewer still holds the
     * lease and the picture typed on is still the live document. Only a confirmed yes extends the
     * freshness window; without the check, the draft lasts [staleMs] from the last verified picture
     * and no more.
     */
    suspend fun checkExact() {
        val shown = page ?: return
        if (!viewer.exactCheck) return
        val current = epoch
        try {
            val valid =
                viewer.transport.check(
                    viewer.chatId,
                    viewer.id,
                    viewer.viewerId,
                    shown.frameId,
                    shown.origin.origin,
                )
            if (current != epoch) return
            if (valid) freshAt[0] = System.nanoTime()
            else {
                blank()
                notice =
                    "The page or your control changed, so the picture and your typing were " +
                        "cleared. Check the page again, or choose Done to return to chat."
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Refused: authority is gone now. Unreachable: the freshness window decides.
            if (current == epoch && e is ApiFailure) {
                blank()
                error =
                    "This browser session ended or moved to another device. Choose Done to " +
                        "return to chat."
            }
        }
    }
    LaunchedEffect(viewer, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            freshAt[0] = System.nanoTime()
            // Authority is re-checked even while text waits or a picture is held: without a
            // verified picture for [staleMs], the page, draft and control all go.
            launch {
                while (isActive) {
                    delay(minOf(250L, staleMs))
                    if (
                        (page != null || held != null) &&
                            System.nanoTime() - freshAt[0] > staleMs * 1_000_000
                    ) {
                        blank()
                        // A notice, so the reason stays after the next verified picture.
                        notice =
                            "Lost touch with the browser, so the page and your typing were " +
                                "cleared. Check the page again, or choose Done to return to chat."
                    }
                }
            }
            try {
                while (isActive) {
                    if (!busy && active && draftHeld()) checkExact()
                    else if (!busy && active && holds[0] == 0) {
                        val current = epoch
                        try {
                            val frame =
                                viewer.transport.frame(viewer.chatId, viewer.id, viewer.viewerId)
                            val picture = decode(frame.bytes)
                            // A picture that arrives while a press is held is dropped: the
                            // pressed one stays, and the next refresh follows the release.
                            if (current == epoch && !busy && holds[0] == 0) {
                                if (
                                    picture == null ||
                                        picture.width != 1200 ||
                                        picture.height != 800
                                ) {
                                    blank()
                                    error =
                                        "Can’t show this page. Choose Done to return to chat " +
                                            "and check the task."
                                } else {
                                    freshAt[0] = System.nanoTime()
                                    if (origin != frame.origin) {
                                        if (text.isNotEmpty())
                                            notice =
                                                "The page changed site while you typed, so the " +
                                                    "text was cleared. Check it and type again."
                                        text = ""
                                        typedOn = null
                                        reveal = false
                                        fit()
                                    }
                                    // Same site and still allowed while text waits: the picture
                                    // typed on stays, and its frame stays valid, until sent.
                                    if (text.isEmpty() || typedOn == null || typedOn !== page) {
                                        origin = frame.origin
                                        page = ShownPage(picture, frame.frameId, frame.origin)
                                        held = null
                                        drag = 0f
                                        error = null
                                    }
                                }
                            }
                        } catch (e: CancellationException) {
                            throw e
                        } catch (e: Exception) {
                            if (current == epoch && transientMiss(e) && page != null) {
                                // A brief miss: the last confirmed picture stays as it was but
                                // takes no input; the freshness window still clears it in time.
                                held = page?.image
                                page = null
                            } else if (current == epoch && transientMiss(e) && held != null) {
                                // Still missing: keep waiting within the freshness window.
                            } else if (current == epoch) {
                                blank()
                                error =
                                    if (e is ApiFailure && e.status in listOf(403, 404, 410))
                                        "This browser session ended or moved to another " +
                                            "device. Choose Done to return to chat."
                                    else
                                        "Can’t show the browser right now. Try again, or " +
                                            "choose Done to return to chat."
                            }
                        }
                    }
                    withTimeoutOrNull(pollMs) { wake.receive() }
                }
            } finally {
                blank()
            }
        }
    }
    fun input(action: JSONObject, shown: ShownPage?) {
        if (shown != null && page != null && page !== shown) {
            // A newer picture replaced the one that was touched; never send input for it.
            notice = "The page just updated. Check it and try again."
            return
        }
        if (
            shown == null ||
                page !== shown ||
                busy ||
                !active ||
                !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        )
            return
        val operation = ++epoch
        val draft = action.optString("text").takeIf { action.optString("operation") == "type" }
        notice = null
        // The picture stays, dimmed and untouchable, until the server shows the result.
        held = shown.image
        page = null
        text = ""
        typedOn = null
        reveal = false
        busy = true
        scope.launch {
            try {
                parseHandoffInput(
                    viewer.transport.request(
                        viewer.chatId,
                        viewer.id,
                        "input",
                        viewer.viewerId,
                        action,
                        shown.frameId,
                        shown.origin.origin,
                    )
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (epoch == operation) {
                    if (
                        draft != null &&
                            e is ApiFailure &&
                            e.status == 409 &&
                            e.code == BrowserFrameChanged
                    ) {
                        // The documented refusal before dispatch: nothing reached the page. The
                        // masked draft stays, bound to nothing, for review on the new page.
                        text = draft
                        typedOn = null
                        notice =
                            "The page changed before your text was typed, so nothing was sent. " +
                                "Check the new page, then tap Type to type it there."
                    } else if (
                        draft == null &&
                            e is ApiFailure &&
                            e.status == 409 &&
                            e.code == BrowserFrameChanged
                    )
                        // Refused before dispatch: the page changed first. Never retried.
                        notice =
                            "The page changed first, so nothing was sent. Check it and try again."
                    else
                    // Unknown: it may or may not have reached the page, so the draft is
                    // gone and nothing is said to be unsent.
                    notice =
                            "That wasn’t confirmed and may have reached the page. Check the new " +
                                "picture before doing anything else."
                }
            } finally {
                busy = false
                wake.trySend(Unit)
            }
        }
    }
    fun key(name: String, shown: ShownPage?) =
        input(JSONObject().put("operation", "key").put("key", name), shown)
    fun scroll(delta: Int, shown: ShownPage?) =
        input(JSONObject().put("operation", "scroll").put("delta", delta), shown)
    /** Types exactly the text, into exactly the picture it was typed on; never anything else. */
    fun type() {
        val value = text
        val on = typedOn
        val now = page
        if (value.isEmpty() || busy || now == null) return
        if (on !== now) {
            // Never retarget silently: bind to the page now shown and ask for a second tap.
            typedOn = now
            notice =
                "Your text will be typed into the page now shown on ${now.origin.host}. Check " +
                    "it, then tap Type again."
            return
        }
        input(JSONObject().put("operation", "type").put("text", value), on)
    }
    val shown = page
    val ready = shown != null && !busy
    val focus = remember(viewer) { FocusRequester() }
    // A draft kept for review after a refusal stays in view with its field.
    val typing = keyboard || text.isNotEmpty()
    LaunchedEffect(keyboard) { if (keyboard) runCatching { focus.requestFocus() } }
    BoxWithConstraints(
        Modifier.fillMaxSize().background(Color.Black).windowInsetsPadding(WindowInsets.safeDrawing)
    ) {
        val roomy = maxHeight
        Column(Modifier.fillMaxSize()) {
            // One slim line: back, where the page is, and a small sign while it settles.
            Row(
                Modifier.fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surface)
                    .padding(end = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite }) {
                    BackTitle(
                        origin?.let {
                            "You have control · on ${it.host}" +
                                if (scale > 1.01f) " · zoomed ${"%.1f".format(scale)}×" else ""
                        } ?: if (busy) "Sending to the page…" else "Waiting for the page…",
                        ::exit,
                        maxLines = 1,
                    )
                }
                if (busy || (shown == null && held != null))
                    CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
            }
            // The page takes all the room the controls leave, edge to edge.
            BoxWithConstraints(
                Modifier.weight(1f).fillMaxWidth().clipToBounds(),
                contentAlignment = Alignment.TopCenter,
            ) {
                val width = minOf(maxWidth, maxHeight * 1.5f)
                val picture = shown?.image ?: held
                if (picture != null)
                    Box(
                        Modifier.width(width)
                            .aspectRatio(1.5f)
                            .clipToBounds()
                            .then(
                                if (shown != null) Modifier.testTag(BrowserHandoffPictureTag)
                                else Modifier
                            )
                            .onSizeChanged { box = it }
                            .pointerInput(viewer) {
                                awaitEachGesture {
                                    val down = awaitFirstDown(requireUnconsumed = false)
                                    // Input binds to the picture touched, never a later one,
                                    // and that picture stays on screen until the finger lifts.
                                    val touched = page.takeIf { !busy }
                                    hold(true)
                                    try {
                                        val panning = scale > 1.01f
                                        val slop = viewConfiguration.touchSlop
                                        var pinch = false
                                        var moved = false
                                        var travel = Offset.Zero
                                        while (true) {
                                            val event = awaitPointerEvent()
                                            val pressed = event.changes.count { it.pressed }
                                            if (pressed == 0) break
                                            if (pressed > 1) pinch = true
                                            if (pinch) {
                                                drag = 0f
                                                transform(
                                                    event.calculateCentroid(),
                                                    event.calculatePan(),
                                                    event.calculateZoom(),
                                                )
                                                event.changes.forEach { it.consume() }
                                            } else {
                                                val change =
                                                    event.changes.firstOrNull { it.id == down.id }
                                                        ?: continue
                                                val delta = change.positionChange()
                                                travel += delta
                                                if (travel.getDistance() > slop) moved = true
                                                if (moved) {
                                                    if (panning) transform(Offset.Zero, delta, 1f)
                                                    else if (touched != null && page === touched)
                                                        // The picture follows the finger.
                                                        drag = travel.y
                                                    change.consume()
                                                }
                                            }
                                        }
                                        if (pinch || size.width <= 0 || size.height <= 0)
                                            return@awaitEachGesture
                                        if (!moved) {
                                            // Exact mapping: undo the zoom, then scale to the page.
                                            val p = (down.position - offset) / scale
                                            input(
                                                JSONObject()
                                                    .put("operation", "click")
                                                    .put(
                                                        "x",
                                                        (p.x * 1200.0 / size.width).coerceIn(
                                                            0.0,
                                                            1199.0,
                                                        ),
                                                    )
                                                    .put(
                                                        "y",
                                                        (p.y * 800.0 / size.height).coerceIn(
                                                            0.0,
                                                            799.0,
                                                        ),
                                                    ),
                                                touched,
                                            )
                                        } else if (!panning) {
                                            // The page scrolls the way the finger moved.
                                            val delta =
                                                (-travel.y / scale * 800f / size.height)
                                                    .roundToInt()
                                                    .coerceIn(-2000, 2000)
                                            if (abs(delta) >= 1) scroll(delta, touched)
                                            // Not sent: the picture settles back.
                                            if (!busy) drag = 0f
                                        }
                                    } finally {
                                        hold(false)
                                    }
                                }
                            }
                    ) {
                        Image(
                            picture,
                            if (shown != null) "Browser page on ${shown.origin.host}"
                            else "Earlier picture of the page, waiting for an update",
                            Modifier.fillMaxSize().graphicsLayer {
                                transformOrigin = TransformOrigin(0f, 0f)
                                scaleX = scale
                                scaleY = scale
                                translationX = offset.x
                                translationY = offset.y + drag
                            },
                            contentScale = ContentScale.FillBounds,
                        )
                    }
                else
                    Column(
                        Modifier.align(Alignment.Center).padding(16.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            error
                                ?: if (busy) "Waiting for the page to update…"
                                else "Loading the task tab…",
                            color = Color.White,
                            style = MaterialTheme.typography.bodyMedium,
                        )
                        if (error != null && !busy)
                            TextButton(onClick = { wake.trySend(Unit) }) { Text("Try again") }
                    }
            }
            // Notices, the typing field and extra keys appear only when needed; in a tight
            // folded or keyboard layout they scroll, and the bar with Done stays in place.
            if (notice != null || typing || keys)
                Column(
                    Modifier.fillMaxWidth()
                        .heightIn(max = roomy * 0.45f)
                        .background(MaterialTheme.colorScheme.surface)
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 12.dp, vertical = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    notice?.let {
                        Text(
                            it,
                            Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                    if (typing)
                        OutlinedTextField(
                            text,
                            {
                                val now = page
                                if (it.length <= 512 && now != null && !busy) {
                                    if (text.isEmpty()) typedOn = now
                                    text = it
                                    if (it.isEmpty()) typedOn = null
                                }
                            },
                            Modifier.fillMaxWidth()
                                .focusRequester(focus)
                                .testTag(BrowserHandoffTextTag),
                            enabled = ready,
                            singleLine = true,
                            placeholder = { Text("Type into the page") },
                            supportingText = {
                                Text(
                                    "Send types the text only. Use Enter to press Enter on " +
                                        "the page."
                                )
                            },
                            keyboardOptions =
                                KeyboardOptions(
                                    keyboardType = KeyboardType.Password,
                                    autoCorrectEnabled = false,
                                    imeAction = ImeAction.Send,
                                ),
                            keyboardActions = KeyboardActions(onSend = { type() }),
                            visualTransformation =
                                if (reveal) VisualTransformation.None
                                else PasswordVisualTransformation(),
                            trailingIcon = {
                                Row {
                                    TextButton(
                                        enabled = text.isNotEmpty(),
                                        onClick = { reveal = !reveal },
                                    ) {
                                        Text(if (reveal) "Hide" else "Show")
                                    }
                                    TextButton(
                                        enabled = ready && text.isNotEmpty(),
                                        onClick = ::type,
                                    ) {
                                        Text("Type")
                                    }
                                }
                            },
                        )
                    if (keys)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            FrameButton("Backspace", shown, ready, ::hold) {
                                key("Backspace", it)
                            }
                            FrameButton("Tab", shown, ready, ::hold) { key("Tab", it) }
                            FrameButton("Esc", shown, ready, ::hold) { key("Escape", it) }
                            FrameButton("Scroll up", shown, ready, ::hold) { scroll(-480, it) }
                            FrameButton("Scroll down", shown, ready, ::hold) { scroll(480, it) }
                            TextButton(
                                enabled = scale < MaxZoom && box.width > 0,
                                onClick = {
                                    transform(
                                        Offset(box.width / 2f, box.height / 2f),
                                        Offset.Zero,
                                        1.5f,
                                    )
                                },
                            ) {
                                Text("Zoom in")
                            }
                            TextButton(enabled = scale > 1.01f, onClick = ::fit) { Text("Fit") }
                        }
                }
            // The one compact bar: keyboard on demand, the page's own Enter, more keys, Done.
            Row(
                Modifier.fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surface)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                // Done is measured first and always keeps its room; on a narrow fold the other
                // controls share what is left and scroll sideways, none of them lost.
                Row(
                    Modifier.weight(1f).horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    TextButton(onClick = { keyboard = !keyboard }) {
                        Text(if (keyboard) "Hide keyboard" else "Keyboard", maxLines = 1)
                    }
                    FrameButton("Enter", shown, ready, ::hold) { key("Enter", it) }
                    TextButton(onClick = { keys = !keys }) {
                        Text(if (keys) "Fewer keys" else "Keys", maxLines = 1)
                    }
                }
                Button(onClick = ::exit, modifier = Modifier.testTag(BrowserHandoffDoneTag)) {
                    Text("Done", maxLines = 1)
                }
            }
        }
    }
}
