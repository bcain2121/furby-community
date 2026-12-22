package app.furby.android

import androidx.compose.runtime.*
import java.time.Instant
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

data class CompanionSetupRecord(
    val installationId: String,
    val agent: Agent,
    val required: Boolean,
    val completedAt: String?,
    val requestKey: String?,
) {
    companion object {
        fun from(j: JSONObject): CompanionSetupRecord {
            val value =
                CompanionSetupRecord(
                    j.getString("installationId"),
                    Agent.from(j.getJSONObject("agent"))
                        .copy(
                            look = setupLook(j.getJSONObject("agent").getJSONObject("appearance"))
                        ),
                    j.getBoolean("required"),
                    j.optionalText("completedAt"),
                    j.optionalText("requestKey"),
                )
            UUID.fromString(value.installationId)
            UUID.fromString(value.agent.id)
            require(
                value.agent.role == "companion" &&
                    value.agent.parentId == null &&
                    value.agent.revision > 0 &&
                    value.agent.status == "active"
            ) {
                "Setup did not return the main Companion."
            }
            require(
                value.required == (value.completedAt == null) &&
                    (!value.required || value.requestKey == null)
            ) {
                "Setup state is inconsistent."
            }
            value.completedAt?.let { Instant.parse(it) }
            value.requestKey?.let { UUID.fromString(it) }
            return value
        }
    }
}

/**
 * Installation-bound draft and exact retry receipt. No permission, model or Minion creation occurs
 * here.
 */
class CompanionSetupController(
    private val scope: CoroutineScope,
    private val readDraft: (String) -> String?,
    private val writeDraft: (String, String?) -> Unit,
    private val denied: (String) -> Unit,
    private val acceptAgent: (Agent) -> Unit,
    private val completed: () -> Unit,
) {
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var job: Job? = null
    private var restored = false
    var record by mutableStateOf<CompanionSetupRecord?>(null)
        private set

    var name by mutableStateOf("")
        private set

    var look by mutableStateOf(Look())
        private set

    var baseRevision by mutableIntStateOf(0)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    val required
        get() = record?.required == true

    val conflict
        get() = record?.agent?.revision != baseRevision

    val editable
        get() = required && !busy && pending == null

    val canContinue
        get() = editable && !conflict && name.trim().length in 1..80

    private fun key() = "companion-setup:" + requireNotNull(installation)

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        epoch++
        job?.cancel()
        job = null
        api = client
        busy = false
        error = null
        if (installation != id || client == null) {
            installation = id
            record = null
            name = ""
            look = Look()
            baseRevision = 0
            pending = null
            restored = false
        }
    }

    fun acceptServer(raw: JSONObject) {
        val next = CompanionSetupRecord.from(raw)
        require(next.installationId == installation) { "Setup belongs to another installation." }
        require(record == null || record!!.agent.id == next.agent.id) {
            "The Companion identity changed during setup."
        }
        // A delayed snapshot must not replace a newer identity received through events or a
        // mutation.
        if (record?.agent?.revision?.let { it > next.agent.revision } == true) return
        if (!restored) {
            name = next.agent.name
            look = next.agent.look
            baseRevision = next.agent.revision
            readDraft(key())?.let { encoded ->
                try {
                    val draft = JSONObject(encoded)
                    require(draft.getString("agentId") == next.agent.id)
                    val draftName = draft.getString("name")
                    require(draftName.length <= 80)
                    val appearance = setupLook(draft.getJSONObject("appearance"))
                    val revision = draft.getInt("revision")
                    require(revision > 0)
                    val request = draft.optJSONObject("pending")
                    if (request != null) {
                        UUID.fromString(request.getString("requestKey"))
                        require(
                            request.getString("agentId") == next.agent.id &&
                                request.getInt("revision") == revision &&
                                request.getString("name") == draftName.trim() &&
                                setupLook(request.getJSONObject("appearance")) == appearance
                        )
                    }
                    name = draftName
                    look = appearance
                    baseRevision = revision
                    pending = request
                } catch (_: Exception) {
                    error =
                        "The saved setup draft could not be read. The server’s identity is unchanged."
                }
            }
            restored = true
        }
        record = next
        acceptAgent(next.agent)
        if (!next.required) {
            writeDraft(key(), null)
            pending = null
            error = null
            completed()
        }
    }

    private fun persist(
        nextName: String = name,
        nextLook: Look = look,
        revision: Int = baseRevision,
        request: JSONObject? = pending,
    ) {
        val agent = checkNotNull(record?.agent) { "Load your Companion before editing setup." }
        writeDraft(
            key(),
            JSONObject()
                .put("agentId", agent.id)
                .put("name", nextName)
                .put("appearance", nextLook.json())
                .put("revision", revision)
                .put("pending", request ?: JSONObject.NULL)
                .toString(),
        )
    }

    fun editName(value: String) {
        if (!editable || value.length > 80) return
        try {
            persist(nextName = value)
            name = value
            error = null
        } catch (_: Exception) {
            error = "Could not keep this setup choice on your device. Try again."
        }
    }

    fun chooseLook(value: Look): Boolean {
        if (!editable) return false
        return try {
            persist(nextLook = value)
            look = value
            error = null
            true
        } catch (_: Exception) {
            error = "Could not keep this look on your device. Try again."
            false
        }
    }

    fun reviewLatest(useSavedChoices: Boolean = false) {
        val latest = record?.agent ?: return
        if (!editable) return
        val nextName = if (useSavedChoices) latest.name else name
        val nextLook = if (useSavedChoices) latest.look else look
        try {
            persist(nextName, nextLook, latest.revision)
            name = nextName
            look = nextLook
            baseRevision = latest.revision
            error = null
        } catch (_: Exception) {
            error = "Could not save your reviewed choices on this device."
        }
    }

    fun identityUpdated(agent: Agent) {
        val current = record ?: return
        if (agent.id != current.agent.id || agent.revision <= current.agent.revision) return
        record = current.copy(agent = agent)
    }

    fun refresh() {
        if (busy) return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        job = scope.launch {
            try {
                val raw = client.request("/v1/companion-setup")
                if (generation == epoch) acceptServer(raw)
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) failed(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun continueSetup() {
        val client = api ?: return
        if (busy || !required) return
        val request =
            pending
                ?: run {
                    if (!canContinue) return
                    val agent = record!!.agent
                    val next =
                        JSONObject()
                            .put("requestKey", UUID.randomUUID().toString())
                            .put("agentId", agent.id)
                            .put("revision", baseRevision)
                            .put("name", name.trim())
                            .put("appearance", look.json())
                    try {
                        persist(request = next)
                        pending = next
                        next
                    } catch (_: Exception) {
                        error = "Could not save a safe setup retry on this device."
                        return
                    }
                }
        val generation = epoch
        busy = true
        error = null
        job = scope.launch {
            try {
                val raw = client.request("/v1/companion-setup", "PUT", request)
                if (generation != epoch) return@launch
                val accepted = CompanionSetupRecord.from(raw)
                require(
                    !accepted.required &&
                        accepted.requestKey == request.getString("requestKey") &&
                        accepted.agent.id == request.getString("agentId") &&
                        accepted.agent.revision > request.getInt("revision")
                ) {
                    "Setup response could not confirm this save. Retry to check the same request."
                }
                acceptServer(raw)
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException) {
                    if (
                        e is ApiFailure &&
                            e.fromFurby &&
                            e.status == 409 &&
                            e.code in
                                listOf(
                                    "setup_revision_conflict",
                                    "setup_completed",
                                    "setup_request_conflict",
                                )
                    ) {
                        try {
                            persist(request = null)
                            pending = null
                            val raw = client.request("/v1/companion-setup")
                            if (generation == epoch) {
                                acceptServer(raw)
                                if (required)
                                    error =
                                        "Your Companion changed elsewhere. Your choices are kept; review the saved profile before continuing."
                            }
                        } catch (recovery: Exception) {
                            if (generation == epoch && recovery !is CancellationException)
                                failed(recovery)
                        }
                    } else if (e is ApiFailure && e.fromFurby && e.status == 400) {
                        try {
                            persist(request = null)
                            pending = null
                            failed(e)
                        } catch (_: Exception) {
                            error = "Could not update the saved setup retry on this device."
                        }
                    } else failed(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    private fun failed(e: Exception) {
        if (e is ApiFailure && e.fromFurby && e.status == 401)
            denied("Pair this phone again to finish Companion setup.")
        else error = e.message ?: "Setup could not be confirmed. Your choices are kept."
    }
}

/** Validate draft/response appearance without loading Android resources on the host JVM. */
private fun setupLook(j: JSONObject): Look {
    val look =
        Look(
            j.getString("shape"),
            j.getString("color"),
            j.getString("face"),
            j.getString("mode"),
            j.optionalText("imageId"),
            j.optString("glasses", "none"),
        )
    require(
        look.mode in listOf("character", "image") && look.color.matches(Regex("#[0-9a-fA-F]{6}"))
    )
    require(
        listOf(look.shape, look.face, look.glasses).all {
            it.matches(Regex("[a-z][a-z0-9-]{0,39}"))
        }
    )
    require((look.mode == "image") == (look.imageId != null))
    look.imageId?.let { UUID.fromString(it) }
    return look
}
