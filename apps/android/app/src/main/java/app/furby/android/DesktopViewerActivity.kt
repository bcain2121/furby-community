package app.furby.android

import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/*
 * Debug-only desktop viewer screen in the isolated `:desk` process.
 *
 * - It attaches to its one-use session through DesktopViewerProcessBridge before any WebView
 *   exists, and finishes at once if refused.
 * - It never restores or saves state.
 * - It blocks screenshots, recents snapshots and autofill, and filters obscured touches.
 * - Touch input and the explicit Done button work only while the viewer is Active. Done only
 *   signals Done; it never closes or resumes.
 * - Back, the Close button and going to the background close locally. onDestroy always tears down.
 */
internal class DesktopViewerActivity : ComponentActivity() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var session: DesktopViewerSessionHandle? = null
    private var web: WebView? = null
    private var done: Button? = null
    private var keyboard: Button? = null
    private var close: Button? = null
    private var status: TextView? = null
    @Volatile private var active = false

    override fun onCreate(savedInstanceState: Bundle?) {
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)
        // Never restore anything: the framework gets no saved state.
        super.onCreate(null)
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        val handle = DesktopViewerProcessBridge.attach(this, savedInstanceState) { finishOnce() }
        if (handle == null) {
            finishOnce()
            return
        }
        session = handle
        window.decorView.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS

        val container = FrameLayout(this)
        val view = handle.mountWebView(this)
        if (view == null) {
            finishOnce()
            return
        }
        web = view
        view.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        view.isSaveEnabled = false
        view.isSaveFromParentEnabled = false
        view.filterTouchesWhenObscured = true
        view.visibility = View.INVISIBLE
        // Touch gestures reach the viewer only while Active.
        view.setOnTouchListener { _, _ -> !active }
        container.addView(view, FrameLayout.LayoutParams(MATCH, MATCH))
        val statusView =
            TextView(this).apply {
                gravity = Gravity.CENTER
                text = "Connecting to the desktop…"
                importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            }
        status = statusView
        container.addView(statusView, FrameLayout.LayoutParams(MATCH, MATCH))

        val origin =
            TextView(this).apply {
                text = "Desktop · " + handle.displayOrigin
                isSingleLine = true
                importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            }
        val doneButton =
            Button(this).apply {
                // Stable debug id and literal label, so tests find exactly this control.
                id = R.id.desk_viewer_done
                isAllCaps = false
                text = "Done"
                isEnabled = false
                filterTouchesWhenObscured = true
                setOnClickListener { if (active) session?.requestDone() }
            }
        val closeButton =
            Button(this).apply {
                text = if (handle.ownerOnly) "Disconnect" else "Close"
                isAllCaps = false
                filterTouchesWhenObscured = true
                setOnClickListener { session?.requestClose() }
            }
        done = doneButton
        close = closeButton
        val bar =
            LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                filterTouchesWhenObscured = true
                addView(origin, LinearLayout.LayoutParams(0, WRAP, 1f))
                if (handle.ownerOnly) {
                    val toggle = Button(this@DesktopViewerActivity).apply {
                        text = "Keyboard"
                        isAllCaps = false
                        isEnabled = false
                        filterTouchesWhenObscured = true
                        setOnClickListener { toggleKeyboard() }
                    }
                    keyboard = toggle
                    addView(toggle, LinearLayout.LayoutParams(WRAP, WRAP))
                }
                addView(closeButton, LinearLayout.LayoutParams(WRAP, WRAP))
                if (!handle.ownerOnly) addView(doneButton, LinearLayout.LayoutParams(WRAP, WRAP))
            }
        val root =
            LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                filterTouchesWhenObscured = true
                fitsSystemWindows = true
                isSaveEnabled = false
                addView(bar, LinearLayout.LayoutParams(MATCH, WRAP))
                addView(container, LinearLayout.LayoutParams(MATCH, 0, 1f))
            }
        setContentView(root)

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    session?.requestClose()
                }
            },
        )
        scope.launch { handle.state.collect(::render) }
    }

    // Focus only the pinned noVNC keyboard. Never read its value or pass keystrokes through Binder.
    private fun toggleKeyboard() {
        val view = web ?: return
        val current = session ?: return
        if (!active || !current.ownerOnly || view.url != DesktopViewerPolicy.initialViewerUrl(current.displayOrigin)) return
        val ime = androidx.core.view.WindowInsetsCompat.Type.ime()
        val visible = androidx.core.view.ViewCompat.getRootWindowInsets(view)?.isVisible(ime) == true
        val control = androidx.core.view.WindowCompat.getInsetsController(window, view)
        if (visible) {
            control.hide(ime)
            view.evaluateJavascript("void document.getElementById('noVNC_keyboardinput')?.blur()", null)
        } else {
            view.requestFocus()
            view.evaluateJavascript("void document.getElementById('noVNC_keyboardinput')?.focus()") {
                if (active && web === view && session === current && view.hasWindowFocus()) control.show(ime)
            }
        }
    }

    private fun render(state: DesktopViewerUiState) {
        active = state == DesktopViewerUiState.Active
        done?.isEnabled = active
        keyboard?.isEnabled = active
        close?.isEnabled = state != DesktopViewerUiState.Closing
        web?.visibility = if (active) View.VISIBLE else View.INVISIBLE
        val message =
            when (state) {
                DesktopViewerUiState.Loading -> "Connecting to the desktop…"
                DesktopViewerUiState.Active -> null
                DesktopViewerUiState.Closing -> "Closing…"
                is DesktopViewerUiState.Failed ->
                    when (state.reason) {
                        DesktopViewerFailReason.SslRefused -> "The desktop’s security check failed. Nothing was opened."
                        DesktopViewerFailReason.NavigationRefused -> "The viewer stopped an unexpected page."
                        DesktopViewerFailReason.RenderProcessGone -> "The viewer stopped."
                        DesktopViewerFailReason.BootstrapUnavailable -> "Couldn’t open the desktop."
                        DesktopViewerFailReason.Closed -> "The desktop view is closed."
                    }
            }
        status?.apply {
            text = message ?: ""
            visibility = if (message == null) View.GONE else View.VISIBLE
        }
    }

    /** Going to the background closes locally. A configuration change is handled by onDestroy. */
    override fun onStop() {
        super.onStop()
        if (!isChangingConfigurations) session?.requestClose()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        // Nothing is saved: no state may outlive this screen. The framework writes only into a
        // fresh bundle that is discarded; the real one is cleared.
        super.onSaveInstanceState(Bundle())
        outState.clear()
    }

    override fun onDestroy() {
        active = false
        scope.cancel()
        val handle = session
        session = null
        web = null
        done = null
        keyboard = null
        close = null
        status = null
        handle?.onActivityDestroyed()
        super.onDestroy()
    }

    private fun finishOnce() {
        if (!isFinishing) finish()
    }

    private companion object {
        const val MATCH = ViewGroup.LayoutParams.MATCH_PARENT
        const val WRAP = ViewGroup.LayoutParams.WRAP_CONTENT
    }
}
