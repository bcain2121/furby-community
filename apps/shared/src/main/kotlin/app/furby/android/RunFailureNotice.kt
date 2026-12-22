package app.furby.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp

/**
 * Saved failures stay readable in chat; the existing details page retains the full error and
 * effects.
 */
@Composable
internal fun RunFailureNotice(
    run: Run,
    recoveryContent: (@Composable () -> Unit)? = null,
    onDetails: () -> Unit,
) {
    if (run.error == null && run.status !in listOf("failed", "interrupted", "cancelled")) return
    val error = run.error.orEmpty()
    val ownerMessage = run.origin == "owner"
    val contextTimeout =
        error.startsWith("Context preparation timed out") ||
            error.startsWith("Automatic memory review timed out")
    val summary =
        when {
            run.status == "cancelled" -> "Stopped. Any saved result is kept."
            contextTimeout && ownerMessage ->
                "Preparing this conversation took too long. Your message is saved."
            contextTimeout -> "Preparing this conversation took too long."
            ownerMessage -> "This reply couldn’t finish. Your message is saved."
            else -> "This work couldn’t finish."
        }
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(summary, style = MaterialTheme.typography.bodySmall, color = Stone)
        recoveryContent?.invoke()
        TextButton(onClick = onDetails) { Text("Details") }
    }
}
