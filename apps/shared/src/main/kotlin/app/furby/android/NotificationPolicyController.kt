package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

class NotificationPolicyController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("notification-preferences", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    var supported by mutableStateOf(false)
        private set

    var saved by mutableStateOf<NotificationPolicy?>(null)
        private set

    var editor by mutableStateOf<NotificationFields?>(null)
        private set

    var baseRevision by mutableLongStateOf(0)
        private set

    var preview by mutableStateOf<JSONObject?>(null)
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

    val changed
        get() = editor != null && editor != saved?.fields

    val conflict
        get() = saved?.revision?.let { it != baseRevision } ?: false

    private fun key(value: String) = "$installation:$value"

    private fun recovery(j: JSONObject): JSONObject {
        require(j.length() == 3 && j.getLong("revision") >= 0)
        gmailUuid(j.getString("requestKey"))
        require(NotificationFields.from(j.getJSONObject("fields")).problem() == null)
        return j
    }

    fun bind(client: FurbyApi?, id: String?, available: Boolean = false) {
        if (api === client && installation == id && supported == available) return
        val prior = installation
        epoch++
        serial++
        api = client
        installation = id
        supported = available
        saved = null
        editor = null
        preview = null
        pending = null
        busy = false
        blocked = false
        error = null
        notice = null
        if (client == null && prior != null) {
            val edit = storage.edit()
            storage.all.keys.filter { it.startsWith("$prior:") }.forEach { edit.remove(it) }
            edit.commit()
        }
        if (id != null)
            try {
                storage.getString(key("draft"), null)?.let {
                    val draft = JSONObject(it)
                    baseRevision = draft.getLong("revision")
                    require(baseRevision >= 0)
                    editor = NotificationFields.from(draft.getJSONObject("fields"))
                }
                pending = storage.getString(key("pending"), null)?.let { recovery(JSONObject(it)) }
            } catch (_: Exception) {
                blocked = true
                error =
                    "The local alert change is unreadable. Check the saved settings before discarding local recovery."
            }
    }

    private fun fail(e: Exception) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401)
            denied("Pair this phone again to edit notification preferences")
        else error = e.message ?: "Notification settings could not be checked."
    }

    fun enter() {
        val client = api ?: return
        if (!supported) return
        val generation = epoch
        val request = ++serial
        scope.launch {
            try {
                val current = NotificationPolicy.from(client.request("/v1/notification-policy"))
                if (generation != epoch || request != serial) return@launch
                saved = current
                if (editor == null) {
                    editor = current.fields
                    baseRevision = current.revision
                }
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            }
        }
    }

    fun edit(change: (NotificationFields) -> NotificationFields) {
        if (busy || pending != null || blocked) return
        val current = editor ?: return
        try {
            val next = change(current)
            if (protectedAuthInput(next.timeZone)) {
                error = "Use the protected sign-in form for authorization input."
                return
            }
            check(
                storage
                    .edit()
                    .putString(
                        key("draft"),
                        JSONObject()
                            .put("revision", baseRevision)
                            .put("fields", next.json())
                            .toString(),
                    )
                    .commit()
            )
            editor = next
            preview = null
            notice = null
            error = null
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun useSaved() {
        if (busy || pending != null && !blocked) return
        val current = saved ?: return
        if (storage.edit().remove(key("draft")).remove(key("pending")).commit()) {
            editor = current.fields
            baseRevision = current.revision
            pending = null
            blocked = false
            preview = null
            error = null
            notice = null
        }
    }

    fun keepEdits() {
        if (busy || pending != null || blocked || saved == null) return
        baseRevision = saved!!.revision
        edit { it }
    }

    fun review() {
        val fields = editor ?: return
        val client = api ?: return
        if (busy || pending != null || blocked || conflict) return
        fields.problem()?.let {
            error = it
            return
        }
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val value =
                    client.request(
                        "/v1/notification-policy/preview",
                        "POST",
                        JSONObject().put("fields", fields.json()),
                    )
                require(NotificationFields.from(value.getJSONObject("fields")) == fields)
                if (generation == epoch) {
                    if (value.getLong("revision") != baseRevision) {
                        error = "Saved preferences changed. Refresh and compare before saving."
                        enter()
                    } else preview = value
                }
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun returnToEdit() {
        if (!busy) preview = null
    }

    fun save() {
        val fields = editor ?: return
        val review = preview ?: return
        if (
            busy ||
                pending != null ||
                blocked ||
                conflict ||
                NotificationFields.from(review.getJSONObject("fields")) != fields
        )
            return
        try {
            val body =
                JSONObject()
                    .put("revision", baseRevision)
                    .put("fields", fields.json())
                    .put("requestKey", UUID.randomUUID().toString())
            check(storage.edit().putString(key("pending"), body.toString()).commit())
            pending = body
            submit(body)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun recover() {
        if (!busy && !blocked) pending?.let(::submit)
    }

    private fun submit(body: JSONObject) {
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val response = client.request("/v1/notification-policy", "PUT", body)
                val accepted = response.getLong("acceptedRevision")
                val current = NotificationPolicy.from(response.getJSONObject("policy"))
                val exact = NotificationFields.from(body.getJSONObject("fields"))
                require(accepted == body.getLong("revision") + 1 && current.revision >= accepted)
                if (current.revision == accepted) require(current.fields == exact)
                if (generation != epoch) return@launch
                val edit = storage.edit().remove(key("pending"))
                if (current.revision == accepted) edit.remove(key("draft"))
                else
                    edit.putString(
                        key("draft"),
                        JSONObject()
                            .put("revision", accepted)
                            .put("fields", exact.json())
                            .toString(),
                    )
                check(edit.commit())
                pending = null
                saved = current
                editor = exact
                baseRevision = accepted
                preview = null
                notice =
                    if (current.revision == accepted) "Alert preferences saved."
                    else
                        "Your change was accepted. Newer preferences exist; your version is kept for comparison."
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.fromFurby &&
                            e.status in listOf(400, 403, 404, 409, 422, 429)
                    ) {
                        if (storage.edit().remove(key("pending")).commit()) pending = null
                        preview = null
                        enter()
                    }
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun back(): Boolean {
        if (preview != null && !busy) {
            preview = null
            return true
        }
        return false
    }
}
