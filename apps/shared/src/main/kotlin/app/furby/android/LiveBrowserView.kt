package app.furby.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.layout.*
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.*
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.PointerType
import androidx.compose.ui.input.pointer.isPrimaryPressed
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlin.coroutines.ContinuationInterceptor
import kotlin.math.roundToInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** One live run, exactly as [LiveBrowserTrial.run]. [close] cancels the transport at once. */
internal fun interface LiveRunner {
    suspend fun run(present: suspend (LiveOffer) -> LiveDecision?)

    fun close() {}
}

internal const val LiveBrowserPictureTag = "live-browser-picture"
internal const val LiveBrowserDoneTag = BrowserHandoffDoneTag
private const val LiveMaxZoom = 4f
private val pageKeys = setOf(Key.PageDown, Key.PageUp, Key.Spacebar, Key.DirectionDown, Key.DirectionUp)

/** One offer on screen. All of its state is read and written on the composition's thread only. */
private class LiveShown(val offer: LiveOffer, val image: ImageBitmap) {
    val drawn = CompletableDeferred<Unit>()
    val decision = CompletableDeferred<LiveDecision>()
    var pressed = false

    fun settle(d: LiveDecision) = decision.complete(d)
}

/** A flush this much after the window's end (a stalled UI) sends nothing. */
private const val WheelStaleMs = 50L
private const val WheelWindowMs = 20L

private class WheelWindow(
    val shown: LiveShown,
    val start: Long,
    val geometry: Triple<IntSize, Float, Offset>,
    var sum: Double,
) {
    var timer: Job? = null
}

private class WheelSlot { var pending: WheelWindow? = null }

/**
 * The live viewer's real wheel ingress: Scroll events only, ignoring any another handler already
 * consumed, reporting the first change's vertical scroll delta and consuming the event. Restarts
 * when [key] changes; [onWheel] is captured per key, as the viewer's own handler always was. The
 * viewer and the test-only paired motion surface share this one implementation.
 */
internal fun Modifier.liveWheelInput(key: Any?, onWheel: (Float) -> Unit): Modifier =
    pointerInput(key) {
        awaitPointerEventScope {
            while (true) {
                val e = awaitPointerEvent()
                if (e.type != PointerEventType.Scroll) continue
                // Wheel input another handler already took is not ours.
                if (e.changes.any { it.isConsumed }) continue
                val y = e.changes.firstOrNull()?.scrollDelta?.y ?: continue
                e.changes.forEach { it.consume() }
                onWheel(y)
            }
        }
    }

/**
 * Trial-only live viewer. A picture accepts input only once drawn; a press binds to that exact
 * offer through release and never retargets. A drawn, untouched offer advances after [advanceMs];
 * an undrawn one is never advanced. Closing (Done, back, hidden, paused, disposed) blanks at once
 * and cancels the transport without settling anything, so it never posts. Nothing is retried, and
 * an unconfirmed tap is never reported as landed.
 */
@Composable
internal fun LiveBrowserView(
    open: () -> LiveRunner?,
    done: () -> Unit,
    decode: suspend (ByteArray) -> ImageBitmap = ::decodeLivePicture,
    advanceMs: Long = 250,
    boundMs: Long = 1_100,
    visible: Boolean = LocalWindowInfo.current.isWindowFocused,
    /** The window's wait; resumes on the composition's thread. Tests control it exactly. */
    wheelWait: suspend (Long) -> Unit = { withContext(Dispatchers.Default) { kotlinx.coroutines.delay(it) } },
    /** Monotonic milliseconds for the window's start, late arrivals and the stale cutoff. */
    wheelClock: () -> Long = { System.nanoTime() / 1_000_000 },
    /** Told once per window: the local decision delta or null, not a delivery receipt. */
    wheelEnded: (Int?) -> Unit = {},
) {
    SuppressRecentsSnapshot()
    val runner = remember { try { if (visible) open() else null } catch (_: Exception) { null } }
    val ui = rememberCoroutineScope().coroutineContext[ContinuationInterceptor]!!
    var shown by remember { mutableStateOf<LiveShown?>(null) }
    var closed by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var scale by remember { mutableStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    var box by remember { mutableStateOf(IntSize.Zero) }
    val isVisible by rememberUpdatedState(visible)
    val currentDone by rememberUpdatedState(done)
    val hidden = "The live view closed while Furby was hidden. Tap Done to return."
    // At most one wheel window and one timer, on the composition's own scope.
    val wheelTimers = rememberCoroutineScope()
    val slot = remember { WheelSlot() }
    /** Drops the pending window: its timer is cancelled and cleared; nothing is sent or carried. */
    fun dropWheel() {
        val window = slot.pending ?: return
        slot.pending = null
        window.timer?.cancel()
        wheelEnded(null)
    }
    fun close(why: String?) {
        dropWheel()
        shown = null
        if (!closed) {
            closed = true
            if (message == null) message = why
        }
        runner?.close()
    }
    fun leave() {
        close(null)
        currentDone()
    }
    if (!visible) SideEffect { close(hidden) }
    LaunchedEffect(visible) { if (!visible) close(hidden) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle) {
        val watch = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_PAUSE -> close(hidden)
                Lifecycle.Event.ON_STOP -> leave()
                else -> {}
            }
        }
        lifecycle.addObserver(watch)
        onDispose {
            lifecycle.removeObserver(watch)
            dropWheel()
            shown = null
            runner?.close()
        }
    }
    LaunchedEffect(closed) {
        if (closed) return@LaunchedEffect
        if (runner == null) {
            message = "The live view isn’t available. Tap Done to return."
            closed = true
            return@LaunchedEffect
        }
        // A subsequent picture ends transport uncertainty, not proof of a page effect.
        var unconfirmed = false
        try {
            runner.run { offer ->
                val image =
                    try {
                        decode(offer.picture.bytes)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        null
                    }
                // Same Job (the transport's own timeout), the composition's thread.
                withContext(ui) {
                    // A late decode after hiding or closing is never shown.
                    if (image == null || closed || !isVisible) return@withContext null
                    unconfirmed = false
                    val s = LiveShown(offer, image)
                    shown = s
                    val start = System.nanoTime()
                    fun left() = boundMs - (System.nanoTime() - start) / 1_000_000
                    // Never drawn in time: close, never advance.
                    withTimeoutOrNull(left()) { s.drawn.await() } ?: return@withContext null
                    val choice =
                        withTimeoutOrNull(minOf(advanceMs, left())) { s.decision.await() }
                            ?: if (s.pressed)
                                withTimeoutOrNull(left()) { s.decision.await() }
                                    ?: run {
                                        if (s.settle(offer.advance()))
                                            notice = "That press was too long, so nothing was sent."
                                        s.decision.await()
                                    }
                            else {
                                // The passive decision wins; a pending wheel window is dropped.
                                dropWheel()
                                s.settle(offer.advance())
                                s.decision.await()
                            }
                    if (closed || shown !== s) return@withContext null
                    unconfirmed = choice.x != null
                    choice
                }
            }
            if (message == null) message = if (unconfirmed)
                "Furby couldn’t confirm your last tap reached the page. Check it before trying again."
            else "The live view ended. Nothing more was sent."
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            if (message == null) message = "The live view timed out. Check the page before trying again."
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            if (message == null)
                message =
                    if (unconfirmed)
                        "Furby couldn’t confirm your last tap reached the page. Check it before " +
                            "trying again."
                    else "The live view stopped. Nothing more was sent."
        } finally {
            dropWheel()
            shown = null
            closed = true
        }
    }

    fun fit() {
        dropWheel()
        scale = 1f
        offset = Offset.Zero
    }
    fun transform(centroid: Offset, pan: Offset, zoom: Float) {
        dropWheel()
        val next = (scale * zoom).coerceIn(1f, LiveMaxZoom)
        val raw = centroid - (centroid - offset) * (next / scale) + pan
        scale = next
        offset =
            Offset(
                raw.x.coerceIn(box.width * (1 - next), 0f),
                raw.y.coerceIn(box.height * (1 - next), 0f),
            )
        if (next <= 1.01f) fit()
    }
    /** Page movement on exactly [s], only where its offer allows it; 1..800 either way. */
    fun scroll(s: LiveShown, by: Int) {
        // A key or drag move replaces any pending wheel window; they never combine.
        dropWheel()
        if (closed || shown !== s || !s.drawn.isCompleted || s.pressed) return
        if (!s.offer.canScroll) return
        val d = by.coerceIn(-800, 800)
        if (d != 0) s.settle(s.offer.scroll(d))
    }
    /** Timer identity also fences cancelled and reopened windows on the same picture. */
    fun flushWheel(window: WheelWindow) {
        if (slot.pending !== window) return
        slot.pending = null
        val s = window.shown
        val onTime = wheelClock() - window.start in 0L until (WheelWindowMs + WheelStaleMs)
        val d =
            if (onTime && window.sum.isFinite()) (window.sum * 100).coerceIn(-800.0, 800.0).roundToInt()
            else 0
        val ok = d != 0 && !closed && isVisible && shown === s && s.drawn.isCompleted &&
            !s.decision.isCompleted && !s.pressed && s.offer.canScroll &&
            window.geometry == Triple(box, scale, offset)
        wheelEnded(if (ok && s.settle(s.offer.scroll(d))) d else null)
    }
    /** One wheel event on exactly [s]: only a drawn, undecided, current, allowed offer gathers. */
    fun wheel(s: LiveShown, y: Float) {
        val now = wheelClock()
        val geometry = Triple(box, scale, offset)
        val allowed = !closed && isVisible && shown === s && s.drawn.isCompleted &&
            !s.decision.isCompleted && !s.pressed && s.offer.canScroll && y.isFinite()
        val current = slot.pending
        if (!allowed || (current != null && current.shown !== s)) {
            dropWheel()
            return
        }
        if (current != null) {
            if (current.geometry != geometry) {
                dropWheel()
                return
            }
            // After the window: a late arrival is not added.
            if (now - current.start !in 0L until WheelWindowMs) return
            current.sum += y.toDouble()
            return
        }
        if (y == 0f) return
        // Constant storage. Clamp only the final sum so reversals cancel even beyond the cap.
        val window = WheelWindow(s, now, geometry, y.toDouble())
        slot.pending = window
        // Anchored at this first event: the timer starts here, not on a later dispatch.
        window.timer = wheelTimers.launch(start = CoroutineStart.UNDISPATCHED) {
            wheelWait(WheelWindowMs)
            flushWheel(window)
        }
    }

    val keys = remember { FocusRequester() }
    val held = remember { mutableSetOf<Key>() }
    LaunchedEffect(Unit) { runCatching { keys.requestFocus() } }
    Column(
        Modifier.fillMaxSize().background(Color.Black).windowInsetsPadding(WindowInsets.safeDrawing)
    ) {
        Box(
            Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface).semantics {
                liveRegion = LiveRegionMode.Polite
            }
        ) {
            BackTitle(
                shown?.let { "You have control · on ${it.offer.picture.origin.host}" }
                    ?: if (closed) "Live view closed" else "Waiting for the page…",
                ::leave,
                maxLines = 1,
            )
        }
        BoxWithConstraints(
            Modifier.weight(1f)
                .fillMaxWidth()
                .clipToBounds()
                .focusRequester(keys)
                .onKeyEvent { e ->
                    if (e.key !in pageKeys) return@onKeyEvent false
                    // One move per physical press: auto-repeat never sends again.
                    if (e.type == KeyEventType.KeyUp) {
                        held.remove(e.key)
                        return@onKeyEvent true
                    }
                    if (e.type != KeyEventType.KeyDown || !held.add(e.key)) return@onKeyEvent true
                    val s = shown ?: return@onKeyEvent true
                    scroll(
                        s,
                        when (e.key) {
                            Key.PageUp -> -800
                            Key.DirectionDown -> 100
                            Key.DirectionUp -> -100
                            else -> 800
                        },
                    )
                    true
                }
                .focusable(),
            contentAlignment = Alignment.TopCenter,
        ) {
            val width = minOf(maxWidth, maxHeight * 1.5f)
            val s = shown.takeIf { visible && !closed }
            if (s != null)
                Box(
                    Modifier.width(width)
                        .aspectRatio(1.5f)
                        .clipToBounds()
                        .testTag(LiveBrowserPictureTag)
                        .onSizeChanged {
                            if (box != it) fit()
                            box = it
                        }
                        // The Mac wheel needs no press.
                        .liveWheelInput(s) { y -> wheel(s, y) }
                        .pointerInput(s) {
                            awaitEachGesture {
                                val down = awaitFirstDown(requireUnconsumed = true)
                                // A press never combines with a pending wheel window.
                                dropWheel()
                                val primary =
                                    down.type != PointerType.Mouse ||
                                        currentEvent.buttons.isPrimaryPressed
                                // Bind only to the drawn, undecided offer on screen now.
                                val bound =
                                    primary &&
                                        !closed &&
                                        shown === s &&
                                        s.drawn.isCompleted &&
                                        !s.decision.isCompleted &&
                                        !s.pressed
                                if (bound) s.pressed = true
                                val atDown = Triple(size, scale, offset)
                                val slop = viewConfiguration.touchSlop
                                var cancelled = !bound
                                var pinch = false
                                var moved = false
                                var travel = Offset.Zero
                                var up = down.position
                                try {
                                    while (true) {
                                        val event = awaitPointerEvent()
                                        if (event.type == PointerEventType.Scroll) continue
                                        if (event.changes.size > 1) pinch = true
                                        if (pinch) {
                                            if (event.changes.count { it.pressed } > 1)
                                                transform(
                                                    event.calculateCentroid(),
                                                    event.calculatePan(),
                                                    event.calculateZoom(),
                                                )
                                            event.changes.forEach { it.consume() }
                                            if (event.changes.none { it.pressed }) break
                                            continue
                                        }
                                        val c = event.changes.firstOrNull { it.id == down.id }
                                        if (c == null || c.isConsumed) {
                                            cancelled = true
                                            if (c == null || !c.pressed) break
                                            continue
                                        }
                                        if (!c.pressed) {
                                            up = c.position
                                            break
                                        }
                                        travel += c.positionChange()
                                        if (travel.getDistance() > slop) moved = true
                                        if (moved && scale > 1.01f)
                                            transform(Offset.Zero, c.positionChange(), 1f)
                                        if (moved) c.consume()
                                    }
                                    if (cancelled || pinch) return@awaitEachGesture
                                    if (closed || shown !== s) return@awaitEachGesture
                                    val w = size.width
                                    val h = size.height
                                    if (w <= 0 || h <= 0) return@awaitEachGesture
                                    if (!moved) {
                                        // Geometry, bounds and lift point must match the press.
                                        if (Triple(size, scale, offset) != atDown)
                                            return@awaitEachGesture
                                        if (listOf(up, down.position).any {
                                                !it.x.isFinite() || !it.y.isFinite() || it.x < 0 || it.y < 0 || it.x >= w || it.y >= h
                                            })
                                            return@awaitEachGesture
                                        if ((up - down.position).getDistance() > slop)
                                            return@awaitEachGesture
                                        val p = (down.position - offset) / scale
                                        if (p.x < 0 || p.y < 0 || p.x >= w || p.y >= h) return@awaitEachGesture
                                        val x = (p.x * 1200f / w).toInt()
                                        val y = (p.y * 800f / h).toInt()
                                        if (x !in 0..1199 || y !in 0..799) return@awaitEachGesture
                                        if (!s.settle(s.offer.click(x, y)))
                                            notice = "The page moved on first, so nothing was sent."
                                    } else if (atDown.second <= 1.01f && size == atDown.first) {
                                        s.pressed = false
                                        scroll(s, (-travel.y * 800f / h).roundToInt())
                                    }
                                } finally {
                                    if (bound) s.pressed = false
                                }
                            }
                        }
                ) {
                    Image(
                        s.image,
                        "Live browser page on ${s.offer.picture.origin.host}",
                        Modifier.fillMaxSize()
                            .drawWithContent {
                                drawContent()
                                s.drawn.complete(Unit)
                            }
                            .graphicsLayer {
                                transformOrigin = TransformOrigin(0f, 0f)
                                scaleX = scale
                                scaleY = scale
                                translationX = offset.x
                                translationY = offset.y
                            },
                        contentScale = ContentScale.FillBounds,
                    )
                }
            else
                Text(
                    message ?: "Loading the live page…",
                    Modifier.align(Alignment.Center).padding(16.dp),
                    color = Color.White,
                    style = MaterialTheme.typography.bodyMedium,
                )
        }
        notice?.let {
            Text(
                it,
                Modifier.fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surface)
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                style = MaterialTheme.typography.bodySmall,
            )
        }
        // Compact so Done always fits a folded screen; page movement is by gesture and keys.
        Row(
            Modifier.fillMaxWidth()
                .background(MaterialTheme.colorScheme.surface)
                .padding(horizontal = 8.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(Modifier.weight(1f, fill = false)) {
                TextButton(
                    enabled = scale < LiveMaxZoom && box.width > 0,
                    onClick = { transform(Offset(box.width / 2f, box.height / 2f), Offset.Zero, 1.5f) },
                ) {
                    Text("Zoom in", maxLines = 1)
                }
                TextButton(enabled = scale > 1.01f, onClick = ::fit) { Text("Fit", maxLines = 1) }
            }
            Spacer(Modifier.weight(1f))
            Button(onClick = ::leave, modifier = Modifier.testTag(LiveBrowserDoneTag)) {
                Text("Done", maxLines = 1)
            }
        }
    }
}
