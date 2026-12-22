package app.furby.android

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.hoverable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsHoveredAsState
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.abs
import kotlinx.coroutines.launch

/**
 * First-class "Cards" shell shared across Decision, Message, Media, Permission, Action, and
 * Furby-authored Declarative Cards on both Android and macOS.
 */
@Composable
internal fun FurbyCardShell(
    badge: String,
    title: String? = null,
    subtitle: String? = null,
    author: String? = null,
    statusPill: String? = null,
    awaitingInput: Boolean = false,
    compactReceipt: String? = null,
    receiptPositive: Boolean = true,
    receiptContentDescription: String? = null,
    cardKey: Any? = null,
    onClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
    collapsedPreview: (@Composable ColumnScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val motion = LocalCompanionMotion.current
    var expanded by remember(cardKey ?: title ?: badge, compactReceipt != null) {
        mutableStateOf(false)
    }
    val shape = RoundedCornerShape(20.dp)
    val borderColor =
        when {
            awaitingInput -> Apricot.copy(alpha = 0.44f)
            compactReceipt != null && receiptPositive -> Sage.copy(alpha = 0.28f)
            else -> Stone.copy(alpha = 0.2f)
        }
    val badgeBg =
        when {
            awaitingInput -> Apricot.copy(alpha = 0.16f)
            compactReceipt != null && receiptPositive -> Sage.copy(alpha = 0.16f)
            else -> Stone.copy(alpha = 0.14f)
        }
    val badgeFg =
        when {
            awaitingInput -> Apricot
            compactReceipt != null && receiptPositive -> Sage
            else -> Ivory
        }

    Column(
        modifier
            .widthIn(max = 650.dp)
            .fillMaxWidth()
            .then(if (cardKey != null) Modifier.cardEntrance(cardKey) else Modifier)
            .clip(shape)
            .background(Graphite, shape)
            .border(1.dp, borderColor, shape)
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .then(
                if (motion)
                    Modifier.animateContentSize(
                        animationSpec =
                            spring(
                                dampingRatio = Spring.DampingRatioNoBouncy,
                                stiffness = Spring.StiffnessMediumLow,
                            )
                    )
                else Modifier
            )
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                Modifier.background(badgeBg, RoundedCornerShape(8.dp))
                    .padding(horizontal = 8.dp, vertical = 3.dp)
            ) {
                Text(
                    badge.uppercase(Locale.US),
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Bold,
                    color = badgeFg,
                )
            }
            if (!author.isNullOrBlank()) {
                Text(
                    author,
                    style = MaterialTheme.typography.labelSmall,
                    color = Stone,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            } else {
                Spacer(Modifier.weight(1f))
            }
            if (compactReceipt != null) {
                TextButton(
                    onClick = { expanded = !expanded },
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                    modifier = Modifier.heightIn(min = 30.dp),
                ) {
                    Text(
                        if (expanded) "Hide" else "Details",
                        style = MaterialTheme.typography.labelSmall,
                        color = Apricot,
                    )
                }
            } else if (!statusPill.isNullOrBlank()) {
                Text(
                    statusPill,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (awaitingInput) Apricot else Stone,
                    maxLines = 1,
                )
            }
        }

        if (!title.isNullOrBlank()) {
            Text(
                title,
                style = MaterialTheme.typography.titleMedium,
                color = Ivory,
                maxLines = if (compactReceipt != null && !expanded) 2 else 6,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (!subtitle.isNullOrBlank() && (compactReceipt == null || expanded)) {
            Text(
                subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
            )
        }

        if (compactReceipt != null) {
            Row(
                Modifier.fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(
                        if (receiptPositive) Sage.copy(alpha = 0.1f) else Stone.copy(alpha = 0.1f),
                        RoundedCornerShape(12.dp),
                    )
                    .clickable { expanded = !expanded }
                    .then(
                        if (!receiptContentDescription.isNullOrBlank())
                            Modifier.semantics { contentDescription = receiptContentDescription }
                        else Modifier
                    )
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    Modifier.size(18.dp)
                        .background(
                            if (receiptPositive) Sage.copy(alpha = 0.24f) else Stone.copy(alpha = 0.24f),
                            CircleShape,
                        ),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        if (receiptPositive) "✓" else "·",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (receiptPositive) Sage else Stone,
                    )
                }
                Text(
                    compactReceipt,
                    style = MaterialTheme.typography.labelMedium,
                    color = if (receiptPositive) Sage else Stone,
                    maxLines = if (expanded) 4 else 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            }
            if (!expanded && collapsedPreview != null) {
                collapsedPreview()
            }
            if (expanded) {
                content()
            }
        } else {
            content()
        }
    }
}

/** Subtle pixel-only entrance fade + settle so LazyListState scroll anchors never shift. */
internal fun Modifier.cardEntrance(key: Any): Modifier = composed {
    val motion = LocalCompanionMotion.current
    val progress = remember(key) { Animatable(if (motion) 0f else 1f) }
    val liftPx = with(LocalDensity.current) { 6.dp.toPx() }
    LaunchedEffect(key, motion) {
        if (motion && progress.value < 1f) {
            progress.animateTo(1f, tween(210, easing = FastOutSlowInEasing))
        } else {
            progress.snapTo(1f)
        }
    }
    this.graphicsLayer {
        alpha = 0.35f + 0.65f * progress.value
        translationY = (1f - progress.value) * liftPx
    }
}

/** Tactile spring scale feedback on interactive surfaces without mutating layout size. */
internal fun Modifier.tactilePress(
    interactionSource: MutableInteractionSource,
    enabled: Boolean = true,
): Modifier = composed {
    val pressed by interactionSource.collectIsPressedAsState()
    val motion = LocalCompanionMotion.current
    val scale by
        animateFloatAsState(
            targetValue = if (enabled && pressed && motion) 0.975f else 1f,
            animationSpec = spring(stiffness = Spring.StiffnessMedium),
            label = "TactilePressScale",
        )
    this.graphicsLayer {
        scaleX = scale
        scaleY = scale
    }
}

/** Shared swipe-left reveal fraction (0f = resting, 1f = timestamps fully revealed). */
internal val LocalTimestampRevealProgress = compositionLocalOf { 0f }

private val timeOnlyFormatter = DateTimeFormatter.ofPattern("h:mm a", Locale.US)
private val monthDayTimeFormatter = DateTimeFormatter.ofPattern("MMM d, h:mm a", Locale.US)
private val fullDateTimeFormatter = DateTimeFormatter.ofPattern("MMM d, yyyy, h:mm a", Locale.US)

/** Formats an ISO-8601 message timestamp for iMessage/Android-style side reveal. */
internal fun formatChatTimestamp(
    iso: String,
    nowInstant: Instant = Instant.now(),
    zone: ZoneId = ZoneId.systemDefault(),
): String {
    if (iso.isBlank()) return ""
    val instant = runCatching { Instant.parse(iso.trim()) }.getOrNull() ?: return ""
    val zoned = instant.atZone(zone)
    val today: LocalDate = nowInstant.atZone(zone).toLocalDate()
    val date = zoned.toLocalDate()
    return when {
        date == today -> zoned.format(timeOnlyFormatter)
        date == today.minusDays(1) -> "Yesterday " + zoned.format(timeOnlyFormatter)
        date.year == today.year -> zoned.format(monthDayTimeFormatter)
        else -> zoned.format(fullDateTimeFormatter)
    }
}

/**
 * Tracks a deliberate leftward drag to reveal message timestamps while letting vertical scroll
 * and stationary long-press reaction menus operate completely undisturbed.
 */
internal fun Modifier.swipeToRevealTimestamps(
    maxRevealDp: Float = 86f,
    onProgress: (Float) -> Unit,
): Modifier = composed {
    val density = LocalDensity.current
    val haptics = LocalAppHaptics.current
    val currentHaptics by rememberUpdatedState(haptics)
    val maxPx = with(density) { maxRevealDp.dp.toPx() }.coerceAtLeast(1f)
    val scope = rememberCoroutineScope()
    val anim = remember { Animatable(0f) }
    val callback by rememberUpdatedState(onProgress)

    LaunchedEffect(anim.value) { callback(anim.value) }

    this.pointerInput(maxPx) {
        val slop = viewConfiguration.touchSlop
        awaitEachGesture {
            awaitFirstDown(requireUnconsumed = false)
            var totalDx = 0f
            var totalDy = 0f
            var trackingHorizontal = false
            var rejected = false

            while (true) {
                val event = awaitPointerEvent()
                val active = event.changes.firstOrNull { it.pressed } ?: break
                if (active.isConsumed) {
                    rejected = true
                    break
                }
                val delta = active.positionChange()
                totalDx += delta.x
                totalDy += delta.y

                if (!trackingHorizontal && !rejected) {
                    if (abs(totalDy) > slop && abs(totalDy) >= abs(totalDx)) {
                        rejected = true
                    } else if (totalDx < -slop && abs(totalDx) > abs(totalDy) * 1.3f) {
                        trackingHorizontal = true
                    }
                }

                if (trackingHorizontal) {
                    active.consume()
                    val prevRaw = ((-totalDx + delta.x - slop).coerceAtLeast(0f) / maxPx)
                    val raw = ((-totalDx - slop).coerceAtLeast(0f) / maxPx)
                    if (prevRaw < 0.45f && raw >= 0.45f) {
                        currentHaptics.tick()
                    }
                    // Smooth rubber-band damping past 1.0
                    val damped =
                        if (raw <= 1f) raw else (1f + (raw - 1f) * 0.18f).coerceAtMost(1.18f)
                    scope.launch { anim.snapTo(damped.coerceIn(0f, 1f)) }
                }
            }

            if (trackingHorizontal || anim.value > 0f) {
                scope.launch {
                    anim.animateTo(
                        0f,
                        spring(
                            dampingRatio = 0.78f,
                            stiffness = Spring.StiffnessMedium,
                        ),
                    )
                }
            }
        }
    }
}

/**
 * Wraps a chat message bubble so swiping left across the timeline (or hovering on desktop)
 * reveals the exact date & time the message was sent.
 */
@Composable
internal fun MessageTimestampRevealRow(
    createdAt: String,
    owner: Boolean,
    content: @Composable () -> Unit,
) {
    val formatted = remember(createdAt) { formatChatTimestamp(createdAt) }
    if (formatted.isEmpty()) {
        content()
        return
    }
    val swipeProgress = LocalTimestampRevealProgress.current
    val hoverSource = remember { MutableInteractionSource() }
    val hovered by hoverSource.collectIsHoveredAsState()
    val hoverAlpha by
        animateFloatAsState(
            targetValue = if (PlatformInfo.enterSendsMessage && hovered && swipeProgress < 0.05f) 1f else 0f,
            animationSpec = tween(160),
            label = "DesktopTimestampHover",
        )
    val shiftPx = with(LocalDensity.current) { (swipeProgress * 82f).dp.toPx() }
    val revealAlpha = maxOf((swipeProgress * 1.35f).coerceIn(0f, 1f), hoverAlpha)

    Box(Modifier.fillMaxWidth().hoverable(hoverSource)) {
        Box(
            Modifier.fillMaxWidth().graphicsLayer {
                translationX = if (owner) -shiftPx else -shiftPx * 0.45f
            }
        ) {
            content()
        }
        if (revealAlpha > 0.01f) {
            val slideInPx = with(LocalDensity.current) { ((1f - swipeProgress) * 26f).dp.toPx() }
            Text(
                formatted,
                style = MaterialTheme.typography.labelSmall,
                color = Stone,
                maxLines = 1,
                modifier =
                    Modifier.align(
                            if (swipeProgress > 0.02f) Alignment.CenterEnd
                            else if (owner) Alignment.BottomStart
                            else Alignment.BottomEnd
                        )
                        .padding(horizontal = 4.dp, vertical = 2.dp)
                        .graphicsLayer {
                            alpha = revealAlpha
                            if (swipeProgress > 0.02f) translationX = slideInPx
                        },
            )
        }
    }
}
