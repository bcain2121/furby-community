package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/** Native owner actions on a canonical check, with a durable exact command across lost receipts. */
class CheckCardController(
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

    private val storage = context.getSharedPreferences("check-card-commands", 0)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    var enabled by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var errorWatch by mutableStateOf<String?>(null)
        private set

    var review by mutableStateOf<WatchReview?>(null)
        private set

    var updated by mutableStateOf<Map<String, WatchRecord>>(emptyMap())
        private set

    private fun prefix(id: String) = if (cardId == null) id + ":" else id + ":card:" + cardId + ":"

    private fun key() = prefix(installation ?: error("Connect first")) + "pending"

    private fun parse(value: JSONObject): JSONObject {
        require(value.length() == 4 && value.getInt("v") == 1)
        watchUuid(value.getString("id"))
        require(cardId == null || value.getString("id") == cardId)
        val op = value.getString("op")
        val body = value.getJSONObject("body")
        watchUuid(body.getString("requestKey"))
        require(op in setOf("pause", "resume", "stop", "archive", "revoke", "review", "activate"))
        if (op == "activate") {
            require(body.length() == 2)
            watchUuid(body.getString("reviewId"))
        } else {
            require(body.getInt("revision") > 0)
            require(body.length() == if (op == "review") 3 else 2)
            if (op == "review")
                require(body.getString("start") in setOf("new-only", "continue", "new-baseline"))
        }
        return value
    }

    fun bind(
        client: FurbyApi?,
        id: String?,
        supported: Boolean = false,
        forgetLocal: Boolean = true,
    ) {
        if (api === client && installation == id && enabled == supported) return
        val previous = installation
        epoch++
        api = client
        installation = id
        enabled = supported
        busy = false
        blocked = false
        pending = null
        review = null
        updated = emptyMap()
        error = null
        errorWatch = null
        if (client == null && previous != null && forgetLocal)
            storage.edit().remove(prefix(previous) + "pending").commit()
        if (id != null)
            try {
                migrateRuleCardStore(storage, id, cardId)
                pending = storage.getString(key(), null)?.let { parse(JSONObject(it)) }
            } catch (_: Exception) {
                blocked = true
                error =
                    "A saved check action is unreadable. New actions are locked; its receipt must be recovered first."
            }
    }

    private fun available() =
        api != null && installation != null && enabled && !busy && !blocked && pending == null

    fun control(card: RuleDraftCard, action: String) {
        if (!available()) return
        require(
            card.kind == "watch" && action in setOf("pause", "resume", "stop", "archive", "revoke")
        )
        val current = updated[card.ruleId]?.takeIf { it.revision >= card.revision }
        save(action, card.ruleId, JSONObject().put("revision", current?.revision ?: card.revision))
    }

    fun prepare(card: RuleDraftCard) {
        if (!available() || card.kind != "watch") return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        errorWatch = card.ruleId
        review = null
        scope.launch {
            var selected: WatchRecord? = null
            try {
                val record = WatchRecord.from(client.request("/v1/watches/" + card.ruleId))
                require(record.id == card.ruleId)
                if (generation != epoch) return@launch
                updated = updated + (record.id to record)
                selected = record
            } catch (e: Exception) {
                if (generation == epoch) fail(card.ruleId, e)
            } finally {
                if (generation == epoch) busy = false
            }
            val record = selected ?: return@launch
            if (generation != epoch) return@launch
            val start =
                if (record.gapSince != null || record.status == "gap") "new-baseline"
                else if (record.baselineAt == null) "new-only" else "continue"
            save(
                "review",
                record.id,
                JSONObject().put("revision", record.revision).put("start", start),
            )
        }
    }

    fun approve(id: String, expectedReview: String? = null) {
        val value =
            review?.takeIf {
                it.watch.id == id && (expectedReview == null || it.id == expectedReview)
            } ?: return
        if (!available()) return
        if (!value.enabled || value.expiresAt <= System.currentTimeMillis()) {
            errorWatch = id
            error = value.blockedReason ?: "This review expired. Review the check again."
            return
        }
        save("activate", id, JSONObject().put("reviewId", value.id))
    }

    fun dismissReview() {
        if (!busy) review = null
    }

    fun recover() {
        if (!busy && !blocked && enabled) pending?.let(::submit)
    }

    private fun save(op: String, id: String, body: JSONObject) {
        if (!available()) return
        try {
            body.put("requestKey", UUID.randomUUID().toString())
            val request =
                parse(JSONObject().put("v", 1).put("op", op).put("id", id).put("body", body))
            check(storage.edit().putString(key(), request.toString()).commit()) {
                "Could not retain this exact check action"
            }
            pending = request
            submit(request)
        } catch (e: Exception) {
            fail(id, e)
        }
    }

    private fun submit(request: JSONObject) {
        val client = api ?: return
        val generation = epoch
        val pendingKey = key()
        val id = request.getString("id")
        val op = request.getString("op")
        busy = true
        error = null
        errorWatch = id
        scope.launch {
            try {
                val path = "/v1/watches/" + id + if (op == "review") "/reviews" else "/" + op
                val response = client.request(path, "POST", request.getJSONObject("body"))
                val value = if (op == "review") WatchReview.from(response) else null
                val record = value?.watch ?: WatchRecord.from(response.getJSONObject("watch"))
                require(record.id == id) { "The check receipt belongs to a different check" }
                if (value != null)
                    require(record.revision == request.getJSONObject("body").getInt("revision"))
                else require(response.getInt("acceptedRevision") <= record.revision)
                if (generation != epoch) return@launch
                check(storage.edit().remove(pendingKey).commit()) {
                    "This action was accepted; recover its same receipt"
                }
                pending = null
                updated = updated + (id to record)
                review = value
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.fromFurby &&
                            e.status in setOf(400, 403, 404, 409, 422, 429) &&
                            storage.edit().remove(pendingKey).commit()
                    ) {
                        pending = null
                        review = null
                    }
                    fail(id, e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    private fun fail(id: String, e: Exception) {
        if (e is CancellationException) return
        errorWatch = id
        if (e is ApiFailure && e.fromFurby && e.status == 401)
            denied("This device no longer has access. Pair again to reconnect.")
        else
            error =
                e.message ?: "The check action needs its saved receipt. Recover the same action."
    }
}
