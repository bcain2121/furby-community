package app.furby.android

import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * A retained card session. A lost response checks the saved receipt; it never invents a second
 * approval.
 */
internal class ComposioActionSession(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
    val id: String,
) {
    private val storage =
        context.getSharedPreferences("composio-action-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var work: Job? = null
    private var editRevision: Int? = null
    var value by mutableStateOf<JSONObject?>(null)
        private set

    var fields by mutableStateOf(JSONObject())
        private set

    var editing by mutableStateOf(false)
        private set

    var reviewing by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    private fun key() = "approval:$installation:$id"

    fun bind(client: FurbyApi?, instance: String?) {
        if (api === client && installation == instance) return
        epoch++
        work?.cancel()
        api = client
        installation = instance
        busy = false
        error = null
        reviewing = false
        editing = false
        value = null
        fields = JSONObject()
        pending =
            if (client != null)
                try {
                    storage.getString(key(), null)?.let(::JSONObject)
                } catch (_: Exception) {
                    null
                }
            else null
    }

    fun receive(raw: JSONObject) {
        require(raw.getString("id") == id)
        val current = value
        if (
            current != null &&
                raw.getInt("revision") == current.getInt("revision") &&
                (current.getString("status") in
                    listOf("succeeded", "failed", "uncertain", "declined") &&
                    raw.getString("status") !in
                        listOf("succeeded", "failed", "uncertain", "declined") ||
                    raw.optString("updatedAt") < current.optString("updatedAt"))
        )
            return
        if (value == null || raw.getInt("revision") >= value!!.getInt("revision")) {
            value = raw
            if (!editing) fields = JSONObject(raw.getJSONObject("arguments").toString())
            if (raw.getString("status") != "pending") {
                editing = false
                reviewing = false
            }
        }
    }

    fun edit() {
        if (!busy) {
            editing = true
            editRevision = value?.getInt("revision")
            reviewing = false
            error = null
        }
    }

    fun field(name: String, v: Any) {
        fields = JSONObject(fields.toString()).put(name, v)
    }

    fun remove(name: String) {
        fields = JSONObject(fields.toString()).also { it.remove(name) }
    }

    fun cancel() {
        editing = false
        reviewing = false
        value?.let { fields = JSONObject(it.getJSONObject("arguments").toString()) }
    }

    private fun failure(e: Exception) {
        if (e is ApiFailure && e.fromFurby && e.status == 401) {
            bind(null, null)
            denied("This device no longer has access. Pair again.")
        } else error = e.message ?: "Could not check this saved action."
    }

    fun refresh() {
        launch { client -> receive(client.request("/v1/integrations/composio/actions/$id")) }
    }

    fun save() {
        val current = value ?: return
        launch { client ->
            val next =
                client.request(
                    "/v1/integrations/composio/actions/$id",
                    "PATCH",
                    JSONObject()
                        .put("revision", editRevision ?: current.getInt("revision"))
                        .put("arguments", fields),
                )
            editing = false
            reviewing = false
            receive(next)
            if (pending != null) {
                check(storage.edit().remove(key()).commit())
                pending = null
            }
        }
    }

    fun review() {
        if (!busy && !editing && pending == null && value?.getString("status") == "pending")
            reviewing = true
    }

    fun decline() {
        val current = value ?: return
        launch { client ->
            receive(
                client.request(
                    "/v1/integrations/composio/actions/$id/decline",
                    "POST",
                    JSONObject().put("revision", current.getInt("revision")),
                )
            )
            if (pending != null) {
                check(storage.edit().remove(key()).commit())
                pending = null
            }
        }
    }

    fun approve() {
        val current = value ?: return
        if (!reviewing || busy || pending != null) return
        val request =
            JSONObject()
                .put("requestKey", UUID.randomUUID().toString())
                .put("revision", current.getInt("revision"))
                .put("packetHash", current.getString("packetHash"))
        if (!storage.edit().putString(key(), request.toString()).commit()) {
            error = "Could not save approval for recovery."
            return
        }
        pending = request
        checkApproval()
    }

    fun checkApproval() {
        val body = pending ?: return
        launch { client ->
            var result =
                client.request("/v1/integrations/composio/actions/$id/approve", "POST", body)
            while (result.getString("status") == "running") {
                receive(result)
                delay(500)
                result = client.request("/v1/integrations/composio/actions/$id")
            }
            receive(result)
            check(storage.edit().remove(key()).commit())
            pending = null
            reviewing = false
        }
    }

    private fun launch(block: suspend (FurbyApi) -> Unit) {
        val client = api ?: return
        if (busy) return
        val generation = epoch
        busy = true
        error = null
        work = scope.launch {
            try {
                block(client)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) failure(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }
}

@Composable
internal fun ComposioActionContent(
    c: ComposioActionSession,
    raw: JSONObject,
    identity: (String) -> String,
) {
    LaunchedEffect(raw.toString()) { c.receive(raw) }
    val action = c.value ?: raw
    if (action.optString("authorization", "owner-review") != "owner-review") return
    val status = action.getString("status")
    if (
        status !in listOf("pending", "failed", "uncertain") && c.pending == null && c.error == null
    ) {
        val label =
            identity(action.getString("sourceAgentId")) +
                " · " +
                action.getString("toolkit").replaceFirstChar { it.uppercase() }
        val state =
            when (status) {
                "succeeded" -> "Completed"
                "declined" -> "Declined"
                else -> "Working…"
            }
        ChatActivityDisclosure(
            "action:" + c.id,
            label,
            state,
            "Inspect " + action.getString("title"),
        ) {
            ComposioActionDetails(c, action, identity)
        }
    } else ComposioActionDetails(c, action, identity)
}

@Composable
private fun ComposioActionDetails(
    c: ComposioActionSession,
    action: JSONObject,
    identity: (String) -> String,
) {
    val status = action.getString("status")
    val args = if (c.editing) c.fields else action.getJSONObject("arguments")
    val schema = action.getJSONObject("schema")
    val properties = schema.optJSONObject("properties") ?: JSONObject()
    var invalidFields by
        remember(c.id, action.getInt("revision"), c.editing) { mutableStateOf(setOf<String>()) }
    FurbyCardShell(
        badge = "Action · " + action.getString("toolkit"),
        title = action.getString("title"),
        author = "Composio · " + identity(action.getString("sourceAgentId")),
        awaitingInput = status == "pending",
        cardKey = "composio:" + c.id,
    ) {
        Text(
            (if (action.optString("authorization") == "read-only") "Read-only · "
            else "Account · ") + action.getString("accountId"),
            color = Stone,
            style = MaterialTheme.typography.labelSmall,
        )
        Text(
            action.getString("toolSlug"),
            color = Stone,
            style = MaterialTheme.typography.labelSmall,
        )
        if (status == "pending") {
            val names =
                (args.keys().asSequence().toList() +
                        if (c.editing) properties.keys().asSequence().toList() else emptyList())
                    .distinct()
            for (name in names) {
                val spec = unwrapComposioPropertySpec(properties.optJSONObject(name) ?: JSONObject())
                val label = spec.optString("title").ifBlank { name }
                val present = args.has(name)
                val field = if (present) args.opt(name) else null
                if (c.editing) {
                    when (spec.optString("type")) {
                        "boolean" ->
                            Row {
                                Checkbox(field == true, { c.field(name, it) })
                                Text(label)
                            }
                        "integer",
                        "number" -> {
                            var numberText by
                                remember(name, action.getInt("revision")) {
                                    mutableStateOf(if (present) field.toString() else "")
                                }
                            OutlinedTextField(
                                numberText,
                                { text ->
                                    numberText = text
                                    val parsed =
                                        if (spec.optString("type") == "integer") text.toLongOrNull()
                                        else text.toDoubleOrNull()
                                    if (parsed != null) {
                                        c.field(name, parsed)
                                        invalidFields = invalidFields - name
                                    } else if (
                                        text.isBlank() &&
                                            schema.optJSONArray("required")?.let { a ->
                                                (0 until a.length()).none {
                                                    a.getString(it) == name
                                                }
                                            } != false
                                    ) {
                                        c.remove(name)
                                        invalidFields = invalidFields - name
                                    } else invalidFields = invalidFields + name
                                },
                                Modifier.fillMaxWidth(),
                                label = { Text(label) },
                                isError = name in invalidFields,
                                enabled = !c.busy,
                            )
                        }
                        "object",
                        "array" -> {
                            var json by
                                remember(name, action.getInt("revision")) {
                                    mutableStateOf(
                                        if (present) field.toString()
                                        else if (spec.optString("type") == "array") "[]" else "{}"
                                    )
                                }
                            var invalid by remember { mutableStateOf(false) }
                            OutlinedTextField(
                                json,
                                {
                                    json = it
                                    try {
                                        c.field(
                                            name,
                                            if (spec.optString("type") == "array")
                                                org.json.JSONArray(it)
                                            else JSONObject(it),
                                        )
                                        invalid = false
                                        invalidFields = invalidFields - name
                                    } catch (_: Exception) {
                                        invalid = true
                                        invalidFields = invalidFields + name
                                    }
                                },
                                Modifier.fillMaxWidth(),
                                label = { Text(label) },
                                isError = invalid,
                                enabled = !c.busy,
                                minLines = 2,
                            )
                        }
                        else ->
                            OutlinedTextField(
                                if (present && field != JSONObject.NULL) field.toString() else "",
                                { c.field(name, it) },
                                Modifier.fillMaxWidth(),
                                label = { Text(label) },
                                enabled = !c.busy,
                                minLines =
                                    if (
                                        name.contains("body", true) ||
                                            name.contains("description", true)
                                    )
                                        3
                                    else 1,
                            )
                    }
                } else if (present) {
                    Text(label, color = Stone, style = MaterialTheme.typography.labelSmall)
                    Text(
                        if (field == JSONObject.NULL) "—" else field.toString(),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
            if (c.reviewing)
                Text(
                    "Should " +
                        identity(action.getString("sourceAgentId")) +
                        " go ahead with these details?",
                    style = MaterialTheme.typography.titleSmall,
                )
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (c.editing) {
                    TextButton(c::save, enabled = !c.busy && invalidFields.isEmpty()) {
                        Text("Save changes")
                    }
                    TextButton(c::cancel, enabled = !c.busy) { Text("Cancel") }
                } else if (c.pending != null) {
                    TextButton(c::checkApproval, enabled = !c.busy) { Text("Check saved approval") }
                    TextButton(c::edit, enabled = !c.busy) { Text("Edit latest version") }
                } else if (c.reviewing) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        ChoiceOptionRow("A", "Approve action", !c.busy, choose = c::approve)
                        ChoiceOptionRow("B", "Back", !c.busy, choose = c::cancel)
                    }
                } else {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        ChoiceOptionRow("A", "Review action", !c.busy, choose = c::review)
                        ChoiceOptionRow("B", "Edit", !c.busy, choose = c::edit)
                        ChoiceOptionRow("C", "Decline", !c.busy, choose = c::decline)
                    }
                }
            }
        } else {
            Text(
                when (status) {
                    "succeeded" -> "Completed"
                    "running",
                    "ready-read",
                    "ready-granted" -> "Running…"
                    "declined" -> "Declined"
                    "uncertain" -> "Result unconfirmed · not resent"
                    else -> "Failed"
                },
                color = if (status == "succeeded") Sage else Stone,
            )
            action.optionalText("error")?.let { Text(it, color = WarmError) }
            action.optJSONObject("result")?.let { result ->
                var expanded by remember { mutableStateOf(false) }
                TextButton(onClick = { expanded = !expanded }) {
                    Text(if (expanded) "Hide result" else "View result")
                }
                if (expanded) MessageBody("```json\n" + result.toString(2) + "\n```")
            }
            if (status in listOf("running", "uncertain"))
                TextButton(c::refresh, enabled = !c.busy) { Text("Refresh saved result") }
        }
        if (c.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        c.error?.let { Text(it, color = WarmError) }
    }
}

private fun unwrapComposioPropertySpec(raw: JSONObject): JSONObject {
    if (raw.optString("type").isNotBlank()) return raw
    val variants = raw.optJSONArray("anyOf") ?: raw.optJSONArray("oneOf") ?: return raw
    for (i in 0 until variants.length()) {
        val branch = variants.optJSONObject(i) ?: continue
        val kind = branch.optString("type")
        if (kind == "null") continue
        if (kind.isNotBlank() || branch.has("properties") || branch.has("items")) {
            val merged = JSONObject(branch.toString())
            if (raw.optString("title").isNotBlank() && merged.optString("title").isBlank())
                merged.put("title", raw.getString("title"))
            if (
                raw.optString("description").isNotBlank() &&
                    merged.optString("description").isBlank()
            )
                merged.put("description", raw.getString("description"))
            return merged
        }
    }
    return raw
}
