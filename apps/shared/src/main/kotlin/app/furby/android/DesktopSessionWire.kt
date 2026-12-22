package app.furby.android

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject

/*
 * Strict typed client side of the desktop session wire. Pure JVM logic. It sends
 * nothing, retries nothing and builds no URLs. Callers (FurbyApi) perform exactly
 * the request they built, once. Failures carry no server text or payload, and no
 * toString() exposes the launch nonce.
 */

/** One-use header for the viewer bootstrap only, never the bearer-authenticated take request. */
internal const val DesktopLaunchHeader = "X-Furby-Desktop-Launch"

/** The request or reply did not have the exact expected shape. Nothing about its content is kept. */
internal class DesktopWireError : Exception("Unexpected desktop session reply")

internal enum class DesktopAction(val path: String) {
    Take("/v1/desktop/take"),
    Status("/v1/desktop/status"),
    Done("/v1/desktop/done"),
    Resume("/v1/desktop/resume"),

    /**
     * Asks for the definitive outcome of an earlier Resume, by that Resume's exact requestId.
     * Only built through [DesktopRequest.resumeReceipt]. `parked` means the server confirmed the
     * Resume was not admitted. An unrecognised request is HTTP 409 (DesktopSessionUnavailable
     * status 409), which is not a refusal. Never retried automatically.
     */
    Receipt("/v1/desktop/receipt"),

    /** Explicitly abandons the takeover. The only accepted reply is `abandoned`. */
    Abandon("/v1/desktop/abandon");

    /**
     * Status is a snapshot only. It never stands for a definitive Resume outcome; use Receipt.
     */
    internal fun allows(state: DesktopSessionState): Boolean =
        when (this) {
            Take -> state == DesktopSessionState.Ready
            Done -> state == DesktopSessionState.Closing || state == DesktopSessionState.Parked
            Resume -> state == DesktopSessionState.Resumed
            Receipt ->
                state == DesktopSessionState.Resuming ||
                    state == DesktopSessionState.Resumed ||
                    state == DesktopSessionState.Parked
            Abandon -> state == DesktopSessionState.Abandoned
            Status -> true
        }
}

internal enum class DesktopSessionState(val wire: String) {
    Ready("ready"),
    Connected("connected"),
    Closing("closing"),
    Parked("parked"),
    Resuming("resuming"),
    Resumed("resumed"),
    Abandoned("abandoned");

    companion object {
        fun parse(raw: Any?): DesktopSessionState? = entries.firstOrNull { it.wire == raw }
    }
}

private val desktopUuidV4 = Regex("[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")

/** Canonical lowercase UUID version 4 text. */
internal fun desktopUuidV4(value: Any?): Boolean = value is String && desktopUuidV4.matches(value)

/** The three identifiers that name one desktop takeover. All are canonical lowercase UUID v4. */
internal class DesktopSessionIds
private constructor(val chatId: String, val handoffId: String, val takeoverId: String) {
    override fun equals(other: Any?) =
        other is DesktopSessionIds &&
            other.chatId == chatId &&
            other.handoffId == handoffId &&
            other.takeoverId == takeoverId

    override fun hashCode() = (chatId + handoffId + takeoverId).hashCode()

    override fun toString() = "DesktopSessionIds"

    companion object {
        fun of(chatId: String, handoffId: String, takeoverId: String): DesktopSessionIds {
            if (!listOf(chatId, handoffId, takeoverId).all(::desktopUuidV4)) throw DesktopWireError()
            return DesktopSessionIds(chatId, handoffId, takeoverId)
        }
    }
}

/**
 * One request, built once. [body] returns a fresh JSON object each time. Only `take` has
 * [launchProof]. The nonce itself is never part of the request or its body.
 */
internal class DesktopRequest
private constructor(
    val action: DesktopAction,
    val ids: DesktopSessionIds,
    val requestId: String,
    val launchProof: String?,
) {
    fun body(): JSONObject =
        JSONObject()
            .put("chatId", ids.chatId)
            .put("handoffId", ids.handoffId)
            .put("takeoverId", ids.takeoverId)
            .put("requestId", requestId)
            .apply { launchProof?.let { put("launchProof", it) } }

    override fun toString() = "DesktopRequest(${action.name})"

    /**
     * The receipt for this Resume: same ids and requestId, no proof. Only valid on Resume.
     * Building it sends nothing; the caller decides, explicitly, whether to ask.
     */
    fun resumeReceipt(): DesktopRequest {
        if (action != DesktopAction.Resume || launchProof != null) throw DesktopWireError()
        return DesktopRequest(DesktopAction.Receipt, ids, requestId, null)
    }

    companion object {
        /** status, done, resume or abandon. Take uses [desktopTake]; Receipt uses [resumeReceipt]. */
        fun of(action: DesktopAction, ids: DesktopSessionIds, requestId: String): DesktopRequest {
            if (action == DesktopAction.Take || action == DesktopAction.Receipt || !desktopUuidV4(requestId))
                throw DesktopWireError()
            return DesktopRequest(action, ids, requestId, null)
        }

        internal fun take(ids: DesktopSessionIds, requestId: String, proof: String): DesktopRequest {
            if (!desktopUuidV4(requestId) || !Regex("[0-9a-f]{64}").matches(proof)) throw DesktopWireError()
            return DesktopRequest(DesktopAction.Take, ids, requestId, proof)
        }
    }
}

/**
 * The launch nonce, kept only in memory and released at most once. [consume] returns the
 * header value (64 lowercase hex characters) the first time, and null after that. The
 * backing bytes are zeroed on release.
 */
internal class DesktopLaunchSecret internal constructor(nonce: ByteArray) {
    private val slot = AtomicReference<ByteArray?>(nonce)

    val consumed: Boolean
        get() = slot.get() == null

    fun consume(): String? {
        val bytes = slot.getAndSet(null) ?: return null
        return try {
            String(bytes, Charsets.US_ASCII)
        } finally {
            bytes.fill(0)
        }
    }

    /** Drops the nonce without using it, for example when the take is abandoned. */
    fun discard() {
        slot.getAndSet(null)?.fill(0)
    }

    override fun toString() = "DesktopLaunchSecret(redacted)"
}

/** A `take` request plus its one-use launch nonce for [DesktopLaunchHeader]. */
internal class DesktopTake(val request: DesktopRequest, val launch: DesktopLaunchSecret) {
    override fun toString() = "DesktopTake"
}

private fun hex(bytes: ByteArray): ByteArray {
    val digits = "0123456789abcdef"
    val out = ByteArray(bytes.size * 2)
    for (i in bytes.indices) {
        val v = bytes[i].toInt() and 0xff
        out[2 * i] = digits[v ushr 4].code.toByte()
        out[2 * i + 1] = digits[v and 0x0f].code.toByte()
    }
    return out
}

/** Lowercase SHA-256 hex of the ASCII nonce. */
internal fun desktopLaunchProof(nonceAscii: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(nonceAscii)
    return String(hex(digest), Charsets.US_ASCII)
}

/**
 * Builds a `take`: a fresh 32-byte SecureRandom nonce as 64 lowercase hex ASCII, and its
 * SHA-256 proof in the body. [random] can be replaced only in tests.
 */
internal fun desktopTake(
    ids: DesktopSessionIds,
    requestId: String,
    random: SecureRandom = SecureRandom(),
): DesktopTake {
    if (!desktopUuidV4(requestId)) throw DesktopWireError()
    return withDesktopNonce(random) { proof, launch ->
        DesktopTake(DesktopRequest.take(ids, requestId, proof), launch)
    }
}

/** The two protocols share only the one-use launch mechanism, never their identities. */
internal fun <T> withDesktopNonce(random: SecureRandom, build: (String, DesktopLaunchSecret) -> T): T {
    val raw = ByteArray(32)
    val nonce = try {
        random.nextBytes(raw)
        hex(raw)
    } finally {
        raw.fill(0)
    }
    val launch = DesktopLaunchSecret(nonce)
    return try {
        build(desktopLaunchProof(nonce), launch)
    } catch (error: Throwable) {
        launch.discard()
        throw error
    }
}

/**
 * Checks a reply against the exact request that produced it: exactly the five keys, the four
 * identifiers echoed exactly, and a state the action allows. Anything else throws
 * [DesktopWireError].
 */
internal fun parseDesktopReply(request: DesktopRequest, reply: JSONObject): DesktopSessionState {
    val keys = setOf("chatId", "handoffId", "takeoverId", "requestId", "state")
    if (reply.keys().asSequence().toSet() != keys) throw DesktopWireError()
    val echo =
        reply.opt("chatId") == request.ids.chatId &&
            reply.opt("handoffId") == request.ids.handoffId &&
            reply.opt("takeoverId") == request.ids.takeoverId &&
            reply.opt("requestId") == request.requestId
    if (!echo) throw DesktopWireError()
    val state = DesktopSessionState.parse(reply.opt("state")) ?: throw DesktopWireError()
    if (!request.action.allows(state)) throw DesktopWireError()
    return state
}
