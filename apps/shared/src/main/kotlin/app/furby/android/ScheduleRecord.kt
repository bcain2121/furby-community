package app.furby.android

import java.time.*
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal fun scheduleUuid(value: String): String {
    require(UUID.fromString(value).toString() == value) { "Invalid schedule reference" }
    return value
}

internal fun scheduleCanonical(value: Any?): String =
    when (value) {
        is JSONObject ->
            value.keys().asSequence().toList().sorted().joinToString(",", "{", "}") {
                JSONObject.quote(it) + ":" + scheduleCanonical(value.get(it))
            }
        is JSONArray ->
            (0 until value.length()).joinToString(",", "[", "]") {
                scheduleCanonical(value.get(it))
            }
        is String -> JSONObject.quote(value)
        null,
        JSONObject.NULL -> "null"
        else -> value.toString()
    }

internal fun scheduleWhen(at: String?, zone: String): String =
    if (at == null) "No future occurrence"
    else
        try {
            DateTimeFormatter.ofPattern("EEE, MMM d · h:mm a XXX", Locale.getDefault())
                .format(Instant.parse(at).atZone(ZoneId.of(zone))) + " · " + zone
        } catch (_: Exception) {
            at + " · " + zone
        }

internal fun scheduleStatus(status: String) =
    when (status) {
        "needs_review" -> "Review needed"
        "cancel_requested" -> "Stopping"
        "queued" -> "Queued"
        "running" -> "Working"
        "waiting" -> "Waiting for a peer"
        "completed" -> "Finished"
        "failed" -> "Couldn’t finish"
        "cancelled" -> "Stopped"
        "interrupted" -> "Interrupted"
        else -> status.replaceFirstChar { it.titlecase() }
    }

data class ScheduleFields(
    val title: String,
    val brief: String,
    val executorId: String,
    val timing: JSONObject,
    val contextPolicy: String,
    val returnTo: String,
    val catchUp: String,
    val graceSeconds: Int,
    val modelPin: String?,
    val thinkingPin: String?,
    val route: TaskModelRoute?,
    val seconds: Int,
    val tools: Int,
) {
    val zone
        get() = timing.getString("timeZone")

    fun json() =
        JSONObject()
            .put("title", title)
            .put("brief", brief)
            .put("executorId", executorId)
            .put("timing", JSONObject(timing.toString()))
            .put("contextPolicy", contextPolicy)
            .put("returnTo", returnTo)
            .put("catchUp", catchUp)
            .put("graceSeconds", graceSeconds)
            .put("maxSeconds", seconds)
            .put("maxToolCalls", tools)
            .apply {
                modelPin?.let { put("modelPin", it) }
                thinkingPin?.let { put("thinkingPin", it) }
                route?.let { put("modelRoute", it.json()) }
            }

    fun equivalent(other: ScheduleFields) =
        scheduleCanonical(json()) == scheduleCanonical(other.json())

    companion object {
        fun from(j: JSONObject) =
            ScheduleFields(
                j.getString("title"),
                j.getString("brief"),
                scheduleUuid(j.getString("executorId")),
                j.getJSONObject("timing"),
                j.getString("contextPolicy"),
                j.getString("returnTo"),
                j.getString("catchUp"),
                j.getInt("graceSeconds"),
                j.optionalText("modelPin"),
                j.optionalText("thinkingPin"),
                j.optJSONObject("modelRoute")?.let(TaskModelRoute::from),
                j.getInt("maxSeconds"),
                j.getInt("maxToolCalls"),
            )
    }
}

data class ScheduleOccurrence(
    val id: String,
    val scheduleId: String,
    val definitionRevision: Int,
    val trigger: String,
    val status: String,
    val fromAt: String,
    val at: String,
    val coalesced: Boolean,
    val skippedEarlier: Boolean,
    val taskId: String?,
    val runId: String?,
    val executionRunId: String?,
    val returnThreadId: String?,
    val delivery: String,
    val reason: String?,
    val model: String?,
    val thinking: String?,
) {
    val active
        get() = status in listOf("preparing", "queued", "running", "waiting", "cancel_requested")

    companion object {
        fun from(j: JSONObject) =
            ScheduleOccurrence(
                scheduleUuid(j.getString("id")),
                scheduleUuid(j.getString("scheduleId")),
                j.getInt("definitionRevision"),
                j.getString("trigger"),
                j.getString("status"),
                j.getString("fromAt"),
                j.getString("scheduledAt"),
                j.getBoolean("coalesced"),
                j.getBoolean("skippedEarlier"),
                j.optionalText("taskId"),
                j.optionalText("runId"),
                j.optionalText("executionRunId"),
                j.optionalText("returnThreadId"),
                j.getString("returnStatus"),
                j.optionalText("reason"),
                j.optionalText("model"),
                j.optionalText("thinking"),
            )
    }
}

data class ScheduleRecord(
    val id: String,
    val revision: Int,
    val definitionRevision: Int,
    val status: String,
    val fields: ScheduleFields,
    val nextAt: String?,
    val taskId: String?,
    val last: ScheduleOccurrence?,
    val blockReason: String?,
) {
    companion object {
        fun from(j: JSONObject) =
            ScheduleRecord(
                scheduleUuid(j.getString("id")),
                j.getInt("revision"),
                j.getInt("definitionRevision"),
                j.getString("status"),
                ScheduleFields.from(j.getJSONObject("fields")),
                j.optionalText("nextAt"),
                j.optionalText("latestTaskId"),
                j.optJSONObject("lastOccurrence")?.let(ScheduleOccurrence::from),
                j.optionalText("blockReason"),
            )
    }
}

data class ScheduleItem(
    val id: String,
    val revision: Int,
    val title: String,
    val executorId: String,
    val status: String,
    val nextAt: String?,
    val lastStatus: String?,
    val blockReason: String?,
) {
    companion object {
        fun from(j: JSONObject) =
            ScheduleItem(
                scheduleUuid(j.getString("id")),
                j.getInt("revision"),
                j.getString("title"),
                scheduleUuid(j.getString("executorId")),
                j.getString("status"),
                j.optionalText("nextAt"),
                j.optionalText("lastStatus"),
                j.optionalText("blockReason"),
            )
    }
}

data class ScheduleReview(
    val id: String,
    val schedule: ScheduleRecord,
    val expiresAt: Long,
    val preview: List<String>,
    val overdue: JSONObject?,
    val queued: Int,
    val replacesQueued: Boolean,
    val legacy: Boolean,
    val model: String,
    val thinking: String,
    val seconds: Int,
    val tools: Int,
    val outputTokens: Int,
    val calls: Int,
    val contextBytes: Int,
    val returnAgentId: String,
    val capabilities: List<String>,
    val grants: List<JSONObject>,
    val peers: List<JSONObject>,
) {
    companion object {
        fun from(j: JSONObject) =
            ScheduleReview(
                scheduleUuid(j.getString("id")),
                ScheduleRecord.from(j.getJSONObject("schedule")),
                j.getLong("expiresAt"),
                j.getJSONArray("preview").let { a -> (0 until a.length()).map { a.getString(it) } },
                j.optJSONObject("overdue"),
                j.getInt("queuedWork"),
                j.getBoolean("replacesQueuedWork"),
                j.optBoolean("legacy"),
                j.getString("model"),
                j.getString("thinking"),
                j.getInt("maxSeconds"),
                j.getInt("maxToolCalls"),
                j.getInt("maxOutputTokens"),
                j.getInt("maxProviderCalls"),
                j.getInt("maxContextBytes"),
                j.getString("returnAgentId"),
                j.getJSONArray("capabilities").let { a ->
                    (0 until a.length()).map { a.getString(it) }
                },
                j.getJSONArray("workspaceGrants").items { it },
                j.getJSONArray("peerPermissions").items { it },
            )
    }
}

data class ScheduledTask(
    val scheduleId: String,
    val contextPolicy: String,
    val managedModel: Boolean,
) {
    companion object {
        fun from(j: JSONObject) =
            ScheduledTask(
                scheduleUuid(j.getString("scheduleId")),
                j.getString("contextPolicy"),
                j.getBoolean("managedModel"),
            )
    }
}

/**
 * Pickers retain a previously saved exact instant until its local date/time/zone is intentionally
 * changed.
 */
data class ScheduleEditor(
    val id: String?,
    val revision: Int,
    val source: String,
    val title: String,
    val brief: String,
    val executorId: String,
    val kind: String,
    val date: String,
    val time: String,
    val zone: String,
    val interval: String = "60",
    val unit: Long = 60,
    val weekdays: Set<Int> = (1..7).toSet(),
    val contextPolicy: String = "fresh",
    val returnTo: String = "companion",
    val catchUp: String = "coalesce",
    val grace: String = "60",
    val modelMode: String = "default",
    val model: String = "",
    val thinking: String = "off",
    val routeRevision: Int = 0,
    val seconds: String = "900",
    val tools: String = "24",
    val instant: String? = null,
    val ambiguous: Boolean = false,
) {
    fun json() =
        JSONObject()
            .put("id", id ?: JSONObject.NULL)
            .put("revision", revision)
            .put("source", source)
            .put("title", title)
            .put("brief", brief)
            .put("executorId", executorId)
            .put("kind", kind)
            .put("date", date)
            .put("time", time)
            .put("zone", zone)
            .put("interval", interval)
            .put("unit", unit)
            .put("weekdays", JSONArray(weekdays.sorted()))
            .put("contextPolicy", contextPolicy)
            .put("returnTo", returnTo)
            .put("catchUp", catchUp)
            .put("grace", grace)
            .put("modelMode", modelMode)
            .put("model", model)
            .put("thinking", thinking)
            .put("routeRevision", routeRevision)
            .put("seconds", seconds)
            .put("tools", tools)
            .put("instant", instant ?: JSONObject.NULL)
            .put("ambiguous", ambiguous)

    fun problem(): String? =
        try {
            scheduleUuid(executorId)
            id?.let(::scheduleUuid)
            require(revision >= 0)
            when {
                title.trim().isEmpty() || title.trim().length > 160 ->
                    "Give this task a name up to 160 characters."
                brief.trim().isEmpty() || brief.trim().length > 16000 ->
                    "Describe the work in 1–16,000 characters."
                protectedAuthInput(brief) ->
                    "Keep sign-in callbacks in the protected connection form."
                kind !in listOf("once", "calendar", "interval") -> "Choose a supported timing type."
                LocalTime.parse(time).second != 0 ||
                    !time.matches(Regex("[0-2][0-9]:[0-5][0-9]")) ->
                    "Choose a time in HH:mm format."
                kind != "calendar" && LocalDate.parse(date).year !in 1970..9998 ->
                    "Choose a supported calendar date."
                ZoneId.of(zone).id !in ZoneId.getAvailableZoneIds() -> "Choose a named timezone."
                kind == "calendar" && (weekdays.isEmpty() || weekdays.any { it !in 1..7 }) ->
                    "Choose at least one weekday."
                kind == "interval" &&
                    (unit !in listOf(1L, 60L, 3600L, 86400L) ||
                        interval.toLongOrNull()?.let { it <= 0 || it > 31622400 / unit } != false ||
                        interval.toLong() * unit !in 60L..31622400L) ->
                    "Choose an interval from one minute to 366 days."
                contextPolicy !in listOf("fresh", "continue") ||
                    returnTo !in listOf("companion", "executor") ||
                    catchUp !in listOf("coalesce", "skip") ->
                    "Choose supported thread, result and missed-run policies."
                grace.toIntOrNull() !in 0..300 -> "The missed-run grace must be 0–300 seconds."
                seconds.toIntOrNull() !in 30..1800 || tools.toIntOrNull() !in 1..48 ->
                    "Use a limit of 30–1,800 seconds and 1–48 tool calls."
                modelMode !in listOf("default", "pin", "automatic") ->
                    "Choose a supported model policy."
                modelMode != "default" &&
                    (model.isBlank() ||
                        model.length > 200 ||
                        thinking !in
                            listOf("off", "minimal", "low", "medium", "high", "xhigh", "max")) ->
                    "Choose a configured model and supported thinking level."
                else -> null
            }
        } catch (_: Exception) {
            "Choose a valid date, local time and named timezone."
        }

    fun fields(): ScheduleFields {
        require(problem() == null) { problem() ?: "Invalid schedule" }
        val timing = JSONObject().put("kind", kind).put("timeZone", zone)
        when (kind) {
            "once" -> timing.put("at", requireNotNull(instant))
            "interval" ->
                timing
                    .put("anchorAt", requireNotNull(instant))
                    .put("intervalSeconds", interval.toLong() * unit)
            else -> timing.put("localTime", time).put("weekdays", JSONArray(weekdays.sorted()))
        }
        return ScheduleFields(
            title.trim(),
            brief.trim(),
            executorId,
            timing,
            contextPolicy,
            returnTo,
            catchUp,
            grace.toInt(),
            if (modelMode == "pin") model else null,
            if (modelMode == "pin") thinking else null,
            if (modelMode == "automatic") TaskModelRoute(model, thinking, routeRevision) else null,
            seconds.toInt(),
            tools.toInt(),
        )
    }

    companion object {
        fun initial(agent: Agent, source: String): ScheduleEditor {
            val local = ZonedDateTime.now().plusMinutes(10).withSecond(0).withNano(0)
            return ScheduleEditor(
                null,
                0,
                source,
                "",
                "",
                agent.id,
                "once",
                local.toLocalDate().toString(),
                local.toLocalTime().toString(),
                local.zone.id,
                thinking = agent.thinking,
            )
        }

        fun saved(record: ScheduleRecord): ScheduleEditor {
            val f = record.fields
            val t = f.timing
            val kind = t.getString("kind")
            val instant = t.optionalText(if (kind == "once") "at" else "anchorAt")
            val local =
                instant?.let { Instant.parse(it).atZone(ZoneId.of(f.zone)) }
                    ?: ZonedDateTime.now(ZoneId.of(f.zone))
            return ScheduleEditor(
                record.id,
                record.revision,
                record.id,
                f.title,
                f.brief,
                f.executorId,
                kind,
                local.toLocalDate().toString(),
                if (kind == "calendar") t.getString("localTime")
                else local.toLocalTime().withSecond(0).withNano(0).toString(),
                f.zone,
                interval =
                    if (kind == "interval") t.getLong("intervalSeconds").toString() else "60",
                unit = if (kind == "interval") 1 else 60,
                weekdays =
                    t.optJSONArray("weekdays")?.let { a ->
                        (0 until a.length()).map { a.getInt(it) }.toSet()
                    } ?: (1..7).toSet(),
                contextPolicy = f.contextPolicy,
                returnTo = f.returnTo,
                catchUp = f.catchUp,
                grace = f.graceSeconds.toString(),
                modelMode =
                    if (f.route != null) "automatic"
                    else if (f.modelPin != null || f.thinkingPin != null) "pin" else "default",
                model = f.modelPin ?: f.route?.model ?: "",
                thinking = f.thinkingPin ?: f.route?.thinking ?: "off",
                routeRevision = f.route?.policyRevision ?: 0,
                seconds = f.seconds.toString(),
                tools = f.tools.toString(),
                instant = instant,
            )
        }

        fun from(j: JSONObject) =
            ScheduleEditor(
                j.optionalText("id")?.let(::scheduleUuid),
                j.getInt("revision"),
                j.getString("source"),
                j.getString("title"),
                j.getString("brief"),
                scheduleUuid(j.getString("executorId")),
                j.getString("kind"),
                j.getString("date"),
                j.getString("time"),
                j.getString("zone"),
                j.getString("interval"),
                j.getLong("unit"),
                j.getJSONArray("weekdays").let { a ->
                    (0 until a.length()).map { a.getInt(it) }.toSet()
                },
                j.getString("contextPolicy"),
                j.getString("returnTo"),
                j.getString("catchUp"),
                j.getString("grace"),
                j.getString("modelMode"),
                j.getString("model"),
                j.getString("thinking"),
                j.getInt("routeRevision"),
                j.getString("seconds"),
                j.getString("tools"),
                j.optionalText("instant"),
                j.optBoolean("ambiguous"),
            )
    }
}
