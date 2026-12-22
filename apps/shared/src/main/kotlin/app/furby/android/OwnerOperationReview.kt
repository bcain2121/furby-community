package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import java.security.MessageDigest
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/*
 * Client reading of servers/shared/src/app/owner-tool-operation-contracts.ts (4527ac8). Approval of
 * an owner operation needs this full canonical review, verified against the request's exact
 * operation reference and its SHA-256, never the reference alone.
 */

private fun opId(value: String) = value.also {
    require(it.length == 36 && UUID.fromString(it).toString() == it.lowercase())
}

private fun opHash(value: String) = value.also { require(Regex("^[a-f0-9]{64}$").matches(it)) }

private fun opRevision(value: Int) = value.also { require(it > 0) }

private fun absolutePath(value: String) = value.also {
    require(it.length in 1..4096 && it.startsWith("/") && '\u0000' !in it)
}

/** The keys present are exactly the required ones plus any of the optional ones. */
private fun JSONObject.keysWithin(required: Set<String>, optional: Set<String> = emptySet()) =
    also {
        val present = keys().asSequence().toSet()
        require(present.containsAll(required) && (required + optional).containsAll(present))
    }

/** Stable sorted-key JSON, used only to compare two parsed values. */
internal fun canonicalJson(value: Any?): String =
    when (value) {
        null,
        JSONObject.NULL -> "null"
        is JSONObject ->
            value.keys().asSequence().sorted().joinToString(",", "{", "}") {
                JSONObject.quote(it) + ":" + canonicalJson(value.opt(it))
            }
        is JSONArray ->
            (0 until value.length()).joinToString(",", "[", "]") { canonicalJson(value.opt(it)) }
        is String -> JSONObject.quote(value)
        else -> value.toString()
    }

internal fun sha256Hex(text: String) =
    MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8)).joinToString("") {
        "%02x".format(it)
    }

data class OwnerEnvironmentRef(val entryId: String, val revision: Int)

data class OwnerFileSnapshot(val exists: Boolean, val sha256: String?, val bytes: Int)

data class OwnerEdit(val oldText: String, val newText: String)

sealed interface OwnerOperationPayload {
    val kind: String

    companion object {
        private fun environment(a: JSONArray) =
            a.items {
                    it.keysWithin(setOf("entryId", "revision"))
                    OwnerEnvironmentRef(
                        opId(it.getString("entryId")),
                        opRevision(it.getInt("revision")),
                    )
                }
                .also { require(it.size <= 8) }

        private fun snapshot(j: JSONObject) =
            j.keysWithin(setOf("exists", "sha256", "bytes")).let {
                OwnerFileSnapshot(
                    it.getBoolean("exists"),
                    if (it.isNull("sha256")) null else opHash(it.getString("sha256")),
                    it.getInt("bytes").also { b -> require(b >= 0) },
                )
            }

        fun from(j: JSONObject): OwnerOperationPayload =
            when (j.getString("kind")) {
                "shell" -> {
                    j.keysWithin(
                        setOf("kind", "command", "cwd", "environmentKeys", "timeoutSeconds")
                    )
                    OwnerShell(
                        j.getString("command").also { require(it.length in 1..16384) },
                        absolutePath(j.getString("cwd")),
                        environment(j.getJSONArray("environmentKeys")),
                        j.getInt("timeoutSeconds").also { require(it in 1..60) },
                    )
                }
                "host-read" -> {
                    j.keysWithin(setOf("kind", "path", "expected"), setOf("offset", "limit"))
                    OwnerHostRead(
                        absolutePath(j.getString("path")),
                        snapshot(j.getJSONObject("expected")),
                        if (j.has("offset")) j.getInt("offset").also { require(it > 0) } else null,
                        if (j.has("limit")) j.getInt("limit").also { require(it in 1..10000) }
                        else null,
                    )
                }
                "host-edit" -> {
                    j.keysWithin(setOf("kind", "path", "expected", "edits"))
                    OwnerHostEdit(
                        absolutePath(j.getString("path")),
                        snapshot(j.getJSONObject("expected")),
                        j.getJSONArray("edits")
                            .items {
                                it.keysWithin(setOf("oldText", "newText"))
                                OwnerEdit(
                                    it.getString("oldText").also { t ->
                                        require(t.length in 1..131072)
                                    },
                                    it.getString("newText").also { t ->
                                        require(t.length <= 131072)
                                    },
                                )
                            }
                            .also { require(it.size in 1..32) },
                    )
                }
                "host-write" -> {
                    j.keysWithin(setOf("kind", "path", "expected", "content"))
                    OwnerHostWrite(
                        absolutePath(j.getString("path")),
                        snapshot(j.getJSONObject("expected")),
                        j.getString("content").also { require(it.length <= 131072) },
                    )
                }
                "mcp" -> {
                    j.keysWithin(
                        setOf(
                            "kind",
                            "connectionId",
                            "connectionRevision",
                            "configHash",
                            "server",
                            "tool",
                            "toolFingerprint",
                            "inputSchema",
                            "arguments",
                            "environmentKeys",
                        )
                    )
                    OwnerMcp(
                        opId(j.getString("connectionId")),
                        opRevision(j.getInt("connectionRevision")),
                        opHash(j.getString("configHash")),
                        j.getString("server").also { require(it.length in 1..100) },
                        j.getString("tool").also { require(it.length in 1..200) },
                        opHash(j.getString("toolFingerprint")),
                        j.opt("inputSchema").also { require(it != null) },
                        j.getJSONObject("arguments"),
                        environment(j.getJSONArray("environmentKeys")),
                    )
                }
                else -> throw IllegalArgumentException("Unsupported owner operation")
            }
    }
}

data class OwnerShell(
    val command: String,
    val cwd: String,
    val environmentKeys: List<OwnerEnvironmentRef>,
    val timeoutSeconds: Int,
) : OwnerOperationPayload {
    override val kind = "shell"
}

data class OwnerHostRead(
    val path: String,
    val expected: OwnerFileSnapshot,
    val offset: Int?,
    val limit: Int?,
) : OwnerOperationPayload {
    override val kind = "host-read"
}

data class OwnerHostEdit(
    val path: String,
    val expected: OwnerFileSnapshot,
    val edits: List<OwnerEdit>,
) : OwnerOperationPayload {
    override val kind = "host-edit"
}

data class OwnerHostWrite(val path: String, val expected: OwnerFileSnapshot, val content: String) :
    OwnerOperationPayload {
    override val kind = "host-write"
}

data class OwnerMcp(
    val connectionId: String,
    val connectionRevision: Int,
    val configHash: String,
    val server: String,
    val tool: String,
    val toolFingerprint: String,
    val inputSchema: Any,
    val arguments: JSONObject,
    val environmentKeys: List<OwnerEnvironmentRef>,
) : OwnerOperationPayload {
    override val kind = "mcp"
}

/** A canonical review, verified for one exact capability request revision. */
data class OwnerOperationReview(
    val requestId: String,
    val requestRevision: Int,
    val requestReviewHash: String,
    val payload: OwnerOperationPayload,
) {
    companion object {
        /** Throws unless the review is exactly the operation this request names. */
        fun verify(j: JSONObject, request: TaskCapabilityRequest): OwnerOperationReview {
            val op = request.resource as CapabilityOwnerOperation
            j.keysWithin(
                setOf(
                    "operationId",
                    "operationRevision",
                    "operationHash",
                    "operationKind",
                    "reviewRef",
                    "taskId",
                    "threadId",
                    "agentId",
                    "payload",
                    "canonicalJson",
                    "hashAlgorithm",
                )
            )
            require(
                j.getString("hashAlgorithm") == "sha256-canonical-json-v1" &&
                    j.getString("operationId") == op.operationId &&
                    j.getInt("operationRevision") == op.operationRevision &&
                    j.getString("operationHash") == op.operationHash &&
                    j.getString("operationKind") == op.operationKind &&
                    j.getString("reviewRef") == op.reviewRef &&
                    j.getString("taskId") == request.taskId &&
                    j.getString("threadId") == request.threadId &&
                    j.getString("agentId") == request.agentId
            )
            val text = j.getString("canonicalJson").also { require(it.length <= 262144) }
            // The hash covers this exact string; what is shown is parsed from that same string.
            require(sha256Hex(text) == op.operationHash)
            val hashed = JSONObject(text).keysWithin(setOf("version", "payload"))
            require(hashed.getString("version") == "owner-operation-v1")
            val shown = hashed.getJSONObject("payload")
            require(canonicalJson(shown) == canonicalJson(j.getJSONObject("payload")))
            val payload = OwnerOperationPayload.from(shown)
            require(payload.kind == op.operationKind)
            return OwnerOperationReview(request.id, request.revision, request.reviewHash, payload)
        }
    }

    fun matches(request: TaskCapabilityRequest) =
        requestId == request.id &&
            requestRevision == request.revision &&
            requestReviewHash == request.reviewHash
}

@Composable
private fun OwnerField(label: String, value: String, code: Boolean = false) {
    Text(label, color = Stone, style = MaterialTheme.typography.labelSmall)
    Text(
        value,
        style =
            if (code) MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace)
            else MaterialTheme.typography.bodySmall,
    )
}

private fun snapshotText(s: OwnerFileSnapshot) =
    if (!s.exists) "File must not exist yet"
    else "Must currently be ${s.bytes} bytes · sha256 ${s.sha256 ?: "unknown"}"

private fun environmentText(keys: List<OwnerEnvironmentRef>) =
    if (keys.isEmpty()) "None"
    else keys.joinToString("\n") { "Saved key ${it.entryId} · version ${it.revision}" }

/** Every field of the exact operation, in full; nothing is summarized. */
@Composable
internal fun OwnerOperationDetails(payload: OwnerOperationPayload) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        when (payload) {
            is OwnerShell -> {
                OwnerField("Command", payload.command, code = true)
                OwnerField("Working folder", payload.cwd, code = true)
                OwnerField("Saved keys provided", environmentText(payload.environmentKeys))
                OwnerField("Time limit", "${payload.timeoutSeconds} s")
            }
            is OwnerHostRead -> {
                OwnerField("Read file", payload.path, code = true)
                OwnerField("Expected file", snapshotText(payload.expected))
                payload.offset?.let { OwnerField("From line", it.toString()) }
                payload.limit?.let { OwnerField("Up to lines", it.toString()) }
            }
            is OwnerHostEdit -> {
                OwnerField("Edit file", payload.path, code = true)
                OwnerField("Expected file", snapshotText(payload.expected))
                payload.edits.forEachIndexed { i, e ->
                    OwnerField("Change ${i + 1} · replace", e.oldText, code = true)
                    OwnerField(
                        "Change ${i + 1} · with",
                        e.newText.ifEmpty { "(nothing)" },
                        code = true,
                    )
                }
            }
            is OwnerHostWrite -> {
                OwnerField("Write file", payload.path, code = true)
                OwnerField("Expected file", snapshotText(payload.expected))
                OwnerField(
                    "Full new content",
                    payload.content.ifEmpty { "(empty file)" },
                    code = true,
                )
            }
            is OwnerMcp -> {
                OwnerField("MCP server · tool", "${payload.server} · ${payload.tool}", code = true)
                OwnerField(
                    "Connection",
                    "${payload.connectionId} · version ${payload.connectionRevision}\n" +
                        "config ${payload.configHash}\ntool ${payload.toolFingerprint}",
                    code = true,
                )
                OwnerField(
                    "Input schema",
                    (payload.inputSchema as? JSONObject)?.toString(2)
                        ?: canonicalJson(payload.inputSchema),
                    code = true,
                )
                OwnerField("Arguments", payload.arguments.toString(2), code = true)
                OwnerField("Saved keys provided", environmentText(payload.environmentKeys))
            }
        }
    }
}
