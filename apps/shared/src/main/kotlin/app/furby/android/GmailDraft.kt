package app.furby.android

import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal fun gmailUuid(value: String): String {
    require(UUID.fromString(value).toString() == value) { "Invalid Gmail record reference" }
    return value
}

internal fun defaultMessageChannelLabel(channel: String): String =
    when (channel.trim().lowercase()) {
        "",
        "gmail" -> "Gmail"
        "whatsapp" -> "WhatsApp"
        "instagram" -> "Instagram"
        "telegram" -> "Telegram"
        "slack" -> "Slack"
        "discord" -> "Discord"
        "sms" -> "SMS"
        "imessage" -> "iMessage"
        "linkedin" -> "LinkedIn"
        "x",
        "twitter" -> "X"
        "email" -> "Email"
        else ->
            channel
                .trim()
                .split(Regex("[_\\-.\\s]+"))
                .filter { it.isNotEmpty() }
                .joinToString(" ") { it.replaceFirstChar { c -> c.uppercase() } }
                .ifBlank { "Message" }
    }

data class GmailMessageEditor(
    val draftId: String?,
    val threadId: String,
    val revision: Int,
    val account: String,
    val to: String,
    val cc: String,
    val bcc: String,
    val subject: String,
    val body: String,
    val attachments: List<String>,
    val channel: String = "gmail",
    val channelLabel: String = "Gmail",
    val format: String = "email",
    val delivery: String = "connector",
    val contextSummary: String = "",
) {
    fun content(): GmailMessageContent {
        val emailMode = delivery == "connector" && format == "email"
        fun addresses(value: String) =
            value
                .split(',')
                .map { if (emailMode) it.trim().lowercase() else it.trim() }
                .filter { it.isNotEmpty() }
        return GmailMessageContent(
            if (emailMode) account.trim().lowercase() else account.trim(),
            addresses(to),
            addresses(cc),
            addresses(bcc),
            subject,
            body,
            attachments,
            channel,
            channelLabel,
            format,
            delivery,
            contextSummary,
        )
    }

    fun json() =
        JSONObject()
            .put("draftId", draftId)
            .put("threadId", threadId)
            .put("revision", revision)
            .put("account", account)
            .put("to", to)
            .put("cc", cc)
            .put("bcc", bcc)
            .put("subject", subject)
            .put("body", body)
            .put("attachments", JSONArray(attachments))
            .put("channel", channel)
            .put("channelLabel", channelLabel)
            .put("format", format)
            .put("delivery", delivery)
            .put("contextSummary", contextSummary)

    companion object {
        fun from(j: JSONObject): GmailMessageEditor {
            val ch = j.optionalText("channel") ?: "gmail"
            return GmailMessageEditor(
                j.optionalText("draftId")?.let(::gmailUuid),
                gmailUuid(j.getString("threadId")),
                j.getInt("revision"),
                j.getString("account"),
                j.getString("to"),
                j.getString("cc"),
                j.getString("bcc"),
                j.getString("subject"),
                j.getString("body"),
                j.getJSONArray("attachments").let { a ->
                    (0 until a.length()).map { gmailUuid(a.getString(it)) }
                },
                ch,
                j.optionalText("channelLabel") ?: defaultMessageChannelLabel(ch),
                j.optionalText("format") ?: if (ch == "gmail") "email" else "chat",
                j.optionalText("delivery") ?: if (ch == "gmail") "connector" else "agent",
                j.optionalText("contextSummary") ?: "",
            )
        }

        fun saved(value: GmailDraftRecord) =
            value.content.let {
                GmailMessageEditor(
                    value.id,
                    value.threadId,
                    value.revision,
                    it.account,
                    it.to.joinToString(", "),
                    it.cc.joinToString(", "),
                    it.bcc.joinToString(", "),
                    it.subject,
                    it.body,
                    it.attachments,
                    it.channel,
                    it.channelLabel,
                    it.format,
                    it.delivery,
                    it.contextSummary,
                )
            }
    }
}

data class GmailMessageContent(
    val account: String,
    val to: List<String>,
    val cc: List<String>,
    val bcc: List<String>,
    val subject: String,
    val body: String,
    val attachments: List<String>,
    val channel: String = "gmail",
    val channelLabel: String = "Gmail",
    val format: String = "email",
    val delivery: String = "connector",
    val contextSummary: String = "",
) {
    val displayChannel: String
        get() = channelLabel.ifBlank { defaultMessageChannelLabel(channel) }

    val displayTitle: String
        get() =
            subject.ifBlank {
                if (to.isNotEmpty()) "$displayChannel to ${to.joinToString(", ")}"
                else "$displayChannel message"
            }

    fun json() =
        JSONObject()
            .put("account", account)
            .put("to", JSONArray(to))
            .put("cc", JSONArray(cc))
            .put("bcc", JSONArray(bcc))
            .put("subject", subject)
            .put("body", body)
            .put("attachmentVersionIds", JSONArray(attachments))
            .put("channel", channel)
            .put("channelLabel", displayChannel)
            .put("format", format)
            .put("delivery", delivery)
            .put("contextSummary", contextSummary)

    fun problem(): String? {
        val recipients = to + cc + bcc
        if (delivery == "agent") {
            if (
                account.length > 254 ||
                    account.any { it == '\r' || it == '\n' || it == '\u0000' }
            )
                return "Keep sender account single-line, up to 254 characters."
            if (
                to.isEmpty() ||
                    recipients.size > 10 ||
                    recipients.distinct().size != recipients.size ||
                    recipients.any {
                        it.isBlank() ||
                            it.length > 254 ||
                            it.any { c -> c == '\r' || c == '\n' || c == '\u0000' }
                    }
            )
                return "Choose one to ten distinct recipients."
            if (
                (format == "email" && subject.isBlank()) ||
                    subject.length > 200 ||
                    subject.any { it == '\r' || it == '\n' || it == '\u0000' }
            )
                return "Add a single-line subject, up to 200 characters."
            if (body.isBlank() || body.length > 32000)
                return "Add a message, up to 32,000 characters."
            if (protectedAuthInput(subject + "\n" + body + "\n" + contextSummary))
                return "Keep authorization callbacks in their protected sign-in form."
            if (attachments.isNotEmpty())
                return "Agent-dispatched message cards do not attach vault files directly."
            return null
        }
        val addresses = listOf(account) + to + cc + bcc
        if (
            addresses.any {
                it.length > 254 || !it.matches(Regex("[^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+"))
            }
        )
            return "Use plain email addresses, separated by commas."
        if (to.isEmpty() || recipients.size > 10 || recipients.distinct().size != recipients.size)
            return "Choose one to ten distinct recipients."
        if (
            subject.isBlank() ||
                subject.length > 200 ||
                subject.any { it == '\r' || it == '\n' || it == '\u0000' }
        )
            return "Add a single-line subject, up to 200 characters."
        if (body.isBlank() || body.length > 32000) return "Add a message, up to 32,000 characters."
        if (protectedAuthInput(subject + "\n" + body))
            return "Keep authorization callbacks in their protected sign-in form."
        if (attachments.size > 5 || attachments.distinct().size != attachments.size)
            return "Choose up to five exact file versions."
        attachments.forEach(::gmailUuid)
        return null
    }

    companion object {
        fun from(j: JSONObject): GmailMessageContent {
            val ch = j.optionalText("channel") ?: "gmail"
            return GmailMessageContent(
                j.optString("account", ""),
                strings(j, "to"),
                strings(j, "cc"),
                strings(j, "bcc"),
                j.optString("subject", ""),
                j.getString("body"),
                strings(j, "attachmentVersionIds"),
                ch,
                j.optionalText("channelLabel") ?: defaultMessageChannelLabel(ch),
                j.optionalText("format") ?: if (ch == "gmail") "email" else "chat",
                j.optionalText("delivery") ?: if (ch == "gmail") "connector" else "agent",
                j.optionalText("contextSummary") ?: "",
            )
        }

        private fun strings(j: JSONObject, key: String) =
            j.optJSONArray(key)?.let { a -> (0 until a.length()).map { a.getString(it) } }.orEmpty()
    }
}

data class GmailDraftRecord(
    val id: String,
    val revision: Int,
    val status: String,
    val agentId: String,
    val threadId: String,
    val runId: String?,
    val sourceKind: String,
    val content: GmailMessageContent,
    val files: List<ArtifactRecord>,
    val actionId: String?,
    val taskId: String? = null,
) {
    companion object {
        fun from(j: JSONObject): GmailDraftRecord {
            val source = j.getJSONObject("source")
            val content = GmailMessageContent.from(j.getJSONObject("content"))
            return GmailDraftRecord(
                gmailUuid(j.getString("id")),
                j.getInt("revision"),
                j.getString("status"),
                gmailUuid(source.getString("agentId")),
                gmailUuid(source.getString("threadId")),
                source.optionalText("runId"),
                source.getString("kind"),
                content,
                j.getJSONArray("attachments").items(ArtifactRecord::from),
                j.optionalText("actionId")?.let(::gmailUuid),
                source.optionalText("taskId")?.let(::gmailUuid),
            )
        }
    }
}

data class GmailDraftItem(
    val id: String,
    val revision: Int,
    val status: String,
    val agentId: String,
    val subject: String,
    val account: String,
    val to: List<String>,
    val excerpt: String,
) {
    companion object {
        fun from(j: JSONObject) =
            GmailDraftItem(
                gmailUuid(j.getString("id")),
                j.getInt("revision"),
                j.getString("status"),
                j.getJSONObject("source").getString("agentId"),
                j.getString("subject"),
                j.getString("account"),
                j.getJSONArray("to").let { a -> (0 until a.length()).map { a.getString(it) } },
                j.getString("excerpt"),
            )
    }
}

data class GmailMessageReview(
    val id: String,
    val draft: GmailDraftRecord,
    val packetHash: String,
    val expiresAt: Long,
) {
    companion object {
        fun from(j: JSONObject): GmailMessageReview {
            require(
                j.getString("executor") in
                    setOf("owner-approved-gmail", "owner-approved-message") &&
                    j.getString("recipientPolicy") in
                        setOf("self-recipient-pilot", "owner-approved-recipients")
            ) {
                "This app does not support that message approval policy"
            }
            val value =
                GmailMessageReview(
                    gmailUuid(j.getString("id")),
                    GmailDraftRecord.from(j.getJSONObject("draft")),
                    j.getString("packetHash"),
                    j.getLong("expiresAt"),
                )
            require(value.packetHash.matches(Regex("[a-f0-9]{64}")))
            return value
        }
    }
}

data class GmailMessageAction(
    val id: String,
    val draftId: String,
    val revision: Int,
    val status: String,
    val account: String,
    val messageId: String?,
    val reason: String?,
    val confirmedAt: String?,
    val checkedAt: String?,
    val checkReason: String?,
) {
    val active
        get() = status in listOf("preparing", "dispatching")

    companion object {
        fun from(j: JSONObject) =
            GmailMessageAction(
                gmailUuid(j.getString("id")),
                gmailUuid(j.getString("draftId")),
                j.getInt("revision"),
                j.getString("status"),
                j.getString("account"),
                j.optionalText("messageId"),
                j.optionalText("reason"),
                j.optionalText("confirmedAt"),
                j.optionalText("checkedAt"),
                j.optionalText("checkReason"),
            )
    }
}

data class GmailMessageCheck(
    val id: String,
    val actionId: String,
    val status: String,
    val reason: String?,
) {
    val active
        get() = status in listOf("preparing", "reading")

    companion object {
        fun from(j: JSONObject) =
            GmailMessageCheck(
                gmailUuid(j.getString("id")),
                gmailUuid(j.getString("actionId")),
                j.getString("status"),
                j.optionalText("reason"),
            )
    }
}
