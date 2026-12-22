package app.furby.android

/**
 * The Mac desktop viewer entry. The same surface instance is attached every time, so a window
 * recreation never resets a takeover. Attaching it opens nothing and shows nothing: the takeover is
 * offered only while the current paired connection advertises [DesktopTakeoverFeature] (see
 * [desktopBinding]). The native library is not called until a viewer opens.
 */
internal object MacDesktopViewerEntry {
    private val stable = StableSurface<DesktopViewerSurface> { MacDesktopViewerSurface(MacDeskViewerNative) }

    fun surface(): DesktopViewerSurface = stable.get()
}
