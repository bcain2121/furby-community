package app.furby.android

import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Authenticator
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/*
 * Shared desktop viewer host for the Mac and Android clients.
 *
 * The coordinator hands the host the one-use launch secret. The host:
 * 1. bootstraps natively, once, on a dedicated client;
 * 2. checks the gate's exact 303 and its single __Host-desk cookie;
 * 3. gives that cookie, once, to the platform surface, which loads only the fixed viewer path.
 *
 * Secrets never go in a URL or in JavaScript, and nothing is logged.
 */

/** The only page a surface ever loads, relative to the paired origin. */
internal const val DesktopViewerPath = "/vnc.html?autoconnect=1&resize=scale"

/** The launch bootstrap path on the paired origin. */
internal const val DesktopLaunchPath = "/launch"

/** One-use viewer cookie value (64 lowercase hex). It is released at most once. */
internal class DesktopViewerCookie internal constructor(value: String) {
    private val slot = AtomicReference<String?>(value)

    val consumed: Boolean
        get() = slot.get() == null

    fun consume(): String? = slot.getAndSet(null)

    fun discard() {
        slot.set(null)
    }

    override fun toString() = "DesktopViewerCookie(redacted)"
}

/**
 * The platform's viewer surface, attached by each platform's entry.
 *
 * [open] must, in this order:
 * 1. consume [cookie] once and set it for [origin] only, as `__Host-desk` with Secure, HttpOnly,
 *    SameSite=Strict and Path=/;
 * 2. load exactly `origin + DesktopViewerPath`;
 * 3. call [closed] once, when the surface has actually closed.
 *
 * The surface never runs injected JavaScript and never puts the cookie in a URL.
 */
internal interface DesktopViewerSurface {
    /** Independent owner mode has no handoff Done action. Unsupported surfaces refuse it. */
    fun openOwner(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit) {
        cookie.discard()
        closed()
    }

    fun open(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit)

    /**
     * As [open], plus [done]: called when the person uses the surface's own explicit Done control,
     * for this open only. Never for close, Back or Escape. Surfaces without one keep the default.
     */
    fun open(origin: String, cookie: DesktopViewerCookie, closed: () -> Unit, done: () -> Unit) =
        open(origin, cookie, closed)

    fun close()
}

/** Redacted bootstrap failure. Only a fixed category, never a server text, URL or value. */
internal class DesktopViewerBootstrapError(val category: String) : IOException("Desktop viewer unavailable") {
    override fun fillInStackTrace(): Throwable = this
}

private val desktopCookieValue = Regex("[0-9a-f]{64}")
private val desktopCookieAttributes = setOf("Secure", "HttpOnly", "SameSite=Strict", "Path=/")

/**
 * The gate's reply, checked exactly. It must be:
 * - a 303 with no earlier response;
 * - one Location, equal to [DesktopViewerPath];
 * - one Set-Cookie, `__Host-desk=<64 lowercase hex>` followed by exactly Secure, HttpOnly,
 *   SameSite=Strict and Path=/, each once, in any order.
 *
 * Anything else throws [DesktopViewerBootstrapError].
 */
internal fun desktopViewerCookie(response: Response): DesktopViewerCookie {
    if (response.code != 303 || response.priorResponse != null) throw DesktopViewerBootstrapError("status")
    val location = response.headers("Location")
    if (location.size != 1 || location[0] != DesktopViewerPath) throw DesktopViewerBootstrapError("location")
    val cookies = response.headers("Set-Cookie")
    if (cookies.size != 1) throw DesktopViewerBootstrapError("cookie")
    val parts = cookies[0].split("; ")
    val first = parts.first()
    if (!first.startsWith("__Host-desk=")) throw DesktopViewerBootstrapError("cookie")
    val value = first.removePrefix("__Host-desk=")
    val attributes = parts.drop(1)
    if (!desktopCookieValue.matches(value) || attributes.size != desktopCookieAttributes.size ||
        attributes.toSet() != desktopCookieAttributes
    )
        throw DesktopViewerBootstrapError("cookie")
    return DesktopViewerCookie(value)
}

/**
 * Builds the host for the paired API's own origin. There is no alternate domain. Returns null
 * unless that origin is canonical HTTPS.
 */
internal fun desktopViewerHost(
    api: FurbyApi,
    surface: DesktopViewerSurface,
    scope: CoroutineScope,
): NativeDesktopViewerHost? =
    api.base.takeIf(::desktopSaveOrigin)?.let { NativeDesktopViewerHost(it, surface, scope) }

/**
 * Single-flight host: at most one bootstrap or surface at a time.
 *
 * The launch secret is consumed synchronously inside [open]. Closure is reported once: when the
 * surface actually closes, or at once when no surface was ever opened (the bootstrap failed, was
 * refused or was cancelled).
 *
 * Opening and closing are serialized:
 * - a close that arrives while surface.open is running is queued once, and runs after open returns;
 * - a closure the surface reports from inside open is reported after open returns;
 * - no callback ever runs under the lock.
 */
internal class NativeDesktopViewerHost
internal constructor(
    private val origin: String,
    private val surface: DesktopViewerSurface,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val tls: (OkHttpClient.Builder) -> OkHttpClient.Builder = { it },
) : DesktopViewerHost {
    init {
        require(desktopSaveOrigin(origin))
    }

    private sealed interface Phase {
        data object Idle : Phase

        class Booting(val closed: () -> Unit, val done: (() -> Unit)?) : Phase {
            var job: kotlinx.coroutines.Job? = null
            var cancelled = false
        }

        /** The surface: [opening] while surface.open runs, then open until it reports closure. */
        class Shown(val closed: () -> Unit, val done: (() -> Unit)?) : Phase {
            var opening = true
            var closeRequested = false
            var closing = false
            var surfaceDone = false
        }
    }

    private val lock = Any()
    private var phase: Phase = Phase.Idle

    override fun toString() = "NativeDesktopViewerHost"

    override fun open(launch: DesktopLaunchSecret, closed: () -> Unit) = open(launch, closed) {}

    /** As [open], plus the surface's explicit Done, forwarded only while that surface is open. */
    override fun open(launch: DesktopLaunchSecret, closed: () -> Unit, done: () -> Unit) = begin(launch, closed, done)

    override fun openOwner(launch: DesktopLaunchSecret, closed: () -> Unit) = begin(launch, closed, null)

    private fun begin(launch: DesktopLaunchSecret, closed: () -> Unit, done: (() -> Unit)?) {
        // Consumed here, synchronously, whatever happens next.
        val nonce = launch.consume()
        val boot =
            synchronized(lock) {
                if (phase != Phase.Idle || nonce == null) null
                else Phase.Booting(closed, done).also { phase = it }
            }
        if (boot == null) {
            // Busy, or no secret: nothing opens for this caller.
            closed()
            return
        }
        val secret: String = nonce!!
        val job = scope.launch { bootstrap(boot, secret) }
        // Reported once the bootstrap ends without a surface, even if it never got to run.
        job.invokeOnCompletion { finishBoot(boot) }
        val cancelNow =
            synchronized(lock) {
                boot.job = job
                boot.cancelled
            }
        if (cancelNow) job.cancel()
    }

    private fun finishBoot(boot: Phase.Booting) {
        val report =
            synchronized(lock) {
                if (phase === boot) {
                    phase = Phase.Idle
                    true
                } else false
            }
        if (report) boot.closed()
    }

    override fun close() {
        val action: (() -> Unit)? =
            synchronized(lock) {
                when (val p = phase) {
                    is Phase.Booting -> {
                        p.cancelled = true
                        val job = p.job
                        ({ job?.cancel() })
                    }
                    is Phase.Shown ->
                        when {
                            // Queued: runs once, after surface.open returns.
                            p.opening -> {
                                p.closeRequested = true
                                null
                            }
                            p.closing || p.surfaceDone -> null
                            else -> {
                                p.closing = true
                                ({ surface.close() })
                            }
                        }
                    Phase.Idle -> null
                }
            }
        try {
            action?.invoke()
        } catch (_: Exception) {}
    }

    private suspend fun bootstrap(boot: Phase.Booting, nonce: String) {
        var cookie: DesktopViewerCookie? = null
        try {
            if (synchronized(lock) { boot.cancelled }) return
            cookie = withContext(io) { fetch(nonce) }
            val shown =
                synchronized(lock) {
                    if (phase !== boot || boot.cancelled) null
                    else Phase.Shown(boot.closed, boot.done).also { phase = it }
                }
            if (shown == null) return
            show(shown, cookie)
        } catch (_: Exception) {
            // Redacted: no category, text or value leaves here.
        } finally {
            cookie?.discard()
        }
    }

    /** Calls surface.open once, then applies any queued close or early closure, outside the lock. */
    private fun show(shown: Phase.Shown, cookie: DesktopViewerCookie) {
        var failed = false
        try {
            if (shown.done == null) surface.openOwner(origin, cookie) { surfaceClosed(shown) }
            else surface.open(origin, cookie, { surfaceClosed(shown) }, { forwardDone(shown) })
        } catch (_: Exception) {
            failed = true
        } finally {
            // The surface must consume synchronously. Anything left is wiped, and the surface is
            // closed, because it may have opened without its cookie.
            if (!cookie.consumed) failed = true
            cookie.discard()
        }
        var closeNow = false
        var report = false
        synchronized(lock) {
            if (phase === shown) {
                shown.opening = false
                if (shown.surfaceDone) {
                    phase = Phase.Idle
                    report = true
                } else if ((shown.closeRequested || failed) && !shown.closing) {
                    shown.closing = true
                    closeNow = true
                }
            }
        }
        if (closeNow)
            try {
                surface.close()
            } catch (_: Exception) {}
        if (report) shown.closed()
    }

    /** The surface's Done: forwarded only while this exact surface is open and not closing. */
    private fun forwardDone(shown: Phase.Shown) {
        val forward =
            synchronized(lock) {
                phase === shown && !shown.opening && !shown.closeRequested && !shown.closing && !shown.surfaceDone
            }
        if (forward) shown.done?.invoke()
    }

    /** The surface's own closure. From inside open it is held until open returns. */
    private fun surfaceClosed(shown: Phase.Shown) {
        val report =
            synchronized(lock) {
                when {
                    phase !== shown || shown.surfaceDone -> false
                    shown.opening -> {
                        shown.surfaceDone = true
                        false
                    }
                    else -> {
                        shown.surfaceDone = true
                        phase = Phase.Idle
                        true
                    }
                }
            }
        if (report) shown.closed()
    }

    /** One dedicated client per bootstrap. Nothing is shared with the API client. */
    internal fun client(): OkHttpClient {
        val requests = AtomicInteger()
        return tls(OkHttpClient.Builder())
            .cookieJar(CookieJar.NO_COOKIES)
            .cache(null)
            .proxy(java.net.Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .authenticator(Authenticator.NONE)
            .proxyAuthenticator(Authenticator.NONE)
            .connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS))
            .callTimeout(15, TimeUnit.SECONDS)
            .addNetworkInterceptor(
                Interceptor { chain ->
                    // Exactly one network request: any OkHttp follow-up (503 Retry-After, auth,
                    // redirect) fails instead of being sent.
                    if (requests.incrementAndGet() != 1) throw DesktopViewerBootstrapError("followup")
                    chain.proceed(chain.request())
                }
            )
            .build()
    }

    /** One GET, cancelled with the coroutine. Blocking on [io]; a guard cancels the call. */
    private suspend fun fetch(nonce: String): DesktopViewerCookie {
        val request =
            Request.Builder()
                .url(origin + DesktopLaunchPath)
                .header(DesktopLaunchHeader, nonce)
                .get()
                .build()
        return coroutineScope {
            val call = client().newCall(request)
            val guard =
                launch(Dispatchers.Default, start = CoroutineStart.UNDISPATCHED) {
                    try {
                        awaitCancellation()
                    } finally {
                        call.cancel()
                    }
                }
            try {
                call.execute().use { desktopViewerCookie(it) }
            } catch (e: DesktopViewerBootstrapError) {
                throw e
            } catch (_: IOException) {
                throw DesktopViewerBootstrapError("transport")
            } finally {
                guard.cancel()
            }
        }
    }
}
