package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/** Reviewed settings for future task admissions, with no implicit message/retry dispatch. */
class TaskModelController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val accepted: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("task-model-drafts", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    var task by mutableStateOf<WorkTask?>(null)
        private set

    var agent by mutableStateOf<Agent?>(null)
        private set

    var policy by mutableStateOf<ModelPolicy?>(null)
        private set

    var selection by mutableStateOf<TaskModelSelection?>(null)
        private set

    var models by mutableStateOf<List<ConfiguredModel>>(emptyList())
        private set

    var draft by mutableStateOf<TaskModelDraft?>(null)
        private set

    var pending by mutableStateOf<TaskModelMutation?>(null)
        private set

    var review by mutableStateOf(false)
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

    private fun key(id: String) = "draft:$installation:$id"

    private fun pendingKey() = "pending:$installation"

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        val old = installation
        epoch++
        serial++
        api = client
        installation = id
        loading = false
        busy = false
        review = false
        if (old != id || client == null) {
            if (client == null && old != null) {
                val edit = storage.edit()
                storage.all.keys.filter { it.contains(old) }.forEach { edit.remove(it) }
                edit.commit()
            }
            task = null
            agent = null
            policy = null
            selection = null
            draft = null
            models = emptyList()
            error = null
            notice = null
        }
        blocked = false
        pending =
            id?.let { storage.getString(pendingKey(), null) }
                ?.let {
                    try {
                        TaskModelMutation.from(it)
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "Saved task-model recovery data cannot be read. Editing is locked until its receipt and local recovery data are reviewed."
                        null
                    }
                }
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied(e.message ?: "Pair this device again")
            return
        }
        error = e.message ?: "Task model settings could not be loaded."
    }

    fun enter(value: WorkTask) {
        if (task?.id != value.id) {
            serial++
            task = value
            agent = null
            policy = null
            selection = null
            review = false
            busy = false
            notice = null
            if (!blocked) error = null
            draft =
                storage.getString(key(value.id), null)?.let {
                    try {
                        TaskModelDraft.from(JSONObject(it))
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "This saved task-model draft cannot be read. Review local recovery data before editing."
                        null
                    }
                }
        }
        refresh()
    }

    private data class Loaded(
        val task: WorkTask,
        val selection: TaskModelSelection,
        val agent: Agent,
        val policy: ModelPolicy,
        val models: List<ConfiguredModel>,
        val catalogError: String?,
    )

    private suspend fun fetch(client: FurbyApi, id: String): Loaded {
        val task = WorkTask.from(client.request("/v1/tasks/$id"))
        require(task.peer == null) { "Peer work uses its own reviewed intelligence and limits." }
        val selection =
            task.modelSelection
                ?: TaskModelSelection.from(client.request("/v1/tasks/$id/model-selection"))
        require(
            task.id == id && selection.taskId == id && selection.executorId == task.executorId
        ) {
            "Task model scope changed. Reopen this thread."
        }
        val agent = Agent.from(client.request("/v1/agents/" + selection.executorId))
        val policy = ModelPolicy.from(client.request("/v1/agents/" + agent.id + "/model-policy"))
        var warning: String? = null
        val models =
            try {
                client.request("/v1/models").getJSONArray("models").items(ConfiguredModel::from)
            } catch (e: Exception) {
                if (e is CancellationException || e is ApiFailure && e.status == 401) throw e
                warning =
                    "Configured models could not be checked. You can still review using the executor default."
                emptyList()
            }
        return Loaded(task, selection, agent, policy, models, warning)
    }

    private fun apply(value: Loaded) {
        task = value.task
        selection = value.selection
        agent = value.agent
        policy = value.policy
        models = value.models
        value.catalogError?.let { error = it }
    }

    val conflict
        get() =
            draft?.let { d ->
                selection?.revision != d.revision ||
                    d.mode == "resume" && policy?.revision != d.policyRevision
            } ?: false

    fun refresh() {
        val client = api ?: return
        val id = task?.id ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        scope.launch {
            try {
                val fresh = fetch(client, id)
                if (generation != epoch || request != serial || task?.id != id) return@launch
                apply(fresh)
                if (draft == null)
                    draft = TaskModelDraft.initial(fresh.selection, fresh.agent, fresh.policy)
                if (review && conflict) {
                    review = false
                    error =
                        "Task settings or policy changed. Your draft is kept. Compare the saved settings before reviewing again."
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    private fun save(value: TaskModelDraft) {
        check(installation != null) { "Reconnect before editing" }
        check(storage.edit().putString(key(value.taskId), value.json().toString()).commit()) {
            "Could not save this task-model draft"
        }
        draft = value
    }

    fun edit(change: (TaskModelDraft) -> TaskModelDraft) {
        if (busy || loading || pending != null || blocked) return
        draft?.let {
            try {
                save(change(it))
                review = false
                error = null
                notice = null
            } catch (e: Exception) {
                fail(e)
            }
        }
    }

    fun discard() {
        if (busy || loading || pending != null || blocked) return
        try {
            save(TaskModelDraft.initial(selection ?: return, agent ?: return, policy ?: return))
            review = false
            error = null
            notice = null
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun prepare(compare: Boolean = false) {
        if (busy || loading || pending != null || blocked) return
        val value = draft ?: return
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        val observed = selection?.revision to policy?.revision
        busy = true
        error = null
        notice = null
        scope.launch {
            try {
                val fresh = fetch(client, value.taskId)
                if (generation != epoch || request != serial || task?.id != value.taskId)
                    return@launch
                apply(fresh)
                val changed =
                    fresh.selection.revision != value.revision ||
                        value.mode == "resume" && fresh.policy.revision != value.policyRevision
                if (
                    !compare && changed ||
                        compare &&
                            (fresh.selection.revision != observed.first ||
                                value.mode == "resume" && fresh.policy.revision != observed.second)
                ) {
                    error =
                        "Settings changed. Compare this saved revision with your retained draft before reviewing again."
                    return@launch
                }
                value.problem(fresh.models, fresh.policy, fresh.selection)?.let {
                    error = it
                    return@launch
                }
                save(
                    value.copy(
                        revision = fresh.selection.revision,
                        policyRevision = fresh.policy.revision,
                    )
                )
                review = true
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) busy = false
            }
        }
    }

    fun confirm() {
        if (!review || busy || pending != null || blocked) return
        val value = draft ?: return
        try {
            val body = value.fields().put("requestKey", UUID.randomUUID().toString()).toString()
            val mutation = TaskModelMutation(value, body)
            check(storage.edit().putString(pendingKey(), mutation.json()).commit()) {
                "Could not save this task-model change for a safe retry"
            }
            pending = mutation
            review = false
            submit(mutation)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun retry() {
        if (!busy && !blocked) pending?.let(::submit)
    }

    private fun submit(value: TaskModelMutation) {
        val client = api ?: return
        val generation = epoch
        val savedPending = pendingKey()
        busy = true
        error = null
        scope.launch {
            try {
                val result =
                    client.request(
                        "/v1/tasks/${value.draft.taskId}/model-selection",
                        "PUT",
                        JSONObject(value.body),
                    )
                if (generation != epoch) return@launch
                check(
                    storage.edit().remove(savedPending).remove(key(value.draft.taskId)).commit()
                ) {
                    "Change accepted, but its local receipt could not be cleared. Retry the exact saved change."
                }
                pending = null
                accepted(value.draft.taskId)
                if (task?.id == value.draft.taskId) {
                    draft = null
                    notice =
                        "Saved for future messages · accepted revision ${result.getInt("acceptedRevision")}. No work was started."
                    refresh()
                }
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.status in listOf(400, 403, 404, 409, 422, 429) &&
                            storage.edit().remove(savedPending).commit()
                    ) {
                        pending = null
                        review = false
                        refresh()
                    }
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun back(): Boolean {
        if (busy) return true
        if (review) {
            review = false
            return true
        }
        return false
    }
}
