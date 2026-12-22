package app.furby.android

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.node.LayoutModifierNode
import androidx.compose.ui.node.ModifierNodeElement
import androidx.compose.ui.node.invalidateMeasurement
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.collect
import org.json.JSONObject

internal data class ChatViewportSnapshot(
    val messageId: String?,
    val index: Int,
    val offset: Int,
    val following: Boolean,
    val rowKey: String? = messageId?.let { "message:$it" },
) {
    fun json() =
        JSONObject()
            .put("messageId", messageId)
            .put("rowKey", rowKey)
            .put("index", index)
            .put("offset", offset)
            .put("following", following)
            .toString()

    companion object {
        fun from(value: String) =
            runCatching {
                val j = JSONObject(value)
                ChatViewportSnapshot(
                    j.optionalText("messageId"),
                    j.getInt("index").coerceIn(0, 1000),
                    j.getInt("offset").coerceIn(0, 100000),
                    j.getBoolean("following"),
                    j.optionalText("rowKey") ?: j.optionalText("messageId")?.let { "message:$it" },
                )
            }
                .getOrNull()
    }
}

internal class TopEdgeLockState {
    var identity: String? = null
    var reportedHeight: Int = -1
    var actualHeight: Int = -1
    var lastMaxWidth: Int = -1
    var activeNode: TopEdgeLockNode? = null
    val syncSignal = Channel<Unit>(Channel.CONFLATED)
}

internal class TopEdgeLockNode(
    var viewport: ChatViewportState,
    var turnIdentity: String?,
    var viewingEarlier: Boolean,
) : Modifier.Node(), LayoutModifierNode {
    override fun onAttach() {
        viewport.topEdgeLock.activeNode = this
    }

    override fun onDetach() {
        if (viewport.topEdgeLock.activeNode === this) {
            viewport.topEdgeLock.activeNode = null
        }
    }

    override fun MeasureScope.measure(
        measurable: Measurable,
        constraints: Constraints,
    ): MeasureResult {
        val placeable = measurable.measure(constraints)
        val lock = viewport.topEdgeLock
        lock.activeNode = this@TopEdgeLockNode

        var isFollowing = true
        var firstIdx = 0
        var firstOff = 0
        Snapshot.withoutReadObservation {
            isFollowing = viewport.following
            firstIdx = viewport.list.firstVisibleItemIndex
            firstOff = viewport.list.firstVisibleItemScrollOffset
        }

        val widthChanged = lock.lastMaxWidth != -1 && lock.lastMaxWidth != constraints.maxWidth
        lock.lastMaxWidth = constraints.maxWidth

        // In reverseLayout=true, LazyColumn anchors item 0 by its bottom edge at
        // (viewportBottom + firstVisibleItemScrollOffset - reportedItem0Height).
        // Holding reportedHeight steady during measure while scrolled up keeps the top edge
        // (and every visible line on screen) 100% stationary with zero 1-frame upward blip,
        // then reconcileTopEdgeLock() advances reportedHeight and scrollOffset together.
        val shouldLock =
            !widthChanged &&
                !viewingEarlier &&
                !isFollowing &&
                turnIdentity != null &&
                lock.identity == turnIdentity &&
                lock.reportedHeight > 0 &&
                firstIdx == 0 &&
                firstOff > 0

        val heightToReport =
            if (shouldLock) {
                lock.actualHeight = placeable.height
                if (placeable.height != lock.reportedHeight) {
                    lock.syncSignal.trySend(Unit)
                }
                lock.reportedHeight
            } else {
                lock.identity = turnIdentity
                lock.actualHeight = placeable.height
                lock.reportedHeight = placeable.height
                placeable.height
            }

        return layout(placeable.width, heightToReport) {
            placeable.placeRelative(0, 0)
        }
    }
}

private data class TopEdgeLockElement(
    val viewport: ChatViewportState,
    val turnIdentity: String?,
    val viewingEarlier: Boolean,
) : ModifierNodeElement<TopEdgeLockNode>() {
    override fun create(): TopEdgeLockNode =
        TopEdgeLockNode(viewport, turnIdentity, viewingEarlier)

    override fun update(node: TopEdgeLockNode) {
        node.viewport = viewport
        node.turnIdentity = turnIdentity
        node.viewingEarlier = viewingEarlier
    }
}

private class TopLockedLazyListScope(
    private val delegate: LazyListScope,
    private val viewport: ChatViewportState,
    private val newestTurnIdentity: String?,
    private val viewingEarlier: Boolean,
    private val empty: Boolean,
) : LazyListScope by delegate {
    private var baseIndex = 0

    override fun item(
        key: Any?,
        contentType: Any?,
        content: @Composable LazyItemScope.() -> Unit,
    ) {
        val itemIdx = baseIndex++
        val targetViewport = viewport
        val targetViewingEarlier = viewingEarlier
        val targetNewestIdentity = newestTurnIdentity
        if (!empty && itemIdx == 0) {
            val identity = targetNewestIdentity ?: (key as? String)
            delegate.item(key = key, contentType = contentType) {
                Box(TopEdgeLockElement(targetViewport, identity, targetViewingEarlier)) {
                    content()
                }
            }
        } else {
            delegate.item(key = key, contentType = contentType, content = content)
        }
    }

    @Deprecated("Hidden binary compatibility overload", level = DeprecationLevel.HIDDEN)
    override fun item(key: Any?, content: @Composable LazyItemScope.() -> Unit) {
        item(key = key, contentType = null, content = content)
    }

    override fun items(
        count: Int,
        key: ((index: Int) -> Any)?,
        contentType: (index: Int) -> Any?,
        itemContent: @Composable LazyItemScope.(index: Int) -> Unit,
    ) {
        val startIdx = baseIndex
        baseIndex += count
        val targetViewport = viewport
        val targetViewingEarlier = viewingEarlier
        val targetNewestIdentity = newestTurnIdentity
        if (!empty && startIdx == 0 && count > 0) {
            delegate.items(count = count, key = key, contentType = contentType) { index ->
                if (index == 0) {
                    val identity = targetNewestIdentity ?: (key?.invoke(0) as? String)
                    Box(TopEdgeLockElement(targetViewport, identity, targetViewingEarlier)) {
                        itemContent(index)
                    }
                } else {
                    itemContent(index)
                }
            }
        } else {
            delegate.items(
                count = count,
                key = key,
                contentType = contentType,
                itemContent = itemContent,
            )
        }
    }

    @Deprecated("Hidden binary compatibility overload", level = DeprecationLevel.HIDDEN)
    override fun items(
        count: Int,
        key: ((index: Int) -> Any)?,
        itemContent: @Composable LazyItemScope.(index: Int) -> Unit,
    ) {
        items(count = count, key = key, contentType = { null }, itemContent = itemContent)
    }
}

internal class ChatViewportState(
    val list: LazyListState,
    private val follows: MutableState<Boolean>,
    val initial: ChatViewportSnapshot?,
) {
    internal val topEdgeLock = TopEdgeLockState()

    var following: Boolean
        get() = follows.value
        set(value) {
            follows.value = value
        }

    var appliedAnchor by mutableStateOf<String?>(null)
    var restored by mutableStateOf(initial == null || initial.following)
    var latestJumpToken by mutableIntStateOf(0)
        private set

    fun unlockTopEdge() {
        if (
            topEdgeLock.actualHeight > 0 &&
                topEdgeLock.reportedHeight != topEdgeLock.actualHeight
        ) {
            topEdgeLock.reportedHeight = topEdgeLock.actualHeight
            topEdgeLock.activeNode?.invalidateMeasurement()
        }
    }

    internal fun reconcileTopEdgeLock(viewingEarlier: Boolean, empty: Boolean) {
        val actual = topEdgeLock.actualHeight
        val reported = topEdgeLock.reportedHeight
        if (actual <= 0 || reported <= 0 || actual == reported) return
        if (
            empty ||
                viewingEarlier ||
                following ||
                list.firstVisibleItemIndex != 0 ||
                list.firstVisibleItemScrollOffset <= 0
        ) {
            topEdgeLock.reportedHeight = actual
            topEdgeLock.activeNode?.invalidateMeasurement()
            return
        }
        val delta = actual - reported
        val targetOffset = (list.firstVisibleItemScrollOffset + delta).coerceAtLeast(0)
        topEdgeLock.reportedHeight = actual
        topEdgeLock.activeNode?.invalidateMeasurement()
        list.requestScrollToItem(0, targetOffset)
    }

    fun followLatest() {
        restored = true
        following = true
        unlockTopEdge()
        latestJumpToken++
    }

    fun snapshot(): ChatViewportSnapshot {
        val key =
            list.layoutInfo.visibleItemsInfo
                .firstOrNull { it.index == list.firstVisibleItemIndex }
                ?.key as? String
        return ChatViewportSnapshot(
            key?.takeIf { it.startsWith("message:") }?.removePrefix("message:"),
            list.firstVisibleItemIndex,
            list.firstVisibleItemScrollOffset,
            following,
            key,
        )
    }
}

@Composable
internal fun rememberChatViewport(
    thread: String,
    initial: ChatViewportSnapshot?,
    save: (ChatViewportSnapshot) -> Unit,
): ChatViewportState {
    val list =
        rememberSaveable(thread, saver = LazyListState.Saver) {
            LazyListState(initial?.index ?: 0, initial?.offset ?: 0)
        }
    val follows = rememberSaveable(thread) { mutableStateOf(initial?.following ?: true) }
    val viewport = remember(thread, list) { ChatViewportState(list, follows, initial) }
    val lifecycleOwner = LocalLifecycleOwner.current
    val currentSave by rememberUpdatedState(save)
    LaunchedEffect(viewport, lifecycleOwner) {
        snapshotFlow {
            Triple(
                viewport.snapshot(),
                viewport.list.isScrollInProgress,
                viewport.restored && viewport.list.layoutInfo.totalItemsCount > 0,
            )
        }
            .collect { (snap, scrolling, ready) ->
                if (
                    ready &&
                        !scrolling &&
                        lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                ) {
                    currentSave(snap)
                }
            }
    }
    DisposableEffect(viewport) {
        onDispose {
            if (viewport.restored && viewport.list.layoutInfo.totalItemsCount > 0) {
                currentSave(viewport.snapshot())
            }
        }
    }
    return viewport
}

@Composable
private fun LatestJumpChip(onClick: () -> Unit, modifier: Modifier = Modifier) {
    Surface(
        onClick = onClick,
        modifier = modifier,
        shape = RoundedCornerShape(999.dp),
        color = Charcoal,
        contentColor = Apricot,
        border = BorderStroke(1.dp, Apricot.copy(alpha = 0.58f)),
        shadowElevation = 6.dp,
    ) {
        Text(
            "Latest ↓",
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
            color = Apricot,
            style = MaterialTheme.typography.labelLarge,
        )
    }
}

/** Index zero is the newest row, so viewport/IME resizing retains the bottom anchor naturally. */
@Composable
internal fun ChatTimeline(
    viewport: ChatViewportState,
    newestKey: String?,
    rowKeys: List<String>,
    anchorId: String?,
    viewingEarlier: Boolean,
    empty: Boolean,
    onLatest: () -> Unit,
    modifier: Modifier = Modifier,
    actionAnchor: String? = null,
    onClearActionAnchor: () -> Unit = {},
    newestTurnIdentity: String? = newestKey,
    content: LazyListScope.() -> Unit,
) {
    val list = viewport.list
    val haptics = LocalAppHaptics.current
    val clearAnchor by rememberUpdatedState(onClearActionAnchor)
    val dragged by list.interactionSource.collectIsDraggedAsState()
    val hasExplicitAnchor = actionAnchor != null || anchorId != null
    val currentHasExplicitAnchor by rememberUpdatedState(hasExplicitAnchor)
    val scrollLockConnection =
        remember(viewport, empty) {
            object : NestedScrollConnection {
                override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                    if (!empty && source == NestedScrollSource.UserInput && available.y > 0.5f) {
                        viewport.restored = true
                        viewport.following = false
                        clearAnchor()
                    }
                    return Offset.Zero
                }

                override fun onPostScroll(
                    consumed: Offset,
                    available: Offset,
                    source: NestedScrollSource,
                ): Offset {
                    if (!empty && source == NestedScrollSource.UserInput) {
                        if (list.canScrollBackward) {
                            viewport.restored = true
                            viewport.following = false
                            clearAnchor()
                        } else if (consumed.y < -0.5f) {
                            viewport.followLatest()
                        }
                    }
                    return Offset.Zero
                }
            }
        }
    LaunchedEffect(viewport) {
        var userScrolling = false
        snapshotFlow { Triple(dragged, list.isScrollInProgress, list.canScrollBackward) }
            .collect { (dragging, scrolling, away) ->
                if (dragging) {
                    userScrolling = true
                    if (away) {
                        viewport.restored = true
                        viewport.following = false
                        clearAnchor()
                    }
                }
                if (userScrolling && !dragging && !scrolling) {
                    if (!away) viewport.unlockTopEdge()
                    viewport.following = !away
                    userScrolling = false
                }
            }
    }
    // Reconcile held top-edge height and scrollOffset synchronously without ever interrupting
    // an active finger drag or fling, keeping every visible line 0.00px stationary across frames.
    LaunchedEffect(viewport, viewingEarlier, empty) {
        for (unit in viewport.topEdgeLock.syncSignal) {
            while (viewport.list.isScrollInProgress && !viewport.following && !viewingEarlier) {
                withFrameNanos {}
            }
            viewport.reconcileTopEdgeLock(viewingEarlier, empty)
        }
    }
    LaunchedEffect(newestKey, viewport.following, viewport.latestJumpToken, viewingEarlier) {
        if (
            !currentHasExplicitAnchor &&
                viewport.following &&
                !viewingEarlier &&
                !dragged &&
                rowKeys.isNotEmpty()
        ) {
            list.scrollToItem(0, 0)
        }
    }
    // While following is active and the user is not scrolling, keep (0, 0) pinned across streaming
    // reflows, live-to-saved row swaps, and IME keyboard open/close resizes.
    LaunchedEffect(viewport, viewingEarlier, empty) {
        snapshotFlow {
            val away = list.firstVisibleItemIndex != 0 || list.firstVisibleItemScrollOffset != 0
            !currentHasExplicitAnchor &&
                viewport.restored &&
                viewport.following &&
                !viewingEarlier &&
                !empty &&
                !dragged &&
                !list.isScrollInProgress &&
                list.layoutInfo.totalItemsCount > 0 &&
                away
        }
            .collect { shouldPinToLatest ->
                if (shouldPinToLatest) {
                    list.scrollToItem(0, 0)
                }
            }
    }
    LaunchedEffect(rowKeys, anchorId, actionAnchor) {
        val restore = viewport.initial
        val explicit = actionAnchor ?: anchorId?.let { "message:$it" }
        if (explicit == null) viewport.appliedAnchor = null
        if (explicit != null && viewport.appliedAnchor != explicit) {
            val index = rowKeys.indexOf(explicit)
            if (index >= 0) {
                viewport.following = false
                list.scrollToItem(index, 0)
                viewport.restored = true
                viewport.appliedAnchor = explicit
                withFrameNanos {}
                val info = list.layoutInfo.visibleItemsInfo.firstOrNull { it.key == explicit }
                val height = list.layoutInfo.viewportEndOffset - list.layoutInfo.viewportStartOffset
                if (info != null && info.size > height) list.scrollToItem(index, info.size - height)
                if (actionAnchor != null) clearAnchor()
            }
        } else if (explicit == null && !viewport.restored && rowKeys.isNotEmpty()) {
            val targetIndex =
                restore?.rowKey?.let { rowKeys.indexOf(it) }?.takeIf { it >= 0 }
                    ?: restore?.index?.coerceIn(0, rowKeys.lastIndex)
            if (targetIndex != null) {
                viewport.following = false
                list.scrollToItem(targetIndex, restore?.offset ?: 0)
            }
            viewport.restored = true
        }
    }
    var timestampReveal by remember(viewport) { mutableFloatStateOf(0f) }
    val showLatest = viewingEarlier || (!viewport.following && list.canScrollBackward)
    CompositionLocalProvider(LocalTimestampRevealProgress provides timestampReveal) {
        Box(modifier.nestedScroll(scrollLockConnection).swipeToRevealTimestamps { timestampReveal = it }) {
            LazyColumn(
                Modifier.fillMaxSize().testTag("chat-timeline"),
                state = list,
                reverseLayout = !empty,
                contentPadding = PaddingValues(16.dp),
                verticalArrangement =
                    Arrangement.spacedBy(16.dp, if (empty) Alignment.Top else Alignment.Bottom),
                content = {
                    TopLockedLazyListScope(
                            delegate = this,
                            viewport = viewport,
                            newestTurnIdentity = newestTurnIdentity,
                            viewingEarlier = viewingEarlier,
                            empty = empty,
                        )
                        .apply(content)
                },
            )
            if (LocalCompanionMotion.current) {
                AnimatedVisibility(
                    visible = showLatest,
                    enter = fadeIn() + slideInVertically { it / 2 },
                    exit = fadeOut() + slideOutVertically { it / 2 },
                    modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp),
                ) {
                    LatestJumpChip(
                        onClick = {
                            haptics.confirm()
                            viewport.followLatest()
                            onLatest()
                        }
                    )
                }
            } else if (showLatest) {
                LatestJumpChip(
                    onClick = {
                        haptics.confirm()
                        viewport.followLatest()
                        onLatest()
                    },
                    modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp),
                )
            }
        }
    }
}
