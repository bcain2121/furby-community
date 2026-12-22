package app.furby.android

import org.json.JSONObject

data class RunRecovery(
    val state: String,
    val classification: String,
    val reason: String,
    val retryRunId: String?,
) {
    companion object {
        fun from(value: JSONObject): RunRecovery? = runCatching {
            val state = value.getString("state")
            val classification = value.getString("classification")
            require(state in listOf("eligible", "blocked", "already-retried"))
            require(classification in listOf("none", "confirmed", "uncertain", "unknown"))
            val reason = value.getString("reason")
            require(reason.length <= 500)
            val retry = value.optionalText("retryRunId")?.let(::apiRecordId)
            require(state != "already-retried" || retry != null)
            require(state != "eligible" || classification == "none" && retry == null)
            RunRecovery(state, classification, reason, retry)
        }
            .getOrNull()
    }
}

/**
 * The server's current proof is required; failure text or an empty local effect list is never
 * proof.
 */
internal val Run.retryEligible: Boolean
    get() {
        val proof = recovery ?: return false
        return status in listOf("failed", "interrupted") &&
            origin == "owner" &&
            taskId == null &&
            proof.state == "eligible" &&
            proof.classification == "none" &&
            proof.retryRunId == null
    }

/**
 * The retry link is immutable. A queued SSE acceptance may predate the transaction's link insert.
 */
internal fun Run.withKnownRetryOf(previous: Run?): Run =
    if (retryOf == null && previous?.id == id && previous.retryOf != null)
        copy(retryOf = previous.retryOf)
    else this
