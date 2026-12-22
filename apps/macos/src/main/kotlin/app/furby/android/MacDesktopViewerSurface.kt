package app.furby.android

import com.sun.jna.Callback
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/** The native viewer window, behind an interface so it can be replaced in tests. */
internal interface DeskViewerNative {
    /** Returns 1 if the window will open for [handle]; anything else opened nothing. */
    fun open(
        handle: Long,
        origin: String,
        host: String,
        port: Int,
        cookie: String,
        closed: DeskClosedCallback,
        done: DeskDoneCallback,
    ): Int

    fun openOwner(handle: Long, origin: String, host: String, port: Int, cookie: String, closed: DeskClosedCallback): Int = 0

    /**
     * Closes [handle]. Returns 1 if that window exists and teardown started (its callback will
     * follow), 0 if no such window exists (nothing is open for it).
     */
    fun close(handle: Long): Int
}

/** Called once per handle, after the window and its data are fully torn down. */
internal interface DeskClosedCallback : Callback {
    fun invoke(handle: Long)
}

/** Called when the person presses the window's own Done button, for that handle only. */
internal interface DeskDoneCallback : Callback {
    fun invoke(handle: Long)
}

/**
 * The Mac desktop viewer surface: one separate WKWebView window at a time, in a fresh
 * non-persistent data store. Nothing here logs, and the cookie never goes in a URL.
 *
 * Handles are unique and positive for the whole process, because the native registry is
 * process-wide: a stale handle from any surface instance can never dismiss a newer window.
 * Closure is reported only by the native side, after teardown, and only for that handle.
 *
 * If native open answers 0, it opened nothing, and closed() is reported at once. If the native
 * call itself fails, the outcome is uncertain: the window is asked to close. closed() is reported
 * only after the native side confirms teardown, or confirms that no such window exists. If even
 * that cannot be confirmed, the surface stays busy (fail closed).
 */
internal class MacDesktopViewerSurface(private val native: DeskViewerNative) : DesktopViewerSurface {
    /** The handle this surface has open, or 0. Changed only by compare-and-set. */
    private val current = java.util.concurrent.atomic.AtomicLong(0L)

    override fun toString() = "MacDesktopViewerSurface"

    override fun open(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit) = open(origin, cookie, closed) {}

    override fun open(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit, done: () -> Unit) =
        begin(origin, cookie, closed, done)

    override fun openOwner(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit) =
        begin(origin, cookie, closed, null)

    private fun begin(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit, done: (() -> Unit)?) {
        // Consumed synchronously, whatever happens next.
        val value = cookie.consume()
        val target = deskTarget(origin)
        if (value == null || target == null) {
            closed()
            return
        }
        val handle = DeskHandles.next()
        if (!current.compareAndSet(0L, handle)) {
            closed()
            return
        }
        DeskHandles.pending[handle] = DeskHandles.Pending(this, closed, done ?: {})
        val answer =
            try {
                if (done == null) native.openOwner(handle, origin, target.first, target.second, value, DeskHandles.callback)
                else native.open(handle, origin, target.first, target.second, value, DeskHandles.callback, DeskHandles.doneCallback)
            } catch (_: Throwable) {
                null
            }
        when (answer) {
            1 -> Unit // Open: closure comes from the native callback after teardown.
            null -> uncertain(handle)
            else -> DeskHandles.settle(handle) // Refused before anything was shown.
        }
    }

    override fun close() {
        val handle = current.get()
        if (handle == 0L) return
        try {
            native.close(handle)
        } catch (_: Throwable) {}
    }

    /** A failed native call may have opened something: close it, and report only on confirmation. */
    private fun uncertain(handle: Long) {
        val gone =
            try {
                native.close(handle) == 0
            } catch (_: Throwable) {
                false // Unknown: stay busy rather than risk a window without a report.
            }
        if (gone) DeskHandles.settle(handle)
    }

    /** The window's Done for [handle]: only while it is still this surface's open window. */
    internal fun doneFor(handle: Long, done: () -> Unit) {
        if (current.get() == handle) done()
    }

    /** Called by [DeskHandles] once per handle. A stale handle never clears a newer one. */
    internal fun settled(handle: Long, closed: () -> Unit) {
        current.compareAndSet(handle, 0L)
        closed()
    }
}

/**
 * Process-wide handle registry. It holds the one JNA callback and, per open handle, the surface
 * and its closure until the native side reports teardown. Both stay strongly reachable even if
 * the view model or surface is cleared first.
 */
internal object DeskHandles {
    class Pending(val surface: MacDesktopViewerSurface, val closed: () -> Unit, val done: () -> Unit)

    private val counter = AtomicLong(0L)
    val pending = ConcurrentHashMap<Long, Pending>()

    /** Unique, positive, never reused in this process. */
    fun next(): Long = counter.incrementAndGet()

    val callback =
        object : DeskClosedCallback {
            override fun invoke(handle: Long) = settle(handle)
        }

    /** Done for a handle still open; a handle already closed or unknown does nothing. */
    val doneCallback =
        object : DeskDoneCallback {
            override fun invoke(handle: Long) {
                val p = pending[handle] ?: return
                p.surface.doneFor(handle, p.done)
            }
        }

    fun settle(handle: Long) {
        val p = pending.remove(handle) ?: return
        p.surface.settled(handle, p.closed)
    }
}

/**
 * Host and port for a canonical HTTPS origin, or null. Port -1 means the default (443, omitted).
 * Only lowercase DNS names or dotted IPv4 are accepted, so the content rule regex needs no other
 * escaping than dots.
 */
internal fun deskTarget(origin: String): Pair<String, Int>? {
    if (!desktopSaveOrigin(origin)) return null
    val uri = runCatching { URI(origin) }.getOrNull() ?: return null
    val host = uri.host ?: return null
    if (!Regex("[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*").matches(host)) return null
    return host to uri.port
}

/** The real JNA-backed window. */
internal object MacDeskViewerNative : DeskViewerNative {
    override fun open(
        handle: Long,
        origin: String,
        host: String,
        port: Int,
        cookie: String,
        closed: DeskClosedCallback,
        done: DeskDoneCallback,
    ) = DesktopNative.library.furby_desk_open(handle, origin, host, port, cookie, closed, done)

    override fun openOwner(handle: Long, origin: String, host: String, port: Int, cookie: String, closed: DeskClosedCallback) =
        DesktopNative.library.furby_desk_open(handle, origin, host, port, cookie, closed, null)

    override fun close(handle: Long): Int = DesktopNative.library.furby_desk_close(handle)
}
