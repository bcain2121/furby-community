package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * Exact commands are retained before dispatch. Rebinding, refreshing and restoring navigation never
 * execute them.
 */
class ScheduleController(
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
        context.getSharedPreferences("schedule-drafts", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var browseSerial = 0
    private var detailSerial = 0
    private var catalogSerial = 0
    private var reviewSerial = 0
    var scopeAgent by mutableStateOf<String?>(null)
        private set

    var page by mutableStateOf("list")
        private set

    var items by mutableStateOf<List<ScheduleItem>>(emptyList())
        private set

    var next by mutableStateOf<String?>(null)
        private set

    var selectedId by mutableStateOf<String?>(null)
        private set

    var saved by mutableStateOf<ScheduleRecord?>(null)
        private set

    var editor by mutableStateOf<ScheduleEditor?>(null)
        private set

    var review by mutableStateOf<ScheduleReview?>(null)
        private set

    var history by mutableStateOf<List<ScheduleOccurrence>>(emptyList())
        private set

    var historyNext by mutableStateOf<String?>(null)
        private set

    var agents by mutableStateOf<List<Agent>>(emptyList())
        private set

    var models by mutableStateOf<List<ConfiguredModel>>(emptyList())
        private set

    var policy by mutableStateOf<ModelPolicy?>(null)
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

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun prefix(id: String?) = if (cardId == null) "$id:" else "$id:card:$cardId:"

    private fun key(name: String) = prefix(installation) + name

    private fun editorKey(e: ScheduleEditor) = key("edit:" + (e.id ?: e.source))

    val conflict
        get() =
            editor?.let { it.id != null && saved != null && it.revision != saved?.revision }
                ?: false

    val changed
        get() =
            editor?.let { value ->
                try {
                    saved == null || !value.fields().equivalent(saved!!.fields)
                } catch (_: Exception) {
                    true
                }
            } ?: false

    val executor
        get() =
            agents.find { it.id == editor?.executorId }
                ?: agents.find { it.id == saved?.fields?.executorId }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.fromFurby && e.status == 401) {
            denied("This phone no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "Schedules could not be checked."
    }

    private fun navigation() {
        if (installation == null) return
        try {
            check(
                storage
                    .edit()
                    .putString(
                        key("navigation"),
                        JSONObject()
                            .put("scope", scopeAgent ?: JSONObject.NULL)
                            .put("page", page)
                            .put("id", selectedId ?: JSONObject.NULL)
                            .put("review", review?.id ?: JSONObject.NULL)
                            .put("editor", editor?.let(::editorKey) ?: JSONObject.NULL)
                            .toString(),
                    )
                    .commit()
            ) {
                "Could not retain schedule navigation"
            }
        } catch (e: Exception) {
            fail(e)
        }
    }

    private fun recovery(j: JSONObject): JSONObject {
        require(cardId == null || j.optionalText("id") == cardId) {
            "This command belongs to a different schedule"
        }
        require(j.length() == 10 && j.getInt("v") == 1)
        val op = j.getString("op")
        val path = j.getString("path")
        val body = j.getJSONObject("body")
        scheduleUuid(body.getString("requestKey"))
        val id = j.optionalText("id")?.let(::scheduleUuid)
        val revision = j.getInt("revision")
        require(revision >= 0)
        when (op) {
            "create",
            "save" -> {
                require(body.length() == if (op == "create") 2 else 3)
                val e = ScheduleEditor.from(j.getJSONObject("editor"))
                require(e.id == id && e.revision == revision && e.problem() == null)
                require(
                    scheduleCanonical(body.getJSONObject("fields")) ==
                        scheduleCanonical(e.fields().json())
                )
                require(
                    if (op == "create") id == null && revision == 0 && path == "/v1/schedules"
                    else
                        id != null &&
                            path == "/v1/schedules/$id" &&
                            body.getInt("revision") == revision
                )
            }
            "review",
            "pause",
            "stop",
            "archive",
            "run-now" -> {
                require(
                    id != null &&
                        revision > 0 &&
                        body.length() == 2 &&
                        body.getInt("revision") == revision &&
                        path == "/v1/schedules/$id/" + (if (op == "review") "reviews" else op)
                )
            }
            "activate" -> {
                require(
                    id != null &&
                        revision > 0 &&
                        body.length() == 2 &&
                        path == "/v1/schedules/$id/activate"
                )
                scheduleUuid(body.getString("reviewId"))
            }
            else -> error("Unsupported schedule recovery")
        }
        require(j.getString("method") == if (op == "save") "PATCH" else "POST")
        j.getBoolean("reviewAfter")
        j.getString("title")
        return j
    }

    fun bind(client: FurbyApi?, id: String?, forgetLocal: Boolean = true) {
        if (api === client && installation == id) return
        val old = installation
        epoch++
        browseSerial++
        detailSerial++
        catalogSerial++
        reviewSerial++
        api = client
        installation = id
        busy = false
        loading = false
        listLoading = false
        catalogLoading = false
        items = emptyList()
        next = null
        selectedId = null
        saved = null
        editor = null
        review = null
        history = emptyList()
        historyNext = null
        agents = emptyList()
        models = emptyList()
        policy = null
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
                    scopeAgent = nav.optionalText("scope")?.let(::scheduleUuid)
                    selectedId = nav.optionalText("id")?.let(::scheduleUuid)
                    require(cardId == null || selectedId == null || selectedId == cardId)
                    page = nav.getString("page")
                    require(page in listOf("list", "detail", "editor", "review"))
                    val editKey = nav.optionalText("editor")
                    if (editKey != null) {
                        require(editKey.startsWith(key("edit:")))
                        editor =
                            storage.getString(editKey, null)?.let {
                                ScheduleEditor.from(JSONObject(it))
                            }
                    }
                }
            } catch (_: Exception) {
                blocked = true
                selectedId = null
                editor = null
                error =
                    "Saved schedule recovery cannot be read. Actions are locked until the local receipt is reviewed."
            }
    }

    fun enter(agentId: String?) {
        if (busy) return
        val target = agentId?.let(::scheduleUuid)
        if (scopeAgent != target) {
            items = emptyList()
            next = null
        }
        scopeAgent = target
        page = "list"
        selectedId = null
        saved = null
        editor = null
        review = null
        history = emptyList()
        notice = null
        confirmation = null
        if (pending == null && !blocked) error = null
        navigation()
        refresh()
        loadCatalog()
    }

    fun resume() {
        refresh()
        loadCatalog()
        val id = selectedId
        if (id != null) {
            readSelected()
            if (page == "review") restoreReview()
        }
    }

    fun refresh(older: Boolean = false) {
        val client = api ?: return
        val before = if (older) next ?: return else null
        val generation = epoch
        val request = ++browseSerial
        val agent = scopeAgent
        listLoading = true
        scope.launch {
            try {
                val query =
                    listOfNotNull(agent?.let { "agentId=$it" }, before?.let { "before=$it" })
                        .joinToString("&")
                val response =
                    client.request("/v1/schedules" + if (query.isEmpty()) "" else "?$query")
                val values = response.getJSONArray("schedules").items(ScheduleItem::from)
                require(agent == null || values.all { it.executorId == agent }) {
                    "Schedule list scope changed"
                }
                if (generation == epoch && request == browseSerial) {
                    items =
                        if (older) (items + values).distinctBy { it.id }.takeLast(200) else values
                    next = response.optionalText("nextBefore")
                }
            } catch (e: Exception) {
                if (generation == epoch && request == browseSerial) fail(e)
            } finally {
                if (generation == epoch && request == browseSerial) listLoading = false
            }
        }
    }

    fun loadCatalog() {
        val client = api ?: return
        val generation = epoch
        val request = ++catalogSerial
        val executorId = editor?.executorId ?: saved?.fields?.executorId
        catalogLoading = true
        scope.launch {
            try {
                val snapshot = client.request("/v1/snapshot")
                val available = snapshot.getJSONArray("agents").items(Agent::from)
                val catalog =
                    client.request("/v1/models").getJSONArray("models").items(ConfiguredModel::from)
                val p = executorId?.let {
                    ModelPolicy.from(client.request("/v1/agents/$it/model-policy"))
                }
                if (generation == epoch && request == catalogSerial) {
                    agents = available
                    models = catalog
                    policy = p
                }
            } catch (e: Exception) {
                if (generation == epoch && request == catalogSerial) fail(e)
            } finally {
                if (generation == epoch && request == catalogSerial) catalogLoading = false
            }
        }
    }

    fun open(id: String) {
        if (busy) return
        selectedId = scheduleUuid(id)
        page = "detail"
        saved = null
        editor = null
        review = null
        history = emptyList()
        historyNext = null
        confirmation = null
        error = null
        notice = null
        navigation()
        readSelected()
        loadCatalog()
    }

    private fun readSelected(older: Boolean = false) {
        val client = api ?: return
        val id = selectedId ?: return
        val before = if (older) historyNext ?: return else null
        val generation = epoch
        val request = ++detailSerial
        loading = true
        scope.launch {
            try {
                val record = ScheduleRecord.from(client.request("/v1/schedules/$id"))
                require(record.id == id)
                val list =
                    client.request(
                        "/v1/schedules/$id/occurrences" + (before?.let { "?before=$it" } ?: "")
                    )
                val occurrences = list.getJSONArray("occurrences").items(ScheduleOccurrence::from)
                require(occurrences.all { it.scheduleId == id })
                if (generation != epoch || request != detailSerial || selectedId != id)
                    return@launch
                saved = record
                history =
                    if (older) (history + occurrences).distinctBy { it.id }.takeLast(200)
                    else occurrences
                historyNext = list.optionalText("nextBefore")
                if (page == "editor" && editor == null) restoreEditor(record)
                if (
                    page == "review" &&
                        review?.schedule?.revision != record.revision &&
                        review != null
                )
                    notice =
                        "The saved schedule changed. Review the current revision before activating."
            } catch (e: Exception) {
                if (generation == epoch && request == detailSerial) fail(e)
            } finally {
                if (generation == epoch && request == detailSerial) loading = false
            }
        }
    }

    fun older() {
        readSelected(true)
    }

    private fun restoreEditor(record: ScheduleRecord) {
        try {
            editor =
                storage.getString(key("edit:" + record.id), null)?.let {
                    ScheduleEditor.from(JSONObject(it)).also { e -> require(e.id == record.id) }
                } ?: ScheduleEditor.saved(record)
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
        val source = "new:" + (scopeAgent ?: "all")
        if (agent.status == "archived") {
            error =
                "Restore this identity before creating new scheduled work. Its history remains available."
            return
        }
        try {
            saved = null
            selectedId = null
            review = null
            editor =
                storage.getString(key("edit:$source"), null)?.let {
                    ScheduleEditor.from(JSONObject(it)).also { e ->
                        require(e.id == null && e.source == source)
                    }
                } ?: ScheduleEditor.initial(agent, source)
            page = "editor"
            saveEditor(editor!!)
            navigation()
            loadCatalog()
        } catch (e: Exception) {
            blocked = true
            fail(e)
        }
    }

    fun editSaved() {
        if (busy || pending != null || blocked) return
        val record = saved ?: return
        if (record.status == "archived") return
        restoreEditor(record)
        page = "editor"
        review = null
        confirmation = null
        navigation()
        loadCatalog()
    }

    private fun saveEditor(value: ScheduleEditor) {
        check(storage.edit().putString(editorKey(value), value.json().toString()).commit()) {
            "Could not retain your schedule draft"
        }
        editor = value
    }

    fun edit(change: (ScheduleEditor) -> ScheduleEditor) {
        if (busy || loading || pending != null || blocked) return
        editor?.let { old ->
            try {
                var value = change(old)
                if (value.date != old.date || value.time != old.time || value.zone != old.zone)
                    value = value.copy(instant = null, ambiguous = false)
                require(!protectedAuthInput(value.brief)) {
                    "Keep sign-in callbacks in the protected connection form."
                }
                saveEditor(value)
                review = null
                error = null
                notice = "Local changes · not activated"
                if (value.executorId != old.executorId) {
                    policy = null
                    loadCatalog()
                }
            } catch (e: Exception) {
                fail(e)
            }
        }
    }

    fun useSaved() {
        if (busy || pending != null || blocked) return
        saved?.let {
            saveEditor(ScheduleEditor.saved(it))
            error = null
            notice = "Loaded saved revision ${it.revision}"
        }
    }

    fun keepEdits() {
        if (!conflict || busy || pending != null || blocked) return
        editor?.let { e ->
            saved?.let { record ->
                saveEditor(e.copy(revision = record.revision))
                notice =
                    "Your draft now targets saved revision ${record.revision}. Review its changes before saving."
            }
        }
    }

    fun save(reviewAfter: Boolean = false) {
        if (busy || loading || pending != null || blocked) return
        val value = editor ?: return
        if (agents.find { it.id == value.executorId }?.status == "archived") {
            error =
                "This executor is archived. Your draft is kept; restore the identity or intentionally choose another executor."
            return
        }
        value.problem()?.let {
            error = it
            return
        }
        if (conflict) {
            error = "Compare the saved revision with your retained draft before saving."
            return
        }
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                var e = value
                if (e.kind != "calendar" && e.instant == null) {
                    val resolution =
                        client.request(
                            "/v1/schedules/resolve-time",
                            "POST",
                            JSONObject()
                                .put("localDate", e.date)
                                .put("localTime", e.time)
                                .put("timeZone", e.zone),
                        )
                    val at =
                        resolution.optionalText("at")
                            ?: throw IllegalArgumentException(
                                "This local time does not exist in that timezone. Choose another time."
                            )
                    e = e.copy(instant = at, ambiguous = resolution.getBoolean("ambiguous"))
                }
                if (generation != epoch) return@launch
                saveEditor(e)
                val body = JSONObject().put("fields", e.fields().json())
                if (e.id != null) body.put("revision", e.revision)
                busy = false
                mutate(
                    if (e.id == null) "create" else "save",
                    e.id,
                    e.revision,
                    body,
                    e.title,
                    e,
                    reviewAfter,
                )
            } catch (ex: Exception) {
                if (generation == epoch) {
                    busy = false
                    fail(ex)
                }
            }
        }
    }

    fun prepare() {
        val record = saved ?: return
        if (busy || loading || pending != null || blocked) return
        if (page == "editor" && changed) {
            save(true)
            return
        }
        mutate(
            "review",
            record.id,
            record.revision,
            JSONObject().put("revision", record.revision),
            record.fields.title,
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
        val value = review ?: return
        if (value.legacy || value.expiresAt <= System.currentTimeMillis()) {
            error = "This review expired or predates activation. Review the current plan again."
            return
        }
        if (saved?.revision != value.schedule.revision) {
            error = "The saved schedule changed. Review its current revision."
            return
        }
        mutate(
            "activate",
            value.schedule.id,
            value.schedule.revision,
            JSONObject().put("reviewId", value.id),
            value.schedule.fields.title,
        )
    }

    fun ask(action: String) {
        if (busy || loading || pending != null || blocked || saved == null) return
        require(action in listOf("pause", "stop", "archive", "run-now"))
        confirmation = action
    }

    fun dismissConfirmation() {
        if (!busy) confirmation = null
    }

    fun confirm() {
        val action = confirmation ?: return
        val record = saved ?: return
        confirmation = null
        mutate(
            action,
            record.id,
            record.revision,
            JSONObject().put("revision", record.revision),
            record.fields.title,
        )
    }

    private fun mutate(
        op: String,
        id: String?,
        revision: Int,
        body: JSONObject,
        title: String,
        e: ScheduleEditor? = null,
        reviewAfter: Boolean = false,
    ) {
        if (busy || pending != null || blocked) return
        try {
            reviewSerial++
            body.put("requestKey", UUID.randomUUID().toString())
            val path =
                when (op) {
                    "create" -> "/v1/schedules"
                    "save" -> "/v1/schedules/$id"
                    "review" -> "/v1/schedules/$id/reviews"
                    else -> "/v1/schedules/$id/$op"
                }
            val request =
                recovery(
                    JSONObject()
                        .put("v", 1)
                        .put("op", op)
                        .put("path", path)
                        .put("method", if (op == "save") "PATCH" else "POST")
                        .put("body", body)
                        .put("id", id ?: JSONObject.NULL)
                        .put("revision", revision)
                        .put("title", title)
                        .put("editor", e?.json() ?: JSONObject.NULL)
                        .put("reviewAfter", reviewAfter)
                )
            check(storage.edit().putString(key("pending"), request.toString()).commit()) {
                "Could not retain the exact schedule command"
            }
            pending = request
            submit(request)
        } catch (ex: Exception) {
            fail(ex)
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
            var prepareAfter = false
            try {
                val response =
                    client.request(
                        request.getString("path"),
                        request.getString("method"),
                        request.getJSONObject("body"),
                    )
                if (generation != epoch) return@launch
                val reviewed = if (op == "review") ScheduleReview.from(response) else null
                val record =
                    reviewed?.schedule ?: ScheduleRecord.from(response.getJSONObject("schedule"))
                require(
                    request.optionalText("id") == null || record.id == request.getString("id")
                ) {
                    "Schedule receipt belongs to another task"
                }
                if (op == "run-now") {
                    val occurrence = ScheduleOccurrence.from(response.getJSONObject("occurrence"))
                    require(occurrence.scheduleId == record.id && occurrence.trigger == "manual") {
                        "Run now receipt belongs to another occurrence"
                    }
                }
                if (reviewed != null)
                    require(reviewed.schedule.revision == request.getInt("revision"))
                val edit = storage.edit().remove(pendingKey)
                var retained: ScheduleEditor? = null
                if (op in listOf("create", "save")) {
                    val sent = ScheduleEditor.from(request.getJSONObject("editor"))
                    edit.remove(editorKey(sent))
                    if (!sent.fields().equivalent(record.fields)) {
                        retained =
                            sent.copy(
                                id = record.id,
                                revision = response.getInt("acceptedRevision"),
                            )
                        edit.putString(editorKey(retained), retained.json().toString())
                    }
                }
                check(edit.commit()) {
                    "The command was accepted, but its local receipt still needs recovery. Recover the same command."
                }
                pending = null
                migrateRuleCardStore(storage, installation, cardId)
                pending = storage.getString(key("pending"), null)?.let { recovery(JSONObject(it)) }
                saved = record
                selectedId = record.id
                confirmation = null
                if (reviewed != null) {
                    review = reviewed
                    page = "review"
                    editor = null
                    notice = null
                } else {
                    review = null
                    page = if (retained != null) "editor" else "detail"
                    editor = retained
                    notice =
                        when (op) {
                            "create",
                            "save" ->
                                if (retained != null)
                                    "Original save accepted. A newer saved revision differs; your submitted draft is kept for comparison."
                                else
                                    "Save accepted at revision ${response.getInt("acceptedRevision")} · current state: ${scheduleStatus(record.status)}. Saving started no work."
                            "activate" ->
                                "Activation accepted · current state: ${scheduleStatus(record.status)}"
                            "run-now" ->
                                "One explicit occurrence was accepted. Future timing is unchanged."
                            "pause" ->
                                if (record.status == "paused")
                                    "Future automatic starts are paused. Running work continues."
                                else
                                    "Pause was accepted at revision ${response.getInt("acceptedRevision")} · current state: ${scheduleStatus(record.status)}"
                            "stop" ->
                                "Stop requested. Previously completed effects and saved results remain."
                            else -> "Schedule archived · history retained"
                        }
                    prepareAfter = request.getBoolean("reviewAfter") && retained == null
                }
                navigation()
                refresh()
                if (!prepareAfter) readSelected()
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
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
        val id = selectedId ?: return
        val raw = storage.getString(key("navigation"), null) ?: return
        val reviewId = JSONObject(raw).optionalText("review") ?: return
        val generation = epoch
        val request = ++reviewSerial
        scope.launch {
            try {
                val value =
                    ScheduleReview.from(
                        client.request("/v1/schedule-reviews/" + scheduleUuid(reviewId))
                    )
                if (
                    generation == epoch &&
                        request == reviewSerial &&
                        page == "review" &&
                        selectedId == id
                ) {
                    require(value.schedule.id == id)
                    review = value
                }
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun updated(id: String? = null) {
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
                page = if (selectedId == null) "list" else "detail"
                editor = null
            }
            "detail" -> {
                page = "list"
                selectedId = null
                saved = null
                history = emptyList()
                review = null
            }
            else -> return false
        }
        navigation()
        if (page == "list") refresh()
        return true
    }
}
