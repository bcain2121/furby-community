package app.furby.android

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp

/** Lives above the workspace, not inside a conversation or browser route. */
@Composable
internal fun OwnerDesktopBar(controller: OwnerDesktopController, showEntry: Boolean) {
    val access = controller.access
    if (access == DesktopAccess.Off || (access == DesktopAccess.Idle && !showEntry)) return
    val status = when (access) {
        DesktopAccess.Off, DesktopAccess.Idle -> null
        DesktopAccess.Checking -> "Checking desktop…"
        DesktopAccess.Opening -> "Opening desktop…"
        DesktopAccess.Active -> "Desktop connected. Automation paused."
        DesktopAccess.Detached -> "This device has an open desktop session."
        DesktopAccess.Closing -> "Confirming disconnect…"
        DesktopAccess.Parked -> "Desktop disconnected. Automation paused."
        DesktopAccess.Releasing -> "Resuming automation…"
        DesktopAccess.ReceiptUnknown -> "Resume result unknown. Check before continuing."
        DesktopAccess.Unavailable -> "Can’t confirm desktop access. Another device may be connected."
    }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
        val compact = maxWidth.value / LocalDensity.current.fontScale < 620f
        val actions: @Composable () -> Unit = {
            Row(Modifier.horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                when (access) {
                    DesktopAccess.Idle -> TextButton(onClick = controller::open) {
                        Glyph("Desktop", Apricot, dimension = 20.dp)
                        Spacer(Modifier.width(8.dp))
                        Text("Open Desktop")
                    }
                    DesktopAccess.Active, DesktopAccess.Detached ->
                        TextButton(onClick = controller::close) { Text("Disconnect") }
                    DesktopAccess.Parked -> {
                        TextButton(onClick = controller::open) { Text("Reconnect") }
                        TextButton(onClick = controller::resume) { Text("Resume automation") }
                    }
                    DesktopAccess.ReceiptUnknown ->
                        TextButton(onClick = controller::checkStatus) { Text("Check result") }
                    DesktopAccess.Unavailable -> {
                        TextButton(onClick = controller::checkStatus) { Text("Check status") }
                        TextButton(onClick = controller::open) { Text("Open Desktop") }
                    }
                    else -> Unit
                }
            }
        }
        if (compact && status != null) {
            Column(Modifier.fillMaxWidth()) {
                Text(status, Modifier.padding(8.dp), color = Stone, style = MaterialTheme.typography.bodySmall)
                actions()
            }
        } else {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End, verticalAlignment = Alignment.CenterVertically) {
                if (status != null) Text(status, Modifier.weight(1f).padding(8.dp), color = Stone,
                    style = MaterialTheme.typography.bodyMedium)
                actions()
            }
        }
    }
}
