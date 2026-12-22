package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

internal fun isChatStop(text: String) =
    text
        .trim()
        .lowercase()
        .replace(Regex("\\s+"), " ")
        .matches(
            Regex(
                "/?(?:stop|stop now|stop that|stop working|please stop|stop please|cancel|cancel that)[.!?]*"
            )
        )

/** Freeze exact run IDs before stopping; a retry must never target later work. */
class ChatStopController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val journal: InputJournal? = null,
    private val accepted: (String, String) -> Unit,
) {
    private var acknowledgedTargets = emptyList<String>()
    private val storage =
        context.getSharedPreferences("chat-stop-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var supportsJournal = false
    private var identity: Agent? = null
    var threadId by mutableStateOf<String?>(null)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun key(thread: String) = "pending:$installation:$thread"

    fun bind(client: FurbyApi?, id: String?, journaled: Boolean = false) {
        supportsJournal = journaled
        if (api === client && installation == id) return
        val old = installation
        epoch++
        api = client
        installation = id
        busy = false
        threadId = null
        identity = null
        pending = null
        blocked = false
        error = null
        notice = null
        acknowledgedTargets = emptyList()
        if (client == null && old != null) {
            val edit = storage.edit()
            storage.all.keys.filter { it.startsWith("pending:$old:") }.forEach { edit.remove(it) }
            edit.commit()
        }
    }

    fun enter(thread: String, agent: Agent? = null) {
        if (threadId == thread) {
            if (agent != null) identity = agent
            return
        }
        identity = agent
        threadId = thread
        pending = null
        blocked = false
        error = null
        notice = null
        acknowledgedTargets = emptyList()
        if (installation == null) return
        storage.getString(key(thread), null)?.let { raw ->
            try {
                pending =
                    JSONObject(raw).also { p ->
                        require(
                            p.getString("threadId") == thread && isChatStop(p.getString("text"))
                        )
                        val ids = p.getJSONArray("targets")
                        require(ids.length() in 0..10)
                        (0 until ids.length()).forEach { UUID.fromString(ids.getString(it)) }
                        p.optionalText("requestKey")?.let { UUID.fromString(it) }
                    }
            } catch (_: Exception) {
                blocked = true
                error =
                    "The saved stop request needs checking. You can still stop an exact run from its work details."
            }
        }
    }

    fun stop(thread: String, runs: List<Run>, text: String, agent: Agent? = null) {
        if (busy || api == null || installation == null) return
        enter(thread, agent)
        if (blocked || pending != null) return
        require(isChatStop(text))
        val targets =
            runs
                .filter { it.threadId == thread && it.active }
                .sortedBy { if (it.status == "queued") 0 else 1 }
                .map { it.id }
                .distinct()
        if (targets.isEmpty() && !supportsJournal) {
            try {
                val attempt = journal?.let { j ->
                    val owner = identity ?: throw IllegalStateException("Recipient is missing")
                    j.begin(
                        InputEnvelope(
                            installation!!,
                            UUID.randomUUID().toString(),
                            owner.id,
                            owner.name,
                            thread,
                            "stop",
                            text,
                        )
                    )
                }
                if (attempt != null) journal?.finish(installation!!, attempt, "local-no-work")
                accepted(thread, text)
                notice = "Nothing is running in this chat."
            } catch (_: Exception) {
                error = "Could not clear this command. No work was stopped."
            }
            return
        }
        val value =
            JSONObject()
                .put("threadId", thread)
                .put("text", text)
                .put("targets", JSONArray(targets))
                .put("confirmed", JSONObject())
                .put("requestKey", UUID.randomUUID().toString())
        identity?.let { value.put("agentId", it.id).put("agentName", it.name) }
        if (!storage.edit().putString(key(thread), value.toString()).commit()) {
            error = "Could not save the exact work to stop. Try again."
            return
        }
        pending = value
        submit(value)
    }

    fun newMessage(thread: String) {
        if (threadId == thread && pending == null && !busy && !blocked) {
            notice = null
            error = null
            acknowledgedTargets = emptyList()
        }
    }

    fun displayNotice(runs: List<Run>): String? {
        if (notice != "Stopping…" || busy || pending != null || acknowledgedTargets.isEmpty())
            return notice
        val stopped = acknowledgedTargets.map { target ->
            runs.firstOrNull { it.id == target } ?: return notice
        }
        return if (stopped.all { !it.active }) {
            if (stopped.any { it.status == "cancelled" }) "Stopped." else "That work has finished."
        } else notice
    }

    fun retry() {
        if (!busy && !blocked) pending?.let(::submit)
    }

    private fun submit(value: JSONObject) {
        val client = api ?: return
        val install = installation ?: return
        val thread = value.getString("threadId")
        val generation = epoch
        val atomic = supportsJournal
        if (!value.has("requestKey")) value.put("requestKey", UUID.randomUUID().toString())
        if (!value.has("agentId"))
            identity?.let { value.put("agentId", it.id).put("agentName", it.name) }
        if (!storage.edit().putString("pending:$install:$thread", value.toString()).commit()) {
            error = "Could not retain this exact stop request"
            return
        }
        busy = true
        error = null
        notice = "Stopping…"
        scope.launch {
            try {
                val ids = value.getJSONArray("targets")
                val targetIds = (0 until ids.length()).map { ids.getString(it) }
                val confirmed = value.getJSONObject("confirmed")
                suspend fun dispatch(): JSONObject {
                    if (generation != epoch) throw CancellationException("Stop session changed")
                    return if (atomic)
                        client.request(
                            "/v1/threads/$thread/stop",
                            "POST",
                            JSONObject()
                                .put("requestKey", value.getString("requestKey"))
                                .put("text", value.getString("text"))
                                .put("targets", ids),
                        )
                    else {
                        for (id in targetIds) {
                            if (generation != epoch)
                                throw CancellationException("Stop session changed")
                            if (confirmed.has(id)) continue
                            val run = client.request("/v1/runs/$id/stop", "POST")
                            if (generation != epoch)
                                throw CancellationException("Stop session changed")
                            require(
                                run.getString("id") == id && run.getString("threadId") == thread
                            )
                            require(
                                run.getString("status") in
                                    listOf(
                                        "cancel_requested",
                                        "cancelled",
                                        "completed",
                                        "failed",
                                        "interrupted",
                                    )
                            )
                            confirmed.put(id, run.getString("status"))
                            check(
                                storage
                                    .edit()
                                    .putString("pending:$install:$thread", value.toString())
                                    .commit()
                            )
                        }
                        JSONObject()
                            .put(
                                "runs",
                                JSONArray(
                                    targetIds.map { id ->
                                        JSONObject()
                                            .put("id", id)
                                            .put("threadId", thread)
                                            .put("status", confirmed.getString(id))
                                    }
                                ),
                            )
                    }
                }
                fun validate(result: JSONObject): String? {
                    if (atomic)
                        require(
                            result.getString("threadId") == thread &&
                                result.getString("requestKey") == value.getString("requestKey")
                        )
                    val runs = result.getJSONArray("runs").items { it }
                    require(
                        runs.map { it.getString("id") }.toSet() == targetIds.toSet() &&
                            runs.size == targetIds.size
                    )
                    for (run in runs) {
                        require(
                            run.getString("threadId") == thread &&
                                run.getString("status") in
                                    listOf(
                                        "cancel_requested",
                                        "cancelled",
                                        "completed",
                                        "failed",
                                        "interrupted",
                                    )
                        )
                        confirmed.put(run.getString("id"), run.getString("status"))
                    }
                    return targetIds.singleOrNull()
                }
                if (journal != null) {
                    val envelope =
                        InputEnvelope(
                            install,
                            value.getString("requestKey"),
                            value.getString("agentId"),
                            value.getString("agentName"),
                            thread,
                            "stop",
                            value.getString("text"),
                            targets = targetIds,
                        )
                    journal.transmit(
                        envelope,
                        atomic,
                        submit = { dispatch() },
                        validate = { validate(it) },
                    )
                } else validate(dispatch())
                if (generation != epoch) return@launch
                accepted(thread, value.getString("text"))
                check(storage.edit().remove("pending:$install:$thread").commit())
                if (threadId == thread) {
                    pending = null
                    acknowledgedTargets = targetIds
                    notice =
                        if (targetIds.isEmpty()) "Nothing is running in this chat."
                        else if (
                            confirmed.keys().asSequence().any {
                                confirmed.getString(it) == "cancel_requested"
                            }
                        )
                            "Stopping…"
                        else if (
                            confirmed.keys().asSequence().any {
                                confirmed.getString(it) == "cancelled"
                            }
                        )
                            "Stopped."
                        else "That work had already finished."
                }
            } catch (e: Exception) {
                if (generation == epoch && threadId == thread) {
                    if (e is ApiFailure && e.status == 401)
                        denied("Pair this phone again to stop work")
                    else if (e !is CancellationException) {
                        notice = null
                        error =
                            "The stop receipt is missing. Retry checks only the same saved work."
                    }
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }
}
