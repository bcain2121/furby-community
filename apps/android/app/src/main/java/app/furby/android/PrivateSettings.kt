package app.furby.android

import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.os.Build
import android.view.Window
import android.view.WindowManager
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.ui.platform.LocalContext
import java.util.WeakHashMap

private fun Context.settingsActivity(): Activity? =
    when (this) {
        is Activity -> this
        is ContextWrapper -> baseContext.settingsActivity()
        else -> null
    }

private data class PrivateWindow(var users: Int, val original: Boolean)

private val windows = WeakHashMap<Window, PrivateWindow>()

@Composable
internal fun ProtectPrivateSettings() {
    val context = LocalContext.current
    DisposableEffect(context) {
        val window = context.settingsActivity()?.window
        if (window != null) {
            val current = windows[window]
            if (current != null) current.users++
            else
                windows[window] =
                    PrivateWindow(
                        1,
                        window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0,
                    )
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
        onDispose {
            if (window != null) {
                val current = windows[window]
                if (current != null && --current.users == 0) {
                    if (!current.original) window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                    windows.remove(window)
                }
            }
        }
    }
}

private val recentsUsers = WeakHashMap<Activity, Int>()

/**
 * Keeps this activity's picture out of the recents (app switcher) snapshot while shown, without
 * FLAG_SECURE, so screenshots still work. Android 13 and later only; earlier versions have no
 * screenshot-compatible way to do this, and the caller's own blanking is all that applies.
 */
@Composable
internal fun SuppressRecentsSnapshot() {
    val context = LocalContext.current
    DisposableEffect(context) {
        val activity = context.settingsActivity()
        if (activity != null && Build.VERSION.SDK_INT >= 33) {
            recentsUsers[activity] = (recentsUsers[activity] ?: 0) + 1
            activity.setRecentsScreenshotEnabled(false)
        }
        onDispose {
            if (activity != null && Build.VERSION.SDK_INT >= 33) {
                val left = (recentsUsers[activity] ?: 1) - 1
                if (left <= 0) {
                    recentsUsers.remove(activity)
                    activity.setRecentsScreenshotEnabled(true)
                } else recentsUsers[activity] = left
            }
        }
    }
}
