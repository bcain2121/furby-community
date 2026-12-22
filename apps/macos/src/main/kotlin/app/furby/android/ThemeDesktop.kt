package app.furby.android

import androidx.compose.runtime.*
import javax.swing.SwingUtilities
import kotlinx.coroutines.flow.MutableStateFlow

private object DesktopThemePreference {
    val dark = MutableStateFlow(true)
    private val callback =
        object : FurbyNativeLibrary.MotionCallback {
            override fun invoke(value: Int) {
                SwingUtilities.invokeLater { dark.value = value != 0 }
            }
        }

    init {
        DesktopNative.library.furby_theme_observe(callback)
    }
}

@Composable
internal fun platformSystemDark(): Boolean {
    val dark by DesktopThemePreference.dark.collectAsState()
    return dark
}

@Composable
internal fun PlatformTheme(mode: ThemeMode, dark: Boolean) {
    LaunchedEffect(mode) {
        DesktopNative.library.furby_theme_apply(if (mode == ThemeMode.System) 1 else 0)
    }
}
