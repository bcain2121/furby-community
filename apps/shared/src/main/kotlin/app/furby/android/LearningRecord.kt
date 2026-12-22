package app.furby.android

import org.json.JSONObject

data class LearnedProcedure(val whenToUse: String, val steps: List<String>, val outcome: String)

data class LearningRecord(
    val id: String,
    val agentId: String,
    val kind: String,
    val title: String,
    val content: String,
    val revision: Int,
    val deleted: Boolean,
    val sourceThreadId: String?,
    val sourceRunId: String?,
    val procedure: LearnedProcedure?,
) {
    companion object {
        fun from(value: JSONObject): LearningRecord {
            val procedure =
                value.optJSONObject("procedure")?.let { p ->
                    LearnedProcedure(
                        p.getString("when"),
                        p.getJSONArray("steps").let { a ->
                            (0 until a.length()).map { a.getString(it) }
                        },
                        p.getString("outcome"),
                    )
                }
            return LearningRecord(
                value.getString("id"),
                value.getString("agentId"),
                value.getString("kind"),
                value.getString("title"),
                value.getString("content"),
                value.getInt("revision"),
                value.getBoolean("deleted"),
                value.optionalText("sourceThreadId"),
                value.optionalText("sourceRunId"),
                procedure,
            )
        }
    }
}
