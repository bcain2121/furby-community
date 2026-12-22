package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
internal fun MinionDeletionControl(
    c: MinionDeletionController,
    targets: List<Agent>,
    all: Boolean = false,
) {
    if (!c.supported) return
    if (targets.isNotEmpty())
        TextButton(
            onClick = { c.prepare(targets) },
            enabled = !c.busy && c.pending == null,
            modifier = Modifier.heightIn(min = 48.dp),
        ) {
            Text(
                if (all) "Delete all Minions and owned files…" else "Delete Minion and owned files…"
            )
        }
    c.notice?.let { Text(it, color = Sage) }
    c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    if (c.pending != null && !c.busy)
        TextButton(onClick = c::retry) { Text("Check or retry cleanup") }
}

@Composable
internal fun MinionDeletionDialog(c: MinionDeletionController) {
    c.review?.let { frozen ->
        AlertDialog(
            onDismissRequest = c::dismiss,
            title = {
                Text(
                    if (frozen.ids.size == 1) "Delete this Minion permanently?"
                    else "Delete these Minions permanently?"
                )
            },
            text = {
                Column(
                    Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(frozen.targets.joinToString("\n") { it.getString("name") })
                    Text(
                        "This removes their private memory, conversations, work and owned server files. This cannot be undone in the app."
                    )
                    Text(
                        frozen.counts.getLong("files").toString() +
                            " files · " +
                            (frozen.counts.getLong("bytes") / 1048576).toString() +
                            " MB"
                    )
                    Text(
                        "Furby, shared connections, shared keys and shared files stay. Minimal action receipts remain to prevent repeated actions."
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = c::confirm, enabled = !c.busy) { Text("Delete permanently") }
            },
            dismissButton = { TextButton(onClick = c::dismiss) { Text("Keep Minions") } },
        )
    }
}
