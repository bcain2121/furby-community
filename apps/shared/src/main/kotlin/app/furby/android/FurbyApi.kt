package app.furby.android

import java.io.IOException
import java.net.URI
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject

data class Look(
    val shape: String = "pebble",
    val color: String = "#F4A66A",
    val face: String = "quiet",
    val mode: String = "character",
    val imageId: String? = null,
    val glasses: String = "none",
) {
    fun json(includeGlasses: Boolean = true) =
        JSONObject()
            .put("mode", mode)
            .put("shape", shape)
            .put("color", color)
            .put("face", face)
            .apply {
                if (mode == "image") put("imageId", imageId)
                if (includeGlasses) put("glasses", glasses)
            }
}

data class Agent(
    val id: String,
    val name: String,
    val role: String,
    val parentId: String?,
    val purpose: String,
    val soul: String,
    val instructions: String,
    val model: String,
    val thinking: String,
    val revision: Int,
    val status: String,
    val mainThreadId: String,
    val look: Look,
) {
    val kind = IdentityKind.fromWire(role)
    val identityStatus = IdentityStatus.fromWire(status)

    companion object {
        fun from(j: JSONObject): Agent {
            val a = j.getJSONObject("appearance")
            return Agent(
                apiRecordId(j.getString("id")),
                j.getString("name"),
                j.getString("role"),
                j.optionalText("parentId")?.let(::apiRecordId),
                j.getString("purpose"),
                j.getString("soul"),
                j.getString("instructions"),
                j.getString("model"),
                j.getString("thinking"),
                j.positiveRecordInt("revision"),
                j.getString("status"),
                apiRecordId(j.getString("mainThreadId")),
                Look(
                    a.getString("shape"),
                    a.getString("color"),
                    a.getString("face"),
                    a.getString("mode"),
                    a.optString("imageId").takeUnless { it.isEmpty() || it == "null" },
                    a.optString("glasses", "none"),
                ),
            )
        }
    }
}

data class Run(
    val id: String,
    val agentId: String,
    val threadId: String,
    val status: String,
    val input: String,
    val output: String,
    val error: String?,
    val model: String?,
    val inputTruncated: Boolean = false,
    val outputTruncated: Boolean = false,
    val origin: String = "owner",
    val taskId: String? = null,
    val requestedModel: String? = null,
    val modelReason: String? = null,
    val createdAt: String = "",
    val modelBudget: RunModelBudget? = null,
    val requestKey: String? = null,
    val recovery: RunRecovery? = null,
    val retryOf: String? = null,
) {
    val runStatus = RunStatus.fromWire(status)
    val active
        get() = runStatus.active

    companion object {
        fun from(j: JSONObject) =
            Run(
                apiRecordId(j.getString("id")),
                apiRecordId(j.getString("agentId")),
                apiRecordId(j.getString("threadId")),
                j.getString("status"),
                j.getString("input"),
                j.optString("output"),
                j.optString("error").takeUnless { it.isEmpty() || it == "null" },
                j.optString("effectiveModel").takeUnless { it.isEmpty() || it == "null" },
                j.optBoolean("inputTruncated"),
                j.optBoolean("outputTruncated"),
                j.optString("origin", "owner"),
                j.optionalText("taskId")?.let(::apiRecordId),
                j.optionalText("requestedModel"),
                j.optionalText("modelReason"),
                j.optString("createdAt"),
                j.optJSONObject("modelPolicy")?.let(RunModelBudget::from),
                j.optionalText("requestKey")?.let(::runSendKey),
                j.optJSONObject("recovery")?.let(RunRecovery::from),
                j.optionalText("retryOf")?.let(::apiRecordId),
            )
    }
}

data class MessageReplyPreview(
    val messageId: String,
    val role: String,
    val excerpt: String,
    val deleted: Boolean,
    val hasAttachments: Boolean = false,
    val hasVoice: Boolean = false,
) {
    companion object {
        fun from(j: JSONObject): MessageReplyPreview {
            val role = j.getString("role")
            require(role in listOf("user", "assistant", "guidance")) {
                "Invalid reply role"
            }
            return MessageReplyPreview(
                apiRecordId(j.getString("messageId")),
                role,
                j.optString("excerpt"),
                j.optBoolean("deleted", false),
                j.optBoolean("hasAttachments", false),
                j.optBoolean("hasVoice", false),
            )
        }
    }
}

data class Message(
    val id: String,
    val role: String,
    val text: String,
    val runId: String?,
    val taskId: String? = null,
    val attachments: List<MessageAttachment> = emptyList(),
    val voiceSource: MessageVoiceSource? = null,
    val createdAt: String = "",
    val outputs: MessageOutputs = MessageOutputs(),
    val reactions: List<ChatReaction> = emptyList(),
    val cardAcknowledgement: Boolean = false,
    val replyTo: MessageReplyPreview? = null,
) {
    val peerAssignment = if (role == "assignment") PeerAssignmentSummary.fromText(text) else null

    companion object {
        fun from(j: JSONObject) =
            Message(
                j.getString("id"),
                j.getString("role"),
                j.getString("content"),
                j.optString("runId").takeUnless { it.isEmpty() || it == "null" },
                j.optionalText("taskId"),
                j.optJSONArray("attachments")?.items(MessageAttachment::from).orEmpty(),
                j.optJSONObject("voiceSource")?.let(MessageVoiceSource::from),
                j.optString("createdAt"),
                j.optJSONObject("outputs")?.let(MessageOutputs::from) ?: MessageOutputs(),
                j.optJSONArray("reactions")?.items(ChatReaction::from).orEmpty(),
                j.optBoolean("cardAcknowledgement", false),
                j.optJSONObject("replyTo")?.let(MessageReplyPreview::from),
            )
    }
}

fun <T> JSONArray.items(decode: (JSONObject) -> T): List<T> =
    (0 until length()).map { decode(getJSONObject(it)) }

class ApiFailure(
    val status: Int,
    message: String,
    val code: String? = null,
    val fromFurby: Boolean = false,
) : IOException(message)

/** Optional event types may carry data in any JSON shape. */
data class EventFrame(val seq: Long, val type: String, val data: JSONObject?) {
    companion object {
        private val known =
            setOf(
                "extension.updated",
                "integration.updated",
                "browser.storage.updated",
                "run.progress",
                "telegram.delivery.controlled",
                "service.command.updated",
                "companion-setup.completed",
                "rule-draft.created",
                "watch.updated",
                "notification-policy.updated",
                "notification-route.updated",
                "debug.input",
                "environment.updated",
                "directory.requested",
                "directory.updated",
                "schedule.updated",
                "agent.created",
                "agent.updated",
                "agent.deleted",
                "run.accepted",
                "run.updated",
                "run.delta",
                "run.tool",
                "memory.updated",
                "task.created",
                "task.updated",
                "access.updated",
                "file.effect",
                "artifact.created",
                "attachment.revoked",
                "voice.updated",
                "peer.updated",
                "peer.request.saved",
                "peer-link.updated",
                "model-policy.updated",
                "device.updated",
                "pairing-window.updated",
                "provider.updated",
                "connection.updated",
                "connection.operation",
                "gmail.authorization",
                "gmail.draft",
                "gmail.action",
                "custom_card.updated",
            )

        fun from(event: JSONObject): EventFrame {
            val seq = event.getLong("seq")
            require(seq > 0) { "Invalid event sequence" }
            val type = event.getString("type")
            return EventFrame(
                seq,
                type,
                if (type in known || type == "chat.updated" || type == "chat.recents.updated")
                    event.getJSONObject("data")
                else null,
            )
        }
    }
}

/** Missing or invalid markers keep decorative transitions off without rejecting saved events. */
internal fun eventReplayBoundary(value: String?, after: Long): Long? =
    value?.toLongOrNull()?.takeIf { it >= after && it <= 9007199254740991L }

/** A desktop session request did not complete. Carries only the HTTP status (0 if none). */
internal class DesktopSessionUnavailable(val status: Int) : IOException("Desktop session is unavailable")

/** A plain HTTPS origin (no userinfo, path, query or fragment), or null. */
internal fun desktopOrigin(base: String): String? =
    runCatching {
            val uri = URI(base)
            val ok =
                uri.scheme == "https" &&
                    !uri.host.isNullOrEmpty() &&
                    uri.rawUserInfo == null &&
                    uri.rawPath.isNullOrEmpty() &&
                    uri.rawQuery == null &&
                    uri.rawFragment == null &&
                    (uri.port == -1 || uri.port in 1..65535)
            if (ok && uri.toString() == base) base else null
        }
        .getOrNull()

/** Server bearer tokens are exactly 32-128 URL-safe characters, so header building cannot fail. */
internal fun desktopBearer(token: String): Boolean =
    token.length in 32..128 &&
        token.all { it in 'A'..'Z' || it in 'a'..'z' || it in '0'..'9' || it == '_' || it == '-' }

private val desktopReplyKeys = setOf("chatId", "handoffId", "takeoverId", "requestId", "state")

/**
 * Strict reader for the fixed desktop reply: one flat object of exactly the protocol's keys, each
 * once, in any order, with plain printable-ASCII string values (no escapes). JSON whitespace only.
 * No comments, NULs, unquoted tokens, nesting, numbers or trailing data. Linear, no regex.
 * Returns null for anything else, identically on Android and Mac.
 */
internal fun desktopFlatReply(text: String): Map<String, String>? = desktopFlatReply(text, false)

private fun desktopFlatReply(text: String, ownerOnly: Boolean): Map<String, String>? {
    if (text.length > 4096) return null
    val expected = if (ownerOnly) setOf("requestId", "sessionId", "state") else desktopReplyKeys
    var i = 0
    fun ws() {
        while (i < text.length && text[i].let { it == ' ' || it == '\t' || it == '\n' || it == '\r' }) i++
    }
    fun str(): String? {
        if (i >= text.length || text[i] != '"') return null
        val start = ++i
        while (i < text.length && text[i] != '"') {
            val c = text[i]
            if (c < ' ' || c > '~' || c == '\\') return null
            i++
        }
        if (i >= text.length || i - start > 64) return null
        return text.substring(start, i++)
    }
    val out = LinkedHashMap<String, String>()
    ws()
    if (i >= text.length || text[i++] != '{') return null
    while (true) {
        ws()
        val key = str() ?: return null
        if (key !in expected || key in out) return null
        ws()
        if (i >= text.length || text[i++] != ':') return null
        ws()
        out[key] = str() ?: return null
        ws()
        if (i >= text.length) return null
        when (text[i++]) {
            ',' -> continue
            '}' -> break
            else -> return null
        }
    }
    ws()
    return if (i == text.length && out.keys == expected) out else null
}

class FurbyApi
/** Tests only: injected clients for every role. Production uses the public constructor. */
internal constructor(
    val base: String,
    @Volatile var token: String,
    private val client: OkHttpClient,
    private val transferClient: OkHttpClient,
    private val injectedHandoffClient: OkHttpClient?,
) {
    constructor(
        base: String,
        token: String = "",
    ) : this(base, token, ApiHttpResources.client, ApiHttpResources.transferClient, null)

    private val maxResponseBytes = 16L * 1024 * 1024
    @Volatile private var streamCall: Call? = null
    private val streamLock = Any()

    companion object {
        fun normalizeAddress(raw: String): String {
            val uri = URI(raw.trim().trimEnd('/'))
            require(
                uri.host != null &&
                    uri.userInfo == null &&
                    uri.rawQuery == null &&
                    uri.rawFragment == null &&
                    (uri.path.isNullOrEmpty() || uri.path == "/") &&
                    (uri.port == -1 || uri.port in 1..65535)
            ) {
                "Enter a server origin, without a path or credentials."
            }
            val local = uri.host in listOf("127.0.0.1", "localhost", "10.0.2.2")
            require(
                uri.scheme == "https" ||
                    (PlatformInfo.localHttpAllowed && local && uri.scheme == "http")
            ) {
                "Use HTTPS. A development USB connection can use http://127.0.0.1:3210."
            }
            return uri.toString().trimEnd('/')
        }
    }

    private suspend fun Call.awaitResponse(): Response =
        suspendCancellableCoroutine { continuation ->
            continuation.invokeOnCancellation { cancel() }
            enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        if (continuation.isActive) continuation.resumeWithException(e)
                    }

                    override fun onResponse(call: Call, response: Response) {
                        if (continuation.isActive) continuation.resume(response)
                        else response.close()
                    }
                }
            )
        }

    suspend fun request(
        path: String,
        method: String = "GET",
        body: JSONObject? = null,
    ): JSONObject {
        val request =
            Request.Builder()
                .url(base + path)
                .apply {
                    if (token.isNotEmpty()) header("Authorization", "Bearer " + token)
                    if (method != "GET")
                        method(
                            method,
                            (body ?: JSONObject())
                                .toString()
                                .toRequestBody("application/json".toMediaType()),
                        )
                }
                .build()
        return jsonRequest(request)
    }

    private suspend fun jsonRequest(
        request: Request,
        httpClient: OkHttpClient = client,
    ): JSONObject =
        withContext(Dispatchers.IO) {
            httpClient.newCall(request).awaitResponse().use { response ->
                val source = response.body?.source()
                source?.request(maxResponseBytes + 1)
                if (source != null && source.buffer.size > maxResponseBytes)
                    throw IOException("Server response exceeds the app's limit")
                val data = source?.readUtf8() ?: ""
                val json =
                    try {
                        JSONObject(data)
                    } catch (_: Exception) {
                        JSONObject()
                    }
                if (!response.isSuccessful) throw failure(response, "Server request failed", json)
                if (json.length() == 0)
                    throw IOException("The server returned an unreadable response")
                json
            }
        }

    suspend fun uploadAppearance(
        agentId: String,
        bytes: ByteArray,
        key: String,
        crop: ImageCrop,
    ): JSONObject {
        require(bytes.size <= 8 * 1024 * 1024) { "Image exceeds the upload limit" }
        val url =
            base +
                "/v1/agents/" +
                agentId +
                "/appearance-images?requestKey=" +
                key +
                "&horizontal=" +
                crop.horizontal +
                "&vertical=" +
                crop.vertical +
                "&zoom=" +
                crop.zoom
        return jsonRequest(
            Request.Builder()
                .url(url)
                .header("Authorization", "Bearer " + token)
                .post(bytes.toRequestBody("image/png".toMediaType()))
                .build(),
            transferClient,
        )
    }

    suspend fun uploadVoice(
        threadId: String,
        key: String,
        bytes: ByteArray,
        mode: String = "review",
        replyToMessageId: String? = null,
    ): JSONObject {
        require(bytes.size <= 20 * 1024 * 1024) { "Recording exceeds 20 MiB" }
        val header =
            java.util.Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(
                    JSONObject()
                        .put("requestKey", key)
                        .apply {
                            if (mode == "message") put("mode", mode)
                            if (replyToMessageId != null) put("replyToMessageId", replyToMessageId)
                        }
                        .toString()
                        .toByteArray(Charsets.UTF_8)
                )
        return jsonRequest(
            Request.Builder()
                .url(base + "/v1/threads/" + threadId + "/voice")
                .header("Authorization", "Bearer " + token)
                .header("X-Furby-Voice", header)
                .post(bytes.toRequestBody("audio/wav".toMediaType()))
                .build(),
            transferClient,
        )
    }

    suspend fun integrationLogoBytes(slug: String): ByteArray =
        withContext(Dispatchers.IO) {
            require(slug.matches(Regex("[a-z0-9_]{1,80}"))) { "Invalid integration slug" }
            val request =
                Request.Builder()
                    .url(base + "/v1/integrations/logos/$slug")
                    .apply { if (token.isNotEmpty()) header("Authorization", "Bearer " + token) }
                    .build()
            client.newCall(request).awaitResponse().use { response ->
                if (!response.isSuccessful)
                    throw failure(response, "Integration logo is unavailable")
                require(response.header("Content-Type") == "image/png") {
                    "Unexpected integration logo response"
                }
                val source =
                    response.body?.source() ?: throw IOException("Integration logo is unavailable")
                source.request(256 * 1024L + 1L)
                require(source.buffer.size <= 256 * 1024L) {
                    "Integration logo exceeds the download limit"
                }
                source.readByteArray()
            }
        }

    suspend fun voiceBytes(id: String): ByteArray =
        withContext(Dispatchers.IO) {
            gmailUuid(id)
            val request =
                Request.Builder()
                    .url(base + "/v1/voice/$id/audio")
                    .header("Authorization", "Bearer " + token)
                    .build()
            transferClient.newCall(request).awaitResponse().use { response ->
                if (!response.isSuccessful)
                    throw failure(response, "This voice recording is unavailable")
                require(response.header("Content-Type") == "audio/wav") {
                    "Unexpected voice recording response"
                }
                val source =
                    response.body?.source() ?: throw IOException("The recording is unavailable")
                source.request(VoicePcm.maxBytes + 1L)
                require(source.buffer.size <= VoicePcm.maxBytes) {
                    "Recording exceeds the download limit"
                }
                source.readByteArray()
            }
        }

    suspend fun uploadArtifact(
        threadId: String,
        metadata: JSONObject,
        bytes: ByteArray,
        mime: String,
    ): JSONObject {
        require(bytes.size <= 16 * 1024 * 1024) { "Choose a file up to 16 MiB" }
        val header =
            java.util.Base64.getUrlEncoder()
                .withoutPadding()
                .encodeToString(metadata.toString().toByteArray(Charsets.UTF_8))
        require(header.length <= 2048) { "File details exceed the upload limit" }
        return jsonRequest(
            Request.Builder()
                .url(base + "/v1/threads/" + threadId + "/artifacts")
                .header("Authorization", "Bearer " + token)
                .header("X-Furby-Artifact", header)
                .post(bytes.toRequestBody(mime.toMediaType()))
                .build(),
            transferClient,
        )
    }

    suspend fun artifactBytes(id: String, thumbnail: Boolean = false): ByteArray =
        withContext(Dispatchers.IO) {
            require(id.matches(Regex("[a-f0-9-]{36}"))) { "Invalid file reference" }
            val request =
                Request.Builder()
                    .url(
                        base +
                            "/v1/artifact-versions/" +
                            id +
                            if (thumbnail) "/thumbnail" else "/content"
                    )
                    .header("Authorization", "Bearer " + token)
                    .build()
            transferClient.newCall(request).awaitResponse().use { response ->
                if (!response.isSuccessful)
                    throw failure(response, "This file version is unavailable")
                require(
                    response.header("Content-Type") ==
                        if (thumbnail) "image/png" else "application/octet-stream"
                ) {
                    "Unexpected file response"
                }
                val source =
                    response.body?.source() ?: throw IOException("No file bytes were returned")
                source.request(16L * 1024 * 1024 + 1)
                require(source.buffer.size <= 16L * 1024 * 1024) { "File exceeds 16 MiB" }
                source.readByteArray()
            }
        }

    private val handoffClient by lazy {
        injectedHandoffClient ?: OkHttpClient.Builder()
            .proxy(java.net.Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .callTimeout(24, java.util.concurrent.TimeUnit.SECONDS)
            .build()
    }

    /** No production UI opts into the test-only credit protocol. */
    internal fun liveBrowserTrial(features: Set<String>, chat: String, id: String, viewer: String): LiveBrowserTrial? {
        if ("browser-live-credit-v1" !in features || "browser-handoff-v1" !in features) return null
        return LiveBrowserTrial(handoffClient, base, { token }, chat, id, viewer,
            fixtureViewport = "browser-live-viewport-fixture-v1" in features)
    }

    private fun handoffPath(chat: String, id: String, step: String): String {
        require(java.util.UUID.fromString(chat).toString() == chat)
        require(java.util.UUID.fromString(id).toString() == id)
        require(step in setOf("take", "park", "resume", "input", "frame", "check"))
        return "/v1/browser/handoffs/$id/$step"
    }

    internal suspend fun browserHandoffRequest(chat: String, id: String, step: String,
                                               viewer: String? = null, action: JSONObject? = null,
                                               frameId: String? = null, origin: String? = null): JSONObject {
        require(step != "frame")
        viewer?.let { require(java.util.UUID.fromString(it).toString() == it) }
        val json = JSONObject().put("chatId", chat)
        viewer?.let { json.put("viewerId", it) }
        action?.let { json.put("action", it) }
        frameId?.let {
            require(java.util.UUID.fromString(it).toString() == it)
            json.put("frameId", it)
        }
        origin?.let {
            require(BrowserOrigin.parse(it) != null)
            json.put("origin", it)
        }
        val bytes = json.toString().toByteArray(Charsets.UTF_8)
        require(bytes.size <= 8192)
        val request = Request.Builder().url(base + handoffPath(chat, id, step))
            .header("Authorization", "Bearer $token").post(object : RequestBody() {
                override fun contentType() = "application/json".toMediaType()
                override fun contentLength() = bytes.size.toLong()
                override fun isOneShot() = true
                override fun writeTo(sink: okio.BufferedSink) { sink.write(bytes) }
            }).build()
        return JSONObject(handoffBytes(request, "application/json", 8192).toString(Charsets.UTF_8))
    }

    /** The one opted-in browser handoff card, read exactly by its thread and id. */
    internal suspend fun browserHandoffCard(chat: String, id: String): JSONObject {
        require(canonicalUuid(chat) && canonicalUuid(id))
        val request = Request.Builder()
            .url("$base/v1/chat-actions/resolve?kind=browser-handoff&id=$id&threadId=$chat&include=browser-handoff")
            .header("Authorization", "Bearer $token").build()
        return JSONObject(handoffBytes(request, "application/json", 65536).toString(Charsets.UTF_8))
    }

    internal suspend fun browserHandoffFrame(chat: String, id: String, viewer: String): BrowserHandoffFrame {
        require(canonicalUuid(viewer))
        val request = Request.Builder()
            .url(base + handoffPath(chat, id, "frame") + "?chatId=" + chat)
            .header("Authorization", "Bearer $token")
            .header("X-Furby-Browser-Viewer", viewer)
            .build()
        var binding: Pair<String, BrowserOrigin>? = null
        val bytes = handoffBytes(request, "image/jpeg", 524288) { response ->
            binding = parseHandoffFrameHeaders(
                response.header(BrowserHandoffFrameHeader),
                response.header(BrowserHandoffOriginHeader),
            )
        }
        val (frameId, origin) = binding ?: throw BrowserHandoffWireError()
        return BrowserHandoffFrame(bytes, frameId, origin)
    }

    /**
     * The one machine code the browser handoff acts on, read from a small Furby JSON error body.
     * Anything else (another code, no Furby header, a redirect, a large or malformed body) is null.
     */
    private fun handoffErrorCode(response: Response): String? =
        runCatching {
            if (response.priorResponse != null || response.header("X-Furby-Protocol") != "1")
                return@runCatching null
            if (response.header("Content-Type")?.substringBefore(';') != "application/json")
                return@runCatching null
            val source = response.body.source()
            source.request(4097)
            if (source.buffer.size > 4096) return@runCatching null
            (JSONObject(source.buffer.readUtf8()).opt("code") as? String)
                ?.takeIf { it in BrowserHandoffErrorCodes }
        }.getOrNull()

    private suspend fun handoffBytes(request: Request, type: String, limit: Long,
                                     metadata: (Response) -> Unit = {}): ByteArray =
        withContext(Dispatchers.IO) {
            coroutineScope {
                val call = handoffClient.newCall(request)
                val guard = launch(Dispatchers.Default, start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                    try { kotlinx.coroutines.awaitCancellation() } finally { call.cancel() }
                }
                try {
                    call.execute().use { response ->
                        if (!response.isSuccessful || response.priorResponse != null)
                            throw ApiFailure(response.code, "Browser handoff is unavailable",
                                handoffErrorCode(response))
                        require(response.header("Content-Type")?.substringBefore(';') == type)
                        metadata(response)
                        val source = response.body.source()
                        source.request(limit + 1)
                        require(source.buffer.size <= limit)
                        source.readByteArray()
                    }
                } finally { guard.cancel() }
            }
        }

    suspend fun browserFrame(sessionId: String): ByteArray =
        withContext(Dispatchers.IO) {
            java.util.UUID.fromString(sessionId)
            val request =
                Request.Builder()
                    .url(base + "/v1/browser/frame?sessionId=" + sessionId)
                    .header("Authorization", "Bearer " + token)
                    .build()
            client.newCall(request).awaitResponse().use { response ->
                if (!response.isSuccessful)
                    throw failure(response, "Browser preview is unavailable")
                require(response.header("Content-Type") == "image/jpeg") {
                    "Unexpected browser frame"
                }
                val source =
                    response.body?.source() ?: throw IOException("Browser preview is unavailable")
                source.request(2L * 1024 * 1024 + 1)
                require(source.buffer.size <= 2L * 1024 * 1024) { "Browser preview is too large" }
                source.readByteArray()
            }
        }

    suspend fun appearanceBytes(id: String, original: Boolean = false): ByteArray =
        withContext(Dispatchers.IO) {
            require(id.matches(Regex("[a-f0-9-]{36}"))) { "Invalid image reference" }
            val request =
                Request.Builder()
                    .url(
                        base +
                            "/v1/appearance-images/" +
                            id +
                            if (original) "/original" else "/avatar"
                    )
                    .header("Authorization", "Bearer " + token)
                    .build()
            client.newCall(request).awaitResponse().use { response ->
                if (!response.isSuccessful) throw failure(response, "Image is unavailable")
                require(response.header("Content-Type") == "image/png") {
                    "Unsupported image response"
                }
                val source = response.body?.source() ?: throw IOException("Image is unavailable")
                source.request(maxResponseBytes + 1)
                if (source.buffer.size > maxResponseBytes)
                    throw IOException("Image exceeds the download limit")
                source.readByteArray()
            }
        }

    suspend fun events(after: Long, receive: suspend (JSONObject) -> Unit) =
        watchEvents(after, receive)

    suspend fun watchEvents(
        after: Long,
        receive: suspend (JSONObject) -> Unit,
        onOpen: suspend () -> Unit = {},
        heartbeat: suspend () -> Unit = {},
        channel: String = "foreground",
        replayBoundary: suspend (Long?) -> Unit = {},
    ): Unit = coroutineScope {
        require(channel in listOf("foreground", "background"))
        val request =
            Request.Builder()
                .url(base + "/v1/events?after=" + after)
                .header("Authorization", "Bearer " + token)
                .header("X-Furby-Event-Channel", channel)
                .build()
        val call = client.newCall(request)
        synchronized(streamLock) {
            streamCall?.cancel()
            streamCall = call
        }
        // Cancellation must close the body even after the response headers arrived.
        // Otherwise a blocked read survives its coroutine and leaks a server stream.
        suspendCancellableCoroutine<Unit> { completion ->
            completion.invokeOnCancellation { call.cancel() }
            launch(Dispatchers.IO) {
                try {
                    call.awaitResponse().use { response ->
                        if (!response.isSuccessful)
                            throw failure(response, "Live connection needs recovery")
                        replayBoundary(
                            eventReplayBoundary(response.header("X-Furby-Replay-Through"), after)
                        )
                        onOpen()
                        val source = response.body?.source() ?: throw IOException("No event stream")
                        while (!source.exhausted()) {
                            val line = source.readUtf8LineStrict(2L * 1024 * 1024)
                            if (line.startsWith("data: "))
                                receive(JSONObject(line.removePrefix("data: ")))
                            else if (line.startsWith(":")) heartbeat()
                        }
                    }
                    if (completion.isActive) completion.resume(Unit)
                } catch (error: Exception) {
                    if (completion.isActive) completion.resumeWithException(error)
                } finally {
                    call.cancel()
                    synchronized(streamLock) { if (streamCall === call) streamCall = null }
                }
            }
        }
    }

    fun closeStream() {
        synchronized(streamLock) {
            streamCall?.cancel()
            streamCall = null
        }
    }

    /**
     * Hardened client for the native desktop session wire: no proxy, redirect, retry or
     * authenticator follow-ups, and a bounded call time. Interceptors on [from] are kept so tests
     * can answer synthetically without any network. Every call gets its own dedicated connection
     * pool that keeps no idle connections, so a request never reuses a socket the server may
     * already have closed. The caller's pool is never touched.
     */
    internal fun desktopHttp(from: OkHttpClient = handoffClient): OkHttpClient =
        from.newBuilder()
            .connectionPool(ConnectionPool(0, 1, java.util.concurrent.TimeUnit.SECONDS))
            .proxy(java.net.Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .authenticator(Authenticator.NONE)
            .proxyAuthenticator(Authenticator.NONE)
            .callTimeout(15, java.util.concurrent.TimeUnit.SECONDS)
            .build()

    private val desktopClient by lazy { desktopHttp() }

    /**
     * Sends exactly one desktop session request and returns its strictly checked state. The base
     * must be a plain HTTPS origin. Only `take` carries a launch proof, in the body. The launch
     * nonce and [DesktopLaunchHeader] are never sent here. They belong to the isolated viewer
     * bootstrap. No retries. Failures are [DesktopSessionUnavailable] or [DesktopWireError],
     * with fixed messages and no server text, identifiers or causes.
     */
    internal suspend fun desktopSession(request: DesktopRequest): DesktopSessionState =
        desktopSession(request, desktopClient)

    internal suspend fun desktopSession(
        request: DesktopRequest,
        httpClient: OkHttpClient,
    ): DesktopSessionState {
        val fields = desktopPost(request.action.path, request.body(), httpClient)
        val reply = JSONObject()
        for ((k, v) in fields) reply.put(k, v)
        return parseDesktopReply(request, reply)
    }

    /**
     * Read-only discovery for the eligible paired device. [requestId] is fresh for this
     * lookup; the caller need not know earlier ids. Body is only {requestId}, with no proof.
     * Returns the canonical ids only for the exact flat reply with an exact requestId echo and
     * state "abandonable". No eligible recovery gives DesktopSessionUnavailable(409). This never
     * abandons anything; the caller must choose Abandon explicitly. Same transport guarantees
     * as [desktopSession]: one request, no retries, fixed cause-free errors.
     */
    internal suspend fun desktopRecovery(
        requestId: String,
        httpClient: OkHttpClient = desktopClient,
    ): DesktopSessionIds {
        if (!desktopUuidV4(requestId)) throw DesktopWireError()
        val fields =
            desktopPost("/v1/desktop/recovery", JSONObject().put("requestId", requestId), httpClient)
        if (fields["requestId"] != requestId || fields["state"] != "abandonable") throw DesktopWireError()
        return DesktopSessionIds.of(
            fields.getValue("chatId"),
            fields.getValue("handoffId"),
            fields.getValue("takeoverId"),
        )
    }

    internal suspend fun ownerDesktop(
        request: OwnerDesktopRequest,
        httpClient: OkHttpClient = desktopClient,
    ): OwnerDesktopReply {
        request.markSent()
        val fields = desktopPost(request.action.path, request.body(), httpClient, ownerOnly = true)
        return request.verify(fields)
    }

    /** One strict desktop POST: HTTPS origin, valid bearer, bounded body, exact flat reply. */
    private suspend fun desktopPost(
        path: String,
        body: JSONObject,
        httpClient: OkHttpClient,
        ownerOnly: Boolean = false,
    ): Map<String, String> {
        val origin = desktopOrigin(base) ?: throw DesktopSessionUnavailable(0)
        val bearer = token
        if (!desktopBearer(bearer)) throw DesktopSessionUnavailable(0)
        val bytes = body.toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > 4096) throw DesktopWireError()
        val http =
            Request.Builder()
                .url(origin + path)
                .header("Authorization", "Bearer $bearer")
                .header("Accept", "application/json")
                .post(
                    object : RequestBody() {
                        override fun contentType() = "application/json".toMediaType()

                        override fun contentLength() = bytes.size.toLong()

                        override fun isOneShot() = true

                        override fun writeTo(sink: okio.BufferedSink) {
                            sink.write(bytes)
                        }
                    }
                )
                .build()
        // Rethrow fresh, cause-free errors in the calling context so coroutine stack-trace
        // recovery never attaches a copied cause. Cancellation passes through untouched.
        val text =
            try {
                desktopBytes(desktopHttp(httpClient), http)
            } catch (e: DesktopSessionUnavailable) {
                throw DesktopSessionUnavailable(e.status)
            } catch (_: DesktopWireError) {
                throw DesktopWireError()
            }
        return desktopFlatReply(text, ownerOnly) ?: throw DesktopWireError()
    }

    private suspend fun desktopBytes(httpClient: OkHttpClient, request: Request): String =
        withContext(Dispatchers.IO) {
            coroutineScope {
                val call = httpClient.newCall(request)
                val guard =
                    launch(Dispatchers.Default, start = kotlinx.coroutines.CoroutineStart.UNDISPATCHED) {
                        try {
                            kotlinx.coroutines.awaitCancellation()
                        } finally {
                            call.cancel()
                        }
                    }
                try {
                    call.execute().use { response ->
                        if (response.code != 200 || response.priorResponse != null)
                            throw DesktopSessionUnavailable(response.code)
                        if (response.header("Content-Type")?.substringBefore(';')?.trim() != "application/json")
                            throw DesktopWireError()
                        val source = response.body.source()
                        source.request(4097)
                        if (source.buffer.size > 4096) throw DesktopWireError()
                        val raw = source.readByteArray()
                        try {
                            Charsets.UTF_8.newDecoder()
                                .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                                .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
                                .decode(java.nio.ByteBuffer.wrap(raw))
                                .toString()
                        } catch (_: java.nio.charset.CharacterCodingException) {
                            throw DesktopWireError()
                        }
                    }
                } catch (e: IOException) {
                    if (coroutineContext[kotlinx.coroutines.Job]?.isActive == false)
                        throw java.util.concurrent.CancellationException("Desktop session cancelled")
                    if (e is DesktopSessionUnavailable) throw e
                    throw DesktopSessionUnavailable(0)
                } finally {
                    guard.cancel()
                }
            }
        }

    /** An intermediary's opaque 401/403 is a route failure, not a device revocation. */
    private fun failure(
        response: Response,
        fallback: String,
        parsed: JSONObject? = null,
    ): IOException {
        val json =
            parsed ?: runCatching { JSONObject(response.peekBody(65536).string()) }.getOrNull()
        val message = (json?.opt("error") as? String)?.takeIf { it.isNotBlank() }
        if (
            response.code in listOf(401, 403) &&
                (response.header("X-Furby-Protocol") != "1" || message == null)
        )
            return IOException(
                "The server route could not confirm access. Your pairing is kept while reconnecting."
            )
        return ApiFailure(
            response.code,
            message ?: fallback,
            json?.optionalText("code"),
            response.header("X-Furby-Protocol") == "1" && message != null,
        )
    }
}
