package app.furby.android

import java.util.UUID
import org.json.JSONObject

data class ConnectionOperation(
    val id: String,
    val connectionId: String,
    val kind: String,
    val status: String,
    val reason: String?,
    val manifest: JSONObject?,
    val prompt: ProviderPrompt?,
    val url: String?,
) {
    val active
        get() = status == "running"

    companion object {
        fun from(j: JSONObject) =
            ConnectionOperation(
                j.getString("id"),
                j.getString("connectionId"),
                j.getString("kind"),
                j.getString("status"),
                j.optionalText("reason"),
                j.optJSONObject("manifest"),
                j.optJSONObject("prompt")?.let(ProviderPrompt::from),
                j.optJSONObject("link")?.getString("url"),
            )
    }
}

data class ConnectionInfo(
    val id: String,
    val name: String,
    val revision: Int,
    val status: String,
    val config: JSONObject,
    val hash: String,
    val access: JSONObject?,
    val operation: ConnectionOperation?,
) {
    companion object {
        fun from(j: JSONObject) =
            ConnectionInfo(
                j.getString("id"),
                j.getString("name"),
                j.getInt("revision"),
                j.getString("status"),
                j.getJSONObject("config"),
                j.getString("configHash"),
                j.optJSONObject("access"),
                j.optJSONObject("latestOperation")?.let(ConnectionOperation::from),
            )
    }
}

data class ConnectionChange(
    val method: String,
    val path: String,
    val body: String,
    val label: String,
    val connectionId: String?,
    val kind: String,
) {
    fun json() =
        JSONObject()
            .put("method", method)
            .put("path", path)
            .put("body", body)
            .put("label", label)
            .put("connectionId", connectionId)
            .put("kind", kind)
            .toString()

    companion object {
        fun from(raw: String): ConnectionChange {
            val j = JSONObject(raw)
            val method = j.getString("method")
            val path = j.getString("path")
            val id = j.optionalText("connectionId")
            val kind = j.getString("kind")
            val body = JSONObject(j.getString("body"))
            UUID.fromString(body.getString("requestKey"))
            require(body.getInt("revision") >= 0)
            require(!protectedAuthInput(body.toString()))
            if (id != null) require(UUID.fromString(id).toString() == id)
            require(
                when (kind) {
                    "save" ->
                        if (id == null)
                            method == "POST" &&
                                (path == "/v1/connections" ||
                                    Regex("/v1/chat-connection-requests/[a-f0-9-]{36}/save")
                                        .matches(path))
                        else method == "PATCH" && path == "/v1/connections/$id"
                    "import" -> id == null && method == "POST" && path == "/v1/connections"
                    "access" ->
                        id != null && method == "PUT" && path == "/v1/connections/$id/access"
                    "disable",
                    "remove" ->
                        id != null &&
                            method == "POST" &&
                            path == "/v1/connections/$id/actions" &&
                            body.getString("action") == kind
                    "discover",
                    "login",
                    "logout" ->
                        id != null &&
                            method == "POST" &&
                            path == "/v1/connections/$id/operations" &&
                            body.getString("kind") == kind
                    else -> false
                }
            )
            return ConnectionChange(
                method,
                path,
                j.getString("body"),
                j.getString("label"),
                id,
                kind,
            )
        }
    }
}
