package app.furby.android

import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable

/**
 * Existing destinations remain stable; opening this section only reveals their navigation links.
 */
@Composable
internal fun ProfileAdvancedSettings(
    agent: Agent,
    features: Collection<String>,
    open: (String) -> Unit,
    debugHistory: () -> Unit,
) {
    var expanded by rememberSaveable(agent.id) { mutableStateOf(false) }
    ActionRow(
        "Advanced",
        if (expanded) "Hide advanced settings" else "Server tools, API keys and peer rules",
    ) {
        expanded = !expanded
    }
    if (!expanded) return
    if ("environment-v1" in features)
        ActionRow(
            "API keys & environment",
            if (agent.role == "companion") "Keys held by the Companion · Minion access"
            else "Shared access · Companion holds every key",
        ) {
            open("environment")
        }
    if ("peer-policy-v1" in features)
        ActionRow("Peer messages", "Who can message whom · context and limits") { open("peers") }
    if (agent.role == "companion" && "browser-storage-v1" in features)
        ActionRow("Browser storage", "Inspect saved browser data and reviewed cleanup") {
            open("browser-storage")
        }
    ActionRow(
        "Debug history",
        if (agent.role == "companion") "Your inputs to Companion and Minions · private export"
        else "Your inputs to " + agent.name + " · receipt checks",
        debugHistory,
    )
    if ("service-admin-v1" in features)
        ActionRow("Server status", "Storage checks and safe server restart") {
            open("service")
        }
}
