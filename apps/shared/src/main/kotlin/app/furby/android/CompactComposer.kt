package app.furby.android

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.key.*
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp

/** One compact input surface; controls retain 48dp touch targets independently of text size. */
@Composable
internal fun CompactComposer(
    text: String,
    placeholder: String,
    onText: (String) -> Unit,
    enabled: Boolean,
    canSend: Boolean,
    canAttach: Boolean,
    canVoice: Boolean,
    hasAttachments: Boolean,
    onSend: () -> Unit,
    onAttach: () -> Unit,
    onVoice: () -> Unit,
    onVoiceStart: (() -> Unit)? = null,
    onVoiceRelease: () -> Unit = {},
    onVoiceCancel: () -> Unit = {},
    onEscape: (() -> Unit)? = null,
) {
    val haptics = LocalAppHaptics.current
    val motion = LocalCompanionMotion.current
    val showSend = text.isNotBlank() || hasAttachments
    val actionPop = remember { Animatable(1f) }
    LaunchedEffect(showSend) {
        if (motion) {
            actionPop.snapTo(0.72f)
            actionPop.animateTo(
                1f,
                spring(
                    dampingRatio = Spring.DampingRatioMediumBouncy,
                    stiffness = Spring.StiffnessMedium,
                ),
            )
        } else {
            actionPop.snapTo(1f)
        }
    }
    val triggerSend = {
        haptics.confirm()
        onSend()
    }
    Surface(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
        shape = RoundedCornerShape(28.dp),
        color = Graphite,
    ) {
        Row(Modifier.padding(horizontal = 2.dp), verticalAlignment = Alignment.Bottom) {
            IconButton(
                onClick = {
                    haptics.tick()
                    onAttach()
                },
                enabled = canAttach,
                modifier = Modifier.size(48.dp).semantics { contentDescription = "Attach files" },
            ) {
                ComposerIcon("attach", canAttach)
            }
            BasicTextField(
                text,
                onText,
                modifier =
                    Modifier.weight(1f)
                        .padding(vertical = 14.dp)
                        .heightIn(min = 24.dp)
                        .onPreviewKeyEvent { event ->
                            if (event.key == Key.Escape && onEscape != null) {
                                if (event.type == KeyEventType.KeyDown) onEscape()
                                true
                            } else if (
                                PlatformInfo.enterSendsMessage &&
                                    (event.key == Key.Enter || event.key == Key.NumPadEnter) &&
                                    !event.isShiftPressed
                            ) {
                                if (event.type == KeyEventType.KeyDown && enabled && canSend)
                                    triggerSend()
                                true
                            } else false
                        },
                enabled = enabled,
                maxLines = 6,
                keyboardOptions =
                    KeyboardOptions(
                        imeAction =
                            if (PlatformInfo.enterSendsMessage) ImeAction.Send
                            else ImeAction.Default
                    ),
                keyboardActions =
                    if (PlatformInfo.enterSendsMessage)
                        KeyboardActions(onSend = { if (enabled && canSend) triggerSend() })
                    else KeyboardActions.Default,
                textStyle =
                    MaterialTheme.typography.bodyLarge.copy(
                        color = MaterialTheme.colorScheme.onSurface
                    ),
                cursorBrush = SolidColor(Apricot),
                decorationBox = { input ->
                    Box {
                        if (text.isEmpty())
                            Text(
                                placeholder,
                                color = Stone,
                                style = MaterialTheme.typography.bodyLarge,
                            )
                        input()
                    }
                },
            )
            val iconScale = actionPop.value
            if (showSend)
                IconButton(
                    onClick = triggerSend,
                    enabled = canSend,
                    modifier =
                        Modifier.size(48.dp)
                            .graphicsLayer {
                                scaleX = iconScale
                                scaleY = iconScale
                            }
                            .semantics { contentDescription = "Send message" },
                ) {
                    ComposerIcon("send", canSend)
                }
            else if (onVoiceStart != null)
                HoldMicrophone(
                    canVoice,
                    {
                        haptics.tick()
                        onVoice()
                    },
                    {
                        haptics.gestureStart()
                        onVoiceStart()
                    },
                    {
                        haptics.confirm()
                        onVoiceRelease()
                    },
                    {
                        haptics.reject()
                        onVoiceCancel()
                    },
                    iconScale,
                )
            else
                IconButton(
                    onClick = {
                        haptics.tick()
                        onVoice()
                    },
                    enabled = canVoice,
                    modifier =
                        Modifier.size(48.dp)
                            .graphicsLayer {
                                scaleX = iconScale
                                scaleY = iconScale
                            }
                            .semantics { contentDescription = "Record voice message" },
                ) {
                    ComposerIcon("microphone", canVoice)
                }
        }
    }
}

/**
 * Release sends; dragging left or losing the gesture cancels. Accessible click toggles start/send.
 */
@Composable
private fun HoldMicrophone(
    enabled: Boolean,
    toggle: () -> Unit,
    start: () -> Unit,
    release: () -> Unit,
    cancel: () -> Unit,
    iconScale: Float = 1f,
) {
    val begin by rememberUpdatedState(start)
    val finish by rememberUpdatedState(release)
    val abort by rememberUpdatedState(cancel)
    Box(
        Modifier.size(48.dp)
            .graphicsLayer {
                scaleX = iconScale
                scaleY = iconScale
            }
            .semantics {
                contentDescription = "Record voice message"
                role = Role.Button
                if (!enabled) disabled()
                onClick("Start recording or send recording") {
                    if (enabled) toggle()
                    enabled
                }
            }
            .pointerInput(enabled) {
                if (enabled)
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        down.consume()
                        begin()
                        var cancelled = false
                        try {
                            while (true) {
                                val event = awaitPointerEvent()
                                val change = event.changes.find { it.id == down.id }
                                if (change == null || change.isConsumed) {
                                    cancelled = true
                                    break
                                }
                                if (change.position.x < down.position.x - 80.dp.toPx()) {
                                    cancelled = true
                                    change.consume()
                                    break
                                }
                                change.consume()
                                if (!change.pressed) break
                            }
                            if (cancelled) abort() else finish()
                        } catch (e: kotlinx.coroutines.CancellationException) {
                            abort()
                            throw e
                        }
                    }
            },
        contentAlignment = Alignment.Center,
    ) {
        ComposerIcon("microphone", enabled)
    }
}

@Composable
private fun ComposerIcon(kind: String, enabled: Boolean) {
    val color = if (enabled) Apricot else Stone.copy(alpha = .45f)
    Canvas(Modifier.size(24.dp)) {
        val u = size.width / 24f
        val stroke = 2f * u
        when (kind) {
            "attach" -> {
                drawLine(
                    color,
                    Offset(5 * u, 12 * u),
                    Offset(19 * u, 12 * u),
                    stroke,
                    StrokeCap.Round,
                )
                drawLine(
                    color,
                    Offset(12 * u, 5 * u),
                    Offset(12 * u, 19 * u),
                    stroke,
                    StrokeCap.Round,
                )
            }
            "send" -> {
                drawLine(
                    color,
                    Offset(12 * u, 20 * u),
                    Offset(12 * u, 4 * u),
                    stroke,
                    StrokeCap.Round,
                )
                drawLine(
                    color,
                    Offset(5 * u, 11 * u),
                    Offset(12 * u, 4 * u),
                    stroke,
                    StrokeCap.Round,
                )
                drawLine(
                    color,
                    Offset(12 * u, 4 * u),
                    Offset(19 * u, 11 * u),
                    stroke,
                    StrokeCap.Round,
                )
            }
            else -> {
                drawRoundRect(
                    color,
                    Offset(9 * u, 2 * u),
                    Size(6 * u, 12 * u),
                    CornerRadius(3 * u),
                    style = Stroke(stroke),
                )
                drawArc(
                    color,
                    0f,
                    180f,
                    false,
                    Offset(5 * u, 7 * u),
                    Size(14 * u, 12 * u),
                    style = Stroke(stroke, cap = StrokeCap.Round),
                )
                drawLine(
                    color,
                    Offset(12 * u, 19 * u),
                    Offset(12 * u, 22 * u),
                    stroke,
                    StrokeCap.Round,
                )
            }
        }
    }
}
