package app.furby.android

import java.net.URI
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Pure JVM policy and lifecycle state machines for the debug-only Android `:desk` viewer backend.
 *
 * - Exact paired HTTPS origin + port + path allowlisting (no redirects/other ports/non-HTTPS).
 * - Session-only `__Host-desk` cookie formatting (no Max-Age/Expires; never flushed).
 * - Claim-bound, generation-fenced, one-shot-per-process `:desk` session gate.
 * - Explicit Accepted / RefusedBeforeInstall / Uncertain main-process surface state machine:
 *   never fabricates CLOSED on uncertain IPC, disconnects, or non-death close errors;
 *   rechecks live session + generation at actual main-thread Done delivery time.
 */
internal object DesktopViewerPolicy {
    const val DESK_DATA_SUFFIX_PREFIX = "desk-"
    const val FIXED_VIEWER_ACTIVITY_CLASS = "app.furby.android.DesktopViewerActivity"
    const val EXTRA_OPAQUE_CLAIM_ID = "app.furby.android.debug.OPAQUE_CLAIM_ID"
    /** Explicit non-zero reply magic codes so empty/truncated Parcels (default 0) are never treated as refusal. */
    const val OPEN_REPLY_ACCEPTED_MAGIC: Int = 0x46444143 // "FDAC"
    const val OPEN_REPLY_REFUSED_MAGIC: Int = 0x46445246 // "FDRF"

    private val deskSuffixRe = Regex("^desk-[0-9a-f]{16}$")
    private val cookieValueRe = Regex("^[0-9a-f]{64}$")
    private val assetPathRe =
        Regex("^/(?:vnc\\.html|(?:defaults|mandatory|package)\\.json|(?:core|vendor|app)/[A-Za-z0-9_./-]+)$")
    private val encodedTraversalRe = Regex("%(?:2e|2f|5c)", RegexOption.IGNORE_CASE)

    fun isValidOrigin(origin: String): Boolean = desktopSaveOrigin(origin)

    fun isValidCookie(cookie: String): Boolean = cookieValueRe.matches(cookie)

    fun isValidDeskSuffix(suffix: String): Boolean = deskSuffixRe.matches(suffix)

    /**
     * Strictly decodes a `TRANSACT_OPEN` reply.
     * Missing/truncated status, unknown status (including 0), invalid claimId, or trailing bytes
     * always yield [DesktopOpenOutcome.Uncertain]—never a definitive refusal.
     */
    fun decodeOpenReply(
        transactOk: Boolean,
        hasStatus: Boolean,
        statusCode: Int,
        claimId: String?,
        trailingBytes: Int,
    ): DesktopOpenOutcome {
        if (!transactOk || !hasStatus || trailingBytes != 0) {
            return DesktopOpenOutcome.Uncertain
        }
        return when (statusCode) {
            OPEN_REPLY_REFUSED_MAGIC ->
                if (claimId == null) DesktopOpenOutcome.RefusedBeforeInstall
                else DesktopOpenOutcome.Uncertain
            OPEN_REPLY_ACCEPTED_MAGIC ->
                if (claimId != null && desktopUuidV4(claimId)) DesktopOpenOutcome.Accepted(claimId)
                else DesktopOpenOutcome.Uncertain
            else -> DesktopOpenOutcome.Uncertain
        }
    }

    fun generateDeskDataSuffix(random: SecureRandom = SecureRandom()): String {
        val bytes = ByteArray(8)
        random.nextBytes(bytes)
        val hex = StringBuilder(16)
        for (b in bytes) hex.append(String.format("%02x", b.toInt() and 0xff))
        return DESK_DATA_SUFFIX_PREFIX + hex.toString()
    }

    /** Exact initial viewer URL: canonical paired HTTPS origin + fixed DesktopViewerPath. */
    fun initialViewerUrl(pairedOrigin: String): String? =
        if (isValidOrigin(pairedOrigin)) pairedOrigin + DesktopViewerPath else null

    /**
     * Parses canonical HTTPS origin (`https://host` or `https://host:port`) from an HTTP(S) URL.
     * Refuses non-HTTPS schemes, userinfo, missing hosts, invalid ports, and opaque URIs.
     * Preserves non-443 ports so different ports on the same host never match.
     */
    fun canonicalHttpsOriginOf(url: String): String? {
        if (url.isEmpty() || url.length > 2048 || url.any { it <= ' ' || it > '~' }) return null
        val uri = runCatching { URI(url) }.getOrNull() ?: return null
        if (!uri.isAbsolute || uri.isOpaque) return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "https") return null
        if (uri.rawUserInfo != null) return null
        val host = uri.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
        val port = uri.port
        if (port != -1 && port !in 1..65535) return null
        val authority = if (port == -1 || port == 443) host else "$host:$port"
        val candidate = "https://$authority"
        return candidate.takeIf(::isValidOrigin)
    }

    /** Main-frame navigation allowlist: exact initial viewer URL only, never redirects. */
    fun isAllowedMainFrameLoad(
        pairedOrigin: String,
        url: String,
        isRedirect: Boolean,
    ): Boolean {
        if (isRedirect) return false
        val expected = initialViewerUrl(pairedOrigin) ?: return false
        return url == expected
    }

    /**
     * Request allowlist for `WebViewClient.shouldInterceptRequest`:
     * - refuses all redirects and non-GET methods;
     * - requires exact paired HTTPS scheme, host, and port;
     * - main frame must match exact `pairedOrigin + DesktopViewerPath`;
     * - subresources must match exact noVNC static asset paths with no query, fragment, or traversal.
     */
    fun isAllowedRequest(
        pairedOrigin: String,
        url: String,
        method: String,
        isForMainFrame: Boolean,
        isRedirect: Boolean,
    ): Boolean {
        if (isRedirect || method != "GET") return false
        if (!isValidOrigin(pairedOrigin)) return false
        if (canonicalHttpsOriginOf(url) != pairedOrigin) return false
        if (isForMainFrame) {
            return isAllowedMainFrameLoad(pairedOrigin, url, isRedirect = false)
        }
        val uri = runCatching { URI(url) }.getOrNull() ?: return false
        if (uri.rawQuery != null || uri.rawFragment != null) return false
        val rawPath = uri.rawPath ?: return false
        if (rawPath.contains("..") || rawPath.contains("\\") || encodedTraversalRe.containsMatchIn(rawPath)) {
            return false
        }
        return assetPathRe.matches(rawPath)
    }

    /** Session-only `__Host-desk` cookie header (no Max-Age, no Expires). Never flushed. */
    fun sessionCookieHeader(cookie: String): String? =
        if (isValidCookie(cookie)) {
            "__Host-desk=$cookie; Secure; HttpOnly; SameSite=Strict; Path=/"
        } else {
            null
        }
}

/** Guarantees a closure callback fires at most once across teardown and confirmed death paths. */
internal class OnceCloseCallback(private val onClosed: () -> Unit) {
    private val fired = AtomicBoolean(false)

    val isClosed: Boolean
        get() = fired.get()

    fun fire(): Boolean {
        if (!fired.compareAndSet(false, true)) return false
        onClosed()
        return true
    }
}

/**
 * Thread-safe, claim-bound, generation-fenced single-active-session gate for `:desk`.
 *
 * When [oneShotProcess] is true (default for `:desk`), at most ONE session can EVER be installed
 * in the lifetime of this process—even during the post-teardown recycling window—so a dying `:desk`
 * process can never accept a second session or reuse a WebView profile.
 */
internal class SingleSessionGate<T : Any>(private val oneShotProcess: Boolean = true) {
    private val lock = Any()
    private var processConsumed = false
    private var activeId: String? = null
    private var activeClaimId: String? = null
    private var activeGeneration: Long = 0L
    private var active: T? = null
    private var attached = false
    private var closing = false

    fun install(id: String, claimId: String, generation: Long, value: T): Boolean =
        synchronized(lock) {
            if (
                active != null ||
                    (oneShotProcess && processConsumed) ||
                    id.isEmpty() ||
                    claimId.isEmpty() ||
                    generation <= 0L
            ) {
                false
            } else {
                processConsumed = true
                activeId = id
                activeClaimId = claimId
                activeGeneration = generation
                active = value
                attached = false
                closing = false
                true
            }
        }

    /** Single-use attachment requiring exact matching opaque [claimId]. */
    fun attach(claimId: String): T? =
        synchronized(lock) {
            val cur = active ?: return null
            if (attached || closing || claimId.isEmpty() || activeClaimId != claimId) return null
            attached = true
            // Burn claimId immediately so no retry or stale Activity can reuse it.
            activeClaimId = null
            cur
        }

    fun beginClose(expectedId: String? = null, expectedGeneration: Long? = null): T? =
        synchronized(lock) {
            val cur = active ?: return null
            if (expectedId != null && activeId != expectedId) return null
            if (expectedGeneration != null && activeGeneration != expectedGeneration) return null
            if (closing) return null
            closing = true
            activeClaimId = null
            cur
        }

    fun finishClose(expectedId: String? = null, expectedGeneration: Long? = null): Boolean =
        synchronized(lock) {
            if (active == null) return false
            if (expectedId != null && activeId != expectedId) return false
            if (expectedGeneration != null && activeGeneration != expectedGeneration) return false
            activeId = null
            activeClaimId = null
            activeGeneration = 0L
            active = null
            attached = false
            closing = false
            true
        }

    fun hasActive(): Boolean = synchronized(lock) { active != null }

    fun isProcessConsumed(): Boolean = synchronized(lock) { processConsumed }
}

/** Explicit outcome of sending `TRANSACT_OPEN` over Binder to `:desk`. */
internal sealed interface DesktopOpenOutcome {
    data class Accepted(val claimId: String) : DesktopOpenOutcome

    /** `:desk` cleanly replied with exact `OPEN_REPLY_REFUSED_MAGIC` and no trailing bytes before install. */
    data object RefusedBeforeInstall : DesktopOpenOutcome

    /** Reply lost, truncated, malformed, or any Binder exception: `:desk` may have installed the session. */
    data object Uncertain : DesktopOpenOutcome
}

/** Explicit outcome of sending `TRANSACT_CLOSE` over Binder to `:desk` (never infers process death). */
internal enum class DesktopCloseSendOutcome {
    Sent,
    Uncertain,
}

/** Action computed under lock by [DesktopSurfaceStateMachine] for the caller to execute off-lock. */
internal sealed interface SurfaceAction {
    data object None : SurfaceAction

    data class LaunchActivity(val claimId: String) : SurfaceAction

    data class RequestCloseOnce(val sessionId: String, val generation: Long) : SurfaceAction

    data class ConfirmClosed(val sessionId: String, val generation: Long) : SurfaceAction
}

/**
 * Pure JVM state machine governing the main-process [AndroidDebugDesktopSurface] lifecycle.
 *
 * Enforces:
 * - Zero fabricated `ConfirmClosed` on `Uncertain` open, `Uncertain` close, or transient
 *   `onServiceDisconnected` after open was attempted (keeps death link alive).
 * - On `Uncertain` open, emits `RequestCloseOnce` at most once while waiting for confirmed
 *   teardown (`onTeardownConfirmed`) or confirmed process death (`onProcessDied`).
 * - Generation-fenced Done check BOTH at Binder receipt (`shouldQueueDone`) AND at actual
 *   main-thread delivery (`shouldDeliverDoneOnMain`), so a late queued runnable can never
 *   fire Done against a later session or a closed/closing session.
 */
internal class DesktopSurfaceStateMachine {
    internal class Attempt(
        val sessionId: String,
        val generation: Long,
        val onClosed: OnceCloseCallback,
    ) {
        var openAttempted = false
        var openInFlight = false
        var accepted = false
        var closeRequested = false
        var closeSentOnce = false
        var doneQueued = false
        var terminated = false
    }

    private val lock = Any()
    private var nextGeneration = 0L
    private var current: Attempt? = null

    fun beginAttempt(sessionId: String, onClosed: OnceCloseCallback): Attempt? =
        synchronized(lock) {
            if (current != null || sessionId.isEmpty()) null
            else {
                val attempt = Attempt(sessionId, ++nextGeneration, onClosed)
                current = attempt
                attempt
            }
        }

    fun markOpenAttempted(attempt: Attempt): Boolean =
        synchronized(lock) {
            if (current !== attempt || attempt.terminated || attempt.closeRequested || attempt.openAttempted) {
                false
            } else {
                attempt.openAttempted = true
                attempt.openInFlight = true
                true
            }
        }

    fun onOpenOutcome(attempt: Attempt, outcome: DesktopOpenOutcome): SurfaceAction =
        synchronized(lock) {
            if (current !== attempt || attempt.terminated) return SurfaceAction.None
            attempt.openInFlight = false
            when (outcome) {
                is DesktopOpenOutcome.Accepted -> {
                    attempt.accepted = true
                    if (attempt.closeRequested) {
                        requestCloseOnceLocked(attempt)
                    } else {
                        SurfaceAction.LaunchActivity(outcome.claimId)
                    }
                }
                DesktopOpenOutcome.RefusedBeforeInstall -> {
                    terminateLocked(attempt)
                }
                DesktopOpenOutcome.Uncertain -> {
                    // Never fabricate CLOSED on lost/uncertain reply; request close once and keep death link.
                    attempt.closeRequested = true
                    requestCloseOnceLocked(attempt)
                }
            }
        }

    fun onActivityLaunchFailed(attempt: Attempt): SurfaceAction =
        synchronized(lock) {
            if (current !== attempt || attempt.terminated) return SurfaceAction.None
            attempt.closeRequested = true
            requestCloseOnceLocked(attempt)
        }

    fun onCallerClose(): SurfaceAction =
        synchronized(lock) {
            val attempt = current ?: return SurfaceAction.None
            if (attempt.terminated) return SurfaceAction.None
            attempt.closeRequested = true
            if (!attempt.openAttempted) {
                // Open was never attempted over IPC; safe to unbind and confirm closed immediately.
                terminateLocked(attempt)
            } else if (attempt.openInFlight) {
                // Defer TRANSACT_CLOSE until sendOpen completes so close never overtakes open.
                SurfaceAction.None
            } else {
                requestCloseOnceLocked(attempt)
            }
        }

    fun onCloseSendOutcome(attempt: Attempt, outcome: DesktopCloseSendOutcome): SurfaceAction =
        synchronized(lock) {
            if (current !== attempt || attempt.terminated) return SurfaceAction.None
            // Never infer process death from close send outcomes or exceptions;
            // wait for confirmed matching teardown or actual IBinder.DeathRecipient.
            when (outcome) {
                DesktopCloseSendOutcome.Sent, DesktopCloseSendOutcome.Uncertain -> SurfaceAction.None
            }
        }

    /** Closes immediately ONLY when bind/link setup failed before any `TRANSACT_OPEN` was attempted. */
    fun onPreOpenFailed(attempt: Attempt): SurfaceAction =
        synchronized(lock) {
            if (current !== attempt || attempt.terminated || attempt.openAttempted) {
                SurfaceAction.None
            } else {
                terminateLocked(attempt)
            }
        }

    fun onBindingOrServiceDisconnected(attempt: Attempt): SurfaceAction =
        synchronized(lock) {
            if (current !== attempt || attempt.terminated) return SurfaceAction.None
            if (!attempt.openAttempted) {
                terminateLocked(attempt)
            } else {
                // Disconnected/binding-died after attempted open is NOT confirmed process death.
                // Request close once (after open completes) and keep DeathRecipient linked.
                attempt.closeRequested = true
                if (attempt.openInFlight) SurfaceAction.None
                else requestCloseOnceLocked(attempt)
            }
        }

    fun onTeardownConfirmed(sessionId: String, generation: Long): SurfaceAction =
        synchronized(lock) {
            val attempt = current ?: return SurfaceAction.None
            if (attempt.terminated || attempt.sessionId != sessionId || attempt.generation != generation) {
                return SurfaceAction.None
            }
            terminateLocked(attempt)
        }

    fun onProcessDied(attempt: Attempt): SurfaceAction =
        synchronized(lock) {
            if (current !== attempt || attempt.terminated) return SurfaceAction.None
            terminateLocked(attempt)
        }

    fun shouldQueueDone(attempt: Attempt, sessionId: String, generation: Long): Boolean =
        synchronized(lock) {
            if (
                current !== attempt ||
                    attempt.terminated ||
                    !attempt.accepted ||
                    attempt.closeRequested ||
                    attempt.doneQueued ||
                    attempt.sessionId != sessionId ||
                    attempt.generation != generation
            ) {
                // One in flight at a time; it is not consumed for the session.
                false
            } else {
                attempt.doneQueued = true
                true
            }
        }

    /** Rechecked at actual main-thread execution time so a late runnable can never affect a new session. */
    fun shouldDeliverDoneOnMain(attempt: Attempt, sessionId: String, generation: Long): Boolean =
        synchronized(lock) {
            if (
                current !== attempt ||
                    attempt.terminated ||
                    !attempt.accepted ||
                    attempt.closeRequested ||
                    !attempt.doneQueued ||
                    attempt.onClosed.isClosed ||
                    attempt.sessionId != sessionId ||
                    attempt.generation != generation
            ) {
                false
            } else {
                // Delivered once per queued press. Not consumed for the session: the shared
                // coordinator de-duplicates and ignores presses before it is in control.
                attempt.doneQueued = false
                true
            }
        }

    fun currentAttempt(): Attempt? = synchronized(lock) { current }

    private fun requestCloseOnceLocked(attempt: Attempt): SurfaceAction {
        if (attempt.closeSentOnce) return SurfaceAction.None
        attempt.closeSentOnce = true
        return SurfaceAction.RequestCloseOnce(attempt.sessionId, attempt.generation)
    }

    private fun terminateLocked(attempt: Attempt): SurfaceAction {
        attempt.terminated = true
        if (current === attempt) current = null
        return SurfaceAction.ConfirmClosed(attempt.sessionId, attempt.generation)
    }
}
