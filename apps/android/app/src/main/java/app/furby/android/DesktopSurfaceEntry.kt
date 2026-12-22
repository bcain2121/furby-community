package app.furby.android

import android.content.Context

/**
 * The Android desktop viewer entry, the same in debug and release. It always returns the one
 * process-wide surface, so a configuration change or recreation never resets a takeover. Attaching
 * it opens nothing and shows nothing: the takeover is offered only while the current paired
 * connection advertises [DesktopTakeoverFeature] (see [desktopBinding]).
 */
internal object DesktopSurfaceEntry {
    @Volatile private var stable: StableSurface<DesktopViewerSurface>? = null

    fun surface(context: Context): DesktopViewerSurface {
        val app = context.applicationContext
        val s =
            stable
                ?: synchronized(this) {
                    stable
                        ?: StableSurface<DesktopViewerSurface> {
                            AndroidDebugDesktopSurface(app, enabled = { true })
                        }.also { stable = it }
                }
        return s.get()
    }
}
