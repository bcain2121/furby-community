package app.furby.android

import java.io.Closeable
import java.io.DataInputStream
import java.io.IOException
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.*
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.Response
import okio.BufferedSink
import org.json.JSONObject

private fun verifyLive(ok: Boolean) {
    if (!ok) throw BrowserHandoffWireError()
}

/** Only an exact offer can be returned. Never retarget a gesture to a newer picture. */
internal class LiveOffer(val picture: BrowserHandoffFrame, fixtureViewport: Boolean = false) {
    val canScroll = fixtureViewport && picture.origin.host == "127.0.0.1" &&
        picture.origin.origin.startsWith("https://127.0.0.1:")

    fun scroll(delta: Int): LiveDecision {
        require(canScroll && delta in -800..800 && delta != 0)
        return LiveDecision(this, null, null, delta)
    }

    fun advance() = LiveDecision(this, null, null)
    fun click(x: Int, y: Int): LiveDecision {
        require(x in 0..1199 && y in 0..799)
        return LiveDecision(this, x, y)
    }
}

internal class LiveDecision(val offer: LiveOffer, val x: Int?, val y: Int?, val delta: Int? = null)

/** Wire bounds only. The presenter must still decode and validate 1200 x 800 before use. */
internal fun readLivePicture(input: DataInputStream, expected: Int): BrowserHandoffFrame {
    verifyLive(expected > 0 && input.readInt() == expected)
    val size = input.readInt()
    val length = input.readUnsignedShort()
    verifyLive(size in 1..524288 && length in 9..255)
    fun ascii(n: Int) = ByteArray(n).also { input.readFully(it) }.toString(Charsets.US_ASCII)
    val (frame, origin) = parseHandoffFrameHeaders(ascii(36), ascii(length))
    val bytes = ByteArray(size)
    try {
        input.readFully(bytes)
        return BrowserHandoffFrame(bytes, frame, origin)
    } catch (e: Exception) {
        bytes.fill(0)
        throw e
    }
}

/** One run per transport. Close on focus loss. No fallback, reconnect or replay inside a run. */
internal class LiveBrowserTrial(
    client: OkHttpClient,
    base: String,
    private val token: () -> String,
    private val chat: String,
    private val id: String,
    private val viewer: String,
    private val fixtureViewport: Boolean = false,
) : Closeable {
    init {
        require(listOf(chat, id, viewer).all(::canonicalUuid))
        // Preserve release builds' HTTPS policy, including for a loopback address.
        require(FurbyApi.normalizeAddress(base) == base)
        require(base.startsWith("https://") || base.matches(Regex("http://127[.]0[.]0[.]1:[0-9]{1,5}")))
    }

    private val url = "$base/v1/browser/handoffs/$id/live"
    private val media = client.newBuilder().callTimeout(0, TimeUnit.MILLISECONDS)
        .readTimeout(5, TimeUnit.SECONDS).connectTimeout(5, TimeUnit.SECONDS).build()
    private val control = client.newBuilder().callTimeout(3, TimeUnit.SECONDS).build()
    private val started = AtomicBoolean()
    private val lock = Any()
    private var stream: Call? = null
    private var sending: Call? = null
    @Volatile private var closed = false

    override fun close() {
        synchronized(lock) {
            closed = true
            stream?.cancel()
            sending?.cancel()
            stream = null
            sending = null
        }
    }

    private fun active(auth: String) = verifyLive(!closed && auth.isNotBlank() && token() == auth)

    private fun checkResponse(r: Response, type: String) {
        verifyLive(r.code == 200 && r.priorResponse == null && r.cacheResponse == null &&
            r.headers("X-Furby-Protocol") == listOf("1") &&
            r.headers("Content-Type").singleOrNull()?.substringBefore(';') == type &&
            r.headers("Content-Encoding").isEmpty() &&
            r.cacheControl.noStore)
    }

    private fun credit(auth: String, streamId: String, seq: Int, decision: LiveDecision) {
        val frame = decision.offer.picture
        val body = JSONObject().put("chatId", chat).put("viewerId", viewer)
            .put("streamId", streamId).put("sequence", seq)
            .put("frameId", frame.frameId).put("origin", frame.origin.origin)
        if (decision.delta != null) {
            verifyLive(fixtureViewport && decision.offer.canScroll && decision.delta in -800..800 &&
                decision.delta != 0 && decision.x == null && decision.y == null)
            body.put("viewportDelta", decision.delta)
        } else if (decision.x != null || decision.y != null) {
            verifyLive(decision.x != null && decision.x in 0..1199 &&
                decision.y != null && decision.y in 0..799)
            body.put("action", JSONObject().put("operation", "click")
                .put("x", decision.x).put("y", decision.y))
        }
        val bytes = body.toString().toByteArray()
        try {
            val request = Request.Builder().url(url).header("Authorization", "Bearer $auth")
                .header("Accept-Encoding", "identity").post(object : RequestBody() {
                    override fun contentType() = "application/json".toMediaType()
                    override fun contentLength() = bytes.size.toLong()
                    override fun isOneShot() = true
                    override fun writeTo(sink: BufferedSink) {
                        active(auth)
                        sink.write(bytes)
                    }
                }).build()
            val call = control.newCall(request)
            synchronized(lock) { active(auth); sending = call }
            call.execute().use { reply ->
                active(auth)
                checkResponse(reply, "application/json")
                val source = reply.body.source()
                verifyLive(!source.request(65) && source.readUtf8() == """{"accepted":true}""")
            }
        } finally {
            bytes.fill(0)
            synchronized(lock) { sending = null }
        }
    }

    /** Presenter runs on IO. Returning null closes without a POST. Clear all display state in
     * the caller on cancellation/loss; the transport never stores a last picture or queued click. */
    suspend fun run(present: suspend (LiveOffer) -> LiveDecision?) {
        check(started.compareAndSet(false, true))
        try {
            withContext(Dispatchers.IO) {
                val guard = launch(Dispatchers.Default, start = CoroutineStart.UNDISPATCHED) {
                    try { awaitCancellation() } finally { close() }
                }
                try {
                    val auth = token()
                    active(auth)
                    val request = Request.Builder().url("$url?chatId=$chat")
                        .header("Authorization", "Bearer $auth")
                        .header("Accept-Encoding", "identity")
                        .header("X-Furby-Browser-Viewer", viewer).build()
                    val call = media.newCall(request)
                    synchronized(lock) { active(auth); stream = call }
                    call.execute().use { response ->
                        active(auth)
                        checkResponse(response, "application/vnd.furby.browser-live-v1")
                        val session = response.headers("X-Furby-Live").singleOrNull()
                        verifyLive(canonicalUuid(session))
                        val input = DataInputStream(response.body.byteStream())
                        var seq = 1
                        while (true) {
                            ensureActive()
                            // An absolute deadline per packet, even for a peer trickling bytes.
                            val limit = response.body.source().timeout()
                            limit.deadline(5, TimeUnit.SECONDS)
                            val frame = try { readLivePicture(input, seq) } finally { limit.clearDeadline() }
                            try {
                                ensureActive()
                                active(auth)
                                val offer = LiveOffer(frame, fixtureViewport)
                                val choice = withTimeout(1250) { present(offer) } ?: break
                                ensureActive()
                                active(auth)
                                verifyLive(choice.offer === offer)
                                credit(auth, session!!, seq, choice)
                                seq++
                            } finally { frame.bytes.fill(0) }
                        }
                    }
                } finally { guard.cancel() }
            }
        } catch (e: IOException) {
            currentCoroutineContext().ensureActive()
            throw BrowserHandoffWireError()
        } finally { close() }
    }
}
