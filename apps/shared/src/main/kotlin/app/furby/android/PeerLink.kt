package app.furby.android

import org.json.JSONArray
import org.json.JSONObject

data class PeerLink(
    val id: String,
    val senderId: String,
    val recipientId: String,
    val parentId: String?,
    val revision: Int,
    val status: String,
    val purpose: String,
    val sourceKinds: List<String>,
    val artifactVersionIds: List<String>,
    val ownerNote: String,
    val expiresAt: Long?,
    val maxHops: Int,
    val maxMessages: Int,
    val maxSeconds: Int,
    val maxToolCalls: Int,
    val maxOutputTokens: Int,
    val allowCompanionAllocation: Boolean,
) {
    fun draft() =
        PeerDraft(
            senderId,
            recipientId,
            purpose,
            sourceKinds,
            artifactVersionIds,
            ownerNote,
            expiresAt,
            maxHops,
            maxMessages,
            maxSeconds,
            maxToolCalls,
            maxOutputTokens,
            allowCompanionAllocation,
            id,
            revision,
            parentId,
        )

    companion object {
        fun from(j: JSONObject) =
            PeerLink(
                j.getString("id"),
                j.getString("senderId"),
                j.getString("recipientId"),
                j.optionalText("parentId"),
                j.getInt("revision"),
                j.getString("status"),
                j.getString("purpose"),
                j.getJSONArray("sourceKinds").strings(),
                j.getJSONArray("artifactVersionIds").strings(),
                j.getString("ownerNote"),
                if (j.isNull("expiresAt")) null else j.getLong("expiresAt"),
                j.getInt("maxHops"),
                j.getInt("maxMessages"),
                j.getInt("maxSeconds"),
                j.getInt("maxToolCalls"),
                j.getInt("maxOutputTokens"),
                j.getBoolean("allowCompanionAllocation"),
            )
    }
}

data class PeerDraft(
    val senderId: String,
    val recipientId: String = "",
    val purpose: String = "",
    val sourceKinds: List<String> = listOf("owner-request"),
    val artifactVersionIds: List<String> = emptyList(),
    val ownerNote: String = "",
    val expiresAt: Long? = null,
    val maxHops: Int = 2,
    val maxMessages: Int = 2,
    val maxSeconds: Int = 120,
    val maxToolCalls: Int = 4,
    val maxOutputTokens: Int = 1024,
    val allowCompanionAllocation: Boolean = false,
    val id: String? = null,
    val revision: Int? = null,
    val parentId: String? = null,
) {
    fun fields() =
        JSONObject()
            .put("purpose", purpose.trim())
            .put("sourceKinds", JSONArray(sourceKinds))
            .put("artifactVersionIds", JSONArray(artifactVersionIds))
            .put("ownerNote", ownerNote.trim())
            .put("expiresAt", expiresAt ?: JSONObject.NULL)
            .put("maxHops", maxHops)
            .put("maxMessages", maxMessages)
            .put("maxSeconds", maxSeconds)
            .put("maxToolCalls", maxToolCalls)
            .put("maxOutputTokens", maxOutputTokens)
            .put("allowCompanionAllocation", allowCompanionAllocation)

    fun json() =
        fields()
            .put("senderId", senderId)
            .put("recipientId", recipientId)
            .put("id", id)
            .put("revision", revision)
            .put("parentId", parentId)

    fun problem(agents: List<Agent>, now: Long = System.currentTimeMillis()): String? =
        when {
            agents.none { it.id == senderId && it.status == "active" } ->
                "Restore and resume the sender first."
            recipientId == senderId ||
                agents.none { it.id == recipientId && it.status == "active" } ->
                "Choose a different, active recipient."
            purpose.trim().isEmpty() || purpose.length > 240 ->
                "Add a purpose up to 240 characters."
            sourceKinds.isEmpty() ||
                sourceKinds.distinct().size != sourceKinds.size ||
                sourceKinds.any { it !in listOf("owner-request", "task-brief") } ->
                "Choose at least one source."
            ownerNote.length > 2000 -> "Keep the shared note within 2,000 characters."
            artifactVersionIds.size > 3 ||
                artifactVersionIds.distinct().size != artifactVersionIds.size ->
                "Choose up to three different file versions."
            expiresAt != null && (expiresAt <= now || expiresAt > now + 366L * 86400000) ->
                "Choose a future expiry within one year."
            maxHops !in 2..12 ||
                maxMessages !in 2..20 ||
                maxSeconds !in 10..900 ||
                maxToolCalls !in 1..32 -> "Choose limits within the supported range."
            else -> null
        }

    companion object {
        fun from(j: JSONObject) =
            PeerDraft(
                j.getString("senderId"),
                j.getString("recipientId"),
                j.getString("purpose"),
                j.getJSONArray("sourceKinds").strings(),
                j.getJSONArray("artifactVersionIds").strings(),
                j.getString("ownerNote"),
                if (j.isNull("expiresAt")) null else j.getLong("expiresAt"),
                j.getInt("maxHops"),
                j.getInt("maxMessages"),
                j.getInt("maxSeconds"),
                j.getInt("maxToolCalls"),
                j.getInt("maxOutputTokens"),
                j.getBoolean("allowCompanionAllocation"),
                j.optionalText("id"),
                if (j.isNull("revision")) null else j.getInt("revision"),
                j.optionalText("parentId"),
            )
    }
}

internal fun JSONArray.strings() = (0 until length()).map { getString(it) }

data class PeerReview(
    val draft: PeerDraft,
    val files: List<ArtifactRecord>,
    val previous: PeerLink? = null,
)

data class PeerMutation(
    val profileId: String,
    val method: String,
    val path: String,
    val body: String,
    val draft: PeerDraft,
) {
    fun json() =
        JSONObject()
            .put("profileId", profileId)
            .put("method", method)
            .put("path", path)
            .put("body", body)
            .put("draft", draft.json())
            .toString()

    companion object {
        fun from(value: String): PeerMutation {
            val j = JSONObject(value)
            return PeerMutation(
                j.getString("profileId"),
                j.getString("method"),
                j.getString("path"),
                j.getString("body"),
                PeerDraft.from(j.getJSONObject("draft")),
            )
        }
    }
}
