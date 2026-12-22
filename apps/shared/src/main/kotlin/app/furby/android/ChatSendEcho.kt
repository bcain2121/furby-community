package app.furby.android

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp

/**
 * The message you just sent, shown immediately while the server confirms it. The saved pending copy
 * remains the source of truth for retry; this is presentation only and disappears once the real
 * message arrives.
 */
data class SendEcho(
    val threadId: String,
    val text: String,
    val files: Int,
    val runId: String? = null,
    val failed: Boolean = false,
    val requestKey: String? = null,
    val replyTo: MessageReplyPreview? = null,
    val replyAgentName: String = "Furby",
)

/** Match receipts by identity, never by text: two identical messages can be separate requests. */
internal fun SendEcho.acceptedBy(run: Run): SendEcho =
    if (
        run.threadId == threadId &&
            run.origin == "owner" &&
            (run.id == runId || requestKey != null && requestKey == run.requestKey)
    )
        copy(runId = run.id, failed = false)
    else this

internal fun SendEcho.reconciled(runs: List<Run>) =
    runs.fold(this) { echo, run -> echo.acceptedBy(run) }

/** True when the server's message list already contains the echoed message, so the echo can go. */
internal fun SendEcho.deliveredIn(messages: List<Message>) =
    runId != null && messages.any { it.runId == runId && it.role == "user" }

@Composable
internal fun SendEchoBubble(echo: SendEcho) {
    val label =
        when {
            echo.runId != null -> "Sent"
            echo.failed -> "Not confirmed · use Retry below"
            else -> "Sending…"
        }
    val bubbleAlpha =
        when {
            echo.failed -> .55f
            echo.runId == null -> .86f
            else -> 1f
        }
    Column(
        Modifier.fillMaxWidth().semantics { stateDescription = label },
        horizontalAlignment = Alignment.End,
    ) {
        Box(
            Modifier.widthIn(max = 650.dp)
                .background(
                    OwnerBubble.copy(alpha = bubbleAlpha),
                    RoundedCornerShape(18.dp),
                )
                .padding(horizontal = 12.dp, vertical = 10.dp)
        ) {
            CompositionLocalProvider(LocalMessageBackground provides OwnerBubble) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (echo.replyTo != null)
                        QuotedReplyHeader(echo.replyTo, echo.replyAgentName, onOwnerBubble = true)
                    if (echo.text.isNotEmpty()) MessageBody(echo.text)
                    if (echo.files > 0)
                        Text(
                            if (echo.files == 1) "1 attachment" else "${echo.files} attachments",
                            color = Stone,
                            style = MaterialTheme.typography.labelMedium,
                        )
                }
            }
        }
        if (echo.failed) {
            Text(
                label,
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.labelMedium,
                modifier = Modifier.padding(top = 4.dp, end = 6.dp),
            )
        }
    }
}

/**
 * Keep a receipt and its progress in chronological order with the exact spacing of confirmed turns.
 */
@Composable
internal fun SendEchoTurn(echo: SendEcho, progress: @Composable () -> Unit = {}) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SendEchoBubble(echo)
        if (echo.runId != null) progress()
    }
}
