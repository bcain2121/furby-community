package app.furby.android

import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput

/** The message owns long press; a normal tap remains available to links and attachments. */
internal fun Modifier.messageReactionInput(enabled: Boolean, react: (Offset) -> Unit): Modifier =
    if (enabled) pointerInput(react) { detectTapGestures(onLongPress = react) } else this

internal const val reactionMessageTextSelectable = false
internal const val messageSwipeActionsEnabled = true
private val emojiPaint = android.graphics.Paint()

internal fun emojiGlyphAvailable(emoji: String) =
    synchronized(emojiPaint) { emojiPaint.hasGlyph(emoji) }
