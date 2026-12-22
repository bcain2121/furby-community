package app.furby.android

import java.util.UUID
import org.json.JSONObject

data class ProviderInfo(
    val id: String,
    val name: String,
    val configured: Boolean,
    val source: String?,
    val storedType: String?,
    val methods: List<String>,
    val models: Int,
) {
    companion object {
        fun from(j: JSONObject) =
            ProviderInfo(
                j.getString("id"),
                j.getString("name"),
                j.getBoolean("configured"),
                j.optionalText("source"),
                j.optionalText("storedType"),
                j.getJSONArray("methods").let { a -> (0 until a.length()).map { a.getString(it) } },
                j.getInt("chatModels"),
            )
    }
}

data class ProviderPrompt(
    val id: String,
    val type: String,
    val message: String,
    val options: List<Pair<String, String>>,
) {
    companion object {
        fun from(j: JSONObject) =
            ProviderPrompt(
                j.getString("id"),
                j.getString("type"),
                j.getString("message"),
                j.optJSONArray("options")
                    ?.items { it.getString("id") to it.getString("label") }
                    .orEmpty(),
            )
    }
}

data class ProviderSetup(
    val id: String,
    val providerId: String,
    val operation: String,
    val method: String?,
    val status: String,
    val expiresAt: Long,
    val refreshNeeded: Boolean,
    val prompt: ProviderPrompt?,
    val url: String?,
    val code: String?,
    val reason: String?,
) {
    val active
        get() = status in listOf("starting", "running", "waiting")

    companion object {
        fun from(j: JSONObject) =
            ProviderSetup(
                j.getString("id"),
                j.getString("providerId"),
                j.getString("operation"),
                j.optionalText("method"),
                j.getString("status"),
                j.getLong("expiresAt"),
                j.getBoolean("refreshNeeded"),
                j.optJSONObject("prompt")?.let(ProviderPrompt::from),
                j.optJSONObject("link")?.getString("url"),
                j.optJSONObject("link")?.optionalText("userCode"),
                j.optionalText("reason"),
            )
    }
}

data class ProviderTestResult(
    val id: String,
    val providerId: String,
    val model: String,
    val status: String,
    val inputTokens: Long,
    val outputTokens: Long,
) {
    companion object {
        fun from(j: JSONObject) =
            ProviderTestResult(
                j.getString("id"),
                j.getString("providerId"),
                j.getString("model"),
                j.getString("status"),
                j.getLong("inputTokens"),
                j.getLong("outputTokens"),
            )
    }
}

/**
 * Non-secret reviewed operation only. No key, callback, auth URL or device code is persisted here.
 */
data class ProviderChange(
    val providerId: String,
    val name: String,
    val operation: String,
    val method: String?,
    val requestKey: String,
) {
    fun body() =
        JSONObject()
            .put("providerId", providerId)
            .put("operation", operation)
            .put("requestKey", requestKey)
            .apply { if (operation == "login") put("method", method) }

    fun json() = JSONObject().put("name", name).put("body", body()).toString()

    companion object {
        fun from(raw: String): ProviderChange {
            val j = JSONObject(raw)
            val b = j.getJSONObject("body")
            val op = b.getString("operation")
            val method = b.optionalText("method")
            require(
                op in listOf("login", "logout") &&
                    ((op == "login" && method in listOf("api_key", "oauth")) ||
                        (op == "logout" && method == null))
            )
            require(b.length() == if (op == "login") 4 else 3)
            val id = b.getString("providerId")
            require(id.matches(Regex("[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}")))
            val key = b.getString("requestKey")
            require(UUID.fromString(key).toString() == key)
            return ProviderChange(id, j.getString("name"), op, method, key)
        }
    }
}
