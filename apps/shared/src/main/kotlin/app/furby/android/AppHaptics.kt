package app.furby.android

import androidx.compose.runtime.staticCompositionLocalOf

internal interface AppHaptics {
    fun tick() {}

    fun confirm() {}

    fun reject() {}

    fun heavy() {}

    fun gestureStart() {}
}

internal object NoOpAppHaptics : AppHaptics

internal val LocalAppHaptics = staticCompositionLocalOf<AppHaptics> { NoOpAppHaptics }
