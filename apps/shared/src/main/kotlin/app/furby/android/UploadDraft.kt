package app.furby.android

import org.json.JSONArray
import org.json.JSONObject

data class UploadDraft(
    val key: String,
    val agentId: String,
    val threadId: String,
    val name: String,
    val mime: String,
    val bytes: Long,
    val sha256: String,
) {
    fun json() =
        JSONObject()
            .put("requestKey", key)
            .put("agentId", agentId)
            .put("threadId", threadId)
            .put("name", name)
            .put("mime", mime)
            .put("bytes", bytes)
            .put("sha256", sha256)

    companion object {
        fun from(j: JSONObject) =
            UploadDraft(
                j.getString("requestKey"),
                j.getString("agentId"),
                j.getString("threadId"),
                j.getString("name"),
                j.getString("mime"),
                j.getLong("bytes"),
                j.getString("sha256"),
            )
    }
}
