package app.furby.android

/*
 * Entry for the desktop takeover. Both platforms always attach their surface, which by itself
 * offers nothing. A takeover is offered only when all of these hold:
 * - the platform attached a surface;
 * - the CURRENT paired connection advertised exactly [DesktopTakeoverFeature];
 * - that advertisement came from this connection generation and this pairing.
 * A reconnect, a new connection generation or a pairing change makes an earlier advertisement
 * stale. Nothing is cached across them.
 */

/** The exact server capability that enables the native desktop takeover. */
internal const val DesktopTakeoverFeature = "desktop-takeover-v1"

/** The current connection's readiness: which generation and pairing advertised the feature. */
internal class DesktopReadiness(val generation: Int, val pairing: String) {
    override fun toString() = "DesktopReadiness"
}

/** Readiness from one connection's capabilities, or null without the exact feature. */
internal fun desktopReadiness(features: Set<String>, generation: Int, pairing: String?): DesktopReadiness? =
    if (pairing != null && DesktopTakeoverFeature in features) DesktopReadiness(generation, pairing) else null

/**
 * The binding for a new or continuing takeover, or null: then no Take is offered and nothing can
 * act. It requires an API client, an open chat, a pairing, an attached host, and readiness from
 * this exact connection generation and pairing.
 */
internal fun desktopBinding(
    client: FurbyApi?,
    thread: String?,
    pairing: String?,
    host: DesktopViewerHost?,
    ready: DesktopReadiness?,
    generation: Int,
): DesktopBinding? {
    if (client == null || thread == null || pairing == null || host == null || ready == null) return null
    if (ready.generation != generation || ready.pairing != pairing) return null
    return DesktopBinding(pairing, thread, host, FurbyDesktopSessions(client))
}

/**
 * One surface instance for the life of the process, so attaching again after an Activity or
 * window recreation never replaces it (replacing it would reset a takeover in progress).
 */
internal class StableSurface<T : Any>(private val make: () -> T) {
    @Volatile private var instance: T? = null

    fun get(): T = instance ?: synchronized(this) { instance ?: make().also { instance = it } }

    override fun toString() = "StableSurface"
}
