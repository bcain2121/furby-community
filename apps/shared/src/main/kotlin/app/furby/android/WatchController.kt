package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * Private retained drafts and exact receipts. Reconnect/restore never activates or repeats work.
 */
class WatchController(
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
        cardId?.let(::watchUuid)
    }

    private val storage =
        context.getSharedPreferences("watch-rule-drafts", PlatformContext.MODE_PRIVATE)
    val source = WatchSourceController(scope, denied)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var listSerial = 0
    private var detailSerial = 0
    private var catalogSerial = 0
    var scopeAgent by mutableStateOf<String?>(null)
        private set

    var page by mutableStateOf("list")
        private set

    var items by mutableStateOf<List<WatchRecord>>(emptyList())
        private set

    var next by mutableStateOf<String?>(null)
        private set

    var selectedId by mutableStateOf<String?>(null)
        private set

    var saved by mutableStateOf<WatchRecord?>(null)
        private set

    var editor by mutableStateOf<WatchEditor?>(null)
        private set

    var review by mutableStateOf<WatchReview?>(null)
        private set

    var agents by mutableStateOf<List<Agent>>(emptyList())
        private set

    var models by mutableStateOf<List<ConfiguredModel>>(emptyList())
        private set

    var outcomes by mutableStateOf<List<JSONObject>>(emptyList())
        private set

    var outcomesNext by mutableStateOf<String?>(null)
        private set

    var waitingReason by mutableStateOf<String?>(null)
        private set

    var analysisPending by mutableStateOf(0)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var confirmation by mutableStateOf<String?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var listLoading by mutableStateOf(false)
        private set

    var catalogLoading by mutableStateOf(false)
        private set

    var intakeEnabled by mutableStateOf<Boolean?>(null)
        private set

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun prefix(id: String?) = if (cardId == null) "$id:" else "$id:card:$cardId:"

    private fun key(value: String) = prefix(installation) + value

    private fun editorKey(value: WatchEditor) = key("edit:" + (value.id ?: value.origin))

    val conflict
        get() =
            editor?.let { it.id != null && saved != null && it.revision != saved!!.revision }
                ?: false

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.fromFurby && e.status == 401) {
            denied("This phone no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "This source check could not be loaded."
    }

    private fun navigation() {
        if (installation == null) return
        check(
            storage
                .edit()
                .putString(
                    key("navigation"),
                    JSONObject()
                        .put("page", page)
                        .put("scope", scopeAgent ?: JSONObject.NULL)
                        .put("id", selectedId ?: JSONObject.NULL)
                        .put("editor", editor?.let(::editorKey) ?: JSONObject.NULL)
                        .put("review", review?.id ?: JSONObject.NULL)
                        .toString(),
                )
                .commit()
        ) {
            "Could not retain source-check navigation"
        }
    }

    private fun recovery(value: JSONObject): JSONObject {
        require(value.length() == 6 && value.getInt("v") == 1)
        val op = value.getString("op")
        val id = value.optionalText("id")?.let(::watchUuid)
        require(cardId == null || id == cardId) { "This command belongs to a different check" }
        val body = value.getJSONObject("body")
        watchUuid(body.getString("requestKey"))
        value.getBoolean("reviewAfter")
        when (op) {
            "create",
            "edit" -> {
                val draft = WatchEditor.from(value.getJSONObject("editor"))
                require(draft.problem() == null && draft.id == id)
                require(body.length() == if (op == "create") 2 else 3)
                require(
                    scheduleCanonical(body.getJSONObject("fields")) ==
                        scheduleCanonical(draft.fields())
                )
                require(
                    if (op == "create") id == null
                    else id != null && body.getInt("revision") == draft.revision
                )
            }
            "review" -> {
                require(
                    id != null &&
                        body.length() == 3 &&
                        body.getInt("revision") > 0 &&
                        body.getString("start") in listOf("new-only", "continue", "new-baseline")
                )
            }
            "activate" -> {
                require(id != null && body.length() == 2)
                watchUuid(body.getString("reviewId"))
            }
            "pause",
            "revoke",
            "archive",
            "stop" -> require(id != null && body.length() == 2 && body.getInt("revision") > 0)
            else -> error("Unsupported source-check recovery")
        }
        if (op !in listOf("create", "edit"))
            require(value.isNull("editor") && !value.getBoolean("reviewAfter"))
        return value
    }

    fun bind(client: FurbyApi?, id: String?, forgetLocal: Boolean = true) {
        if (api === client && installation == id) return
        val old = installation
        source.bind(client, id)
        epoch++
        listSerial++
        detailSerial++
        catalogSerial++
        api = client
        installation = id
        busy = false
        loading = false
        listLoading = false
        catalogLoading = false
        intakeEnabled = null
        items = emptyList()
        next = null
        selectedId = null
        saved = null
        editor = null
        review = null
        agents = emptyList()
        models = emptyList()
        outcomes = emptyList()
        outcomesNext = null
        waitingReason = null
        analysisPending = 0
        pending = null
        confirmation = null
        blocked = false
        error = null
        notice = null
        page = "list"
        scopeAgent = null
        if (client == null && old != null && forgetLocal) {
            val edit = storage.edit()
            storage.all.keys.filter { it.startsWith(prefix(old)) }.forEach { edit.remove(it) }
            edit.commit()
        }
        if (id != null)
            try {
                migrateRuleCardStore(storage, id, cardId)
                pending = storage.getString(key("pending"), null)?.let { recovery(JSONObject(it)) }
                storage.getString(key("navigation"), null)?.let { raw ->
                    val nav = JSONObject(raw)
                    page = nav.getString("page")
                    require(page in listOf("list", "detail", "editor", "review"))
                    scopeAgent = nav.optionalText("scope")?.let(::watchUuid)
                    selectedId = nav.optionalText("id")?.let(::watchUuid)
                    require(cardId == null || selectedId == null || selectedId == cardId)
                    nav.optionalText("editor")?.let { savedKey ->
                        require(savedKey.startsWith(key("edit:")))
                        editor =
                            storage.getString(savedKey, null)?.let {
                                WatchEditor.from(JSONObject(it))
                            }
                    }
                }
            } catch (_: Exception) {
                blocked = true
                selectedId = null
                editor = null
                error =
                    "Saved source-check recovery cannot be read. Actions are locked until its local receipt is reviewed."
            }
        source.select(selectedId)
    }

    fun enter(agentId: String?) {
        if (busy) return
        source.select(null)
        val target = agentId?.let(::watchUuid)
        if (scopeAgent != target) {
            items = emptyList()
            next = null
        }
        scopeAgent = target
        detailSerial++
        loading = false
        error = null
        page = "list"
        selectedId = null
        saved = null
        editor = null
        review = null
        outcomes = emptyList()
        notice = null
        confirmation = null
        try {
            navigation()
        } catch (e: Exception) {
            fail(e)
        }
        refresh()
        loadCatalog()
    }

    fun resume() {
        source.updated()
        refresh()
        loadCatalog()
        if (selectedId != null) readSelected()
        if (page == "review") restoreReview()
    }

    fun refresh(older: Boolean = false) {
        val client = api ?: return
        val generation = epoch
        val serial = ++listSerial
        val agent = scopeAgent
        val before = if (older) next ?: return else null
        listLoading = true
        scope.launch {
            try {
                val params =
                    listOfNotNull(agent?.let { "agentId=$it" }, before?.let { "before=$it" })
                        .joinToString("&")
                val result =
                    client.request("/v1/watches" + (if (params.isEmpty()) "" else "?$params"))
                val values = result.getJSONArray("watches").items(WatchRecord::from)
                require(agent == null || values.all { it.executorId == agent })
                if (generation == epoch && serial == listSerial) {
                    items =
                        if (older) (items + values).distinctBy { it.id }.takeLast(100) else values
                    next = result.optionalText("nextBefore")
                }
            } catch (e: Exception) {
                if (generation == epoch && serial == listSerial) fail(e)
            } finally {
                if (generation == epoch && serial == listSerial) listLoading = false
            }
        }
    }

    fun loadCatalog() {
        val client = api ?: return
        val generation = epoch
        val serial = ++catalogSerial
        catalogLoading = true
        scope.launch {
            try {
                val caps = client.request("/v1/capabilities")
                if (generation != epoch || serial != catalogSerial) return@launch
                require(caps.getString("installationId") == installation) {
                    "Source-check installation changed"
                }
                val people =
                    client.request("/v1/snapshot").getJSONArray("agents").items(Agent::from)
                if (generation != epoch || serial != catalogSerial) return@launch
                agents = people
                intakeEnabled = caps.getJSONObject("watchIntake").getBoolean("enabled")
                val available =
                    client.request("/v1/models").getJSONArray("models").items(ConfiguredModel::from)
                if (generation == epoch && serial == catalogSerial) {
                    agents = people
                    models = available
                }
            } catch (e: Exception) {
                if (generation == epoch && serial == catalogSerial) fail(e)
            } finally {
                if (generation == epoch && serial == catalogSerial) catalogLoading = false
            }
        }
    }

    fun open(id: String) {
        if (busy) return
        selectedId = watchUuid(id)
        source.select(selectedId)
        page = "detail"
        saved = null
        editor = null
        review = null
        outcomes = emptyList()
        confirmation = null
        error = null
        notice = null
        try {
            navigation()
        } catch (e: Exception) {
            fail(e)
        }
        readSelected()
        loadCatalog()
    }

    private fun readSelected(older: Boolean = false) {
        val client = api ?: return
        val id = selectedId ?: return
        val generation = epoch
        val serial = ++detailSerial
        val before = if (older) outcomesNext ?: return else null
        loading = true
        scope.launch {
            try {
                val record = WatchRecord.from(client.request("/v1/watches/$id"))
                require(record.id == id)
                if (generation != epoch || serial != detailSerial) return@launch
                val work =
                    client.request(
                        "/v1/watches/$id/analysis" + (before?.let { "?before=$it" } ?: "")
                    )
                val list = work.getJSONArray("items").items { it }
                require(list.all { it.getString("watchId") == id })
                if (generation != epoch || serial != detailSerial || selectedId != id) return@launch
                saved = record
                outcomes =
                    if (older) (outcomes + list).distinctBy { it.getString("id") }.takeLast(100)
                    else list
                outcomesNext = work.optionalText("nextBefore")
                analysisPending = work.getInt("pending")
                waitingReason = work.optionalText("waitingReason")
                if (page == "editor" && editor == null) restoreEditor(record)
                if (review != null && review!!.watch.revision != record.revision)
                    notice =
                        "The source rule changed after this review. Review its current revision before activating."
            } catch (e: Exception) {
                if (generation == epoch && serial == detailSerial) fail(e)
            } finally {
                if (generation == epoch && serial == detailSerial) loading = false
            }
        }
    }

    fun older() {
        readSelected(true)
    }

    private fun retain(value: WatchEditor) {
        check(storage.edit().putString(editorKey(value), value.json().toString()).commit()) {
            "Could not retain your source-check draft"
        }
        editor = value
    }

    private fun restoreEditor(record: WatchRecord) {
        try {
            val value =
                storage.getString(key("edit:" + record.id), null)?.let {
                    WatchEditor.from(JSONObject(it))
                } ?: WatchEditor.saved(record)
            require(value.id == record.id)
            retain(value)
        } catch (e: Exception) {
            blocked = true
            fail(e)
        }
    }

    fun newDraft() {
        if (busy || pending != null || blocked) return
        val agent =
            agents.find { it.id == scopeAgent }
                ?: agents.firstOrNull { it.role == "companion" }
                ?: return
        if (agent.status == "archived") {
            error = "Restore this identity before preparing a source check."
            return
        }
        try {
            val origin = "new:" + (scopeAgent ?: "all")
            val draft =
                storage.getString(key("edit:$origin"), null)?.let {
                    WatchEditor.from(JSONObject(it)).also { e ->
                        require(e.id == null && e.origin == origin)
                    }
                }
                    ?: WatchEditor.initial(agent, origin).let { e ->
                        val model = models.find { it.id == agent.model }
                        e.with(
                            "thinking",
                            model?.thinking?.firstOrNull { it == agent.thinking }
                                ?: model?.thinking?.firstOrNull()
                                ?: agent.thinking,
                        )
                    }
            selectedId = null
            detailSerial++
            loading = false
            error = null
            source.select(null)
            saved = null
            review = null
            retain(draft)
            page = "editor"
            navigation()
        } catch (e: Exception) {
            blocked = true
            fail(e)
        }
    }

    fun editSaved() {
        if (busy || pending != null || blocked) return
        try {
            saved
                ?.takeIf { it.status != "archived" }
                ?.let {
                    restoreEditor(it)
                    page = "editor"
                    review = null
                    navigation()
                }
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun edit(key: String, value: Any) {
        if (busy || pending != null || blocked) return
        try {
            editor?.let { old ->
                val changed = old.with(key, value)
                require(!protectedAuthInput(changed.text(key))) {
                    "Keep credentials and callbacks in their protected setup forms."
                }
                retain(changed)
                review = null
                error = null
                notice = "Local changes · not activated"
            }
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun useSaved() {
        if (busy || pending != null || blocked) return
        saved?.let {
            try {
                retain(WatchEditor.saved(it))
                notice = "Loaded saved revision ${it.revision}"
                error = null
            } catch (e: Exception) {
                fail(e)
            }
        }
    }

    fun keepEdits() {
        if (busy || pending != null || blocked || !conflict) return
        try {
            editor?.let { e ->
                saved?.let {
                    retain(e.copy(revision = it.revision))
                    notice =
                        "Your retained changes now target revision ${it.revision}. Review them before saving."
                    error = null
                }
            }
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun save(reviewAfter: Boolean = false) {
        val value = editor ?: return
        val problem = value.problem()
        if (problem != null) {
            error = problem
            return
        }
        if (conflict) {
            error = "Compare your retained changes with the saved rule first."
            return
        }
        val body = JSONObject().put("fields", value.fields())
        if (value.id != null) body.put("revision", value.revision)
        mutate(if (value.id == null) "create" else "edit", value.id, body, value, reviewAfter)
    }

    fun prepare(start: String? = null) {
        val record = saved ?: return
        if (busy || pending != null || blocked) return
        val policy =
            start
                ?: if (record.gapSince != null || record.status == "gap") "new-baseline"
                else if (record.baselineAt == null) "new-only" else "continue"
        mutate(
            "review",
            record.id,
            JSONObject().put("revision", record.revision).put("start", policy),
        )
    }

    fun activateExact(id: String) {
        if (review?.id != id) {
            error = "This review changed. Read the current plan before approving."
            return
        }
        activate()
    }

    fun activate() {
        val r = review ?: return
        if (!r.enabled) {
            error = r.blockedReason ?: "This installation has disabled watch intake."
            return
        }
        if (r.expiresAt <= System.currentTimeMillis() || saved?.revision != r.watch.revision) {
            error = "Review the current source rule again; this review changed or expired."
            return
        }
        mutate("activate", r.watch.id, JSONObject().put("reviewId", r.id))
    }

    fun ask(action: String) {
        if (busy || pending != null || blocked || saved == null) return
        require(action in listOf("pause", "stop", "revoke", "archive"))
        confirmation = action
    }

    fun dismissConfirmation() {
        if (!busy) confirmation = null
    }

    fun confirm() {
        val action = confirmation ?: return
        val record = saved ?: return
        confirmation = null
        mutate(action, record.id, JSONObject().put("revision", record.revision))
    }

    private fun mutate(
        op: String,
        id: String?,
        body: JSONObject,
        draft: WatchEditor? = null,
        reviewAfter: Boolean = false,
    ) {
        if (busy || pending != null || blocked) return
        try {
            body.put("requestKey", UUID.randomUUID().toString())
            val request =
                recovery(
                    JSONObject()
                        .put("v", 1)
                        .put("op", op)
                        .put("id", id ?: JSONObject.NULL)
                        .put("body", body)
                        .put("editor", draft?.json() ?: JSONObject.NULL)
                        .put("reviewAfter", reviewAfter)
                )
            check(storage.edit().putString(key("pending"), request.toString()).commit()) {
                "Could not retain this exact source-check command"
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
        val id = request.optionalText("id")
        val path =
            when (op) {
                "create" -> "/v1/watches"
                "edit" -> "/v1/watches/$id"
                "review" -> "/v1/watches/$id/reviews"
                else -> "/v1/watches/$id/$op"
            }
        busy = true
        error = null
        scope.launch {
            var prepareAfter = false
            try {
                val response =
                    client.request(
                        path,
                        if (op == "edit") "PATCH" else "POST",
                        request.getJSONObject("body"),
                    )
                if (generation != epoch) return@launch
                val r = if (op == "review") WatchReview.from(response) else null
                val record = r?.watch ?: WatchRecord.from(response.getJSONObject("watch"))
                require(id == null || record.id == id) {
                    "Source-check receipt belongs to another rule"
                }
                if (r != null)
                    require(record.revision == request.getJSONObject("body").getInt("revision"))
                val edit = storage.edit().remove(pendingKey)
                var retained: WatchEditor? = null
                if (op in listOf("create", "edit")) {
                    val sent = WatchEditor.from(request.getJSONObject("editor"))
                    edit.remove(editorKey(sent))
                    if (
                        scheduleCanonical(record.fields) != scheduleCanonical(sent.fields()) ||
                            record.revision != response.getInt("acceptedRevision")
                    ) {
                        retained =
                            sent.copy(
                                id = record.id,
                                revision = response.getInt("acceptedRevision"),
                            )
                        edit.putString(editorKey(retained), retained.json().toString())
                    }
                }
                check(edit.commit()) {
                    "Accepted command still needs its local receipt. Recover the same command."
                }
                pending = null
                migrateRuleCardStore(storage, installation, cardId)
                pending = storage.getString(key("pending"), null)?.let { recovery(JSONObject(it)) }
                saved = record
                selectedId = record.id
                source.select(record.id)
                editor = retained
                review = r
                page = if (r != null) "review" else if (retained != null) "editor" else "detail"
                notice =
                    when (op) {
                        "create",
                        "edit" ->
                            if (retained != null)
                                "Original save accepted. A newer saved revision differs; your submitted fields are retained for comparison."
                            else "Rule saved without starting work."
                        "review" -> null
                        "activate" ->
                            "Activation accepted · ${record.phase}. The first baseline must succeed before new mail is observed."
                        "pause" ->
                            "Future reads and analysis starts are paused. Running analysis can finish."
                        "stop" ->
                            "Current and queued analysis was stopped. Future intake timing is unchanged."
                        "revoke" -> "Source authority revoked; pending work withheld."
                        else -> "Archived · saved source and work history retained"
                    }
                prepareAfter = request.getBoolean("reviewAfter") && retained == null
                navigation()
                refresh()
                if (!prepareAfter) readSelected()
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.fromFurby &&
                            e.status in listOf(400, 403, 404, 409, 413, 415, 422, 429) &&
                            storage.edit().remove(pendingKey).commit()
                    ) {
                        pending = null
                        review = null
                        readSelected()
                    }
                    fail(e)
                }
            } finally {
                if (generation == epoch) {
                    busy = false
                    if (prepareAfter) prepare()
                }
            }
        }
    }

    private fun restoreReview() {
        val client = api ?: return
        val raw = storage.getString(key("navigation"), null) ?: return
        val id = JSONObject(raw).optionalText("review")?.let(::watchUuid) ?: return
        val generation = epoch
        scope.launch {
            try {
                val value = WatchReview.from(client.request("/v1/watch-reviews/$id"))
                if (generation == epoch && page == "review" && selectedId == value.watch.id)
                    review = value
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun updated(id: String? = null) {
        source.updated(id)
        if (busy) return
        if (page == "list") refresh()
        else if (selectedId != null && (id == null || id == selectedId)) readSelected()
    }

    fun back(): Boolean {
        if (busy) return true
        if (confirmation != null) {
            confirmation = null
            return true
        }
        when (page) {
            "review" -> {
                review = null
                page = "detail"
            }
            "editor" -> {
                editor = null
                page = if (selectedId == null) "list" else "detail"
            }
            "detail" -> {
                page = "list"
                selectedId = null
                detailSerial++
                loading = false
                error = null
                source.select(null)
                saved = null
                review = null
            }
            else -> return false
        }
        try {
            navigation()
        } catch (e: Exception) {
            fail(e)
        }
        if (page == "list") refresh()
        return true
    }
}
