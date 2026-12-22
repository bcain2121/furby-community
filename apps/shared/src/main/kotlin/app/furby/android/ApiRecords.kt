package app.furby.android

import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal fun apiRecordId(value: String): String {
    require(runCatching { UUID.fromString(value).toString() == value }.getOrDefault(false)) {
        "Invalid record reference"
    }
    return value
}

private const val BrowserHandoffRunKey = "browser-handoff:"

/**
 * A run's requestKey only reconciles this device's own UUID sends. The server's browser-handoff
 * Resume continuation uses `browser-handoff:<id>`; it is accepted but never treated as a send key.
 */
internal fun runSendKey(value: String): String? =
    if (value.startsWith(BrowserHandoffRunKey)) {
        apiRecordId(value.removePrefix(BrowserHandoffRunKey))
        null
    } else apiRecordId(value)

internal fun JSONObject.positiveRecordInt(key: String, maximum: Int = Int.MAX_VALUE): Int {
    val value = get(key)
    require(
        value is Number &&
            value.toDouble().isFinite() &&
            value.toDouble() == value.toLong().toDouble() &&
            value.toLong() in 1..maximum.toLong()
    ) {
        "Invalid numeric record field"
    }
    return value.toInt()
}

enum class IdentityKind(val wire: String) {
    MainCompanion("companion"),
    Minion("minion");

    companion object {
        fun fromWire(value: String) =
            entries.firstOrNull { it.wire == value }
                ?: throw IllegalArgumentException("Unsupported identity role")
    }
}

enum class IdentityStatus(val wire: String?) {
    Active("active"),
    Paused("paused"),
    Archived("archived"),
    Unknown(null);

    companion object {
        fun fromWire(value: String) = entries.firstOrNull { it.wire == value } ?: Unknown
    }
}

enum class RunStatus(val wire: String?) {
    Queued("queued"),
    Running("running"),
    CancelRequested("cancel_requested"),
    Completed("completed"),
    Failed("failed"),
    Cancelled("cancelled"),
    Interrupted("interrupted"),
    Unknown(null);

    val active
        get() = this == Queued || this == Running || this == CancelRequested

    companion object {
        fun fromWire(value: String) = entries.firstOrNull { it.wire == value } ?: Unknown
    }
}

data class MessageVoiceSource(
    val id: String,
    val revision: Int,
    val durationMs: Int,
    val provider: String,
    val model: String,
    val audioAvailable: Boolean = false,
) {
    init {
        apiRecordId(id)
        require(revision > 0 && durationMs in 1..120_000)
    }

    companion object {
        fun from(json: JSONObject): MessageVoiceSource {
            require(!json.has("audioAvailable") || json.get("audioAvailable") is Boolean) {
                "Invalid voice availability"
            }
            return MessageVoiceSource(
                apiRecordId(json.getString("id")),
                json.positiveRecordInt("revision"),
                json.positiveRecordInt("durationMs", 120_000),
                json.getString("provider"),
                json.getString("model"),
                json.optBoolean("audioAvailable"),
            )
        }
    }
}

/** Display data only. A saved assignment never supplies tool or navigation authority. */
data class PeerAssignmentSummary(val instruction: String, val hasReplies: Boolean) {
    val displayText
        get() =
            instruction +
                if (hasReplies)
                    "\n\nSaved peer replies are ready. Open Coordination to inspect them."
                else ""

    companion object {
        fun fromText(value: String): PeerAssignmentSummary? = runCatching {
            require(value.length <= 128_000)
            val json = JSONObject(value)
            require(!json.has("replies") || json.get("replies") is JSONArray)
            PeerAssignmentSummary(
                json.getString("instruction"),
                (json.optJSONArray("replies")?.length() ?: 0) > 0,
            )
        }
            .getOrNull()
    }
}
