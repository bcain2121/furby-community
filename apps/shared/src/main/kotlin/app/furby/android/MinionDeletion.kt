package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

internal data class MinionDeletionReview(val raw: JSONObject) {
    val id = apiRecordId(raw.getString("id"))
    val hash = raw.getString("hash").also { require(it.matches(Regex("[a-f0-9]{64}"))) }
    val targets = raw.getJSONArray("targets").items { it }
    val counts = raw.getJSONObject("counts")
    val ids = targets.map { apiRecordId(it.getString("id")) }.toSet()

    init {
        require(targets.isNotEmpty() && targets.size <= 31 && ids.size == targets.size)
        targets.forEach {
            require(it.getInt("revision") > 0)
            it.getString("name")
        }
        listOf("threads", "runs", "tasks", "checks", "schedules", "memories", "files", "bytes")
            .forEach { require(counts.getLong(it) >= 0) }
    }
}

/** An exact deletion is approved once; lost replies reconcile the same durable request. */
internal class MinionDeletionController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    private val completed: (Set<String>) -> Unit,
) {
    private val storage = context.getSharedPreferences("minion-deletion", 0)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var deletedTargets = emptySet<String>()
    var supported by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var review by mutableStateOf<MinionDeletionReview?>(null)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun key() = "pending:" + installation

    fun bind(client: FurbyApi?, id: String?, enabled: Boolean = false) {
        if (api === client && installation == id && supported == enabled) return
        epoch++
        deletedTargets = emptySet()
        api = client
        installation = id
        supported = enabled
        busy = false
        review = null
        pending = null
        error = null
        notice = null
        if (client == null || id == null || !enabled) return
        try {
            storage.getString(key(), null)?.let { raw ->
                pending = JSONObject(raw).also(::validateEnvelope)
            }
            if (pending != null) retry()
        } catch (_: Exception) {
            error = "The saved deletion needs checking. It has not been replaced or discarded."
            // Keep the operation fenced if local recovery data is unreadable.
            pending = JSONObject()
        }
    }

    fun prepare(agents: List<Agent>) {
        val client = api ?: return
        if (!supported || busy || pending != null || agents.isEmpty()) return
        require(
            agents.all { it.role == "minion" } &&
                agents.map { it.id }.distinct().size == agents.size
        )
        val targets = JSONArray()
        agents.forEach { targets.put(JSONObject().put("id", it.id).put("revision", it.revision)) }
        val generation = epoch
        busy = true
        review = null
        error = null
        notice = null
        scope.launch {
            try {
                val value =
                    MinionDeletionReview(
                        client.request(
                            "/v1/minion-deletion-reviews",
                            "POST",
                            JSONObject()
                                .put("requestKey", UUID.randomUUID().toString())
                                .put("targets", targets),
                        )
                    )
                require(
                    value.targets.map { it.getString("id") to it.getInt("revision") }.toSet() ==
                        agents.map { it.id to it.revision }.toSet()
                )
                if (generation == epoch && value.ids.none { it in deletedTargets }) review = value
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun identitiesDeleted(ids: Set<String>) {
        deletedTargets = deletedTargets + ids
        if (review?.ids?.any { it in ids } == true) review = null
    }

    fun dismiss() {
        if (!busy) review = null
    }

    fun confirm() {
        val frozen = review ?: return
        if (busy || pending != null || !supported) return
        val value =
            JSONObject()
                .put(
                    "body",
                    JSONObject()
                        .put("requestKey", UUID.randomUUID().toString())
                        .put("reviewId", frozen.id)
                        .put("hash", frozen.hash),
                )
                .put("targets", JSONArray(frozen.targets.map { it.getString("id") }))
        if (!storage.edit().putString(key(), value.toString()).commit()) {
            error = "Could not save this deletion for recovery. Nothing was submitted."
            return
        }
        pending = value
        review = null
        submit(value, false)
    }

    fun retry() {
        if (busy) return
        pending?.let {
            try {
                validateEnvelope(it)
                submit(it, true)
            } catch (_: Exception) {
                error = "The saved deletion needs checking. No new deletion was submitted."
            }
        }
    }

    private fun validateEnvelope(value: JSONObject) {
        val body = value.getJSONObject("body")
        UUID.fromString(body.getString("requestKey"))
        UUID.fromString(body.getString("reviewId"))
        require(body.getString("hash").matches(Regex("[a-f0-9]{64}")))
        val targets = value.getJSONArray("targets")
        require(targets.length() in 1..31)
        (0 until targets.length()).forEach { UUID.fromString(targets.getString(it)) }
    }

    private fun submit(value: JSONObject, recover: Boolean) {
        val client = api ?: return
        val generation = epoch
        val body = value.getJSONObject("body")
        val requestKey = body.getString("requestKey")
        val ids =
            value.getJSONArray("targets").let { a ->
                (0 until a.length()).map { a.getString(it) }.toSet()
            }
        busy = true
        error = null
        scope.launch {
            var admitted = false
            var posting = false
            val post: suspend () -> JSONObject = {
                if (generation != epoch) throw CancellationException()
                posting = true
                client.request("/v1/minion-deletions", "POST", body)
            }
            try {
                if (generation != epoch) return@launch
                var receipt =
                    if (recover) {
                        try {
                            client.request("/v1/minion-deletions/" + requestKey)
                        } catch (e: ApiFailure) {
                            if (!e.fromFurby || e.status != 404) throw e
                            if (generation != epoch) return@launch
                            post()
                        }
                    } else post()
                if (generation != epoch) return@launch
                admitted = true
                if (recover && receipt.optString("status") == "failed") receipt = post()
                var polls = 0
                while (generation == epoch) {
                    require(
                        receipt.getString("requestKey") == requestKey &&
                            receipt.getString("reviewId") == body.getString("reviewId")
                    )
                    require(
                        receipt.getJSONArray("targets").items { it.getString("id") }.toSet() == ids
                    )
                    when (receipt.getString("status")) {
                        "completed" -> {
                            check(storage.edit().remove(key()).commit())
                            pending = null
                            notice =
                                if (ids.size == 1) "Minion and owned files deleted."
                                else "Minions and owned files deleted."
                            completed(ids)
                            return@launch
                        }
                        "failed" -> {
                            notice = null
                            error = receipt.optionalText("error") ?: "Cleanup needs retrying."
                            return@launch
                        }
                        "pending" -> {
                            notice = "Removing owned Minion data…"
                            if (++polls >= 20) return@launch
                            delay(500)
                            receipt = client.request("/v1/minion-deletions/" + requestKey)
                        }
                        else -> throw IllegalArgumentException("Unknown deletion state")
                    }
                }
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) {
                    if (
                        !admitted &&
                            posting &&
                            e is ApiFailure &&
                            e.fromFurby &&
                            e.status in listOf(400, 409, 410, 422)
                    ) {
                        check(storage.edit().remove(key()).commit())
                        pending = null
                    }
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    private fun fail(e: Exception) {
        notice = null
        if (e is ApiFailure && e.fromFurby && e.status == 401) denied(e.message ?: "Access changed")
        else
            error =
                e.message
                    ?: "Could not check deletion. Your exact request is retained for recovery."
    }
}
