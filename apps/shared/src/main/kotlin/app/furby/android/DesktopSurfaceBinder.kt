package app.furby.android

/**
 * Keeps at most one viewer host: the one for the attached surface, the API origin and the pairing.
 *
 * [host] is a pure read, safe from composition: it returns the host only while all three still
 * match, and never builds or closes anything. A stale host is never returned. [attach], [sync] and
 * [drop] are the only paths with side effects; call them from explicit events (surface attach,
 * connection rebuilt, disconnect, cleared). With no surface there is no host, and the legacy
 * browser handoff is exact. Call from one thread (the UI thread).
 */
internal class DesktopSurfaceBinder(
    private val make: (origin: String, surface: DesktopViewerSurface) -> DesktopViewerHost?,
) {
    private class Bound(
        val surface: DesktopViewerSurface,
        val origin: String,
        val pairing: String,
        val host: DesktopViewerHost,
    )

    private var surface: DesktopViewerSurface? = null
    private var bound: Bound? = null

    override fun toString() = "DesktopSurfaceBinder"

    /** Attaches [next], or detaches with null. Returns true if it changed; the old host is closed. */
    fun attach(next: DesktopViewerSurface?): Boolean {
        if (next === surface) return false
        drop()
        surface = next
        return true
    }

    /** The current host if surface, origin and pairing all still match; otherwise null. No effects. */
    fun host(origin: String?, pairing: String?): DesktopViewerHost? =
        bound?.takeIf {
            it.surface === surface && origin != null && pairing != null && it.origin == origin && it.pairing == pairing
        }?.host

    /** After an origin or pairing change: closes a stale host at once and builds the current one. */
    fun sync(origin: String?, pairing: String?) {
        if (host(origin, pairing) != null) return
        drop()
        val s = surface ?: return
        if (origin == null || pairing == null) return
        val h = make(origin, s) ?: return
        bound = Bound(s, origin, pairing, h)
    }

    /** Closes the current host, if any. */
    fun drop() {
        val b = bound ?: return
        bound = null
        try {
            b.host.close()
        } catch (_: Exception) {}
    }
}
