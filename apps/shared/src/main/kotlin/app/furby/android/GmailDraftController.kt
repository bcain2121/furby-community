package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * Local edits and exact keyed requests survive recreation. Reconnection only reads; recovery
 * requires a tap.
 */
class GmailDraftController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val cardId: String?,
) {
    constructor(
        context: PlatformContext,
        scope: CoroutineScope,
        denied: (String) -> Unit,
    ) : this(context, scope, denied, null)

    init {
        cardId?.let(::gmailUuid)
    }

    private var sharedAdapter = false

    private fun adapterPath(path: String) =
        if (sharedAdapter)
            path.replace(Regex("^/v1/gmail/(drafts|reviews|actions|checks)")) {
                "/v1/message-${it.groupValues[1]}/gmail"
            }
        else path

    private fun legacyPath(path: String) =
        path.replace(Regex("^/v1/message-(drafts|reviews|actions|checks)/gmail")) {
            "/v1/gmail/${it.groupValues[1]}"
        }

    private suspend fun read(client: FurbyApi, path: String) =
        client.request(
            if (
                sharedAdapter && path.startsWith("/v1/gmail/drafts?") ||
                    sharedAdapter && path == "/v1/gmail/drafts"
            )
                path.replace("/v1/gmail/drafts", "/v1/message-drafts")
            else adapterPath(path)
        )

    private val storage =
        context.getSharedPreferences("gmail-message-drafts", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var poll: Job? = null
    var scopeAgent by mutableStateOf<String?>(null)
        private set

    var sourceThread by mutableStateOf<String?>(null)
        private set

    var items by mutableStateOf<List<GmailDraftItem>>(emptyList())
        private set

    var next by mutableStateOf<String?>(null)
        private set

    var saved by mutableStateOf<GmailDraftRecord?>(null)
        private set

    var editor by mutableStateOf<GmailMessageEditor?>(null)
        private set

    var review by mutableStateOf<GmailMessageReview?>(null)
        private set

    var action by mutableStateOf<GmailMessageAction?>(null)
        private set

    var actionDraft by mutableStateOf<GmailDraftRecord?>(null)
        private set

    var check by mutableStateOf<GmailMessageCheck?>(null)
        private set

    var history by mutableStateOf<List<GmailMessageAction>>(emptyList())
        private set

    var historyNext by mutableStateOf<String?>(null)
        private set

    var files by mutableStateOf<List<ArtifactRecord>>(emptyList())
        private set

    var filesNext by mutableStateOf<String?>(null)
        private set

    var picking by mutableStateOf(false)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun prefix(id: String?) = if (cardId == null) "$id:" else "$id:card:$cardId:"

    private fun key(name: String) = prefix(installation) + name

    private fun editKey(e: GmailMessageEditor) = key("edit:" + (e.draftId ?: "new:" + e.threadId))

    /**
     * Move older screen-scoped recovery into its card atomically, retaining exact request bytes.
     */
    private fun migrateLegacy() {
        val id = installation ?: return
        val draft = cardId ?: return
        val edit = storage.edit()
        var changed = false
        if (!storage.getBoolean(key("migrated"), false)) {
            val old = "$id:edit:$draft"
            val value = storage.getString(old, null)
            if (value != null && storage.getString(key("edit:$draft"), null) == null)
                edit.putString(key("edit:$draft"), value).remove(old)
            edit.putBoolean(key("migrated"), true)
            changed = true
        }
        val legacy = storage.getString("$id:pending", null)
        if (
            legacy != null &&
                runCatching { JSONObject(legacy).optionalText("draftId") == draft }
                    .getOrDefault(false)
        ) {
            recovery(JSONObject(legacy))
            val current = storage.getString(key("pending"), null)
            if (current == null || current == legacy) {
                edit.putString(key("pending"), legacy).remove("$id:pending")
                changed = true
            }
        }
        if (changed)
            check(edit.commit()) { "Could not retain the previous draft recovery in this card" }
    }

    private fun rememberView(draftId: String? = saved?.id, actionId: String? = action?.id) {
        val thread = sourceThread ?: return
        storage
            .edit()
            .putString(
                key("view"),
                JSONObject()
                    .put("threadId", thread)
                    .put("agentId", scopeAgent ?: JSONObject.NULL)
                    .put("draftId", draftId ?: JSONObject.NULL)
                    .put("actionId", actionId ?: JSONObject.NULL)
                    .put("newDraft", editor != null && editor?.draftId == null)
                    .toString(),
            )
            .apply()
    }

    private fun recovery(j: JSONObject): JSONObject {
        require(j.length() == 6 && j.getInt("v") == 1)
        val op = j.getString("op")
        val path = legacyPath(j.getString("path"))
        val body = j.getJSONObject("body")
        gmailUuid(body.getString("requestKey"))
        val draftId = j.optionalText("draftId")?.let(::gmailUuid)
        val revision = j.getInt("revision")
        require(revision >= 0)
        require(cardId == null || draftId == cardId && op != "create") {
            "Saved action belongs to a different draft card"
        }
        when (op) {
            "create" -> {
                require(
                    path == "/v1/gmail/drafts" &&
                        draftId == null &&
                        revision == 0 &&
                        body.length() == 3
                )
                gmailUuid(body.getString("threadId"))
                require(GmailMessageContent.from(body.getJSONObject("content")).problem() == null)
            }
            "save" -> {
                require(
                    draftId != null &&
                        path == "/v1/gmail/drafts/$draftId" &&
                        revision > 0 &&
                        body.getInt("revision") == revision &&
                        body.length() == 3
                )
                require(GmailMessageContent.from(body.getJSONObject("content")).problem() == null)
            }
            "dismiss",
            "review" -> {
                require(
                    draftId != null &&
                        revision > 0 &&
                        body.getInt("revision") == revision &&
                        body.length() == 2 &&
                        path ==
                            "/v1/gmail/drafts/$draftId/" +
                                (if (op == "review") "reviews" else "dismiss")
                )
            }
            "approve",
            "check" -> {
                require(draftId != null && revision > 0 && body.length() == 1)
                require(
                    path.matches(
                        Regex(
                            if (op == "approve") "/v1/gmail/reviews/[a-f0-9-]{36}/approve"
                            else "/v1/gmail/actions/[a-f0-9-]{36}/checks"
                        )
                    )
                )
            }
            else -> error("Unsupported Gmail recovery")
        }
        return j
    }

    fun bind(
        client: FurbyApi?,
        id: String?,
        useSharedAdapter: Boolean = false,
        forgetLocal: Boolean = true,
    ) {
        if (api === client && installation == id && sharedAdapter == useSharedAdapter) return
        sharedAdapter = useSharedAdapter
        val old = installation
        epoch++
        serial++
        poll?.cancel()
        api = client
        installation = id
        busy = false
        loading = false
        scopeAgent = null
        sourceThread = null
        items = emptyList()
        next = null
        saved = null
        editor = null
        review = null
        action = null
        actionDraft = null
        check = null
        history = emptyList()
        historyNext = null
        files = emptyList()
        filesNext = null
        picking = false
        error = null
        notice = null
        blocked = false
        if (client == null && old != null && forgetLocal) {
            val edit = storage.edit()
            storage.all.keys.filter { it.startsWith(prefix(old)) }.forEach { edit.remove(it) }
            edit.commit()
        }
        pending = null
        try {
            migrateLegacy()
            pending =
                id?.let { storage.getString(key("pending"), null) }
                    ?.let { recovery(JSONObject(it)) }
        } catch (_: Exception) {
            blocked = true
            error =
                "Saved Gmail recovery is unreadable. Sending and editing are locked until its receipt is reviewed."
        }
    }

    /** Update an inline card from the canonical projection without replacing unsaved local text. */
    fun present(value: GmailDraftRecord, receipt: GmailMessageAction?, agentScope: String?) {
        require(cardId == null || value.id == cardId)
        val previous = saved
        if (previous != null && previous.id == value.id && previous.revision > value.revision)
            return
        val hadEdits = changed || conflict
        scopeAgent = agentScope
        sourceThread = value.threadId
        saved = value
        if (editor == null) {
            try {
                editor =
                    storage.getString(key("edit:" + value.id), null)?.let {
                        GmailMessageEditor.from(JSONObject(it)).also { e ->
                            require(e.draftId == value.id && e.threadId == value.threadId)
                        }
                    } ?: GmailMessageEditor.saved(value)
            } catch (_: Exception) {
                blocked = true
                error =
                    "This local edit is unreadable. Saved history remains available; new actions are locked."
            }
        } else if (!hadEdits && !busy && pending == null) editor = GmailMessageEditor.saved(value)
        if (
            review?.draft?.let {
                it.id != value.id || it.revision != value.revision || it.content != value.content
            } == true
        )
            review = null
        if (action?.revision?.let { it < value.revision } == true) {
            poll?.cancel()
            action = null
            actionDraft = null
            check = null
        }
        fun rank(a: GmailMessageAction) =
            when (a.status) {
                "preparing" -> 0
                "dispatching" -> 1
                "confirmed" -> 3
                else -> 2
            }
        if (
            receipt != null &&
                receipt.draftId == value.id &&
                receipt.revision == value.revision &&
                (action == null ||
                    rank(receipt) > rank(action!!) ||
                    receipt.status == action?.status &&
                        (action?.checkedAt == null ||
                            receipt.checkedAt != null && receipt.checkedAt >= action!!.checkedAt!!))
        ) {
            action = receipt
            actionDraft = value
        }
    }

    fun editReviewed() {
        if (!busy && pending == null) {
            review = null
            notice = null
        }
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.fromFurby && e.status == 401) {
            denied("This phone no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "Gmail proposals could not be checked."
    }

    fun enter(agentId: String?, threadId: String) {
        if (scopeAgent != agentId || sourceThread != threadId) {
            serial++
            poll?.cancel()
            saved = null
            editor = null
            review = null
            action = null
            actionDraft = null
            check = null
            history = emptyList()
            files = emptyList()
            picking = false
        }
        scopeAgent = agentId
        sourceThread = gmailUuid(threadId)
        rememberView()
        refresh()
    }

    fun resume(fallbackAgent: String?, fallbackThread: String) {
        if (sourceThread != null) {
            refresh()
            action?.let { observe() }
            return
        }
        try {
            val view = storage.getString(key("view"), null)?.let(::JSONObject)
            val agent = view?.optionalText("agentId")?.let(::gmailUuid)
            val thread = view?.getString("threadId")?.let(::gmailUuid) ?: fallbackThread
            val draft = view?.optionalText("draftId")?.let(::gmailUuid)
            val receipt = view?.optionalText("actionId")?.let(::gmailUuid)
            enter(if (view == null) fallbackAgent else agent, thread)
            if (draft != null) open(draft, restoreActionId = receipt)
            else if (view?.optBoolean("newDraft") == true) newDraft()
        } catch (e: Exception) {
            enter(fallbackAgent, fallbackThread)
            fail(e)
        }
    }

    fun refresh(older: Boolean = false) {
        val client = api ?: return
        val before = if (older) next ?: return else null
        val generation = epoch
        val request = ++serial
        val agent = scopeAgent
        loading = true
        scope.launch {
            try {
                val query =
                    listOfNotNull(agent?.let { "agentId=$it" }, before?.let { "before=$it" })
                        .joinToString("&")
                val page = read(client, "/v1/gmail/drafts" + if (query.isEmpty()) "" else "?$query")
                val incoming = page.getJSONArray("drafts").items(GmailDraftItem::from)
                if (generation != epoch || request != serial) return@launch
                items =
                    if (older) (items + incoming).distinctBy { it.id }.takeLast(200) else incoming
                next = page.optionalText("nextBefore")
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun open(
        id: String,
        reviewOnOpen: Boolean = false,
        expectedRevision: Int? = null,
        restoreActionId: String? = null,
    ) {
        if (busy) return
        val client = api ?: return
        gmailUuid(id)
        val generation = epoch
        val request = ++serial
        poll?.cancel()
        loading = true
        saved = null
        editor = null
        review = null
        action = null
        actionDraft = null
        check = null
        picking = false
        error = null
        notice = null
        rememberView(id, restoreActionId)
        scope.launch {
            try {
                val value = GmailDraftRecord.from(read(client, "/v1/gmail/drafts/$id"))
                require(value.id == id)
                if (generation != epoch || request != serial) return@launch
                saved = value
                if (sourceThread == null) sourceThread = value.threadId
                try {
                    editor =
                        storage.getString(key("edit:$id"), null)?.let {
                            GmailMessageEditor.from(JSONObject(it)).also { e ->
                                require(e.draftId == id && e.threadId == value.threadId)
                            }
                        } ?: GmailMessageEditor.saved(value)
                } catch (_: Exception) {
                    blocked = true
                    error =
                        "This local edit is unreadable. Saved history remains available; new actions are locked."
                }
                rememberView(id, restoreActionId)
                loadHistory()
                if (restoreActionId != null) {
                    val restored =
                        GmailMessageAction.from(read(client, "/v1/gmail/actions/$restoreActionId"))
                    require(restored.id == restoreActionId && restored.draftId == id)
                    if (generation != epoch || request != serial) return@launch
                    action = restored
                    rememberView()
                    observe()
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
            if (generation == epoch && request == serial && reviewOnOpen && saved?.id == id) {
                if (expectedRevision != null && saved?.revision != expectedRevision)
                    error =
                        "This draft changed. Compare the current saved revision before reviewing."
                else prepare()
            }
        }
    }

    fun newDraft(account: String = "") {
        if (busy || pending != null || blocked) return
        val thread = sourceThread ?: return
        try {
            saved = null
            review = null
            action = null
            history = emptyList()
            editor =
                storage.getString(key("edit:new:$thread"), null)?.let {
                    GmailMessageEditor.from(JSONObject(it)).also { e ->
                        require(e.draftId == null && e.threadId == thread)
                    }
                }
                    ?: GmailMessageEditor(
                        null,
                        thread,
                        0,
                        account,
                        account,
                        "",
                        "",
                        "",
                        "",
                        emptyList(),
                    )
            notice = null
            error = null
            rememberView()
        } catch (e: Exception) {
            blocked = true
            fail(e)
        }
    }

    fun edit(change: (GmailMessageEditor) -> GmailMessageEditor) {
        if (
            busy ||
                loading ||
                pending != null ||
                blocked ||
                review != null ||
                saved?.status?.let { it != "pending" } == true
        )
            return
        editor?.let {
            try {
                val next = change(it)
                if (
                    listOf(next.account, next.to, next.cc, next.bcc, next.subject, next.body)
                        .any(::protectedAuthInput)
                ) {
                    error =
                        "Use the protected sign-in form. Authorization input cannot be stored in a draft."
                    return
                }
                check(storage.edit().putString(editKey(next), next.json().toString()).commit()) {
                    "Could not save this local edit"
                }
                editor = next
                notice = "Local changes · not yet saved to Furby"
                error = null
            } catch (e: Exception) {
                fail(e)
            }
        }
    }

    val changed
        get() = editor?.let { saved == null || it.content() != saved?.content } ?: false

    val conflict
        get() = editor?.let { saved != null && it.revision != saved?.revision } ?: false

    fun useSaved() {
        if (busy || pending != null || blocked) return
        saved?.let {
            val value = GmailMessageEditor.saved(it)
            if (storage.edit().remove(editKey(value)).commit()) {
                editor = value
                notice = "Loaded Furby's saved revision ${it.revision}"
                error = null
            }
        }
    }

    fun keepEdits() {
        if (!conflict || busy || pending != null || blocked) return
        editor?.let { value ->
            saved?.let { current ->
                edit { value.copy(revision = current.revision) }
                notice =
                    "Your edits now target saved revision ${current.revision}. Save and review again."
            }
        }
    }

    fun save() {
        val e = editor ?: return
        try {
            e.content().problem()?.let {
                error = it
                return
            }
            val body = JSONObject().put("content", e.content().json())
            if (e.draftId == null) body.put("threadId", e.threadId)
            else body.put("revision", e.revision)
            mutate(
                if (e.draftId == null) "create" else "save",
                if (e.draftId == null) "/v1/gmail/drafts" else "/v1/gmail/drafts/${e.draftId}",
                body,
                e.draftId,
                e.revision,
            )
        } catch (ex: Exception) {
            fail(ex)
        }
    }

    fun dismiss() {
        val d = saved ?: return
        mutate(
            "dismiss",
            "/v1/gmail/drafts/${d.id}/dismiss",
            JSONObject().put("revision", d.revision),
            d.id,
            d.revision,
        )
    }

    fun prepare() {
        val d = saved ?: return
        if (changed || conflict) {
            error = "Save your edits and compare the current revision before reviewing."
            return
        }
        mutate(
            "review",
            "/v1/gmail/drafts/${d.id}/reviews",
            JSONObject().put("revision", d.revision),
            d.id,
            d.revision,
        )
    }

    fun approve() {
        val r = review ?: return
        if (r.expiresAt <= System.currentTimeMillis()) {
            error = "This approval expired. Return to the saved draft and review it again."
            return
        }
        mutate(
            "approve",
            "/v1/gmail/reviews/${r.id}/approve",
            JSONObject(),
            r.draft.id,
            r.draft.revision,
        )
    }

    fun approveExact(id: String) {
        if (review?.id != id) {
            error = "This review changed. Read the current message before approving."
            return
        }
        approve()
    }

    fun verify() {
        val a = action ?: return
        mutate("check", "/v1/gmail/actions/${a.id}/checks", JSONObject(), a.draftId, a.revision)
    }

    private fun mutate(
        op: String,
        path: String,
        body: JSONObject,
        draftId: String?,
        revision: Int,
    ) {
        if (busy || loading || pending != null || blocked) return
        try {
            body.put("requestKey", UUID.randomUUID().toString())
            val request =
                recovery(
                    JSONObject()
                        .put("op", op)
                        .put("path", adapterPath(path))
                        .put("body", body)
                        .put("draftId", draftId ?: JSONObject.NULL)
                        .put("revision", revision)
                        .put("v", 1)
                )
            check(storage.edit().putString(key("pending"), request.toString()).commit()) {
                "Could not retain the exact request for receipt recovery"
            }
            pending = request
            submit(request)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun recover() {
        if (!busy && !blocked) pending?.let(::submit)
    }

    private fun submit(request: JSONObject) {
        val client = api ?: return
        val generation = epoch
        val pendingKey = key("pending")
        val op = request.getString("op")
        busy = true
        error = null
        scope.launch {
            try {
                val response =
                    client.request(
                        request.getString("path"),
                        if (op == "save") "PATCH" else "POST",
                        request.getJSONObject("body"),
                    )
                if (generation != epoch) return@launch
                var draft: GmailDraftRecord? = null
                var reviewed: GmailMessageReview? = null
                var executed: GmailMessageAction? = null
                var checked: GmailMessageCheck? = null
                var acceptedDraft: GmailDraftRecord? = null
                when (op) {
                    "create",
                    "save",
                    "dismiss" -> {
                        draft = GmailDraftRecord.from(response.getJSONObject("draft"))
                        require(
                            request.optionalText("draftId") == null ||
                                draft.id == request.getString("draftId")
                        )
                    }
                    "review" -> {
                        reviewed = GmailMessageReview.from(response)
                        require(
                            reviewed.draft.id == request.getString("draftId") &&
                                reviewed.draft.revision == request.getInt("revision")
                        )
                    }
                    "approve" -> {
                        executed = GmailMessageAction.from(response)
                        require(
                            executed.draftId == request.getString("draftId") &&
                                executed.revision == request.getInt("revision")
                        )
                    }
                    "check" -> {
                        checked = GmailMessageCheck.from(response)
                        require(
                            legacyPath(request.getString("path")) ==
                                "/v1/gmail/actions/${checked.actionId}/checks"
                        )
                    }
                }
                if (op in listOf("create", "save")) {
                    val current = draft!!
                    val revision = response.getInt("acceptedRevision")
                    require(revision == if (op == "create") 1 else request.getInt("revision") + 1)
                    require(current.revision >= revision)
                    val exact =
                        if (current.revision == revision) current
                        else
                            GmailDraftRecord.from(
                                read(client, "/v1/gmail/drafts/${current.id}?revision=$revision")
                            )
                    require(
                        exact.id == current.id &&
                            exact.revision == revision &&
                            exact.content ==
                                GmailMessageContent.from(
                                    request.getJSONObject("body").getJSONObject("content")
                                )
                    ) {
                        "The saved message did not match its exact request"
                    }
                    if (op == "create")
                        require(
                            exact.threadId == request.getJSONObject("body").getString("threadId")
                        )
                    acceptedDraft = exact
                }
                if (generation != epoch) return@launch
                val edit = storage.edit().remove(pendingKey)
                if (op in listOf("create", "save")) {
                    editor?.let { edit.remove(editKey(it)) }
                    acceptedDraft
                        ?.takeIf { it.revision != draft?.revision }
                        ?.let {
                            val retained = GmailMessageEditor.saved(it)
                            edit.putString(editKey(retained), retained.json().toString())
                        }
                }
                check(edit.commit()) {
                    "The request was accepted, but its receipt needs recovery. Recover the same request."
                }
                pending = null
                draft?.let {
                    saved = it
                    editor = GmailMessageEditor.saved(acceptedDraft ?: it)
                    review = null
                    notice =
                        if (acceptedDraft != null && acceptedDraft.revision != it.revision)
                            "Your save is confirmed. A newer revision exists; your accepted text is retained for comparison."
                        else if (op == "dismiss")
                            "Draft declined. Dismissing does not send a message."
                        else
                            "Saved revision ${response.getInt("acceptedRevision")}. Saving itself does not send."
                    loadHistory()
                }
                reviewed?.let {
                    review = it
                    notice = null
                }
                executed?.let {
                    action = it
                    review = null
                    notice = null
                    observe()
                }
                checked?.let {
                    check = it
                    observe()
                }
                rememberView()
                migrateLegacy()
                pending = storage.getString(key("pending"), null)?.let { recovery(JSONObject(it)) }
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.fromFurby &&
                            e.status in listOf(400, 403, 404, 409, 422, 429) &&
                            storage.edit().remove(pendingKey).commit()
                    ) {
                        pending = null
                        review = null
                        notice =
                            "No new action was admitted by this request. Refresh the saved draft to compare its current state."
                    }
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun loadHistory(older: Boolean = false) {
        val client = api ?: return
        val id = saved?.id ?: return
        val before = if (older) historyNext ?: return else null
        val generation = epoch
        scope.launch {
            try {
                val page =
                    read(
                        client,
                        "/v1/gmail/drafts/$id/actions" + (before?.let { "?before=$it" } ?: ""),
                    )
                val values = page.getJSONArray("actions").items(GmailMessageAction::from)
                if (generation == epoch && saved?.id == id) {
                    history =
                        if (older) (history + values).distinctBy { it.id }.takeLast(100) else values
                    historyNext = page.optionalText("nextBefore")
                }
            } catch (e: Exception) {
                if (generation == epoch && saved?.id == id) fail(e)
            }
        }
    }

    fun showAction(value: GmailMessageAction) {
        if (busy) return
        action = value
        actionDraft = null
        check = null
        review = null
        rememberView()
        observe()
    }

    fun observe() {
        val client = api ?: return
        val id = action?.id ?: return
        val generation = epoch
        poll?.cancel()
        poll = scope.launch {
            try {
                do {
                    val value = GmailMessageAction.from(read(client, "/v1/gmail/actions/$id"))
                    require(value.id == id)
                    val exact =
                        if (
                            actionDraft?.id != value.draftId ||
                                actionDraft?.revision != value.revision
                        )
                            GmailDraftRecord.from(
                                read(
                                    client,
                                    "/v1/gmail/drafts/${value.draftId}?revision=${value.revision}",
                                )
                            )
                        else actionDraft
                    val current = check?.takeIf { it.active }
                    val checked = current?.let {
                        GmailMessageCheck.from(read(client, "/v1/gmail/checks/${it.id}"))
                    }
                    if (generation != epoch || action?.id != id) return@launch
                    require(exact?.id == value.draftId && exact.revision == value.revision)
                    actionDraft = exact
                    action = value
                    if (checked != null) {
                        require(checked.id == current.id && checked.actionId == id)
                        check = checked
                    }
                    if (!value.active && check?.active != true) {
                        loadHistory()
                        return@launch
                    }
                    delay(800)
                } while (isActive)
            } catch (e: Exception) {
                if (generation == epoch && action?.id == id) fail(e)
            }
        }
    }

    fun cancel() {
        val client = api ?: return
        val a = action ?: return
        if (busy) return
        val checking = check?.takeIf { it.active }
        val path =
            if (checking != null) "/v1/gmail/checks/${checking.id}/cancel"
            else "/v1/gmail/actions/${a.id}/cancel"
        val generation = epoch
        busy = true
        scope.launch {
            try {
                client.request(adapterPath(path), "POST")
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) {
                    busy = false
                    observe()
                }
            }
        }
    }

    fun pickFiles(older: Boolean = false) {
        val client = api ?: return
        val e = editor ?: return
        if (busy || pending != null || blocked) return
        val before = if (older) filesNext ?: return else null
        val generation = epoch
        picking = true
        scope.launch {
            try {
                val query =
                    listOfNotNull(scopeAgent?.let { "agentId=$it" }, before?.let { "before=$it" })
                        .joinToString("&")
                val page = client.request("/v1/artifacts" + if (query.isEmpty()) "" else "?$query")
                val incoming = page.getJSONArray("artifacts").items(ArtifactRecord::from)
                if (generation == epoch && editor?.threadId == e.threadId) {
                    files =
                        if (older) (files + incoming).distinctBy { it.id }.takeLast(100)
                        else incoming
                    filesNext = page.optionalText("nextBefore")
                }
            } catch (ex: Exception) {
                if (generation == epoch) fail(ex)
            }
        }
    }

    fun toggleFile(id: String) {
        editor?.let { e ->
            if (id in e.attachments) edit { it.copy(attachments = it.attachments - id) }
            else if (e.attachments.size < 5)
                edit { it.copy(attachments = it.attachments + gmailUuid(id)) }
        }
    }

    fun back(): Boolean {
        if (busy) return true
        if (picking) {
            picking = false
            return true
        }
        if (review != null) {
            review = null
            return true
        }
        if (action != null) {
            poll?.cancel()
            action = null
            check = null
            rememberView()
            saved?.id?.let { open(it) }
            return true
        }
        if (editor != null || saved != null) {
            serial++
            saved = null
            editor = null
            review = null
            history = emptyList()
            notice = null
            rememberView()
            refresh()
            return true
        }
        return false
    }
}
