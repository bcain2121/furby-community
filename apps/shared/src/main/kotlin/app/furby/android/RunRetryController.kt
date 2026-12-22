package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

internal data class RunRetryView(
    val pending: Boolean = false,
    val busy: Boolean = false,
    val unaccepted: Boolean = false,
    val retryRunId: String? = null,
    val error: String? = null,
)

private data class SavedRunRetry(
    val originalRunId: String,
    val agentId: String,
    val threadId: String,
    val requestKey: String,
    val presentationThreadId: String = threadId,
) {
    fun json() =
        JSONObject()
            .put("v", 1)
            .put("originalRunId", originalRunId)
            .put("agentId", agentId)
            .put("threadId", threadId)
            .put("requestKey", requestKey)
            .put("presentationThreadId", presentationThreadId)
            .toString()

    companion object {
        fun from(raw: String): SavedRunRetry {
            val value = JSONObject(raw)
            require(value.length() in 5..6 && value.getInt("v") == 1)
            require(
                value.keys().asSequence().all {
                    it in
                        setOf(
                            "v",
                            "originalRunId",
                            "agentId",
                            "threadId",
                            "requestKey",
                            "presentationThreadId",
                        )
                }
            )
            return SavedRunRetry(
                    value.getString("originalRunId"),
                    value.getString("agentId"),
                    value.getString("threadId"),
                    value.getString("requestKey"),
                    value.optionalText("presentationThreadId") ?: value.getString("threadId"),
                )
                .also { request ->
                    listOf(
                            request.originalRunId,
                            request.agentId,
                            request.threadId,
                            request.requestKey,
                            request.presentationThreadId,
                        )
                        .forEach { UUID.fromString(it) }
                }
        }
    }
}

/**
 * A saved retry is a separate accepted execution, never a resend of composer text or a card action.
 */
internal class RunRetryController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val observed: (Run) -> Unit,
    private val accepted: (String, Run) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("run-retry-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private val requests = linkedMapOf<String, SavedRunRetry>()
    private val jobs = mutableMapOf<String, Job>()
    private var views by mutableStateOf<Map<String, RunRetryView>>(emptyMap())
    var blocked by mutableStateOf(false)
        private set

    var latestThread by mutableStateOf<String?>(null)
        private set

    fun view(id: String) = views[id] ?: RunRetryView()

    fun pendingFor(thread: String) =
        requests.values
            .filter {
                it.threadId == thread || it.presentationThreadId == thread
            }
            .map { it.originalRunId }

    private fun key(install: String, run: String) = "pending:$install:$run"

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        val old = installation
        epoch++
        jobs.values.forEach { it.cancel() }
        jobs.clear()
        api = client
        installation = id
        requests.clear()
        views = emptyMap()
        blocked = false
        latestThread = null
        if (client == null) {
            if (old != null) {
                val edit = storage.edit()
                storage.all.keys
                    .filter { it.startsWith("pending:$old:") }
                    .forEach { edit.remove(it) }
                edit.commit()
            }
            return
        }
        if (id == null) return
        val keys = storage.all.keys.filter { it.startsWith("pending:$id:") }
        if (keys.size > 16) {
            blocked = true
            return
        }
        for (savedKey in keys) {
            try {
                val request =
                    SavedRunRetry.from(storage.getString(savedKey, null) ?: error("Missing retry"))
                require(savedKey == key(id, request.originalRunId))
                requests[request.originalRunId] = request
                views = views + (request.originalRunId to RunRetryView(pending = true))
            } catch (_: Exception) {
                blocked = true
            }
        }
    }

    /** Reconnection may inspect saved requests, but can never admit another execution. */
    fun enter(thread: String) {
        if (!blocked) pendingFor(thread).forEach { check(it) }
    }

    fun showLatest(thread: String) {
        latestThread = thread
    }

    fun acknowledgeLatest() {
        latestThread = null
    }

    fun retry(run: Run, presentationThreadId: String = run.threadId) {
        val client = api ?: return
        val install = installation ?: return
        if (blocked || !run.retryEligible || view(run.id).busy) return
        val existing = requests[run.id]
        if (existing != null && !view(run.id).unaccepted) {
            check(run.id)
            return
        }
        if (requests.size >= 16 && existing == null) {
            views =
                views +
                    (run.id to
                        RunRetryView(error = "Check a saved retry before starting another one."))
            return
        }
        val request =
            existing
                ?: SavedRunRetry(
                    run.id,
                    run.agentId,
                    run.threadId,
                    UUID.randomUUID().toString(),
                    presentationThreadId,
                )
        if (request.threadId != run.threadId || request.agentId != run.agentId) return
        if (!storage.edit().putString(key(install, run.id), request.json()).commit()) {
            views =
                views +
                    (run.id to
                        RunRetryView(error = "Couldn’t save this retry. No work was started."))
            return
        }
        requests[run.id] = request
        perform(client, install, request, submit = true)
    }

    fun check(originalRunId: String) {
        val client = api ?: return
        val install = installation ?: return
        val request = requests[originalRunId] ?: return
        if (blocked || view(originalRunId).busy) return
        perform(client, install, request, submit = false)
    }

    private fun matches(run: Run, request: SavedRunRetry, retry: Boolean) {
        require(run.agentId == request.agentId && run.threadId == request.threadId)
        if (retry)
            require(
                run.id != request.originalRunId &&
                    run.retryOf == request.originalRunId &&
                    run.origin == "owner" &&
                    run.taskId == null
            )
        else require(run.id == request.originalRunId)
    }

    private fun perform(
        client: FurbyApi,
        install: String,
        request: SavedRunRetry,
        submit: Boolean,
    ) {
        val generation = epoch
        val id = request.originalRunId
        views = views + (id to RunRetryView(pending = true, busy = true))
        val job =
            scope.launch(start = CoroutineStart.LAZY) {
                try {
                    if (generation != epoch) return@launch
                    val receipt =
                        try {
                            if (submit)
                                client.request(
                                    "/v1/runs/$id/retry",
                                    "POST",
                                    JSONObject().put("requestKey", request.requestKey),
                                )
                            else client.request("/v1/runs/$id/retries/" + request.requestKey)
                        } catch (failure: ApiFailure) {
                            if (submit || failure.status != 404) throw failure
                            null
                        }
                    if (generation != epoch) return@launch
                    val retried: Run
                    if (receipt != null) {
                        require(
                            receipt.getString("requestKey") == request.requestKey &&
                                receipt.getString("originalRunId") == id
                        )
                        receipt.getBoolean("created")
                        retried = Run.from(receipt.getJSONObject("run"))
                        matches(retried, request, retry = true)
                    } else {
                        val original = Run.from(client.request("/v1/runs/$id"))
                        if (generation != epoch) return@launch
                        matches(original, request, retry = false)
                        observed(original)
                        val canonical =
                            original.recovery?.takeIf { it.state == "already-retried" }?.retryRunId
                        if (canonical == null) {
                            views =
                                views +
                                    (id to
                                        RunRetryView(
                                            pending = true,
                                            unaccepted = true,
                                            error =
                                                "No retry was accepted. You can try again if it’s still available.",
                                        ))
                            return@launch
                        }
                        // Another device may have admitted the unique child using its own request
                        // key.
                        retried = Run.from(client.request("/v1/runs/$canonical"))
                        if (generation != epoch) return@launch
                        require(retried.id == canonical)
                        matches(retried, request, retry = true)
                    }
                    if (generation != epoch) return@launch
                    kotlin.check(storage.edit().remove(key(install, id)).commit()) {
                        "Could not retain the retry result"
                    }
                    requests.remove(id)
                    views = views + (id to RunRetryView(retryRunId = retried.id))
                    accepted(id, retried)
                } catch (error: Exception) {
                    if (generation != epoch || error is CancellationException) return@launch
                    if (error is ApiFailure && error.status == 401) {
                        denied("Pair this device again to check the saved retry")
                    } else {
                        views =
                            views +
                                (id to
                                    RunRetryView(
                                        pending = true,
                                        error =
                                            "Couldn’t confirm this retry. Check its saved status before trying again.",
                                    ))
                    }
                } finally {
                    if (generation == epoch) {
                        views = views + (id to view(id).copy(busy = false))
                        jobs.remove(id)
                    }
                }
            }
        jobs[id] = job
        job.start()
    }
}
