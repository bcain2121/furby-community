package app.furby.android

import java.util.UUID
import org.json.JSONObject

/*
 * Strict client side of the browser handoff wire. Every reply is checked against its exact shape
 * before the UI acts on it. Failures carry no server text, page data or payload.
 */

/** Response header naming the page origin of a bound picture. */
internal const val BrowserHandoffOriginHeader = "X-Furby-Browser-Origin"

/** Response header naming the exact picture that input must be bound to. */
internal const val BrowserHandoffFrameHeader = "X-Furby-Browser-Frame"

/** The reply or picture did not have the expected shape; nothing about its content is kept. */
internal class BrowserHandoffWireError : Exception("Unexpected browser handoff reply")

internal fun canonicalUuid(value: Any?): Boolean =
    value is String &&
        runCatching { UUID.fromString(value).toString() == value }.getOrDefault(false)

/**
 * A trusted page origin: `https://` followed by a lowercase ASCII DNS host and an optional explicit
 * non-default port. It has no userinfo, path, query, fragment or trailing slash. [host] is what the
 * viewer shows beside the picture.
 */
internal class BrowserOrigin private constructor(val origin: String, val host: String) {
    override fun equals(other: Any?) = other is BrowserOrigin && other.origin == origin

    override fun hashCode() = origin.hashCode()

    override fun toString() = "BrowserOrigin"

    companion object {
        private val label = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
        private val port = Regex("[1-9][0-9]{0,4}")

        fun parse(raw: String?): BrowserOrigin? {
            if (raw == null || raw.length > 8 + 253 + 6 || !raw.startsWith("https://")) return null
            val authority = raw.substring(8)
            val colon = authority.indexOf(':')
            val host = if (colon < 0) authority else authority.substring(0, colon)
            if (host.isEmpty() || host.length > 253) return null
            if (host.split('.').any { !label.matches(it) }) return null
            if (colon >= 0) {
                val p = authority.substring(colon + 1)
                if (!port.matches(p) || p.toInt() > 65535 || p == "443") return null
            }
            return BrowserOrigin(raw, host)
        }
    }
}

/** One bound picture: its bytes, the frame input must name, and the page origin it shows. */
internal class BrowserHandoffFrame(
    val bytes: ByteArray,
    val frameId: String,
    val origin: BrowserOrigin,
)

/** Checks a picture's binding headers. A missing or malformed header rejects the picture. */
internal fun parseHandoffFrameHeaders(
    frame: String?,
    origin: String?,
): Pair<String, BrowserOrigin> {
    if (!canonicalUuid(frame)) throw BrowserHandoffWireError()
    val verified = BrowserOrigin.parse(origin) ?: throw BrowserHandoffWireError()
    return frame!! to verified
}

private fun JSONObject.exactly(vararg names: String) {
    if (keys().asSequence().toSet() != names.toSet()) throw BrowserHandoffWireError()
}

/** `take` answers only with the new viewer lease. */
internal fun parseHandoffTake(reply: JSONObject): String {
    reply.exactly("viewerId")
    val viewer = reply.opt("viewerId")
    if (!canonicalUuid(viewer)) throw BrowserHandoffWireError()
    return viewer as String
}

/** `park` answers only `{"parked":true}`. */
internal fun parseHandoffPark(reply: JSONObject) {
    reply.exactly("parked")
    if (reply.opt("parked") != true) throw BrowserHandoffWireError()
}

/** `resume` answers with the continuing run and whether this call created it. */
internal fun parseHandoffResume(reply: JSONObject): String {
    reply.exactly("runId", "created")
    val run = reply.opt("runId")
    if (!canonicalUuid(run) || reply.opt("created") !is Boolean) throw BrowserHandoffWireError()
    return run as String
}

/** Machine error codes the client acts on; any other code is treated as unknown. */
internal val BrowserHandoffErrorCodes = setOf(BrowserFrameChanged)

/** The documented pre-dispatch refusal: nothing reached the page. */
internal const val BrowserFrameChanged = "browser_frame_changed"

/** `check` answers exactly `{"valid":true}` or `{"valid":false}`. */
internal fun parseHandoffCheck(reply: JSONObject): Boolean {
    reply.exactly("valid")
    return reply.opt("valid") as? Boolean ?: throw BrowserHandoffWireError()
}

/** `input` answers only `{"accepted":true}`. */
internal fun parseHandoffInput(reply: JSONObject) {
    reply.exactly("accepted")
    if (reply.opt("accepted") != true) throw BrowserHandoffWireError()
}

/** The calls the handoff card and viewer make. Real: [FurbyBrowserHandoffs]; tests: fakes. */
internal interface BrowserHandoffTransport {
    suspend fun request(
        chat: String,
        id: String,
        step: String,
        viewer: String? = null,
        action: JSONObject? = null,
        frameId: String? = null,
        origin: String? = null,
    ): JSONObject

    suspend fun frame(chat: String, id: String, viewer: String): BrowserHandoffFrame

    /** The exact card for [id] in [chat], read now; never a page of the chat. */
    suspend fun card(chat: String, id: String): JSONObject

    /**
     * Whether [viewer] still holds the lease and [frameId] on [origin] is still the live document.
     * Read-only: it mints, consumes and extends nothing. Only offered with
     * `browser-handoff-check-v1`.
     */
    suspend fun check(
        chat: String,
        id: String,
        viewer: String,
        frameId: String,
        origin: String,
    ): Boolean
}

/** An exact card read: `{threadId, card}` whose card is this handoff in this thread. */
internal fun parseHandoffCard(reply: JSONObject, chat: String, id: String): ChatCardPost {
    if (reply.opt("threadId") != chat) throw BrowserHandoffWireError()
    val card = reply.opt("card") as? JSONObject ?: throw BrowserHandoffWireError()
    val post =
        runCatching { ChatCardPost.from(card) }.getOrNull() ?: throw BrowserHandoffWireError()
    if (post.kind != "browser-handoff" || post.referenceId != id || post.threadId != chat)
        throw BrowserHandoffWireError()
    return post
}

internal class FurbyBrowserHandoffs(private val api: FurbyApi) : BrowserHandoffTransport {
    override suspend fun request(
        chat: String,
        id: String,
        step: String,
        viewer: String?,
        action: JSONObject?,
        frameId: String?,
        origin: String?,
    ) = api.browserHandoffRequest(chat, id, step, viewer, action, frameId, origin)

    override suspend fun frame(chat: String, id: String, viewer: String) =
        api.browserHandoffFrame(chat, id, viewer)

    override suspend fun card(chat: String, id: String) = api.browserHandoffCard(chat, id)

    override suspend fun check(
        chat: String,
        id: String,
        viewer: String,
        frameId: String,
        origin: String,
    ) =
        parseHandoffCheck(
            api.browserHandoffRequest(chat, id, "check", viewer, null, frameId, origin)
        )
}

/** Server card states this client knows. Anything else shows no actions. */
internal enum class BrowserHandoffState(val wire: String) {
    Waiting("waiting"),
    Paused("paused"),
    Controlling("controlling"),
    Finishing("finishing"),
    Elsewhere("elsewhere"),
    BrowserLost("browser_lost"),
    Expired("expired"),
    Ended("ended"),
    Resumed("resumed"),
}

/**
 * Display advice for a human step: where the person should go in the browser. It never grants or
 * navigates anything; an unknown or missing value falls back to the generic copy.
 */
internal enum class BrowserHandoffNextStep(val wire: String, val place: String, val title: String) {
    OpenCart("open_cart", "the cart", "Open the cart"),
    OpenOrders("open_orders", "Orders", "Open Orders"),
}

/**
 * The card's own fields, checked. [host] is null when the server's value is not a valid host.
 * [nextStep] is read only for a human step, never for sign-in. [returnedAt] is only the time the
 * server accepted Resume on a resumed card; it says nothing about what the site showed afterwards.
 */
internal class BrowserHandoffCardModel(
    val state: BrowserHandoffState?,
    val signIn: Boolean,
    val host: String?,
    val returnedAt: java.time.Instant? = null,
    val nextStep: BrowserHandoffNextStep? = null,
) {
    companion object {
        fun from(value: JSONObject): BrowserHandoffCardModel {
            val state = BrowserHandoffState.entries.find { it.wire == value.opt("state") }
            val host =
                (value.opt("host") as? String)?.let { BrowserOrigin.parse("https://$it")?.host }
            val returned =
                (value.opt("returnedAt") as? String)
                    ?.takeIf { state == BrowserHandoffState.Resumed && it.length <= 40 }
                    ?.let { runCatching { java.time.Instant.parse(it) }.getOrNull() }
            val next =
                if (value.opt("reason") != "human_step") null
                else BrowserHandoffNextStep.entries.find { it.wire == value.opt("nextStep") }
            return BrowserHandoffCardModel(
                state,
                value.opt("reason") == "sign_in",
                host,
                returned,
                next,
            )
        }
    }
}
