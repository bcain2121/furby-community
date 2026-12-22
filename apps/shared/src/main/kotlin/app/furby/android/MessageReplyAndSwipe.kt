package app.furby.android

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.abs
import kotlin.math.min
import kotlinx.coroutines.launch

internal fun replySenderLabel(role: String, agentName: String): String =
    if (role in listOf("user", "guidance")) "You" else agentName

internal fun replySummaryText(message: Message): String {
    val clean = message.text.replace(Regex("\\s+"), " ").trim()
    return when {
        clean.isNotEmpty() -> if (clean.length > 140) clean.take(139) + "…" else clean
        message.voiceSource != null -> "Voice message"
        message.attachments.isNotEmpty() ->
            if (message.attachments.size == 1) "Attachment"
            else "${message.attachments.size} attachments"
        else -> "Message"
    }
}

internal fun messageToReplyPreview(message: Message): MessageReplyPreview {
    val clean = message.text.replace(Regex("\\s+"), " ").trim()
    val excerpt = if (clean.length > 200) clean.take(199) + "…" else clean
    val role = if (message.role in listOf("user", "assistant", "guidance")) message.role else "user"
    return MessageReplyPreview(
        messageId = message.id,
        role = role,
        excerpt = excerpt,
        deleted = false,
        hasAttachments = message.attachments.isNotEmpty(),
        hasVoice = message.voiceSource != null,
    )
}

@Composable
internal fun QuotedReplyHeader(
    replyTo: MessageReplyPreview,
    agentName: String,
    onOwnerBubble: Boolean,
    onClick: (() -> Unit)? = null,
) {
    val sender = replySenderLabel(replyTo.role, agentName)
    val preview =
        when {
            replyTo.deleted -> "Original message deleted"
            replyTo.excerpt.isNotBlank() -> replyTo.excerpt
            replyTo.hasVoice -> "Voice message"
            replyTo.hasAttachments -> "Attachment"
            else -> "Message"
        }
    val containerColor =
        if (onOwnerBubble) Color.Black.copy(alpha = 0.14f) else Stone.copy(alpha = 0.12f)
    val barColor = if (replyTo.deleted) Stone.copy(alpha = 0.6f) else Apricot
    val headerModifier =
        Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(containerColor)
            .then(
                if (!replyTo.deleted && onClick != null)
                    Modifier.clickable(onClick = onClick).semantics {
                        contentDescription = "Replying to $sender: $preview. Activate to jump."
                        role = Role.Button
                    }
                else
                    Modifier.semantics {
                        contentDescription = "Replying to $sender: $preview"
                    }
            )
            .padding(horizontal = 10.dp, vertical = 7.dp)
            .testTag("quoted-reply:" + replyTo.messageId)
    Row(
        modifier = headerModifier.height(IntrinsicSize.Min),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.width(3.dp)
                .fillMaxHeight()
                .background(barColor, RoundedCornerShape(2.dp))
        )
        Column(
            modifier = Modifier.weight(1f, fill = false),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                sender,
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = if (replyTo.deleted) Stone else Apricot,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                preview,
                style = MaterialTheme.typography.bodySmall,
                fontStyle = if (replyTo.deleted) FontStyle.Italic else FontStyle.Normal,
                color =
                    if (replyTo.deleted) Stone
                    else MaterialTheme.colorScheme.onSurface.copy(alpha = 0.84f),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun ComposerReplyBar(
    message: Message,
    agentName: String,
    onCancel: () -> Unit,
) {
    val sender = replySenderLabel(message.role, agentName)
    val summary = remember(message.id, message.text, message.attachments, message.voiceSource) {
        replySummaryText(message)
    }
    Surface(
        modifier =
            Modifier.fillMaxWidth()
                .padding(horizontal = 12.dp)
                .padding(top = 4.dp)
                .testTag("composer-reply-bar"),
        shape = RoundedCornerShape(16.dp),
        color = Graphite,
        border = BorderStroke(1.dp, Stone.copy(alpha = 0.24f)),
    ) {
        Row(
            modifier = Modifier.padding(start = 12.dp, top = 8.dp, bottom = 8.dp, end = 4.dp)
                .height(IntrinsicSize.Min),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                Modifier.width(3.dp)
                    .fillMaxHeight()
                    .background(Apricot, RoundedCornerShape(2.dp))
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    "Replying to $sender",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = Apricot,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    summary,
                    style = MaterialTheme.typography.bodySmall,
                    color = Stone,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            IconButton(
                onClick = onCancel,
                modifier =
                    Modifier.size(36.dp).semantics { contentDescription = "Cancel reply" },
            ) {
                Text("×", color = Stone, style = MaterialTheme.typography.titleMedium)
            }
        }
    }
}

@Composable
internal fun DeleteMessageConfirmDialog(
    message: Message,
    deleting: Boolean,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    val preview = remember(message.id, message.text, message.attachments, message.voiceSource) {
        replySummaryText(message)
    }
    AlertDialog(
        onDismissRequest = { if (!deleting) onDismiss() },
        containerColor = Graphite,
        title = { Text("Delete message?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "Remove this message from the chat? Replies that quoted it will show that the original was deleted.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                Surface(
                    shape = RoundedCornerShape(12.dp),
                    color = Stone.copy(alpha = 0.12f),
                ) {
                    Text(
                        preview,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 8.dp),
                        style = MaterialTheme.typography.bodySmall,
                        color = Stone,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        },
        confirmButton = {
            Button(
                onClick = onConfirm,
                enabled = !deleting,
                colors =
                    ButtonDefaults.buttonColors(
                        containerColor = MaterialTheme.colorScheme.error,
                        contentColor = MaterialTheme.colorScheme.onError,
                    ),
            ) {
                Text(if (deleting) "Deleting…" else "Delete")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !deleting) { Text("Cancel") }
        },
    )
}

/**
 * Touch swipe gestures on one message row (enabled on Android/Fold):
 * - Swipe right -> Reply to this message
 * - Swipe left -> Ask to delete this message (always opens confirmation dialog)
 */
@Composable
internal fun MessageSwipeActionsRow(
    canReply: Boolean,
    canDelete: Boolean,
    onReply: () -> Unit,
    onAskDelete: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = messageSwipeActionsEnabled,
    content: @Composable () -> Unit,
) {
    if (!enabled || (!canReply && !canDelete)) {
        Box(modifier) { content() }
        return
    }
    val density = LocalDensity.current
    val haptics = LocalAppHaptics.current
    val scope = rememberCoroutineScope()
    val offset = remember { Animatable(0f) }
    val triggerPx = with(density) { 56.dp.toPx() }
    val maxPx = with(density) { 80.dp.toPx() }
    val replyState by rememberUpdatedState(canReply)
    val deleteState by rememberUpdatedState(canDelete)
    val replyAction by rememberUpdatedState(onReply)
    val deleteAction by rememberUpdatedState(onAskDelete)
    val hapticsState by rememberUpdatedState(haptics)

    val currentOffset = offset.value
    val rightProgress = (currentOffset / triggerPx).coerceIn(0f, 1.2f)
    val leftProgress = (-currentOffset / triggerPx).coerceIn(0f, 1.2f)
    val replyArmed = rightProgress >= 1f
    val deleteArmed = leftProgress >= 1f

    Box(
        modifier =
            modifier.fillMaxWidth().pointerInput(triggerPx, maxPx) {
                val slop = viewConfiguration.touchSlop
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    var totalDx = 0f
                    var totalDy = 0f
                    var tracking = 0 // 0=none, 1=right(reply), -1=left(delete)
                    var rejected = false
                    var armed = false

                    while (true) {
                        val event = awaitPointerEvent()
                        val active = event.changes.firstOrNull { it.pressed } ?: break
                        val delta = active.positionChange()
                        totalDx += delta.x
                        totalDy += delta.y

                        if (tracking == 0 && !rejected) {
                            if (abs(totalDy) > slop && abs(totalDy) >= abs(totalDx)) {
                                rejected = true
                            } else if (abs(totalDx) > slop && abs(totalDx) > abs(totalDy) * 1.25f) {
                                if (totalDx > 0f && replyState) {
                                    tracking = 1
                                } else if (totalDx < 0f && deleteState) {
                                    tracking = -1
                                } else {
                                    rejected = true
                                }
                            }
                        }

                        if (tracking != 0) {
                            active.consume()
                            val raw =
                                if (tracking > 0) (totalDx - slop).coerceAtLeast(0f)
                                else (totalDx + slop).coerceAtMost(0f)
                            val mag = abs(raw)
                            val dampedMag =
                                if (mag <= maxPx) mag
                                else maxPx + (mag - maxPx) * 0.2f
                            val nextOffset =
                                if (tracking > 0) min(dampedMag, maxPx * 1.15f)
                                else -min(dampedMag, maxPx * 1.15f)
                            val nowArmed = mag >= triggerPx
                            if (nowArmed && !armed) {
                                hapticsState.tick()
                            }
                            armed = nowArmed
                            scope.launch { offset.snapTo(nextOffset) }
                        }
                    }

                    val firedDir = if (armed) tracking else 0
                    if (tracking != 0 || offset.value != 0f) {
                        scope.launch {
                            offset.animateTo(
                                0f,
                                spring(
                                    dampingRatio = Spring.DampingRatioMediumBouncy,
                                    stiffness = Spring.StiffnessMedium,
                                ),
                            )
                        }
                    }
                    if (firedDir > 0) {
                        hapticsState.confirm()
                        replyAction()
                    } else if (firedDir < 0) {
                        hapticsState.heavy()
                        deleteAction()
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        if (currentOffset > 4f && canReply) {
            val scale = 0.72f + 0.28f * rightProgress.coerceAtMost(1f)
            Box(
                Modifier.align(Alignment.CenterStart)
                    .padding(start = 8.dp)
                    .size(36.dp)
                    .scale(scale)
                    .alpha(rightProgress.coerceIn(0f, 1f))
                    .background(
                        if (replyArmed) Apricot else Graphite,
                        CircleShape,
                    ),
                contentAlignment = Alignment.Center,
            ) {
                SwipeReplyArrowIcon(if (replyArmed) Color(0xFF1A1614) else Stone)
            }
        }
        if (currentOffset < -4f && canDelete) {
            val scale = 0.72f + 0.28f * leftProgress.coerceAtMost(1f)
            val errColor = MaterialTheme.colorScheme.error
            val onErrColor = MaterialTheme.colorScheme.onError
            Box(
                Modifier.align(Alignment.CenterEnd)
                    .padding(end = 8.dp)
                    .size(36.dp)
                    .scale(scale)
                    .alpha(leftProgress.coerceIn(0f, 1f))
                    .background(
                        if (deleteArmed) errColor else Graphite,
                        CircleShape,
                    ),
                contentAlignment = Alignment.Center,
            ) {
                SwipeTrashIcon(if (deleteArmed) onErrColor else errColor.copy(alpha = 0.85f))
            }
        }
        Box(Modifier.fillMaxWidth().graphicsLayer { translationX = currentOffset }) {
            content()
        }
    }
}

@Composable
private fun SwipeReplyArrowIcon(color: Color) {
    Canvas(Modifier.size(18.dp)) {
        val w = size.width
        val h = size.height
        val stroke = Stroke(width = w * 0.11f, cap = StrokeCap.Round, join = StrokeJoin.Round)
        val arrow =
            Path().apply {
                moveTo(w * 0.44f, h * 0.22f)
                lineTo(w * 0.16f, h * 0.48f)
                lineTo(w * 0.44f, h * 0.74f)
            }
        drawPath(arrow, color = color, style = stroke)
        val stem =
            Path().apply {
                moveTo(w * 0.18f, h * 0.48f)
                lineTo(w * 0.62f, h * 0.48f)
                quadraticTo(w * 0.84f, h * 0.48f, w * 0.84f, h * 0.76f)
            }
        drawPath(stem, color = color, style = stroke)
    }
}

@Composable
private fun SwipeTrashIcon(color: Color) {
    Canvas(Modifier.size(18.dp)) {
        val w = size.width
        val h = size.height
        val sw = w * 0.10f
        val stroke = Stroke(width = sw, cap = StrokeCap.Round, join = StrokeJoin.Round)
        // Lid bar + handle
        drawLine(color, Offset(w * 0.16f, h * 0.28f), Offset(w * 0.84f, h * 0.28f), sw, StrokeCap.Round)
        drawLine(color, Offset(w * 0.38f, h * 0.16f), Offset(w * 0.62f, h * 0.16f), sw, StrokeCap.Round)
        // Can body
        drawRoundRect(
            color = color,
            topLeft = Offset(w * 0.24f, h * 0.28f),
            size = Size(w * 0.52f, h * 0.58f),
            cornerRadius = CornerRadius(w * 0.08f, w * 0.08f),
            style = stroke,
        )
        // Inner vertical lines
        drawLine(color, Offset(w * 0.42f, h * 0.44f), Offset(w * 0.42f, h * 0.72f), sw * 0.85f, StrokeCap.Round)
        drawLine(color, Offset(w * 0.58f, h * 0.44f), Offset(w * 0.58f, h * 0.72f), sw * 0.85f, StrokeCap.Round)
    }
}
