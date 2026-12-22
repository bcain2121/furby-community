package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

data class ChatReaction(val actor: String, val emoji: String) {
    companion object {
        fun from(j: JSONObject) =
            ChatReaction(
                j.getString("actor"),
                j.getString("emoji").also { require(it.length in 1..32) },
            )
    }
}

data class ChatCardPost(
    val id: String,
    val threadId: String,
    val kind: String,
    val referenceId: String,
    val createdAt: String,
    val value: JSONObject,
) {
    companion object {
        fun from(j: JSONObject) =
            ChatCardPost(
                j.getString("id"),
                j.getString("threadId"),
                j.getString("kind").also { require(it in KNOWN_KINDS) },
                j.getString("referenceId"),
                j.getString("createdAt"),
                j.getJSONObject("value"),
            )

        /** Kinds only listed or resolved when this client names them in `include`. */
        val OPT_IN_KINDS = listOf("capability-request", "trigger-handoff-draft", "browser-handoff")

        val KNOWN_KINDS =
            listOf(
                "choice",
                "message-draft",
                "rule-draft",
                "directory",
                "key-setup",
                "integration",
                "run-result",
                "connection-setup",
                "notice-group",
                "composio-action",
                "custom-card",
            ) + OPT_IN_KINDS

        /** A page keeps the cards this client knows; a newer kind never breaks the whole page. */
        fun page(cards: org.json.JSONArray): List<ChatCardPost> =
            cards.items { it }.filter { it.optString("kind") in KNOWN_KINDS }.map(::from)
    }
}

/** The opt-in kinds this client renders, named only once this server advertises each one. */
internal fun chatOptInKinds(features: Collection<String>) =
    listOfNotNull(
        "trigger-handoff-draft".takeIf { TRIGGER_HANDOFF_FEATURE in features },
        "capability-request".takeIf { TASK_CAPABILITY_FEATURE in features },
        "browser-handoff".takeIf { "browser-handoff-v1" in features },
    )

/** The `include` query for opted-in kinds, or nothing when this server has not offered them. */
internal fun chatIncludeQuery(optIn: List<String>, first: Boolean) =
    if (optIn.isEmpty()) "" else (if (first) "?" else "&") + "include=" + optIn.joinToString(",")

internal fun chatActionIdentity(card: ChatCardPost) =
    if (card.kind == "rule-draft")
        "rule:" + card.value.getString("kind") + ":" + card.value.getString("ruleId")
    else card.kind + ":" + card.referenceId

internal fun chatActionRowKey(card: ChatCardPost) = "chat-card:" + chatActionIdentity(card)

data class ChatChoice(
    val id: String,
    val title: String,
    val body: String,
    val options: List<Pair<String, String>>,
    val selected: String?,
    val canCancelTask: Boolean = false,
    val descriptions: Map<String, String> = emptyMap(),
    val recommended: Set<String> = emptySet(),
    val contextText: String? = null,
) {
    val selectedOption
        get() = options.firstOrNull { it.first == selected }

    companion object {
        fun from(j: JSONObject): ChatChoice {
            val rawOptions = j.getJSONArray("options")
            val pairs = mutableListOf<Pair<String, String>>()
            val descriptions = linkedMapOf<String, String>()
            val recommended = linkedSetOf<String>()
            for (i in 0 until rawOptions.length()) {
                val item = rawOptions.getJSONObject(i)
                val id = item.getString("id")
                pairs.add(id to item.getString("label"))
                item
                    .optionalText("description")
                    ?.takeIf { it.isNotBlank() }
                    ?.let {
                        descriptions[id] = it
                    }
                if (item.optBoolean("recommended", false)) recommended.add(id)
            }
            require(pairs.size in 1..8)
            return ChatChoice(
                j.getString("id"),
                j.getString("title"),
                j.getString("body"),
                pairs,
                j.optionalText("selected"),
                j.optBoolean("canCancelTask", false),
                descriptions,
                recommended,
                j.optionalText("contextText")?.takeIf { it.isNotBlank() },
            )
        }
    }
}

/** A saved retry repeats the exact choice, reaction or reference, never a second action. */
class ChatInteractionsController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val changed: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("chat-interactions", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var ownerActions = false
    private var optIn: List<String> = emptyList()
    private var focusedCards: List<ChatCardPost> = emptyList()
    private var focusedSources: List<Pair<String, String>> = emptyList()
    // When each unfinished integration card was last read again, so a bounded batch rotates.
    private val rereads = HashMap<String, Long>()
    private var rereadTurn = 0L
    // Set by a same-installation reconnect: the thread whose browser handoff cards were kept.
    private var rebound = false
    // The pairing (installation and device credential) this controller was bound for.
    private var pairing: String? = null

    /** Shows an exact, newer server copy of one browser handoff card in place. */
    fun showHandoff(card: ChatCardPost) {
        if (card.kind != "browser-handoff" || card.threadId != threadId) return
        val key0 = chatActionIdentity(card)
        if (cards.any { chatActionIdentity(it) == key0 && handoffRank(it) > handoffRank(card) })
            return
        serial++ // An older page read must not put the previous copy back.
        val key = chatActionIdentity(card)
        cards =
            if (cards.any { chatActionIdentity(it) == key })
                cards.map { if (chatActionIdentity(it) == key) card else it }
            // Not on the pages read so far: it is older, so it goes after them.
            else cards + card
    }

    fun showResolved(card: ChatCardPost, kind: String, id: String) {
        require(card.threadId == threadId)
        serial++ // An older refresh must not erase the just-resolved canonical card.
        focusedCards = (listOf(card) + focusedCards).distinctBy { it.id }.take(8)
        focusedSources = (listOf(kind to id) + focusedSources).distinct().take(8)
        cards = (focusedCards + cards).distinctBy(::chatActionIdentity)
        storage
            .edit()
            .putString(
                "focus:$installation:$threadId",
                org.json
                    .JSONArray()
                    .apply {
                        focusedSources.forEach { (k, v) ->
                            put(JSONObject().put("kind", k).put("id", v))
                        }
                    }
                    .toString(),
            )
            .apply()
    }

    var latestRequested by mutableStateOf(false)
        private set

    fun acknowledgeLatest() {
        latestRequested = false
    }

    var supported by mutableStateOf(false)
        private set

    var threadId by mutableStateOf<String?>(null)
        private set

    var cards by mutableStateOf<List<ChatCardPost>>(emptyList())
        private set

    var recentReactions by mutableStateOf(listOf("👍", "❤️", "😂", "🎉"))
        private set

    var next by mutableStateOf<String?>(null)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var blocked by mutableStateOf(false)
        private set

    private fun key(thread: String) = "pending:$installation:$thread"

    /**
     * A browser handoff never moves back once settled: resumed outranks the other final states,
     * which outrank anything still in progress. An older page read cannot undo a newer receipt.
     */
    private fun handoffRank(card: ChatCardPost) =
        if (card.kind != "browser-handoff") 0
        else
            when (card.value.opt("state")) {
                "resumed" -> 2
                "ended",
                "expired",
                "browser_lost" -> 1
                else -> 0
            }

    private fun keepSettledHandoffs(next: List<ChatCardPost>): List<ChatCardPost> {
        val settled = cards.filter { handoffRank(it) > 0 }.associateBy(::chatActionIdentity)
        return next.map { n ->
            settled[chatActionIdentity(n)]?.takeIf { handoffRank(it) > handoffRank(n) } ?: n
        }
    }

    fun bind(
        client: FurbyApi?,
        id: String?,
        enabled: Boolean = false,
        ownerView: Boolean = false,
        optInKinds: List<String> = emptyList(),
        identity: String? = null,
    ) {
        val kinds = optInKinds.filter { it in ChatCardPost.OPT_IN_KINDS }
        // A reconnect with the same pairing and installation keeps the last server copy of each
        // browser handoff card on screen until the thread is read again. Nothing else carries
        // over, and a new pairing, installation or feature set starts empty.
        val keep =
            client != null &&
                identity != null &&
                identity == pairing &&
                id != null &&
                id == installation &&
                enabled == supported &&
                ownerView == ownerActions &&
                kinds == optIn &&
                "browser-handoff" in kinds
        val keptThread = if (keep) threadId else null
        val kept =
            if (keptThread != null) cards.filter { it.kind == "browser-handoff" } else emptyList()
        epoch++
        serial++
        api = client
        pairing = identity
        installation = id
        supported = enabled
        ownerActions = ownerView
        optIn = kinds
        focusedCards = emptyList()
        focusedSources = emptyList()
        rereads.clear()
        threadId = keptThread
        cards = kept
        rebound = keptThread != null
        recentReactions = listOf("👍", "❤️", "😂", "🎉")
        pending = null
        next = null
        busy = false
        blocked = false
        error = null
    }

    fun enter(thread: String) {
        if (threadId == thread && !rebound) return
        UUID.fromString(thread)
        val kept = if (rebound && threadId == thread) cards else emptyList()
        rebound = false
        epoch++
        serial++
        focusedCards = emptyList()
        focusedSources = emptyList()
        rereads.clear()
        threadId = thread
        latestRequested = false
        cards = kept
        next = null
        error = null
        pending = null
        busy = false
        blocked = false
        try {
            pending =
                storage.getString(key(thread), null)?.let {
                    JSONObject(it).also { p ->
                        require(p.getString("thread") == thread)
                        val path = p.getString("path")
                        require(
                            path == "cards/repost" ||
                                Regex(
                                        "(?:messages/[a-f0-9-]{36}|choices/[a-f0-9-]{36}(?:/cancel)?|custom-cards/[a-f0-9-]{36}/(?:respond|cancel))"
                                    )
                                    .matches(path)
                        )
                        require(
                            p.getString("method") ==
                                if (path.startsWith("messages/")) "PUT" else "POST"
                        )
                        val body = p.getJSONObject("body")
                        if (path == "cards/repost") {
                            UUID.fromString(body.getString("id"))
                            UUID.fromString(body.getString("requestKey"))
                            require(
                                body.getString("kind") in
                                    listOf("choice", "message-draft", "rule-draft", "directory")
                            )
                        } else if (path.endsWith("/cancel")) require(body.length() == 0)
                        else if (path.startsWith("custom-cards/")) {
                            require(body.getString("actionId").length in 1..64)
                            UUID.fromString(body.getString("requestKey"))
                            body.getJSONObject("values")
                        } else if (path.startsWith("choices/"))
                            require(
                                body.getString("option") in ('A'..'H').map { c -> c.toString() }
                            )
                        else
                            require(body.isNull("emoji") || body.getString("emoji").length in 1..32)
                    }
                }
        } catch (_: Exception) {
            blocked = true
            error = "A saved chat action needs recovery before another action can be saved."
        }
        if (ownerActions)
            try {
                storage.getString("focus:$installation:$thread", null)?.let {
                    val rows =
                        if (it.startsWith("[")) org.json.JSONArray(it)
                        else org.json.JSONArray().put(JSONObject(it))
                    require(rows.length() <= 8)
                    focusedSources = rows.items { f ->
                        require(
                            f.getString("kind") in
                                listOf(
                                    "run",
                                    "watch",
                                    "schedule",
                                    "gmail-draft",
                                    "directory",
                                    "key-setup",
                                    "notice-group",
                                    "composio-action",
                                    "choice",
                                    "custom-card",
                                )
                        )
                        UUID.fromString(f.getString("id"))
                        f.getString("kind") to f.getString("id")
                    }
                }
            } catch (_: Exception) {
                storage.edit().remove("focus:$installation:$thread").commit()
            }
        refresh()
    }

    fun refresh(older: Boolean = false) {
        val client = api ?: return
        if (!supported) return
        val thread = threadId ?: return
        val before = if (older) next ?: return else null
        val generation = epoch
        val request = ++serial
        val shown = if (older) emptyList() else cards
        scope.launch {
            try {
                val raw =
                    client.request(
                        "/v1/threads/$thread/" +
                            (if (ownerActions) "actions" else "chat") +
                            (before?.let { "?before=$it" } ?: "") +
                            (if (ownerActions) chatIncludeQuery(optIn, before == null) else "")
                    )
                require(raw.getString("threadId") == thread)
                val values = ChatCardPost.page(raw.getJSONArray("cards")).toMutableList()
                require(values.size <= 20 && values.all { it.threadId == thread })
                val cursor = raw.optionalText("nextBefore")
                val reread =
                    if (older) null
                    else unfinishedIntegrations(client, thread, shown, values, generation, request)
                val resolved = focusedSources.mapNotNull { (kind, id) ->
                    try {
                        ChatCardPost.from(
                                client
                                    .request(
                                        "/v1/chat-actions/resolve?kind=$kind&id=$id&threadId=$thread" +
                                            chatIncludeQuery(optIn, false)
                                    )
                                    .getJSONObject("card")
                            )
                            .also { require(it.threadId == thread) }
                    } catch (e: ApiFailure) {
                        if (!e.fromFurby || e.status !in listOf(403, 404)) throw e
                        null
                    }
                }
                val recent =
                    raw.optJSONArray("recentReactions")?.let { a ->
                        require(a.length() <= 4)
                        (0 until a.length()).map {
                            a.getString(it).also { emoji -> require(emoji.length in 1..32) }
                        }
                    }
                if (generation == epoch && request == serial && threadId == thread) {
                    focusedCards = resolved
                    if (older) {
                        cards = (resolved + cards + values).distinctBy(::chatActionIdentity)
                        next = cursor
                    } else {
                        val freshIds = (resolved + values).map(::chatActionIdentity).toSet()
                        val updated = reread?.values.orEmpty()
                        val retainedOlder =
                            cards
                                .filterNot { chatActionIdentity(it) in freshIds }
                                .mapNotNull { card ->
                                    if (card.id in updated) updated[card.id] else card
                                }
                        // Only the accepted latest refresh records which cards it read again.
                        reread?.let {
                            rereads.keys.retainAll(it.missing)
                            rereadTurn++
                            it.batch.forEach { id -> rereads[id] = rereadTurn }
                        }
                        cards =
                            keepSettledHandoffs(
                                (resolved + values + retainedOlder).distinctBy(::chatActionIdentity)
                            )
                        if (retainedOlder.isEmpty() || next == null) next = cursor
                    }
                    if (recent != null) recentReactions = recent
                    if (pending == null && !blocked) error = null
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial && e !is CancellationException) fail(e)
            }
        }
    }

    /**
     * The actions page stops listing an integration card once its search succeeds, so a card that
     * was still running when last listed is read again by its own reference instead of being kept
     * as a frozen copy. A missing card maps to null and is removed. Other kinds, finished cards and
     * cards still listed are kept exactly as before, so older pages are never refetched. At most
     * eight are read per refresh, least recently read first, so no card waits forever. This only
     * reads the bookkeeping; the caller records it when its refresh is the one accepted.
     */
    private suspend fun unfinishedIntegrations(
        client: FurbyApi,
        thread: String,
        shown: List<ChatCardPost>,
        fresh: List<ChatCardPost>,
        generation: Int,
        request: Int,
    ): Reread? {
        if (generation != epoch || request != serial) return null
        val freshIds = fresh.map(::chatActionIdentity).toSet()
        val missing = shown.filter {
            it.kind == "integration" &&
                it.value.optionalText("status") != "succeeded" &&
                chatActionIdentity(it) !in freshIds
        }
        val batch = missing.sortedBy { rereads[chatActionIdentity(it)] ?: -1L }.take(8)
        val values = batch.associate { card ->
            card.id to
                try {
                    // The viewer's thread authorizes the read; the card keeps that outer thread.
                    val value =
                        client.request("/v1/threads/$thread/integrations/${card.referenceId}")
                    val source = card.value
                    if (
                        value.optionalText("id") != card.referenceId ||
                            value.optionalText("threadId") == null ||
                            value.optionalText("threadId") != source.optionalText("threadId") ||
                            value.optionalText("agentId") != source.optionalText("agentId")
                    )
                        card // A different source is never adopted; the card stays as it was.
                    else {
                        // Sign-in links are transient and never kept in the chat feed.
                        value.optJSONObject("data")?.remove("authUrl")
                        card.copy(value = value)
                    }
                } catch (e: ApiFailure) {
                    if (!e.fromFurby || e.status !in listOf(403, 404)) throw e
                    null
                }
        }
        return Reread(
            missing.map(::chatActionIdentity).toSet(),
            batch.map(::chatActionIdentity),
            values,
        )
    }

    private class Reread(
        val missing: Set<String>,
        val batch: List<String>,
        val values: Map<String, ChatCardPost?>,
    )

    fun react(message: Message, emoji: String?) {
        save("messages/${message.id}", "PUT", JSONObject().put("emoji", emoji ?: JSONObject.NULL))
    }

    private fun replaceCardValue(kind: String, referenceId: String, nextValue: JSONObject) {
        focusedCards = focusedCards.map { post ->
            if (post.kind == kind && post.referenceId == referenceId) post.copy(value = nextValue)
            else post
        }
        cards = cards.map { post ->
            if (post.kind == kind && post.referenceId == referenceId) post.copy(value = nextValue)
            else post
        }
    }

    private fun optimisticCustomCardValue(
        card: CustomCard,
        actionId: String,
        values: JSONObject,
        base: JSONObject,
    ): JSONObject {
        val effectiveActions =
            if (card.actions.isNotEmpty()) card.actions
            else listOf(CustomCardAction("submit", "Submit", "primary"))
        val action =
            effectiveActions.firstOrNull { it.id == actionId }
                ?: CustomCardAction(actionId, "Submitted", "primary")
        val summaryParts = mutableListOf<String>()
        val detailLines = mutableListOf<String>()
        for (block in card.blocks) {
            when (block) {
                is CustomCardBlock.InputField -> {
                    val trimmed = values.optString(block.id, block.defaultValue).trim()
                    if (trimmed.isNotEmpty()) {
                        summaryParts.add("${block.label}: ${trimmed.take(40)}")
                        detailLines.add("- ${block.label}: $trimmed")
                    }
                }
                is CustomCardBlock.ToggleField -> {
                    val on =
                        if (values.has(block.id)) values.optBoolean(block.id, block.defaultValue)
                        else block.defaultValue
                    val stateText = if (on) "On" else "Off"
                    summaryParts.add("${block.label}: $stateText")
                    detailLines.add("- ${block.label}: $stateText")
                }
                is CustomCardBlock.SelectField -> {
                    val optionMap = block.options.toMap()
                    val chosenIds =
                        if (block.multiple) {
                            val arr = values.optJSONArray(block.id)
                            if (arr != null) (0 until arr.length()).map { arr.getString(it) }
                            else block.defaultValues
                        } else {
                            listOfNotNull(
                                values
                                    .optString(
                                        block.id,
                                        block.defaultValues.firstOrNull().orEmpty(),
                                    )
                                    .takeIf { it.isNotEmpty() }
                            )
                        }
                    val labels = chosenIds.mapNotNull { optionMap[it] }
                    if (labels.isNotEmpty()) {
                        summaryParts.add("${block.label}: ${labels.joinToString(", ")}")
                        detailLines.add("- ${block.label}: ${labels.joinToString(", ")}")
                    }
                }
                else -> Unit
            }
        }
        val headerLine = "For card “${card.title}”, I selected “${action.label}”."
        val admissionText =
            if (detailLines.isNotEmpty()) headerLine + "\n" + detailLines.joinToString("\n")
            else headerLine
        val summary =
            (if (summaryParts.isNotEmpty())
                    "${action.label} · ${summaryParts.take(2).joinToString(" · ")}"
                else action.label)
                .take(200)
        return JSONObject(base.toString())
            .put("status", "submitted")
            .put("canCancelTask", false)
            .put(
                "response",
                JSONObject()
                    .put("actionId", action.id)
                    .put("actionLabel", action.label)
                    .put("summary", summary)
                    .put("values", JSONObject(values.toString()))
                    .put("admissionText", admissionText),
            )
    }

    fun choose(card: ChatChoice, option: String) {
        if (save("choices/${card.id}", "POST", JSONObject().put("option", option))) {
            cards
                .firstOrNull { it.kind == "choice" && it.referenceId == card.id }
                ?.let { existing ->
                    replaceCardValue(
                        "choice",
                        card.id,
                        JSONObject(existing.value.toString())
                            .put("selected", option)
                            .put("canCancelTask", false),
                    )
                }
        }
    }

    fun cancelTask(card: ChatChoice) {
        if (card.canCancelTask && card.selected == null)
            save("choices/${card.id}/cancel", "POST", JSONObject())
    }

    internal fun respondCustomCard(card: CustomCard, actionId: String, values: JSONObject) {
        if (card.status == "pending") {
            val saved =
                save(
                    "custom-cards/${card.id}/respond",
                    "POST",
                    JSONObject()
                        .put("actionId", actionId)
                        .put("values", values)
                        .put("requestKey", UUID.randomUUID().toString()),
                )
            if (saved) {
                cards
                    .firstOrNull { it.kind == "custom-card" && it.referenceId == card.id }
                    ?.let { existing ->
                        replaceCardValue(
                            "custom-card",
                            card.id,
                            optimisticCustomCardValue(card, actionId, values, existing.value),
                        )
                    }
            }
        }
    }

    internal fun cancelCustomCardTask(card: CustomCard) {
        if (card.canCancelTask && card.status == "pending")
            save("custom-cards/${card.id}/cancel", "POST", JSONObject())
    }

    fun repost(kind: String, id: String) {
        save(
            "cards/repost",
            "POST",
            JSONObject()
                .put("kind", kind)
                .put("id", id)
                .put("requestKey", UUID.randomUUID().toString()),
        )
    }

    private fun save(path: String, method: String, body: JSONObject): Boolean {
        val thread = threadId ?: return false
        if (!supported || busy || blocked || pending != null) return false
        val value =
            JSONObject()
                .put("thread", thread)
                .put("path", path)
                .put("method", method)
                .put("body", body)
        if (!storage.edit().putString(key(thread), value.toString()).commit()) {
            error = "Could not save this chat action for retry."
            return false
        }
        pending = value
        submit(value)
        return true
    }

    fun retry() {
        if (!busy) pending?.let(::submit)
    }

    private fun submit(value: JSONObject) {
        val client = api ?: return
        val thread = value.getString("thread")
        if (thread != threadId) return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val path = value.getString("path")
                val response =
                    client.request(
                        "/v1/threads/$thread/chat/" + path,
                        value.getString("method"),
                        value.getJSONObject("body"),
                    )
                if (generation == epoch) {
                    response.optJSONObject("card")?.let { serverCard ->
                        val cardId = serverCard.optString("id")
                        if (cardId.isNotEmpty()) {
                            if (path.startsWith("custom-cards/")) {
                                replaceCardValue("custom-card", cardId, serverCard)
                            } else if (path.startsWith("choices/")) {
                                replaceCardValue("choice", cardId, serverCard)
                            }
                        }
                    }
                    check(storage.edit().remove(key(thread)).commit())
                    pending = null
                    if (!path.startsWith("messages/") && !path.endsWith("/cancel"))
                        latestRequested = true
                    changed(thread)
                    refresh()
                }
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) {
                    if (
                        e is ApiFailure &&
                            e.fromFurby &&
                            e.status in listOf(400, 403, 404, 409, 422)
                    ) {
                        storage.edit().remove(key(thread)).commit()
                        pending = null
                        changed(thread)
                        refresh()
                    }
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    private fun fail(e: Exception) {
        if (e is ApiFailure && e.fromFurby && e.status == 401)
            denied("Pair this device again to update chat.")
        else error = e.message ?: "Could not confirm the chat action. Retry the saved action."
    }
}
