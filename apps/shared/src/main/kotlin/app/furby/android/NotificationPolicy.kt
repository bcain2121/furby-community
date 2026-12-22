package app.furby.android

import java.time.ZoneId
import org.json.JSONObject

data class NotificationFields(
    val routine: String = "immediate",
    val needsInput: Boolean = true,
    val digestMinutes: Int = 30,
    val quietEnabled: Boolean = false,
    val quietStart: String = "22:00",
    val quietEnd: String = "07:00",
    val timeZone: String = "UTC",
    val needsInputDuringQuiet: Boolean = false,
    val attribution: String = "companion",
    val showNames: Boolean = false,
    val showPreviews: Boolean = true,
) {
    fun json() =
        JSONObject()
            .put("routine", routine)
            .put("needsInput", needsInput)
            .put("digestMinutes", digestMinutes)
            .put(
                "quiet",
                JSONObject()
                    .put("enabled", quietEnabled)
                    .put("start", quietStart)
                    .put("end", quietEnd)
                    .put("timeZone", timeZone),
            )
            .put("needsInputDuringQuiet", needsInputDuringQuiet)
            .put("attribution", attribution)
            .put("showNames", showNames)
            .put("showPreviews", showPreviews)

    fun problem(): String? =
        when {
            routine !in listOf("immediate", "digest", "off") ||
                digestMinutes !in listOf(15, 30, 60, 180) ||
                attribution !in listOf("companion", "source") -> "Choose supported alert options."
            !quietStart.matches(Regex("([01]\\d|2[0-3]):[0-5]\\d")) ||
                !quietEnd.matches(Regex("([01]\\d|2[0-3]):[0-5]\\d")) ->
                "Use 24-hour times such as 22:00 and 07:00."
            quietEnabled && quietStart == quietEnd -> "Choose different quiet start and end times."
            timeZone.length !in 1..100 ||
                timeZone.startsWith('+') ||
                timeZone.startsWith('-') ||
                runCatching { ZoneId.of(timeZone) }.isFailure ->
                "Choose an IANA time zone, or use this device’s zone."
            else -> null
        }

    companion object {
        fun from(j: JSONObject) =
            j.getJSONObject("quiet").let { q ->
                NotificationFields(
                    j.getString("routine"),
                    j.getBoolean("needsInput"),
                    j.getInt("digestMinutes"),
                    q.getBoolean("enabled"),
                    q.getString("start"),
                    q.getString("end"),
                    q.getString("timeZone"),
                    j.getBoolean("needsInputDuringQuiet"),
                    j.getString("attribution"),
                    j.getBoolean("showNames"),
                    j.optBoolean("showPreviews", true),
                )
            }
    }
}

data class NotificationPolicy(
    val revision: Long,
    val fields: NotificationFields,
    val updatedAt: String,
) {
    companion object {
        fun from(j: JSONObject) =
            NotificationPolicy(
                    j.getLong("revision"),
                    NotificationFields.from(j.getJSONObject("fields")),
                    j.getString("updatedAt"),
                )
                .also { require(it.revision >= 0 && it.fields.problem() == null) }
    }
}

data class NoticeBatch(
    val id: String,
    val routeRevision: Long,
    val policyRevision: Long,
    val category: String,
    val mode: String,
    val count: Int,
    val availableCount: Int,
    val firstSeq: Long,
    val lastSeq: Long,
    val createdAt: String,
    val state: String,
    val outcome: String?,
    val displayAgentId: String,
    val displayName: String,
    val showNames: Boolean,
    val preview: NoticePreview? = null,
) {
    companion object {
        fun from(j: JSONObject) =
            NoticeBatch(
                    gmailUuid(j.getString("id")),
                    j.getLong("routeRevision"),
                    j.getLong("policyRevision"),
                    j.getString("category"),
                    j.getString("mode"),
                    j.getInt("count"),
                    j.getInt("availableCount"),
                    j.getLong("firstSeq"),
                    j.getLong("lastSeq"),
                    j.getString("createdAt"),
                    j.getString("state"),
                    j.optionalText("outcome"),
                    gmailUuid(j.getString("displayAgentId")),
                    j.getString("displayName"),
                    j.getBoolean("showNames"),
                )
                .also {
                    require(
                        it.routeRevision >= 0 &&
                            it.policyRevision >= 0 &&
                            it.count in 1..1000000 &&
                            it.availableCount in 0..it.count &&
                            it.firstSeq > 0 &&
                            it.lastSeq >= it.firstSeq &&
                            it.category in listOf("routine", "needs-input") &&
                            it.mode in listOf("immediate", "digest") &&
                            it.state in listOf("ready", "suppressed", "retired", "obsolete") &&
                            (it.outcome == null ||
                                it.outcome in listOf("posted", "uncertain", "seen"))
                    )
                }
    }
}

fun noticeSourceQuery(
    watchAlerts: Boolean,
    hasQuery: Boolean = false,
    inAppNotices: Boolean = false,
) =
    if (inAppNotices || watchAlerts)
        (if (hasQuery) "&" else "?") + "sourceVersion=" + (if (inAppNotices) 3 else 2)
    else ""

data class NoticeDestination(val kind: String, val id: String, val threadId: String) {
    companion object {
        fun from(value: JSONObject) =
            NoticeDestination(
                value.getString("kind").also {
                    require(
                        it in
                            listOf(
                                "run",
                                "gmail-draft",
                                "watch",
                                "directory",
                                "composio-action",
                                "choice",
                            )
                    )
                },
                gmailUuid(value.getString("id")),
                gmailUuid(value.getString("threadId")),
            )
    }
}

data class NoticeSource(
    val seq: Long,
    val kind: String,
    val id: String,
    val agentId: String,
    val threadId: String,
    val category: String,
    val createdAt: String,
    val available: Boolean,
    val actionKind: String? = null,
    val actionId: String? = null,
    val destination: NoticeDestination? = null,
) {
    val targetKind
        get() = destination?.kind ?: actionKind ?: kind

    val targetId
        get() = destination?.id ?: actionId ?: id

    val targetThreadId
        get() = destination?.threadId ?: threadId

    fun matchesConversation(thread: String) = threadId == thread || destination?.threadId == thread

    val label: String
        get() =
            when (targetKind) {
                "directory" -> "File permission"
                "composio-action" -> "Integration review"
                "choice" -> if (available) "Question needs your answer" else "Saved task question"
                "run" -> "Result"
                "gmail-draft" -> "Message draft"
                "watch" -> "Source check needs review"
                else -> "Unsupported update"
            }

    companion object {
        fun from(j: JSONObject) =
            NoticeSource(
                    j.getLong("seq"),
                    j.getString("kind"),
                    gmailUuid(j.getString("id")),
                    gmailUuid(j.getString("agentId")),
                    gmailUuid(j.getString("threadId")),
                    j.getString("category"),
                    j.getString("createdAt"),
                    j.getBoolean("available"),
                    j.optJSONObject("action")?.getString("kind"),
                    j.optJSONObject("action")?.getString("id")?.let(::gmailUuid),
                    j.optJSONObject("destination")?.let(NoticeDestination::from),
                )
                .also {
                    require(
                        (it.actionKind == null && it.actionId == null ||
                            it.actionKind == "directory" && it.actionId != null) &&
                            it.seq > 0 &&
                            it.kind in listOf("run", "gmail-draft", "watch")
                    )
                }
    }
}

data class NoticePosting(
    val id: String,
    val deviceId: String,
    val routeRevision: Long,
    val stage: String,
) {
    fun json() =
        JSONObject()
            .put("id", id)
            .put("deviceId", deviceId)
            .put("routeRevision", routeRevision)
            .put("stage", stage)

    companion object {
        fun from(j: JSONObject) =
            NoticePosting(
                    gmailUuid(j.getString("id")),
                    gmailUuid(j.getString("deviceId")),
                    j.getLong("routeRevision"),
                    j.getString("stage"),
                )
                .also {
                    require(
                        j.length() == 4 &&
                            it.routeRevision >= 0 &&
                            it.stage in listOf("posting", "posted", "uncertain", "seen")
                    )
                }
    }
}


data class NoticePreview(
    val senderName: String,
    val senderLook: Look?,
    val headline: String,
    val body: String,
    val lines: List<String> = emptyList(),
) {
    companion object {
        fun from(j: JSONObject): NoticePreview {
            val rawLook = j.optJSONObject("senderLook")
            val look =
                rawLook?.let {
                    Look(
                        shape = it.optString("shape", "pebble"),
                        color = it.optString("color", "#F4A66A"),
                        face = it.optString("face", "quiet"),
                        mode = "character",
                        glasses = it.optString("glasses", "none"),
                    )
                }
            val rawLines = j.optJSONArray("lines")
            val lines =
                if (rawLines == null) emptyList()
                else
                    (0 until rawLines.length()).mapNotNull {
                        rawLines.optString(it).takeIf(String::isNotBlank)
                    }
            return NoticePreview(
                senderName = j.optString("senderName", "Furby"),
                senderLook = look,
                headline = j.getString("headline"),
                body = j.getString("body"),
                lines = lines,
            )
        }
    }
}
