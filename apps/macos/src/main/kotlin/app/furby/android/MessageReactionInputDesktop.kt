package app.furby.android

import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventType
import androidx.compose.ui.input.pointer.isSecondaryPressed
import androidx.compose.ui.input.pointer.pointerInput

/** Intercept secondary click before text selection offers its own context menu. */
internal fun Modifier.messageReactionInput(enabled: Boolean, react: (Offset) -> Unit): Modifier =
    if (enabled)
        pointerInput(react) {
            awaitPointerEventScope {
                while (true) {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                    if (event.type == PointerEventType.Press && event.buttons.isSecondaryPressed) {
                        event.changes.forEach { it.consume() }
                        react(event.changes.first().position)
                    }
                }
            }
        }
    else this

internal const val reactionMessageTextSelectable = true
internal const val messageSwipeActionsEnabled = false
private val emojiFont = java.awt.Font("Apple Color Emoji", java.awt.Font.PLAIN, 20)

internal fun emojiGlyphAvailable(emoji: String) = emojiFont.canDisplayUpTo(emoji) == -1
