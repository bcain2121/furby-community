package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONObject

data class ConversationRow(
    val key: String,
    val at: String,
    val order: Int,
    val message: Message? = null,
    val run: Run? = null,
    val draft: MessageDraftCard? = null,
    val ruleDraft: RuleDraftCard? = null,
    val permission: DirectoryRequest? = null,
    val permissionReceipt: Boolean = false,
    val voice: VoiceJob? = null,
    val chatCard: ChatCardPost? = null,
)

/** Stable independent keys keep a draft from moving between user/streaming/final answer rows. */
internal fun conversationTimeline(
    messages: List<Message>,
    orphans: List<Run>,
    cards: List<MessageDraftCard>,
    readingEarlier: Boolean,
    ruleDrafts: List<RuleDraftCard> = emptyList(),
    permissions: List<DirectoryRequest> = emptyList(),
    receiptId: String? = null,
    voiceMessages: List<VoiceJob> = emptyList(),
    chatCards: List<ChatCardPost> = emptyList(),
): List<ConversationRow> {
    // Hide only a generated choice acknowledgement proven by its exact saved answer run and text.
    // Typed replies, ordinary messages and the actual answer/result remain in the conversation.
    val choiceAcknowledgements =
        chatCards
            .filter { it.kind == "choice" }
            .mapNotNull { post ->
                val choice = ChatChoice.from(post.value)
                val selected = choice.selectedOption ?: return@mapNotNull null
                val runId =
                    post.value.optJSONObject("answer")?.optionalText("id") ?: return@mapNotNull null
                runId to
                    ("For “" +
                        choice.title +
                        "”, I chose " +
                        selected.first +
                        " — " +
                        selected.second +
                        ".")
            }
            .toSet()
    val customCardAcknowledgements =
        chatCards
            .filter { it.kind == "custom-card" }
            .mapNotNull { post ->
                val admission =
                    post.value.optJSONObject("response")?.optionalText("admissionText")
                        ?: return@mapNotNull null
                val runId =
                    post.value.optJSONObject("answer")?.optionalText("id") ?: return@mapNotNull null
                runId to admission
            }
            .toSet()
    val syntheticAcknowledgements = choiceAcknowledgements + customCardAcknowledgements
    val rows = mutableListOf<ConversationRow>()
    // Message order is canonical server order, even if a clock correction/import backdates text.
    for (message in messages.asReversed()) rows.add(
        ConversationRow("message:" + message.id, message.createdAt, rows.size, message = message)
    )
    for (run in orphans.asReversed()) {
        val index =
            if (run.createdAt.isEmpty()) 0
            else
                rows
                    .indexOfFirst { it.at.isNotEmpty() && it.at <= run.createdAt }
                    .let { if (it < 0) rows.size else it }
        rows.add(
            index,
            ConversationRow("run:" + run.id, run.createdAt, rows.size, run = run),
        )
    }
    for (card in cards.asReversed()) if (
        !readingEarlier || messages.any { it.runId != null && it.runId == card.draft.runId }
    ) {
        val index =
            rows
                .indexOfFirst { it.at.isNotEmpty() && it.at <= card.createdAt }
                .let { if (it < 0) rows.size else it }
        rows.add(
            index,
            ConversationRow("draft:" + card.id, card.createdAt, rows.size, draft = card),
        )
    }
    for (card in ruleDrafts.asReversed()) if (
        !readingEarlier || messages.any { it.runId == card.sourceRunId }
    ) {
        val index =
            rows
                .indexOfFirst { it.at.isNotEmpty() && it.at <= card.createdAt }
                .let { if (it < 0) rows.size else it }
        rows.add(
            index,
            ConversationRow("rule-draft:" + card.id, card.createdAt, rows.size, ruleDraft = card),
        )
    }
    val postedPermissions =
        chatCards.filter { it.kind == "directory" }.map { it.referenceId }.toSet()
    for (request in permissions.asReversed().filter { it.id !in postedPermissions }) {
        val index = rows.indexOfFirst {
            it.message?.runId == request.runId || it.run?.id == request.runId
        }
        if (!readingEarlier || index >= 0) {
            val anchorAt = if (index < 0) "" else rows[index].at
            rows.add(
                if (index < 0) 0 else index,
                ConversationRow(
                    "permission:" + request.id,
                    anchorAt,
                    rows.size,
                    permission = request,
                ),
            )
        }
    }
    if (receiptId != null && permissions.none { it.id == receiptId })
        rows.add(
            0,
            ConversationRow(
                "permission-receipt:" + receiptId,
                "",
                rows.size,
                permissionReceipt = true,
            ),
        )
    // Active recording, server transcription and voice retry controls render above the composer
    // in VoiceDraftStrip rather than inserting transient status rows into the chat timeline.
    for (card in chatCards.asReversed().filter(::isVisibleChatActionCard)) if (
        !readingEarlier ||
            card.id.startsWith("resolved:") ||
            messages.any {
                it.runId ==
                    (card.value.optionalText("runId")
                        ?: card.value.optionalText("sourceRunId")
                        ?: card.value.optJSONObject("source")?.optionalText("runId"))
            }
    ) {
        val index =
            rows
                .indexOfFirst { it.at.isNotEmpty() && it.at <= card.createdAt }
                .let { if (it < 0) rows.size else it }
        rows.add(
            index,
            ConversationRow(chatActionRowKey(card), card.createdAt, rows.size, chatCard = card),
        )
    }
    // Card-only completions have no chat body. Place cards using the original message/run
    // identities before omitting a blank bubble; files, audio, reactions and task links stay.
    return rows.filterNot { row ->
        val message = row.message
        message != null &&
            ((message.role == "user" &&
                (message.cardAcknowledgement ||
                    (message.runId to message.text) in syntheticAcknowledgements) &&
                message.attachments.isEmpty() &&
                message.voiceSource == null &&
                message.outputs.count == 0) ||
                (message.role == "assistant" &&
                    message.text.isBlank() &&
                    message.attachments.isEmpty() &&
                    message.voiceSource == null &&
                    message.outputs.count == 0 &&
                    message.reactions.isEmpty() &&
                    message.taskId == null))
    }
}

/**
 * Bridges the brief gap between a live run transitioning to `completed` and `loadMessages()`
 * delivering its saved assistant/coordination row, without resurrecting historical completed runs
 * whose messages live on earlier pages.
 */
internal fun hasDeliveredRunOutput(
    runId: String,
    messages: List<Message>,
    chatCards: List<ChatCardPost> = emptyList(),
    permissions: List<DirectoryRequest> = emptyList(),
): Boolean {
    if (messages.any { it.runId == runId && it.role in listOf("assistant", "coordination") }) {
        return true
    }
    if (permissions.any { it.runId == runId && it.status == "pending" }) {
        return true
    }
    return chatCards.any { card ->
        isVisibleChatActionCard(card) &&
            (card.value.optionalText("runId") == runId ||
                card.value.optionalText("sourceRunId") == runId ||
                card.value.optJSONObject("source")?.optionalText("runId") == runId)
    }
}

internal fun shouldShowActiveRunIndicator(
    run: Run,
    messages: List<Message>,
    chatCards: List<ChatCardPost>,
    permissions: List<DirectoryRequest>,
    historyLoading: Boolean,
    viewingEarlier: Boolean,
    liveObservedRunIds: Set<String>,
): Boolean {
    if (run.status in listOf("failed", "cancelled", "interrupted") || run.error != null) {
        return run.status != "completed"
    }
    if (hasDeliveredRunOutput(run.id, messages, chatCards, permissions)) {
        return false
    }
    return run.status != "completed" ||
        isPendingCompletionBridge(run, messages, historyLoading, viewingEarlier, liveObservedRunIds)
}

internal fun isPendingCompletionBridge(
    run: Run,
    messages: List<Message>,
    historyLoading: Boolean,
    viewingEarlier: Boolean,
    liveObservedRunIds: Set<String>,
): Boolean =
    run.status == "completed" &&
        run.id in liveObservedRunIds &&
        historyLoading &&
        !viewingEarlier &&
        run.output.isNotBlank() &&
        messages.none { it.runId == run.id && it.role in listOf("assistant", "coordination") }

internal fun isVisibleChatActionCard(card: ChatCardPost): Boolean =
    when (card.kind) {
        "composio-action" -> card.value.optString("authorization", "owner-review") == "owner-review"
        "integration" ->
            card.value.optString("status") != "succeeded" ||
                card.value.optJSONObject("operation")?.optString("action") == "connect"
        "directory" ->
            card.value.optString("status") == "pending" || card.id.startsWith("resolved:")
        else -> true
    }

/** Common owner proposal card; only implemented service/content pairs are interactive. */
data class MessageDraftCard(
    val service: String,
    val format: String,
    val draft: GmailDraftRecord,
    val createdAt: String,
    val action: GmailMessageAction?,
) {
    val id
        get() = service + ":" + draft.id

    val canReview
        get() = draft.status == "pending" && action?.revision != draft.revision

    val stateLabel
        get() =
            when (action?.status) {
                "preparing" -> "Preparing approved message"
                "dispatching" ->
                    if (draft.content.delivery == "agent")
                        "Waiting for agent to send on ${draft.content.displayChannel}"
                    else "Sending approved message"
                "accepted" -> "${draft.content.displayChannel} accepted it"
                "confirmed" -> "Verified in Sent"
                "uncertain" -> "Delivery needs checking"
                "failed" ->
                    if (action.revision == draft.revision) "Previous attempt failed"
                    else "New version · not sent"
                else ->
                    if (draft.status == "dismissed") "Declined · not sent"
                    else if (draft.status == "locked") "Delivery needs checking" else "Not sent"
            }

    companion object {
        fun from(j: JSONObject): MessageDraftCard {
            val service = j.getString("service")
            val format = j.getString("format")
            require(service in setOf("gmail", "message") && format in setOf("email", "chat")) {
                "Update the app to inspect this message adapter"
            }
            val draft = GmailDraftRecord.from(j)
            val action = j.optJSONObject("action")?.let(GmailMessageAction::from)
            require(action == null || action.draftId == draft.id)
            return MessageDraftCard(service, format, draft, j.getString("createdAt"), action)
        }
    }
}

/**
 * Read-only bounded projection. The existing exact-request controller owns all mutations/recovery.
 */
class MessageDraftCards(private val scope: CoroutineScope, private val denied: (String) -> Unit) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    var enabled by mutableStateOf(false)
        private set

    var threadId by mutableStateOf<String?>(null)
        private set

    var items by mutableStateOf<List<MessageDraftCard>>(emptyList())
        private set

    var more by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    fun bind(client: FurbyApi?, id: String?, supported: Boolean = false) {
        if (api === client && installation == id && enabled == supported) return
        epoch++
        serial++
        api = client
        installation = id
        enabled = supported
        items = emptyList()
        more = false
        loading = false
        error = null
        threadId = null
    }

    fun enter(thread: String) {
        gmailUuid(thread)
        if (threadId == thread) return
        serial++
        threadId = thread
        items = emptyList()
        more = false
        error = null
        loading = false
        refresh()
    }

    fun refresh() {
        val client = api ?: return
        if (!enabled) return
        val thread = threadId ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        scope.launch {
            try {
                val page = client.request("/v1/threads/$thread/drafts")
                require(page.getString("threadId") == thread)
                val values = page.getJSONArray("drafts").items(MessageDraftCard::from)
                require(values.size <= 5 && values.map { it.id }.distinct().size == values.size)
                if (generation != epoch || request != serial || threadId != thread) return@launch
                items = values
                more = page.optionalText("nextBefore") != null
                error = null
            } catch (e: Exception) {
                if (generation == epoch && request == serial && e !is CancellationException) {
                    if (e is ApiFailure && e.status == 401)
                        denied("This phone no longer has access. Pair again to reconnect.")
                    else
                        error =
                            "Draft cards could not be refreshed. Open Drafts & approvals to check saved proposals."
                }
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }
}
