package app.furby.android

import java.util.UUID
import org.json.JSONObject

internal fun watchUuid(value: String): String {
    require(UUID.fromString(value).toString() == value) { "Invalid watch reference" }
    return value
}

data class WatchRecord(
    val id: String,
    val revision: Int,
    val definitionRevision: Int,
    val status: String,
    val fields: JSONObject,
    val phase: String,
    val nextAt: String?,
    val lastCheckedAt: String?,
    val baselineAt: String?,
    val gapSince: String?,
    val pending: Int,
    val observed: Int,
    val reason: String?,
    val approvalEpoch: Int,
    val approvedReviewId: String?,
) {
    val title
        get() = fields.getString("title")

    val executorId
        get() = fields.getString("executorId")

    val operation
        get() = fields.getString("operation")

    companion object {
        fun from(j: JSONObject): WatchRecord {
            val fields = JSONObject(j.getJSONObject("fields").toString())
            watchUuid(fields.getString("executorId"))
            require(fields.getString("operation") in listOf("record", "analyze", "prepare"))
            require(j.getInt("revision") > 0 && j.getInt("definitionRevision") > 0)
            require(
                j.getString("status") in
                    listOf("draft", "active", "paused", "needs_review", "gap", "archived")
            )
            val record =
                WatchRecord(
                    watchUuid(j.getString("id")),
                    j.getInt("revision"),
                    j.getInt("definitionRevision"),
                    j.getString("status"),
                    fields,
                    j.getString("phase"),
                    j.optionalText("nextAt"),
                    j.optionalText("lastCheckedAt"),
                    j.optionalText("baselineAt"),
                    j.optionalText("gapSince"),
                    j.getInt("pending"),
                    j.getInt("observed"),
                    j.optionalText("reason"),
                    j.getInt("approvalEpoch"),
                    j.optionalText("approvedReviewId")?.let(::watchUuid),
                )
            require(
                record.phase in listOf("inactive", "awaiting-baseline", "watching", "gap") &&
                    record.pending >= 0 &&
                    record.observed >= 0 &&
                    record.approvalEpoch >= 0
            )
            require(WatchEditor.saved(record).problem() == null) { "Invalid saved source rule" }
            return record
        }
    }
}

data class WatchWork(
    val analysisId: String,
    val watchId: String,
    val quiet: Boolean,
    val failed: Boolean,
    val draftId: String?,
    val summary: String,
) {
    companion object {
        fun from(j: JSONObject) =
            WatchWork(
                watchUuid(j.getString("analysisId")),
                watchUuid(j.getString("watchId")),
                j.getBoolean("quiet"),
                j.getBoolean("failed"),
                j.optionalText("draftId")?.let(::watchUuid),
                j.getString("summary"),
            )
    }
}

data class WatchReview(
    val id: String,
    val watch: WatchRecord,
    val executorName: String,
    val returnAgentId: String,
    val expiresAt: Long,
    val enabled: Boolean,
    val blockedReason: String?,
    val start: String,
    val capabilities: List<String>,
    val analysis: JSONObject?,
    val gap: JSONObject?,
    val queued: Int,
    val running: Int,
    val replacesQueued: Boolean,
) {
    companion object {
        fun from(j: JSONObject) =
            WatchReview(
                watchUuid(j.getString("id")),
                WatchRecord.from(j.getJSONObject("watch")),
                j.getString("executorName"),
                watchUuid(j.getString("returnAgentId")),
                j.getLong("expiresAt"),
                j.getBoolean("intakeEnabled"),
                j.optionalText("blockedReason"),
                j.getString("start"),
                j.getJSONArray("capabilities").let { a -> (0 until a.length()).map(a::getString) },
                j.optJSONObject("analysis"),
                j.optJSONObject("gap"),
                j.optInt("queuedAnalysis"),
                j.optInt("runningAnalysis"),
                j.optBoolean("replacesQueuedAnalysis"),
            )
    }
}

/**
 * Raw editable strings survive invalid intermediate input. Only fields() constructs the fixed API
 * shape.
 */
data class WatchEditor(
    val id: String?,
    val revision: Int,
    val origin: String,
    val values: JSONObject,
) {
    fun text(key: String) = values.optString(key, "")

    fun flag(key: String) = values.optBoolean(key)

    fun with(key: String, value: Any) = copy(values = JSONObject(values.toString()).put(key, value))

    fun json() =
        JSONObject()
            .put("v", 1)
            .put("id", id ?: JSONObject.NULL)
            .put("revision", revision)
            .put("origin", origin)
            .put("values", JSONObject(values.toString()))

    fun fields(): JSONObject {
        val op = text("operation")
        val source =
            JSONObject()
                .put("account", text("account").trim().lowercase())
                .put("labelId", text("label").trim())
                .put("subjectContains", text("subject").trim())
                .put("includeBody", flag("body"))
        if (text("sender").isNotBlank()) source.put("sender", text("sender").trim().lowercase())
        val fields =
            JSONObject()
                .put("title", text("title").trim())
                .put("executorId", watchUuid(text("executor")))
                .put("operation", op)
                .put("source", source)
                .put("cadenceMinutes", text("cadence").toInt())
        if (op != "record") {
            val analysis =
                JSONObject()
                    .put("brief", text("brief").trim())
                    .put("model", text("model").trim())
                    .put("thinking", text("thinking"))
            for (key in budgets.keys) analysis.put(key, text(key).toInt())
            fields.put("analysis", analysis)
        }
        return fields
    }

    fun problem(models: List<ConfiguredModel>? = null): String? =
        try {
            val f = fields()
            require(text("title").trim().length in 1..120) { "Give this check a short name." }
            require(text("operation") in listOf("record", "analyze", "prepare")) {
                "Choose what this check may do."
            }
            require(text("cadence").toInt() in listOf(5, 15, 30, 60, 180, 360)) {
                "Choose a supported checking interval."
            }
            val source = f.getJSONObject("source")
            require(
                source.getString("account").contains('@') &&
                    !source.getString("account").any { it.isWhitespace() }
            ) {
                "Enter the exact connected Gmail account."
            }
            require(
                Regex("^(INBOX|Label_[A-Za-z0-9_-]{1,100})$").matches(source.getString("labelId"))
            ) {
                "Choose Inbox or an exact Gmail label ID."
            }
            require(text("subject").trim().length <= 200) {
                "Keep the subject filter within 200 characters."
            }
            require(
                text("sender").isBlank() ||
                    text("sender").contains('@') && !text("sender").any { it.isWhitespace() }
            ) {
                "Use an exact sender email address."
            }
            if (text("operation") != "record") {
                require(text("brief").trim().length in 1..2000) {
                    "Describe which findings need your attention."
                }
                require(text("model").isNotBlank()) { "Choose a configured model." }
                require(
                    text("thinking") in
                        listOf("off", "minimal", "low", "medium", "high", "xhigh", "max")
                ) {
                    "Choose a thinking level."
                }
                for ((key, range) in budgets) require(text(key).toInt() in range) {
                    "$key must be between ${range.first} and ${range.last}."
                }
                require(text("perHour").toInt() <= text("perDay").toInt()) {
                    "Hourly analysis limit must fit the daily limit."
                }
                if (models != null)
                    require(
                        models.any {
                            it.id == text("model") &&
                                it.taskCompatible &&
                                text("thinking") in it.thinking
                        }
                    ) {
                        "Choose a configured physical model and its supported thinking level."
                    }
            }
            require(
                values.keys().asSequence().map { values.optString(it) }.none(::protectedAuthInput)
            ) {
                "Keep credentials and sign-in callbacks in their protected setup forms."
            }
            null
        } catch (e: Exception) {
            e.message ?: "Complete the source and analysis settings."
        }

    companion object {
        val budgets =
            linkedMapOf(
                "maxSeconds" to 30..1800,
                "maxToolCalls" to 1..32,
                "maxOutputTokens" to 256..1048576,
                "maxProviderCalls" to 1..32,
                "maxContextBytes" to 16384..16777216,
                "perHour" to 1..60,
                "perDay" to 1..200,
                "dailyOutputTokens" to 1024..16777216,
            )

        private fun defaults() =
            JSONObject()
                .put("title", "")
                .put("executor", "")
                .put("operation", "analyze")
                .put("account", "")
                .put("label", "INBOX")
                .put("subject", "")
                .put("sender", "")
                .put("body", false)
                .put("cadence", "15")
                .put("brief", "")
                .put("model", "")
                .put("thinking", "off")
                .put("maxSeconds", "120")
                .put("maxToolCalls", "2")
                .put("maxOutputTokens", "1024")
                .put("maxProviderCalls", "3")
                .put("maxContextBytes", "65536")
                .put("perHour", "3")
                .put("perDay", "12")
                .put("dailyOutputTokens", "8192")

        fun initial(agent: Agent, origin: String) =
            WatchEditor(
                null,
                0,
                origin,
                defaults().put("executor", agent.id).put("model", agent.model),
            )

        fun saved(record: WatchRecord): WatchEditor {
            val f = record.fields
            val s = f.getJSONObject("source")
            val v =
                defaults()
                    .put("title", record.title)
                    .put("executor", record.executorId)
                    .put("operation", record.operation)
                    .put("account", s.getString("account"))
                    .put("label", s.getString("labelId"))
                    .put("subject", s.optString("subjectContains"))
                    .put("sender", s.optString("sender"))
                    .put("body", s.getBoolean("includeBody"))
                    .put("cadence", f.getInt("cadenceMinutes").toString())
            f.optJSONObject("analysis")?.let { a ->
                for (key in listOf("brief", "model", "thinking") + budgets.keys) v.put(
                    key,
                    a.get(key).toString(),
                )
            }
            return WatchEditor(record.id, record.revision, record.id, v)
        }

        fun from(j: JSONObject): WatchEditor {
            require(j.length() == 5 && j.getInt("v") == 1)
            val id = j.optionalText("id")?.let(::watchUuid)
            val revision = j.getInt("revision")
            require(if (id == null) revision == 0 else revision > 0)
            return WatchEditor(
                id,
                revision,
                j.getString("origin"),
                JSONObject(j.getJSONObject("values").toString()),
            )
        }
    }
}
