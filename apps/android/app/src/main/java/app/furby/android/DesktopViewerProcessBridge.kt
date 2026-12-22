package app.furby.android

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Application
import android.content.Context
import android.net.http.SslError
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

internal enum class DesktopViewerFailReason {
    SslRefused,
    NavigationRefused,
    RenderProcessGone,
    BootstrapUnavailable,
    Closed,
}

internal sealed interface DesktopViewerUiState {
    data object Loading : DesktopViewerUiState

    data object Active : DesktopViewerUiState

    data object Closing : DesktopViewerUiState

    data class Failed(val reason: DesktopViewerFailReason) : DesktopViewerUiState
}

/**
 * Activity-facing contract for Claude's debug-only `:desk` viewer Activity (`DesktopViewerActivity`).
 *
 * - [mountWebView] returns null if the session is closing, already mounted, or bootstrap failed.
 * - [requestDone] ONLY signals explicit user Done over a generation-fenced Binder callback back to
 *   the main process; it does NOT close the viewer, tear down the WebView, or trigger Resume.
 * - [requestClose] tears down the WebView + `:desk` cookies/cache, invokes `onFinishRequested`,
 *   and signals Binder `CLOSED` ONLY after teardown completes.
 * - [onActivityDestroyed] must be invoked from `Activity.onDestroy()` to guarantee teardown.
 */
internal interface DesktopViewerSessionHandle {
    val displayOrigin: String
    val ownerOnly: Boolean
    val state: StateFlow<DesktopViewerUiState>

    fun mountWebView(context: Context): WebView?

    fun requestDone()

    fun requestClose()

    fun onActivityDestroyed()
}

/**
 * Initializes a fresh isolated WebView data directory suffix strictly inside the dedicated `:desk`
 * process BEFORE any `WebView` or `CookieManager` call. Performs zero directory deletion on startup
 * and never touches `app_webview` or any non-`:desk` profile.
 */
internal object DesktopDeskWebViewIsolation {
    private val lock = Any()
    private var initializedSuffix: String? = null

    fun isInitialized(): Boolean = synchronized(lock) { initializedSuffix != null }

    fun ensureInitialized(): String =
        synchronized(lock) {
            initializedSuffix?.let { return it }
            val procName = Application.getProcessName()
            check(procName.endsWith(":desk")) { "Desktop WebView isolation requires :desk process" }
            val suffix = DesktopViewerPolicy.generateDeskDataSuffix()
            WebView.setDataDirectorySuffix(suffix)
            initializedSuffix = suffix
            suffix
        }
}

/**
 * Process-local `:desk` bridge between [DesktopViewerSessionService] (Binder IPC) and
 * `DesktopViewerActivity`. Keeps ephemeral session state strictly in `:desk` RAM—never in
 * Intent extras, savedInstanceState, files, SharedPreferences, or logs.
 *
 * Uses a one-shot-per-process gate so at most ONE session can ever be accepted in this `:desk`
 * process lifetime (including during the post-teardown recycling window).
 */
internal object DesktopViewerProcessBridge {
    private val gate = SingleSessionGate<ActiveDeskSession>(oneShotProcess = true)

    internal fun install(
        sessionId: String,
        claimId: String,
        generation: Long,
        origin: String,
        cookie: String,
        onDoneSignal: (() -> Unit)?,
        onTeardownComplete: () -> Unit,
    ): Boolean {
        if (
            !DesktopViewerPolicy.isValidOrigin(origin) ||
                !DesktopViewerPolicy.isValidCookie(cookie) ||
                !desktopUuidV4(claimId) ||
                generation <= 0L
        ) {
            return false
        }
        val session =
            ActiveDeskSession(
                sessionId = sessionId,
                generation = generation,
                displayOrigin = origin,
                initialCookie = cookie,
                onDoneSignal = onDoneSignal,
                onTeardownComplete = OnceCloseCallback(onTeardownComplete),
            )
        return gate.install(sessionId, claimId, generation, session)
    }

    /**
     * Single-use attachment for `DesktopViewerActivity` running in `:desk`.
     *
     * Refuses attachment if not in `:desk`, if [savedInstanceState] is non-null (recreated
     * Activity), if the Intent lacks the exact matching non-secret one-use claim ID, or if the
     * session is already attached or closing. Always strips the claim extra immediately.
     * Caller must immediately `finish()` when null is returned.
     */
    internal fun attach(
        activity: Activity,
        savedInstanceState: Bundle?,
        onFinishRequested: () -> Unit,
    ): DesktopViewerSessionHandle? {
        val intent = activity.intent
        val claimId = intent?.getStringExtra(DesktopViewerPolicy.EXTRA_OPAQUE_CLAIM_ID)
        intent?.removeExtra(DesktopViewerPolicy.EXTRA_OPAQUE_CLAIM_ID)
        if (savedInstanceState != null) return null
        if (!Application.getProcessName().endsWith(":desk")) return null
        if (claimId == null || !desktopUuidV4(claimId)) return null
        val session = gate.attach(claimId) ?: return null
        session.bindFinish(onFinishRequested)
        return session
    }

    /** Host-initiated close or main-process death. Fires teardown completion only after cleanup. */
    internal fun requestHostClose(sessionId: String? = null, generation: Long? = null) {
        val session = gate.beginClose(sessionId, generation) ?: return
        session.teardownAndReport(DesktopViewerFailReason.Closed)
    }

    internal fun finishGate(sessionId: String, generation: Long) {
        gate.finishClose(sessionId, generation)
    }
}

private class ActiveDeskSession(
    private val sessionId: String,
    private val generation: Long,
    override val displayOrigin: String,
    initialCookie: String,
    private val onDoneSignal: (() -> Unit)?,
    private val onTeardownComplete: OnceCloseCallback,
) : DesktopViewerSessionHandle {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val stateLock = Any()
    private val cookieSlot = AtomicReference<String?>(initialCookie)
    private val finishAction = AtomicReference<(() -> Unit)?>(null)
    private var webView: WebView? = null
    private var mountAttempted = false
    private var disposed = false
    private val stateFlow = MutableStateFlow<DesktopViewerUiState>(DesktopViewerUiState.Loading)

    override val ownerOnly: Boolean get() = onDoneSignal == null
    override val state: StateFlow<DesktopViewerUiState> = stateFlow.asStateFlow()

    fun bindFinish(action: () -> Unit) {
        val shouldFinishNow =
            synchronized(stateLock) {
                if (disposed) true
                else {
                    finishAction.set(action)
                    false
                }
            }
        if (shouldFinishNow) runCatching { action() }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun mountWebView(context: Context): WebView? {
        check(Looper.myLooper() == Looper.getMainLooper()) { "mountWebView requires main thread" }
        // Refuse already-present, duplicate, or late mounts after close/death.
        val rawCookie: String?
        val canMount =
            synchronized(stateLock) {
                if (disposed || mountAttempted || webView != null) {
                    rawCookie = null
                    false
                } else {
                    mountAttempted = true
                    rawCookie = cookieSlot.getAndSet(null)
                    true
                }
            }
        if (!canMount) return null

        val suffixOk = runCatching { DesktopDeskWebViewIsolation.ensureInitialized() }.isSuccess
        val cookieHeader = rawCookie?.let(DesktopViewerPolicy::sessionCookieHeader)
        val initialUrl = DesktopViewerPolicy.initialViewerUrl(displayOrigin)
        if (!suffixOk || cookieHeader == null || initialUrl == null) {
            failAndTeardown(DesktopViewerFailReason.BootstrapUnavailable)
            return null
        }

        val created = WebView(context)
        val adopted =
            synchronized(stateLock) {
                if (disposed || webView != null) false
                else {
                    webView = created
                    true
                }
            }
        if (!adopted) {
            destroyWebView(created)
            return null
        }

        created.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        created.settings.apply {
            // noVNC requires JS execution; no addJavascriptInterface bridge is ever registered.
            javaScriptEnabled = true
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            domStorageEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            safeBrowsingEnabled = true
            mediaPlaybackRequiresUserGesture = true
            setGeolocationEnabled(false)
        }

        created.setDownloadListener { _, _, _, _, _ ->
            failAndTeardown(DesktopViewerFailReason.NavigationRefused)
        }

        created.webChromeClient =
            object : WebChromeClient() {
                override fun onPermissionRequest(request: PermissionRequest) {
                    request.deny()
                }

                override fun onGeolocationPermissionsShowPrompt(
                    origin: String,
                    callback: GeolocationPermissions.Callback,
                ) {
                    callback.invoke(origin, false, false)
                }

                override fun onJsAlert(
                    view: WebView?,
                    url: String?,
                    message: String?,
                    result: JsResult,
                ): Boolean {
                    result.cancel()
                    return true
                }

                override fun onJsConfirm(
                    view: WebView?,
                    url: String?,
                    message: String?,
                    result: JsResult,
                ): Boolean {
                    result.cancel()
                    return true
                }

                override fun onJsPrompt(
                    view: WebView?,
                    url: String?,
                    message: String?,
                    defaultValue: String?,
                    result: JsPromptResult,
                ): Boolean {
                    result.cancel()
                    return true
                }

                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: android.os.Message?,
                ): Boolean = false

                override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<android.net.Uri>>?,
                    fileChooserParams: FileChooserParams?,
                ): Boolean = false

                override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean = true
            }

        created.webViewClient =
            object : WebViewClient() {
                override fun onReceivedSslError(
                    view: WebView,
                    handler: SslErrorHandler,
                    error: SslError,
                ) {
                    // Fail closed: never permissive SSL, never handler.proceed().
                    handler.cancel()
                    failAndTeardown(DesktopViewerFailReason.SslRefused)
                }

                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    val allowed =
                        DesktopViewerPolicy.isAllowedMainFrameLoad(
                            displayOrigin,
                            request.url.toString(),
                            request.isRedirect,
                        )
                    if (!allowed) {
                        failAndTeardown(DesktopViewerFailReason.NavigationRefused)
                        return true
                    }
                    return false
                }

                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val allowed =
                        DesktopViewerPolicy.isAllowedRequest(
                            pairedOrigin = displayOrigin,
                            url = request.url.toString(),
                            method = request.method,
                            isForMainFrame = request.isForMainFrame,
                            isRedirect = request.isRedirect,
                        )
                    if (allowed) return null
                    if (request.isForMainFrame) {
                        failAndTeardown(DesktopViewerFailReason.NavigationRefused)
                    }
                    return WebResourceResponse(
                        "text/plain",
                        "UTF-8",
                        403,
                        "Forbidden",
                        emptyMap(),
                        ByteArrayInputStream(ByteArray(0)),
                    )
                }

                override fun onRenderProcessGone(
                    view: WebView,
                    detail: RenderProcessGoneDetail,
                ): Boolean {
                    failAndTeardown(DesktopViewerFailReason.RenderProcessGone)
                    return true
                }

                override fun onPageFinished(view: WebView, url: String) {
                    if (url == initialUrl && stateFlow.value == DesktopViewerUiState.Loading) {
                        stateFlow.value = DesktopViewerUiState.Active
                    }
                }
            }

        // Suffix is strictly initialized before touching CookieManager.
        check(DesktopDeskWebViewIsolation.isInitialized())
        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(created, false)
        // Clear any residual cookies in this :desk suffix, then set session-only cookie (never flush).
        // Handle failed or late callbacks safely: never loadUrl if disposed or setCookie returned false.
        cm.removeAllCookies {
            if (!isCurrentLiveWebView(created)) {
                clearDeskCookiesIfInitialized()
                return@removeAllCookies
            }
            cm.setCookie(displayOrigin, cookieHeader) { accepted ->
                if (!isCurrentLiveWebView(created)) {
                    clearDeskCookiesIfInitialized()
                    return@setCookie
                }
                if (!accepted) {
                    clearDeskCookiesIfInitialized()
                    failAndTeardown(DesktopViewerFailReason.BootstrapUnavailable)
                    return@setCookie
                }
                created.loadUrl(initialUrl)
            }
        }
        return created
    }

    override fun requestDone() {
        // Explicit Done signal ONLY: does NOT close, tear down, or trigger Resume.
        val active = synchronized(stateLock) { !disposed }
        if (!active) return
        // Not one-shot here: an early press must not block a later one. The main process
        // de-duplicates and acts only while the takeover is in control.
        runCatching { onDoneSignal?.invoke() }
    }

    override fun requestClose() {
        DesktopViewerProcessBridge.requestHostClose(sessionId, generation)
    }

    override fun onActivityDestroyed() {
        finishAction.set(null)
        DesktopViewerProcessBridge.requestHostClose(sessionId, generation)
    }

    private fun isCurrentLiveWebView(target: WebView): Boolean =
        synchronized(stateLock) { !disposed && webView === target }

    private fun failAndTeardown(reason: DesktopViewerFailReason) {
        if (stateFlow.value !is DesktopViewerUiState.Failed) {
            stateFlow.value = DesktopViewerUiState.Failed(reason)
        }
        DesktopViewerProcessBridge.requestHostClose(sessionId, generation)
    }

    private fun destroyWebView(view: WebView) {
        runCatching { view.stopLoading() }
        runCatching { view.webViewClient = WebViewClient() }
        runCatching { view.webChromeClient = null }
        runCatching { view.setDownloadListener(null) }
        runCatching { view.loadUrl("about:blank") }
        runCatching { view.clearHistory() }
        runCatching { view.clearCache(true) }
        runCatching { view.clearFormData() }
        runCatching { view.removeAllViews() }
        runCatching { view.destroy() }
    }

    private fun clearDeskCookiesIfInitialized() {
        // NEVER initialize CookieManager before dedicated :desk suffix is set.
        if (!DesktopDeskWebViewIsolation.isInitialized()) return
        runCatching {
            val cm = CookieManager.getInstance()
            cm.removeSessionCookies(null)
            cm.removeAllCookies(null)
        }
    }

    fun teardownAndReport(reason: DesktopViewerFailReason) {
        val runTeardown = Runnable {
            val viewToDestroy: WebView?
            synchronized(stateLock) {
                disposed = true
                cookieSlot.set(null)
                viewToDestroy = webView
                webView = null
            }
            if (stateFlow.value !is DesktopViewerUiState.Failed) {
                stateFlow.value =
                    if (reason == DesktopViewerFailReason.Closed) DesktopViewerUiState.Closing
                    else DesktopViewerUiState.Failed(reason)
            }
            if (viewToDestroy != null) {
                destroyWebView(viewToDestroy)
            }
            clearDeskCookiesIfInitialized()
            val finish = finishAction.getAndSet(null)
            runCatching { finish?.invoke() }
            DesktopViewerProcessBridge.finishGate(sessionId, generation)
            onTeardownComplete.fire()
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runTeardown.run()
        } else {
            mainHandler.post(runTeardown)
        }
    }
}
