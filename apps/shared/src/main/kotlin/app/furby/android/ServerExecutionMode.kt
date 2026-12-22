package app.furby.android

import org.json.JSONObject

enum class ServerExecutionMode(val wire: String) {
    Live("live"),
    Fixture("fixture"),
}

/**
 * Earlier v1 servers are live. Unknown or release-build fixture modes must never be silently
 * accepted.
 */
fun serverExecutionMode(
    response: JSONObject,
    debug: Boolean = BuildConfig.DEBUG,
): ServerExecutionMode {
    val value = if (response.has("executionMode")) response.getString("executionMode") else "live"
    val mode =
        ServerExecutionMode.entries.singleOrNull { it.wire == value }
            ?: error("This server execution mode needs a different app version.")
    require(mode != ServerExecutionMode.Fixture || debug) {
        "Offline fixtures require Furby Dev. No live model is connected."
    }
    return mode
}

fun connectionCaption(mode: ServerExecutionMode, status: String) =
    if (mode == ServerExecutionMode.Fixture) "OFFLINE FIXTURE · No LLM or live services · $status"
    else (if (BuildConfig.DEBUG) "Furby Dev" else "Furby") + " · $status"
