package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * Installation-bound owner drafts. A reviewed write is saved before dispatch and only retried
 * explicitly.
 */
class ModelPolicyController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val accepted: (Agent) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("model-policy-drafts", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    var agent by mutableStateOf<Agent?>(null)
        private set

    var policy by mutableStateOf<ModelPolicy?>(null)
        private set

    var models by mutableStateOf<List<ConfiguredModel>>(emptyList())
        private set

    var draft by mutableStateOf<ModelDraft?>(null)
        private set

    var kind by mutableStateOf("default")
        private set

    var pending by mutableStateOf<ModelMutation?>(null)
        private set

    var review by mutableStateOf(false)
        private set

    var loading by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    var blocked by mutableStateOf(false)
        private set

    private fun key(value: ModelDraft) = "draft:$installation:${value.agentId}:${value.kind}"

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
                val e = storage.edit()
                storage.all.keys.filter { it.contains(old) }.forEach { e.remove(it) }
                e.commit()
            }
            agent = null
            policy = null
            draft = null
            kind = "default"
            models = emptyList()
            error = null
            notice = null
        }
        blocked = false
        pending =
            id?.let { storage.getString(pendingKey(), null) }
                ?.let {
                    try {
                        ModelMutation.from(it)
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "The saved model change cannot be read. Editing is locked until its server receipt and local recovery data are reviewed."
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
        error = e.message ?: "Could not load model settings."
    }

    fun enter(value: Agent, kind: String = "default") {
        require(kind in listOf("default", "policy"))
        if (agent?.id != value.id || this.kind != kind) {
            serial++
            agent = value
            this.kind = kind
            policy = null
            review = false
            busy = false
            notice = null
            if (!blocked) error = null
            val raw = storage.getString("draft:$installation:${value.id}:$kind", null)
            draft =
                raw?.let {
                    try {
                        ModelDraft.from(JSONObject(it))
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "This model draft cannot be read. Review local recovery data before editing."
                        null
                    }
                } ?: if (kind == "default") ModelDraft.default(value) else null
        }
        refresh(kind)
    }

    fun refresh(kind: String = this.kind) {
        val client = api ?: return
        val target = agent?.id ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        scope.launch {
            try {
                val fresh = Agent.from(client.request("/v1/agents/$target"))
                val p = ModelPolicy.from(client.request("/v1/agents/$target/model-policy"))
                val list =
                    client.request("/v1/models").getJSONArray("models").items(ConfiguredModel::from)
                if (generation != epoch || request != serial || agent?.id != target) return@launch
                agent = fresh
                policy = p
                models = list
                accepted(fresh)
                if (draft == null)
                    draft =
                        if (kind == "policy") ModelDraft.policy(p) else ModelDraft.default(fresh)
                if (review && draft?.revision != currentRevision) {
                    review = false
                    error =
                        "Settings changed while you were reviewing. Your draft is kept. Compare the saved revision before reviewing again."
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    val currentRevision
        get() = if (kind == "policy") policy?.revision else agent?.revision

    val conflict
        get() = draft != null && currentRevision != null && draft!!.revision != currentRevision

    private fun save(value: ModelDraft) {
        check(installation != null) { "Reconnect before editing" }
        check(storage.edit().putString(key(value), value.json().toString()).commit()) {
            "Could not save this draft"
        }
        draft = value
    }

    fun edit(change: (ModelDraft) -> ModelDraft) {
        if (busy || pending != null || blocked || loading) return
        val value = draft ?: return
        try {
            save(change(value))
            review = false
            error = null
            notice = null
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun discard() {
        if (busy || pending != null || blocked) return
        val old = draft ?: return
        try {
            save(
                if (old.kind == "policy") ModelDraft.policy(policy ?: return)
                else ModelDraft.default(agent ?: return)
            )
            review = false
            error = null
            notice = null
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun prepare(compare: Boolean = false) {
        if (busy || pending != null || blocked || loading) return
        val value = draft ?: return
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        val observed = currentRevision
        busy = true
        error = null
        notice = null
        scope.launch {
            try {
                val fresh = Agent.from(client.request("/v1/agents/${value.agentId}"))
                val p = ModelPolicy.from(client.request("/v1/agents/${value.agentId}/model-policy"))
                val list =
                    client.request("/v1/models").getJSONArray("models").items(ConfiguredModel::from)
                if (generation != epoch || request != serial || draft?.agentId != value.agentId)
                    return@launch
                val revision = if (value.kind == "policy") p.revision else fresh.revision
                agent = fresh
                policy = p
                models = list
                accepted(fresh)
                if ((!compare && revision != value.revision) || (compare && revision != observed)) {
                    error =
                        "Settings changed. Your draft is kept. Compare the current saved revision before reviewing again."
                    return@launch
                }
                value.problem(list)?.let {
                    error = it
                    return@launch
                }
                save(value.copy(revision = revision))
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
            val body =
                value
                    .fields()
                    .put("revision", value.revision)
                    .put("requestKey", UUID.randomUUID().toString())
                    .toString()
            val mutation = ModelMutation(value, body)
            check(storage.edit().putString(pendingKey(), mutation.json()).commit()) {
                "Could not save this change for a safe retry"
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

    private fun submit(value: ModelMutation) {
        val client = api ?: return
        val generation = epoch
        val savedPendingKey = pendingKey()
        busy = true
        error = null
        scope.launch {
            try {
                val result = client.request(value.path, "PUT", JSONObject(value.body))
                if (generation != epoch) return@launch
                check(storage.edit().remove(savedPendingKey).remove(key(value.draft)).commit()) {
                    "Change accepted, but local recovery data could not be cleared. Retry the exact saved change."
                }
                pending = null
                val changed = result.optJSONObject("agent")?.let(Agent::from)
                changed?.let(accepted)
                if (agent?.id == value.draft.agentId && kind == value.draft.kind) {
                    draft = null
                    changed?.let { agent = it }
                    notice =
                        "Saved for future runs. Accepted revision ${result.getInt("acceptedRevision")}."
                    refresh(value.draft.kind)
                } else
                    notice =
                        "Model settings saved. Open that identity to inspect the current revision."
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.status in listOf(400, 403, 404, 409, 422, 429) &&
                            storage.edit().remove(savedPendingKey).commit()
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
