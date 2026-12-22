package app.furby.android

import org.json.JSONArray
import org.json.JSONObject

internal fun redactDebugText(text: String) =
    text
        .replace(Regex("https?://[^\\s<>\"']+", RegexOption.IGNORE_CASE)) { match ->
            if (
                Regex(
                        "[?#&](?:code|state|access_token|id_token|refresh_token|code_verifier|client_secret|device_code|user_code|code_challenge)=",
                        RegexOption.IGNORE_CASE,
                    )
                    .containsMatchIn(match.value)
            )
                "[protected sign-in URL]"
            else match.value
        }
        .replace(
            Regex("(?:^|\\n)[!/]mcp(?:@[^\\s]+)?\\s+auth[^\\n]*", RegexOption.IGNORE_CASE),
            "[protected sign-in input]",
        )
        .replace(Regex("Bearer\\s+[^\\s\"']+", RegexOption.IGNORE_CASE), "Bearer [protected key]")
        .replace(Regex("\\bsk-[A-Za-z0-9_-]{12,}"), "[protected key]")

data class InputAttempt(
    val id: String,
    val startedAt: String,
    val endedAt: String?,
    val state: String,
    val httpStatus: Int?,
    val errorKind: String?,
    val runId: String?,
) {
    fun json() =
        JSONObject()
            .put("id", id)
            .put("startedAt", startedAt)
            .put("endedAt", endedAt ?: JSONObject.NULL)
            .put("state", state)
            .put("httpStatus", httpStatus ?: JSONObject.NULL)
            .put("errorKind", errorKind ?: JSONObject.NULL)
            .put("runId", runId ?: JSONObject.NULL)
}

data class LocalInput(
    val row: Long,
    val installationId: String,
    val requestKey: String,
    val agentId: String,
    val agentName: String,
    val threadId: String,
    val taskId: String?,
    val kind: String,
    val text: String,
    val textRedacted: Boolean,
    val attachmentIds: List<String>,
    val voiceId: String?,
    val targets: List<String>,
    val createdAt: String,
    val confirmedAt: String?,
    val confirmedRunId: String?,
    val attempts: List<InputAttempt>,
) {
    val latest
        get() = attempts.lastOrNull()

    val accepted
        get() = confirmedAt != null || attempts.any { it.state == "accepted" }

    val runId
        get() =
            confirmedRunId
                ?: attempts.lastOrNull { it.state == "accepted" && it.runId != null }?.runId
                ?: latest?.runId

    fun json(includeText: Boolean = true) =
        JSONObject()
            .put("type", "phone-request")
            .put("installationId", installationId)
            .put("requestKey", requestKey)
            .put("agentId", agentId)
            .put("agentName", agentName)
            .put("threadId", threadId)
            .put("taskId", taskId ?: JSONObject.NULL)
            .put("kind", kind)
            .put("text", if (includeText) text else JSONObject.NULL)
            .put("textRedacted", textRedacted)
            .put("attachmentVersionIds", JSONArray(attachmentIds))
            .put("voiceSourceId", voiceId ?: JSONObject.NULL)
            .put("targets", JSONArray(targets))
            .put("createdAt", createdAt)
            .put("confirmedAt", confirmedAt ?: JSONObject.NULL)
            .put("confirmedRunId", confirmedRunId ?: JSONObject.NULL)
            .put("attempts", JSONArray(attempts.map { it.json() }))
}

data class LocalInputBoundary(val requests: Long, val attempts: Long)

data class InputEnvelope(
    val installation: String,
    val requestKey: String,
    val agentId: String,
    val agentName: String,
    val threadId: String,
    val kind: String,
    val text: String,
    val attachments: List<String> = emptyList(),
    val voiceId: String? = null,
    val targets: List<String> = emptyList(),
    val taskId: String? = null,
)
