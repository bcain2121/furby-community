package app.furby.android

import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONObject

/** No thread, handoff, job or browser capability is part of an owner connection. */
internal const val OwnerDesktopFeature = "desktop-open-v1"

internal enum class OwnerDesktopAction(val path: String) {
    Open("/v1/desktop/owner/open"),
    Current("/v1/desktop/owner/current"),
    Status("/v1/desktop/owner/status"),
    Close("/v1/desktop/owner/close"),
    Resume("/v1/desktop/owner/resume"),
    Receipt("/v1/desktop/owner/receipt"),
}

internal enum class OwnerDesktopState(val wire: String) {
    Ready("ready"), Connected("connected"), Closing("closing"), Parked("parked"), Resumed("resumed")
}

internal class OwnerDesktopReply(val sessionId: String, val state: OwnerDesktopState) {
    override fun toString() = "OwnerDesktopReply($state)"
}

private fun freshOwnerId() = UUID.randomUUID().toString()

internal class OwnerDesktopRequest private constructor(
    val action: OwnerDesktopAction,
    val requestId: String,
    val sessionId: String?,
    private val proof: String? = null,
) {
    init {
        if (!desktopUuidV4(requestId) || requestId == sessionId ||
            (action == OwnerDesktopAction.Current) != (sessionId == null) ||
            (sessionId != null && !desktopUuidV4(sessionId)) ||
            (action == OwnerDesktopAction.Open) != (proof != null) ||
            (proof != null && !Regex("[0-9a-f]{64}").matches(proof))) throw DesktopWireError()
    }

    private val sent = AtomicBoolean(false)
    fun markSent() {
        if (!sent.compareAndSet(false, true)) throw DesktopWireError()
    }

    fun body() = JSONObject().put("requestId", requestId).also { body ->
        if (sessionId != null) body.put("sessionId", sessionId)
        if (proof != null) body.put("launchProof", proof)
    }

    fun verify(fields: Map<String, String>): OwnerDesktopReply {
        val id = fields["sessionId"] ?: throw DesktopWireError()
        if (fields.size != 3 || fields["requestId"] != requestId || !desktopUuidV4(id) ||
            (sessionId != null && id != sessionId)) throw DesktopWireError()
        val state = OwnerDesktopState.entries.firstOrNull { it.wire == fields["state"] } ?: throw DesktopWireError()
        val valid = when (action) {
            OwnerDesktopAction.Open -> state == OwnerDesktopState.Ready
            OwnerDesktopAction.Close -> state == OwnerDesktopState.Closing || state == OwnerDesktopState.Parked
            OwnerDesktopAction.Resume, OwnerDesktopAction.Receipt -> state == OwnerDesktopState.Resumed
            OwnerDesktopAction.Current, OwnerDesktopAction.Status -> true
        }
        if (!valid) throw DesktopWireError()
        return OwnerDesktopReply(id, state)
    }

    /** Read the original Resume result. Never construct or replay a second Resume on timeout. */
    fun receipt(): OwnerDesktopRequest {
        if (action != OwnerDesktopAction.Resume || !sent.get()) throw DesktopWireError()
        return OwnerDesktopRequest(OwnerDesktopAction.Receipt, requestId, sessionId)
    }

    override fun toString() = "OwnerDesktopRequest($action)"

    companion object {
        fun current() = OwnerDesktopRequest(OwnerDesktopAction.Current, freshOwnerId(), null)
        fun status(id: String) = OwnerDesktopRequest(OwnerDesktopAction.Status, freshOwnerId(), id)
        fun close(id: String) = OwnerDesktopRequest(OwnerDesktopAction.Close, freshOwnerId(), id)
        fun resume(id: String) = OwnerDesktopRequest(OwnerDesktopAction.Resume, freshOwnerId(), id)
        fun open() = withDesktopNonce(SecureRandom()) { proof, launch ->
            OwnerDesktopOpening(OwnerDesktopRequest(OwnerDesktopAction.Open, freshOwnerId(), freshOwnerId(), proof), launch)
        }
    }
}

internal class OwnerDesktopOpening(val request: OwnerDesktopRequest, val launch: DesktopLaunchSecret) {
    override fun toString() = "OwnerDesktopOpening"
}

/** Bound to one pairing and connection generation. Invalidated before replacing the host or client. */
internal class OwnerDesktopConnection private constructor(
    private val api: FurbyApi,
    private val host: DesktopViewerHost,
    private val current: () -> Boolean,
) : OwnerDesktopPort {
    override fun closeViewer() = host.close()

    private fun checkBinding() {
        if (!current()) throw DesktopSessionUnavailable(0)
    }

    override suspend fun send(request: OwnerDesktopRequest): OwnerDesktopReply {
        checkBinding()
        val reply = api.ownerDesktop(request)
        checkBinding()
        return reply
    }

    // Called on the owning dispatcher. Both local exit callbacks terminate access only.
    // A failed or cancelled Open can be discovered via Current; never retry its launch.
    override suspend fun open(onExit: (String) -> Unit): String {
        val opening = OwnerDesktopRequest.open()
        try {
            val id = send(opening.request).sessionId
            val once = AtomicBoolean()
            val closed: () -> Unit = { if (once.compareAndSet(false, true)) onExit(id) }
            host.openOwner(opening.launch, closed)
            return id
        } finally {
            opening.launch.discard()
        }
    }

    companion object {
        fun bind(api: FurbyApi?, host: DesktopViewerHost?, features: Set<String>, pairing: String?,
                 generation: Int, isCurrent: (FurbyApi, DesktopViewerHost, String, Int) -> Boolean): OwnerDesktopConnection? {
            if (api == null || host == null || pairing.isNullOrBlank() || OwnerDesktopFeature !in features ||
                DesktopTakeoverFeature in features || !isCurrent(api, host, pairing, generation)) return null
            return OwnerDesktopConnection(api, host) { isCurrent(api, host, pairing, generation) }
        }
    }
}
