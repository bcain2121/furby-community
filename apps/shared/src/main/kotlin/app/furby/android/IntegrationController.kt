package app.furby.android

import androidx.compose.runtime.*
import java.net.URLEncoder
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * Only keyed operation metadata is persisted. Sign-in links and provider results stay transient.
 */
class IntegrationController(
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

    private val storage =
        context.getSharedPreferences("integration-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null

    internal fun currentApi(): FurbyApi? = api
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    var connections by mutableStateOf<List<ConnectionInfo>>(emptyList())
        private set

    var platform by mutableStateOf<JSONObject?>(null)
        private set

    var usesPlatform by mutableStateOf(false)
        private set

    val composioAvailable
        get() = if (usesPlatform) platform?.optBoolean("configured") == true else composio != null

    val composioSource
        get() = if (usesPlatform) "Composio Platform" else "Composio Connect"

    var gmail by mutableStateOf<GmailCatalog?>(null)
        private set

    var watchEnabled by mutableStateOf(false)
        private set

    var tab by mutableStateOf("Extensions")
        private set

    var extensions by mutableStateOf<List<JSONObject>>(emptyList())
        private set

    var managedExtensionsAvailable by mutableStateOf(false)
        private set

    var catalog by mutableStateOf<IntegrationCatalog?>(null)
        private set

    var liveCategories by mutableStateOf<List<String>>(emptyList())
        private set

    var liveCatalog by mutableStateOf<List<IntegrationApp>>(emptyList())
        private set

    var connectedOnly by mutableStateOf(false)
        private set

    fun connected(value: Boolean) {
        connectedOnly = value
        loadCatalog()
    }

    var catalogChecked by mutableStateOf(false)
        private set

    var catalogLoading by mutableStateOf(false)
        private set

    var catalogNext by mutableStateOf<String?>(null)
        private set

    private var catalogJob: Job? = null
    private var catalogSerial = 0
    var accountsCached by mutableStateOf(false)
        private set

    var category by mutableStateOf("All")
        private set

    var appReady by mutableStateOf(false)
        private set

    var minions by mutableStateOf<List<JSONObject>>(emptyList())
        private set

    var grants by mutableStateOf<List<JSONObject>>(emptyList())
        private set

    private var catalogSelection: IntegrationApp? = null

    init {
        scope.launch {
            try {
                val value =
                    withContext(Dispatchers.IO) {
                        IntegrationCatalog.load(context.applicationContext)
                    }
                catalog = value
            } catch (_: Exception) {
                error = "The app directory could not be loaded."
            }
        }
    }

    var query by mutableStateOf("")
        private set

    var searchId by mutableStateOf<String?>(null)
        private set

    var apps by mutableStateOf<List<JSONObject>>(emptyList())
        private set

    var app by mutableStateOf<JSONObject?>(null)
        private set

    var accounts by mutableStateOf<List<JSONObject>>(emptyList())
        private set

    var accountsChecked by mutableStateOf(false)
        private set

    var accountsCheckedAt by mutableStateOf<String?>(null)
        private set

    var preview by mutableStateOf<JSONObject?>(null)
        private set

    var previewAction by mutableStateOf<JSONObject?>(null)
        private set

    var authUrl by mutableStateOf<String?>(null)
        private set

    var plugins by mutableStateOf<List<JSONObject>>(emptyList())
        private set

    var plugin by mutableStateOf<JSONObject?>(null)
        private set

    var pluginQuery by mutableStateOf("")
        private set

    var pluginKind by mutableStateOf("")
        private set

    var nextOffset by mutableStateOf<Int?>(null)
        private set

    var total by mutableStateOf(0)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var pending by mutableStateOf<JSONObject?>(null)
        private set

    var review by mutableStateOf<JSONObject?>(null)
        private set

    val composio
        get() = connections.firstOrNull {
            it.config.optString("url") == "https://connect.composio.dev/mcp" &&
                it.status !in listOf("disabled", "removed")
        }

    private fun key(id: String? = installation) =
        "request:$id" + (cardId?.let { ":card:$it" } ?: "")

    fun bind(client: FurbyApi?, id: String?, forgetLocal: Boolean = true) {
        if (api === client && installation == id) return
        val old = installation
        epoch++
        serial++
        api = client
        installation = id
        busy = false
        error = null
        authUrl = null
        review = null
        if (old != id || client == null) {
            connections = emptyList()
            liveCatalog = emptyList()
            liveCategories = emptyList()
            catalogChecked = false
            catalogNext = null
            catalogSerial++
            catalogLoading = false
            platform = null
            usesPlatform = false
            gmail = null
            extensions = emptyList()
            managedExtensionsAvailable = false
            accountsChecked = false
            accountsCheckedAt = null
            apps = emptyList()
            app = null
            appReady = false
            catalogSelection = null
            accounts = emptyList()
            minions = emptyList()
            grants = emptyList()
            preview = null
            searchId = null
            plugins = emptyList()
            plugin = null
            pending = null
            if (client == null && old != null && forgetLocal)
                storage.edit().remove(key(old)).commit()
        }
        if (id != null)
            try {
                pending = storage.getString(key(), null)?.let { JSONObject(it) }
            } catch (_: Exception) {
                error =
                    "Saved integration request cannot be read. Reconnect before starting another."
            }
    }

    private fun fail(e: Exception) {
        if (e is ApiFailure && e.fromFurby && e.status == 401) {
            bind(null, null)
            denied("This device no longer has access. Pair again to reconnect.")
        } else error = e.message ?: "Could not check integrations."
    }

    fun enter() {
        refresh()
    }

    fun refresh() {
        val client = api ?: return
        val generation = epoch
        scope.launch {
            try {
                val next = client.request("/v1/connections")
                if (generation == epoch)
                    connections = next.getJSONArray("connections").items(ConnectionInfo::from)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
        scope.launch {
            try {
                val mail = GmailCatalog.from(client.request("/v1/gmail"))
                if (generation == epoch) gmail = mail
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
        scope.launch {
            try {
                val caps = client.request("/v1/capabilities")
                if (generation == epoch) {
                    watchEnabled = caps.optJSONObject("watchIntake")?.optBoolean("enabled") == true
                    val features =
                        caps
                            .optJSONArray("features")
                            ?.let { a -> (0 until a.length()).map { a.getString(it) } }
                            .orEmpty()
                    managedExtensionsAvailable = "extensions-v1" in features
                    usesPlatform = "composio-platform-v1" in features
                    loadPlatformStatus()
                    loadExtensions()
                    if (cardId == null && tab == "Extensions") loadPlugins()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun loadPlatformStatus() {
        val client = api ?: return
        if (!usesPlatform) return
        val generation = epoch
        scope.launch {
            try {
                val value = client.request("/v1/integrations/composio/status")
                if (generation == epoch) {
                    platform = value.getJSONObject("platform")
                    if (tab == "Browse apps" && !catalogChecked) loadCatalog()
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun tab(value: String) {
        if (busy) return
        tab = if (value in listOf("Plugins", "Connected")) "Extensions" else value
        plugin = null
        if (tab == "Extensions") {
            loadPlugins()
            loadExtensions()
        }
        if (tab == "Browse apps") loadCatalog()
    }

    fun loadExtensions() {
        val client = api ?: return
        if (!managedExtensionsAvailable) return
        val generation = epoch
        scope.launch {
            try {
                val result = client.request("/v1/extensions")
                if (generation == epoch) extensions = result.getJSONArray("extensions").items { it }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun extensionAction(id: String, action: String) {
        val client = api ?: return
        if (busy) return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                client.request(
                    "/v1/extensions",
                    "POST",
                    JSONObject()
                        .put("requestKey", UUID.randomUUID().toString())
                        .put("operation", JSONObject().put("action", action).put("id", id)),
                )
                if (generation == epoch) loadExtensions()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun query(value: String) {
        query = value.take(200)
        if (usesPlatform) {
            catalogJob?.cancel()
            catalogJob = scope.launch {
                delay(300)
                loadCatalog()
            }
        }
    }

    fun category(value: String) {
        category = value
        if (usesPlatform) loadCatalog()
    }

    fun openApp(value: IntegrationApp) {
        if (busy || pending != null) return
        catalogSelection = value
        app = value.json()
        appReady = false
        accountsChecked = false
        accountsCheckedAt = null
        preview = null
        authUrl = null
        accounts = emptyList()
        accountsCached = false
        restoreAccounts(value.slug)
        grants = emptyList()
        minions = emptyList()
        perform(
            JSONObject()
                .put("action", "search")
                .put("toolkit", value.slug)
                .put(
                    "query",
                    if (value.slug == "googlecalendar")
                        "List Google Calendar calendars and upcoming events"
                    else
                        "Find ${value.name} (${value.slug}) tools and connect an account".take(200),
                )
        )
    }

    fun openChatApp(value: JSONObject) =
        openApp(
            IntegrationApp(
                value.getString("slug"),
                value.getString("name"),
                value.optString("category"),
                false,
            )
        )

    fun cancelInline() {
        if (!busy && pending == null) {
            formReset()
        }
    }

    private fun formReset() {
        app = null
        appReady = false
        catalogSelection = null
        accounts = emptyList()
        preview = null
        authUrl = null
        review = null
    }

    fun select(value: JSONObject) {
        if (busy || pending != null) return
        catalogSelection = null
        app = value
        appReady = true
        preview = null
        authUrl = null
        accounts = emptyList()
        perform(reference("accounts"))
    }

    fun back(): Boolean {
        if (plugin != null) {
            plugin = null
            return true
        }
        if (app != null) {
            catalogSelection = null
            app = null
            appReady = false
            preview = null
            authUrl = null
            review = null
            return true
        }
        return false
    }

    fun reference(action: String) =
        JSONObject()
            .put("action", action)
            .put("searchId", searchId)
            .put("toolkit", app?.getString("slug"))

    fun search() {
        if (query.trim().length < 2) return
        perform(JSONObject().put("action", "search").put("query", query.trim()))
    }

    fun accountRefresh() {
        if (appReady) perform(reference("accounts")) else catalogSelection?.let { openApp(it) }
    }

    fun connect() {
        if (appReady) perform(reference("connect"))
    }

    fun disconnect(account: JSONObject) {
        review = reference("disconnect").put("accountId", account.getString("id"))
    }

    fun cancelReview() {
        review = null
    }

    fun approve() {
        val value = review ?: return
        review = null
        perform(value)
    }

    fun read(action: String, account: JSONObject, calendarId: String = "primary") {
        val value = reference(action).put("accountId", account.getString("id"))
        if (action == "events") value.put("calendarId", calendarId)
        perform(value)
    }

    fun nextPage() {
        val data = preview ?: return
        val value = previewAction ?: return
        val token = data.optionalText("nextPageToken") ?: return
        perform(JSONObject(value.toString()).put("pageToken", token))
    }

    fun retry() {
        pending?.let { dispatch(it) }
    }

    fun share(account: JSONObject, agent: JSONObject, enabled: Boolean) {
        perform(
            reference("grant")
                .put("accountId", account.getString("id"))
                .put("agentId", agent.getString("id"))
                .put("enabled", enabled)
        )
    }

    fun shared(account: JSONObject, agent: JSONObject) = grants.any {
        it.optString("accountId") == account.getString("id") &&
            it.optString("agentId") == agent.getString("id") &&
            it.optString("status") == "active"
    }

    fun resumed() {
        if (authUrl != null && !busy && pending == null && appReady) accountRefresh()
    }

    private fun perform(operation: JSONObject) {
        if (busy || pending != null) return
        val connectionId =
            if (usesPlatform) platform?.takeIf { it.optBoolean("configured") }?.optString("id")
            else composio?.id
        if (connectionId.isNullOrBlank()) {
            error =
                if (usesPlatform)
                    "Set up or refresh the Composio Platform project connection first."
                else "Set up Composio Connect first."
            return
        }
        val body =
            JSONObject()
                .put("requestKey", UUID.randomUUID().toString())
                .put("connectionId", connectionId)
                .put("operation", operation)
        cardId?.let { body.put("chatContextId", it) }
        if (!storage.edit().putString(key(), body.toString()).commit()) {
            error = "Could not save this request for recovery."
            return
        }
        pending = body
        dispatch(body)
    }

    private fun dispatch(body: JSONObject) {
        if (busy) return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            var next: JSONObject? = null
            try {
                var value = client.request("/v1/integrations/composio", "POST", body)
                while (value.getString("status") == "running") {
                    delay(350)
                    if (generation != epoch) return@launch
                    value = client.request("/v1/integrations/composio/" + value.getString("id"))
                }
                if (generation != epoch) return@launch
                val operation = body.getJSONObject("operation")
                val action = operation.getString("action")
                val data = value.optJSONObject("data") ?: JSONObject()
                check(storage.edit().remove(key()).commit()) {
                    "Request finished, but its saved receipt needs recovery"
                }
                pending = null
                if (value.getString("status") != "succeeded") {
                    error =
                        data.optString(
                            "error",
                            "Provider result is uncertain. Refresh account status before retrying a connection change.",
                        )
                    return@launch
                }
                when (action) {
                    "search" -> {
                        searchId = value.getString("id")
                        apps = data.getJSONArray("apps").items { it }
                        preview = null
                        val desired = catalogSelection
                        if (desired == null) {
                            app = null
                        } else {
                            val actual = apps.find { it.optString("slug") == desired.slug }
                            if (actual == null) {
                                error =
                                    "${desired.name} is not available through this Composio connection yet."
                            } else {
                                app =
                                    JSONObject(actual.toString())
                                        .put("name", desired.name)
                                        .put("category", desired.category)
                                appReady = true
                                next = reference("accounts")
                            }
                        }
                    }
                    "accounts",
                    "connect",
                    "disconnect" -> {
                        accountsChecked = true
                        accountsCheckedAt = java.time.Instant.now().toString()
                        accountsCached = false
                        accounts = data.optJSONArray("accounts")?.items { it }.orEmpty()
                        if (
                            action != "accounts" ||
                                accounts.any { it.optString("status").equals("active", true) }
                        )
                            authUrl = data.optionalText("authUrl")
                        preview = null
                        cacheAccounts()
                        if (action == "accounts" && app != null && appReady) {
                            val snapshot = client.request("/v1/snapshot")
                            if (generation != epoch) return@launch
                            minions =
                                snapshot
                                    .optJSONArray("agents")
                                    ?.items { it }
                                    ?.filter {
                                        it.optString("role") == "minion" &&
                                            it.optString("status") != "archived"
                                    }
                                    .orEmpty()
                            if (app != null && appReady) next = reference("grants")
                        }
                    }
                    "grants" -> {
                        grants = data.optJSONArray("grants")?.items { it }.orEmpty()
                    }
                    "grant" -> {
                        next = reference("grants")
                    }
                    "calendars",
                    "events" -> {
                        preview = data
                        previewAction = JSONObject(operation.toString())
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
            if (generation == epoch) next?.let { perform(it) }
        }
    }

    private fun accountCache(slug: String) =
        "accounts:$installation:${if(usesPlatform)platform?.optString("id")else composio?.id}:$slug"

    private fun cacheAccounts() {
        val slug = app?.optString("slug") ?: return
        storage
            .edit()
            .putString(
                accountCache(slug),
                JSONObject()
                    .put("accounts", org.json.JSONArray(accounts))
                    .put("checkedAt", accountsCheckedAt)
                    .toString(),
            )
            .apply()
    }

    private fun restoreAccounts(slug: String) {
        try {
            storage.getString(accountCache(slug), null)?.let {
                val saved = JSONObject(it)
                accounts = saved.getJSONArray("accounts").items { it }
                accountsChecked = true
                accountsCheckedAt = saved.optionalText("checkedAt")
                accountsCached = true
            }
        } catch (_: Exception) {}
    }

    fun loadCatalog(more: Boolean = false) {
        val client = api ?: return
        if (!usesPlatform || platform?.optBoolean("configured") != true) return
        val generation = epoch
        val request = ++catalogSerial
        val cursor = if (more) catalogNext ?: return else null
        catalogLoading = true
        scope.launch {
            try {
                val raw =
                    client.request(
                        "/v1/integrations/composio/catalog?connected=$connectedOnly&q=" +
                            URLEncoder.encode(query.trim(), "UTF-8") +
                            (cursor
                                ?.let { "&cursor=" + URLEncoder.encode(it, "UTF-8") }
                                .orEmpty()) +
                            (if (category == "All") ""
                            else "&category=" + URLEncoder.encode(category, "UTF-8"))
                    )
                if (generation == epoch && request == catalogSerial) {
                    raw.optJSONArray("categories")?.let { a ->
                        liveCategories = (0 until a.length()).map { a.getString(it) }
                    }
                    val next =
                        raw.getJSONArray("items").items {
                            IntegrationApp(
                                it.getString("slug"),
                                it.getString("name"),
                                it.optString("category", "Other"),
                                false,
                            )
                        }
                    liveCatalog = (if (more) liveCatalog + next else next).distinctBy { it.slug }
                    catalogNext = raw.optionalText("nextCursor")
                    catalogChecked = true
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch && request == catalogSerial) fail(e)
            } finally {
                if (generation == epoch && request == catalogSerial) catalogLoading = false
            }
        }
    }

    fun pluginQuery(value: String) {
        pluginQuery = value.take(200)
    }

    fun kind(value: String) {
        pluginKind = value
        loadPlugins()
    }

    fun loadPlugins(more: Boolean = false) {
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        val offset = if (more) nextOffset ?: return else 0
        scope.launch {
            try {
                val data =
                    client.request(
                        "/v1/plugins?q=" +
                            URLEncoder.encode(pluginQuery, "UTF-8") +
                            "&offset=$offset" +
                            if (pluginKind.isBlank()) "" else "&kind=$pluginKind"
                    )
                if (generation == epoch && request == serial) {
                    val rows = data.getJSONArray("items").items { it }
                    plugins = if (more) plugins + rows else rows
                    total = data.getInt("total")
                    nextOffset = if (data.isNull("nextOffset")) null else data.getInt("nextOffset")
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            }
        }
    }

    fun pluginDetail(id: String) {
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        scope.launch {
            try {
                val value = client.request("/v1/plugins/$id")
                if (generation == epoch && request == serial) plugin = value
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            }
        }
    }
}
