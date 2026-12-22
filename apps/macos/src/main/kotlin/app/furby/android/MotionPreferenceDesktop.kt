package app.furby.android

import androidx.compose.runtime.*
import javax.swing.SwingUtilities
import kotlinx.coroutines.flow.MutableStateFlow

/** One native observer per app process, retained with its JNA callback for the process lifetime. */
private object DesktopMotionPreference {
    val reduced = MutableStateFlow(true)
    private val callback =
        object : FurbyNativeLibrary.MotionCallback {
            override fun invoke(value: Int) {
                SwingUtilities.invokeLater { reduced.value = value != 0 }
            }
        }

    init {
        DesktopNative.library.furby_motion_observe(callback)
    }
}

@Composable
internal fun platformReducedMotion(): Boolean {
    val reduced by DesktopMotionPreference.reduced.collectAsState()
    return reduced
}
