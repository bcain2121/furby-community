package app.furby.android

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.currentStateAsState

/**
 * Decorative motion never carries work state; the name and status remain visible when it is still.
 */
internal val LocalCompanionMotion = staticCompositionLocalOf { false }

@Composable
internal fun CompanionMotion(content: @Composable () -> Unit) {
    val reduced = platformReducedMotion()
    val lifecycle by LocalLifecycleOwner.current.lifecycle.currentStateAsState()
    CompositionLocalProvider(
        LocalCompanionMotion provides (!reduced && lifecycle.isAtLeast(Lifecycle.State.RESUMED)),
        content = content,
    )
}
