package app.furby.android

import java.security.MessageDigest
import java.time.Instant
import org.json.JSONObject

private fun channelTime(raw: String) = raw.also { Instant.parse(it) }

private fun channelHash(raw: String) = raw.also { require(it.matches(Regex("[a-f0-9]{64}"))) }

data class ChannelInfo(
    val installationId: String,
    val configured: Boolean,
    val bindingId: String?,
    val botId: Long?,
    val state: String,
    val polling: Boolean,
    val defaultAgentId: String,
    val defaultThreadId: String,
    val pendingInputs: Int,
    val pendingDeliveries: Int,
    val uncertain: Int,
    val blocked: Int,
) {
    val canSend
        get() = configured && state in listOf("ready", "polling", "attention")

    companion object {
        fun from(j: JSONObject) =
            ChannelInfo(
                    serviceId(j.getString("installationId")),
                    j.getBoolean("configured"),
                    j.optionalText("bindingId")?.let(::serviceId),
                    if (j.isNull("botId")) null else j.getLong("botId"),
                    j.getString("state"),
                    j.getBoolean("polling"),
                    serviceId(j.getString("defaultAgentId")),
                    serviceId(j.getString("defaultThreadId")),
                    j.getInt("pendingInputs"),
                    j.getInt("pendingDeliveries"),
                    j.getInt("uncertainDeliveries"),
                    j.getInt("blockedDeliveries"),
                )
                .also {
                    require(
                        it.state in
                            listOf(
                                "not-configured",
                                "starting",
                                "ready",
                                "polling",
                                "stopped",
                                "polling-failed",
                                "attention",
                            )
                    )
                    require(
                        listOf(it.pendingInputs, it.pendingDeliveries, it.uncertain, it.blocked)
                            .all { n -> n >= 0 }
                    )
                    require(it.botId == null || it.botId > 0)
                }
    }
}

data class ChannelInput(
    val id: String,
    val text: String,
    val kind: String,
    val status: String,
    val agentId: String?,
    val threadId: String?,
    val runId: String?,
    val at: String,
) {
    companion object {
        fun from(j: JSONObject) =
            ChannelInput(
                    serviceId(j.getString("id")),
                    j.getString("text"),
                    j.getString("kind"),
                    j.getString("status"),
                    j.optionalText("agentId")?.let(::serviceId),
                    j.optionalText("threadId")?.let(::serviceId),
                    j.optionalText("runId")?.let(::serviceId),
                    channelTime(j.getString("createdAt")),
                )
                .also {
                    require(
                        it.kind in listOf("message", "stop", "inspection", "rejected") &&
                            it.status in
                                listOf(
                                    "pending",
                                    "admitted",
                                    "controlled",
                                    "handled",
                                    "cancelled",
                                    "rejected",
                                )
                    )
                }
    }
}

data class ChannelPart(
    val id: String,
    val part: Int,
    val status: String,
    val reason: String?,
    val runId: String?,
    val attempts: Int,
    val digest: String,
    val updatedAt: String,
) {
    val needsReview
        get() = status in listOf("uncertain", "blocked")

    companion object {
        fun from(j: JSONObject) =
            ChannelPart(
                    serviceId(j.getString("id")),
                    j.getInt("part"),
                    j.getString("status"),
                    j.optionalText("reason"),
                    j.optionalText("runId")?.let(::serviceId),
                    j.getInt("attempts"),
                    channelHash(j.getString("bodySha256")),
                    channelTime(j.getString("updatedAt")),
                )
                .also {
                    require(
                        it.part >= 0 &&
                            it.attempts >= 0 &&
                            it.status in
                                listOf(
                                    "pending",
                                    "sending",
                                    "sent",
                                    "uncertain",
                                    "blocked",
                                    "acknowledged",
                                    "dismissed",
                                )
                    )
                }
    }
}

data class ChannelReview(
    val id: String,
    val requestKey: String,
    val installationId: String,
    val bindingId: String,
    val deliveryId: String,
    val action: String,
    val part: Int,
    val status: String,
    val html: String,
    val digest: String,
    val remaining: Int,
    val duplicateRisk: Boolean,
    val expiresAt: String,
) {
    companion object {
        fun from(j: JSONObject) =
            ChannelReview(
                    serviceId(j.getString("id")),
                    serviceId(j.getString("requestKey")),
                    serviceId(j.getString("installationId")),
                    serviceId(j.getString("bindingId")),
                    serviceId(j.getString("deliveryId")),
                    j.getString("action"),
                    j.getInt("part"),
                    j.getString("status"),
                    j.getString("bodyHtml"),
                    channelHash(j.getString("bodySha256")),
                    j.getInt("remainingParts"),
                    j.getBoolean("requiresDuplicateAcknowledgement"),
                    channelTime(j.getString("expiresAt")),
                )
                .also {
                    require(
                        it.action in listOf("retry-part", "confirm-received", "dismiss-response") &&
                            it.status in listOf("uncertain", "blocked") &&
                            it.remaining > 0 &&
                            it.part >= 0 &&
                            it.html.length <= 65536
                    )
                    require(
                        MessageDigest.getInstance("SHA-256")
                            .digest(it.html.toByteArray(Charsets.UTF_8))
                            .joinToString("") { b -> "%02x".format(b) } == it.digest
                    )
                    require(
                        it.duplicateRisk == (it.action == "retry-part" && it.status == "uncertain")
                    )
                    require(Instant.parse(it.expiresAt) > Instant.parse(j.getString("createdAt")))
                }
    }
}

data class ChannelReceipt(
    val id: String,
    val requestKey: String,
    val reviewId: String,
    val installationId: String,
    val bindingId: String,
    val deliveryId: String,
    val action: String,
    val outcome: String,
    val affected: Int,
) {
    companion object {
        fun from(j: JSONObject) =
            ChannelReceipt(
                    serviceId(j.getString("id")),
                    serviceId(j.getString("requestKey")),
                    serviceId(j.getString("reviewId")),
                    serviceId(j.getString("installationId")),
                    serviceId(j.getString("bindingId")),
                    serviceId(j.getString("deliveryId")),
                    j.getString("action"),
                    j.getString("outcome"),
                    j.getInt("affectedParts"),
                )
                .also {
                    require(
                        it.affected > 0 &&
                            it.action in
                                listOf("retry-part", "confirm-received", "dismiss-response")
                    )
                    require(
                        it.outcome ==
                            mapOf(
                                "retry-part" to "retry-queued",
                                "confirm-received" to "owner-confirmed",
                                "dismiss-response" to "response-dismissed",
                            )[it.action]
                    )
                }
    }
}
