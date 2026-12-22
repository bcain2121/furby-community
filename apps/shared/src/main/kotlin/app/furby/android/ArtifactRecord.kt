package app.furby.android

import org.json.JSONObject

data class ArtifactRecord(
    val id: String,
    val artifactId: String,
    val agentId: String,
    val revision: Int,
    val latestRevision: Int,
    val name: String,
    val mime: String,
    val category: String,
    val bytes: Long,
    val sha256: String,
    val source: String,
    val threadId: String,
    val runId: String?,
    val taskId: String?,
    val sourceTitle: String,
    val preview: String,
    val availability: String,
    val createdAt: String,
) {
    val available
        get() = availability == "available"

    fun json() =
        JSONObject()
            .put("id", id)
            .put("artifactId", artifactId)
            .put("agentId", agentId)
            .put("revision", revision)
            .put("latestRevision", latestRevision)
            .put("name", name)
            .put("mime", mime)
            .put("category", category)
            .put("bytes", bytes)
            .put("sha256", sha256)
            .put("source", source)
            .put("threadId", threadId)
            .put("runId", runId)
            .put("taskId", taskId)
            .put("sourceTitle", sourceTitle)
            .put("preview", preview)
            .put("availability", availability)
            .put("createdAt", createdAt)

    companion object {
        fun from(j: JSONObject) =
            ArtifactRecord(
                j.getString("id"),
                j.getString("artifactId"),
                j.getString("agentId"),
                j.getInt("revision"),
                j.getInt("latestRevision"),
                j.getString("name"),
                j.getString("mime"),
                j.getString("category"),
                j.getLong("bytes"),
                j.getString("sha256"),
                j.getString("source"),
                j.getString("threadId"),
                j.optionalText("runId"),
                j.optionalText("taskId"),
                j.optString("sourceTitle", "Saved source"),
                j.getString("preview"),
                j.getString("availability"),
                j.getString("createdAt"),
            )
    }
}

data class MessageAttachment(
    val file: ArtifactRecord,
    val referenceRevision: Int,
    val referenceStatus: String,
    val inputKind: String,
) {
    companion object {
        fun from(j: JSONObject) =
            MessageAttachment(
                ArtifactRecord.from(j),
                j.getInt("referenceRevision"),
                j.getString("referenceStatus"),
                j.optString("inputKind", "pending"),
            )
    }
}

data class MessageOutputs(
    val count: Int = 0,
    val versions: List<ArtifactRecord> = emptyList(),
    val truncated: Boolean = false,
) {
    companion object {
        fun from(j: JSONObject) =
            MessageOutputs(
                    j.getInt("count"),
                    j.getJSONArray("versions").items(ArtifactRecord::from),
                    j.getBoolean("truncated"),
                )
                .also {
                    require(
                        it.versions.size <= 8 &&
                            it.count >= it.versions.size &&
                            it.truncated == (it.count > it.versions.size)
                    )
                    require(it.versions.map { file -> file.id }.toSet().size == it.versions.size)
                }
    }
}

data class ArtifactText(val text: String, val offset: Int, val total: Int, val next: Int?) {
    companion object {
        fun from(j: JSONObject) =
            ArtifactText(
                j.getString("text"),
                j.getInt("offset"),
                j.getInt("totalCharacters"),
                if (j.isNull("nextOffset")) null else j.getInt("nextOffset"),
            )
    }
}

fun fileSize(bytes: Long) =
    when {
        bytes < 1024 -> "$bytes B"
        bytes < 1024 * 1024 -> "${(bytes+1023)/1024} KiB"
        else -> String.format(java.util.Locale.US, "%.1f MiB", bytes / 1048576.0)
    }
