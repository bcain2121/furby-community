package app.furby.android

import androidx.compose.runtime.*
import kotlinx.coroutines.*
import org.json.JSONObject

internal class InlineKeySession(val controller: EnvironmentController) {
    var expanded by mutableStateOf(false)
}

internal class InlineConnectionSession(val controller: ConnectionController) {
    var expanded by mutableStateOf(false)
}

internal class InlineIntegrationSession(
    val controller: IntegrationController,
    private val scope: CoroutineScope,
) {
    var expanded by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    private var api: FurbyApi? = null
    private var epoch = 0

    fun bind(client: FurbyApi?) {
        epoch++
        api = client
        loading = false
        error = null
    }

    fun signIn(thread: String, id: String, open: (String) -> Unit) {
        val client = api ?: return
        if (loading) return
        val generation = epoch
        loading = true
        error = null
        scope.launch {
            try {
                val result = client.request("/v1/threads/$thread/integrations/$id")
                if (generation != epoch) return@launch
                require(result.getString("id") == id)
                val url =
                    result.optJSONObject("data")?.optionalText("authUrl")
                        ?: error(
                            "This sign-in link has expired. Check accounts before requesting a new sign-in."
                        )
                val uri = PlatformUri.parse(url)
                require(uri.scheme == "https" && uri.userInfo == null)
                open(url)
            } catch (e: Exception) {
                if (generation == epoch && e !is CancellationException)
                    error = e.message ?: "Could not open sign-in."
            } finally {
                if (generation == epoch) loading = false
            }
        }
    }
}

/** Secret inputs and OAuth links are never persisted by these independently retained sessions. */
internal class InlineServiceSessions(
    private val context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val actions = LinkedHashMap<String, ComposioActionSession>(16, .75f, true)
    private val keys = LinkedHashMap<String, InlineKeySession>(16, .75f, true)
    private val integrations = LinkedHashMap<String, InlineIntegrationSession>(16, .75f, true)
    private val connections = LinkedHashMap<String, InlineConnectionSession>(16, .75f, true)
    private val notices = LinkedHashMap<String, NoticeInboxController>(8, .75f, true)
    private var api: FurbyApi? = null
    private var installation: String? = null
    var generation by mutableIntStateOf(0)
        private set

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        api = client
        installation = id
        generation++
        actions.values.forEach { it.bind(client, id) }
        keys.values.forEach { it.controller.bind(client, id) }
        integrations.values.forEach {
            it.controller.bind(client, id)
            it.bind(client)
        }
        connections.values.forEach { it.controller.bind(client, id) }
        notices.values.forEach { it.bind(client, id, true, true) }
        if (client == null) {
            actions.clear()
            keys.clear()
            integrations.clear()
            connections.clear()
            notices.clear()
        }
    }

    fun action(id: String): ComposioActionSession {
        gmailUuid(id)
        return actions.getOrPut(id) {
            if (actions.size >= 32) {
                val old = actions.entries.first()
                old.value.bind(null, null)
                actions.remove(old.key)
            }
            ComposioActionSession(context, scope, denied, id).also { it.bind(api, installation) }
        }
    }

    fun key(id: String): InlineKeySession {
        gmailUuid(id)
        return keys.getOrPut(id) {
            if (keys.size >= 64) {
                val old = keys.entries.first()
                old.value.controller.bind(null, null, false)
                keys.remove(old.key)
            }
            InlineKeySession(
                EnvironmentController(context, scope, denied, id).also {
                    it.bind(api, installation)
                }
            )
        }
    }

    fun integration(id: String): InlineIntegrationSession {
        gmailUuid(id)
        return integrations.getOrPut(id) {
            if (integrations.size >= 32) {
                val old = integrations.entries.first()
                old.value.controller.bind(null, null, false)
                old.value.bind(null)
                integrations.remove(old.key)
            }
            InlineIntegrationSession(
                    IntegrationController(context, scope, denied, id).also {
                        it.bind(api, installation)
                    },
                    scope,
                )
                .also { it.bind(api) }
        }
    }

    fun updated() {
        keys.values.filter { it.expanded }.forEach { it.controller.refresh() }
    }

    fun connection(id: String): InlineConnectionSession {
        gmailUuid(id)
        return connections.getOrPut(id) {
            if (connections.size >= 16) {
                val old = connections.entries.first()
                old.value.controller.bind(null, null, false)
                connections.remove(old.key)
            }
            InlineConnectionSession(
                ConnectionController(context, scope, denied, id).also { it.bind(api, installation) }
            )
        }
    }

    fun connectionsUpdated() {
        connections.values.filter { it.expanded }.forEach { it.controller.refresh() }
    }

    fun notices(id: String): NoticeInboxController {
        gmailUuid(id)
        return notices.getOrPut(id) {
            if (notices.size >= 8) {
                val old = notices.entries.first()
                old.value.bind(null, null)
                notices.remove(old.key)
            }
            NoticeInboxController(scope, denied).also { it.bind(api, installation, true, true) }
        }
    }
}
