package app.furby.android

import org.json.JSONObject

data class WorkspaceGrant(
    val id: String,
    val agentId: String,
    val resourceAgentId: String,
    val parentId: String?,
    val path: String,
    val scope: String,
    val operations: List<String>,
    val maxBytes: Int,
    val expiresAt: Long?,
    val delegableTo: List<String>,
    val status: String,
    val revision: Int,
) {
    companion object {
        fun from(j: JSONObject): WorkspaceGrant {
            val operations = j.getJSONArray("operations")
            val delegates = j.getJSONArray("delegableTo")
            return WorkspaceGrant(
                j.getString("id"),
                j.getString("agentId"),
                j.getString("resourceAgentId"),
                j.optionalText("parentId"),
                j.getString("path"),
                j.getString("scope"),
                (0 until operations.length()).map { operations.getString(it) },
                j.getInt("maxBytes"),
                if (j.isNull("expiresAt")) null else j.getLong("expiresAt"),
                (0 until delegates.length()).map { delegates.getString(it) },
                j.getString("status"),
                j.getInt("revision"),
            )
        }
    }
}

data class FileEffect(
    val id: String,
    val runId: String,
    val agentId: String,
    val path: String,
    val status: String,
    val error: String?,
    val reconciled: Boolean,
) {
    companion object {
        fun from(j: JSONObject) =
            FileEffect(
                j.getString("id"),
                j.getString("runId"),
                j.getString("agentId"),
                j.getString("path"),
                j.getString("status"),
                j.optionalText("error"),
                j.optJSONObject("result")?.optBoolean("reconciled") ?: false,
            )
    }
}
