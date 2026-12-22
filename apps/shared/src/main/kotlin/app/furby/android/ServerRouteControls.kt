package app.furby.android

import androidx.compose.material3.*
import androidx.compose.runtime.Composable

@Composable
internal fun ServerRouteControls(c: ServerRouteController) {
    c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    c.notice?.let { Text(it, color = Sage) }
    c.publicOrigin?.let { origin ->
        Text("Away-from-home address", style = MaterialTheme.typography.titleMedium)
        Text(origin, color = Stone)
        if (origin == c.currentOrigin) Text("Using the configured HTTPS address", color = Sage)
        else
            TextButton(onClick = { c.ask(origin) }, enabled = !c.busy) {
                Text("Use away-from-home address")
            }
    }
    c.previousOrigin?.let { origin ->
        TextButton(onClick = { c.ask(origin) }, enabled = !c.busy) {
            Text("Use previous server address")
        }
    }
    if (c.busy) Text("Checking the same Furby installation…", color = Stone)
    c.review?.let { origin ->
        AlertDialog(
            onDismissRequest = c::dismiss,
            title = { Text("Change this device’s server address?") },
            text = {
                Text(
                    "$origin\n\nThis address was supplied by your paired Furby installation or previously used by this device. Furby will check the installation before saving it. Your pairing, drafts and history stay in place. The server must remain running and reachable."
                )
            },
            confirmButton = {
                TextButton(onClick = c::confirm, enabled = !c.busy) {
                    Text("Check and use this address")
                }
            },
            dismissButton = {
                TextButton(onClick = c::dismiss, enabled = !c.busy) { Text("Keep current address") }
            },
        )
    }
}
