package app.furby.android

import androidx.compose.runtime.*
import java.util.UUID
import kotlinx.coroutines.*
import org.json.JSONObject

class ProviderController(
    context: PlatformContext,
    private val scope: CoroutineScope,
    private val denied: (String) -> Unit,
) {
    private val storage =
        context.getSharedPreferences("provider-setup-recovery", PlatformContext.MODE_PRIVATE)
    private var api: FurbyApi? = null
    private var installation: String? = null
    private var epoch = 0
    private var serial = 0
    private var poll: Job? = null
    private var attemptId: String? = null
    private var testId: String? = null
    private var testPoll: Job? = null
    var testModels by mutableStateOf<List<ConfiguredModel>>(emptyList())
        private set

    var testModel by mutableStateOf<String?>(null)
        private set

    var testPicking by mutableStateOf(false)
        private set

    var testReview by mutableStateOf(false)
        private set

    var pendingTest by mutableStateOf<JSONObject?>(null)
        private set

    var testResult by mutableStateOf<ProviderTestResult?>(null)
        private set

    var providers by mutableStateOf<List<ProviderInfo>>(emptyList())
        private set

    var selectedId by mutableStateOf<String?>(null)
        private set

    val selected
        get() = providers.find { it.id == selectedId }

    var review by mutableStateOf<ProviderChange?>(null)
        private set

    var pending by mutableStateOf<ProviderChange?>(null)
        private set

    var setup by mutableStateOf<ProviderSetup?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    var busy by mutableStateOf(false)
        private set

    var inputSending by mutableStateOf(false)
        private set

    var blocked by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    var notice by mutableStateOf<String?>(null)
        private set

    private fun key(name: String, id: String = installation ?: "") = "$name:$id"

    fun bind(client: FurbyApi?, id: String?) {
        if (api === client && installation == id) return
        val old = installation
        val oldApi = api
        val active = setup?.takeIf { it.active }?.id
        val activeTest = testResult?.takeIf { it.status == "running" }?.id
        epoch++
        serial++
        poll?.cancel()
        testPoll?.cancel()
        api = client
        installation = id
        busy = false
        inputSending = false
        loading = false
        review = null
        testReview = false
        testPicking = false
        if (old != id || client == null) {
            providers = emptyList()
            selectedId = null
            setup = null
            error = null
            notice = null
            testResult = null
            testModels = emptyList()
            testModel = null
        }
        if (client == null && old != null) {
            storage
                .edit()
                .remove(key("pending", old))
                .remove(key("attempt", old))
                .remove(key("selected", old))
                .remove(key("test", old))
                .remove(key("pendingTest", old))
                .commit()
            if (oldApi != null && active != null)
                scope.launch {
                    try {
                        oldApi.request("/v1/provider-setups/$active/cancel", "POST")
                    } catch (_: Exception) {}
                }
            if (oldApi != null && activeTest != null)
                scope.launch {
                    try {
                        oldApi.request("/v1/provider-tests/$activeTest/cancel", "POST")
                    } catch (_: Exception) {}
                }
        }
        blocked = false
        attemptId = id?.let { storage.getString(key("attempt"), null) }
        selectedId = id?.let { storage.getString(key("selected"), null) }
        pending =
            id?.let { storage.getString(key("pending"), null) }
                ?.let {
                    try {
                        ProviderChange.from(it)
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "Provider setup recovery cannot be read. New setup is locked until its receipt is reviewed."
                        null
                    }
                }
        testId = id?.let { storage.getString(key("test"), null) }
        pendingTest =
            id?.let { storage.getString(key("pendingTest"), null) }
                ?.let {
                    try {
                        JSONObject(it).also { body ->
                            require(body.length() == 3)
                            UUID.fromString(body.getString("requestKey"))
                            require(
                                body
                                    .getString("model")
                                    .startsWith(body.getString("providerId") + "/")
                            )
                        }
                    } catch (_: Exception) {
                        blocked = true
                        error =
                            "Provider test recovery cannot be read. New operations are locked until its receipt is reviewed."
                        null
                    }
                }
    }

    private fun fail(e: Throwable) {
        if (e is CancellationException) return
        if (e is ApiFailure && e.status == 401) {
            denied("This phone no longer has access. Pair again to reconnect.")
            return
        }
        error = e.message ?: "Provider setup could not be checked."
    }

    fun browserUnavailable() {
        error =
            "No browser could open this sign-in. Keep this setup here while you use a supported browser, or cancel it."
    }

    fun enter() {
        refresh()
        if (attemptId != null) observe()
        if (testId != null) observeTest()
    }

    fun refresh() {
        val client = api ?: return
        val generation = epoch
        val request = ++serial
        loading = true
        if (!blocked) error = null
        scope.launch {
            try {
                val result = client.request("/v1/providers")
                if (generation != epoch || request != serial) return@launch
                providers = result.getJSONArray("providers").items(ProviderInfo::from)
            } catch (e: Exception) {
                if (generation == epoch && request == serial) fail(e)
            } finally {
                if (generation == epoch && request == serial) loading = false
            }
        }
    }

    fun select(id: String) {
        if (busy || inputSending || review != null) return
        selectedId = id
        storage.edit().putString(key("selected"), id).apply()
        notice = null
    }

    fun prepare(operation: String, method: String? = null) {
        if (
            busy ||
                inputSending ||
                pending != null ||
                pendingTest != null ||
                blocked ||
                setup?.active == true ||
                testResult?.status == "running"
        )
            return
        val provider = selected ?: return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val result = client.request("/v1/providers")
                if (generation != epoch) return@launch
                providers = result.getJSONArray("providers").items(ProviderInfo::from)
                val current =
                    providers.find { it.id == provider.id }
                        ?: throw IllegalStateException("Provider unavailable")
                require(
                    operation == "login" && method in current.methods ||
                        operation == "logout" && current.storedType != null
                ) {
                    "This native setup method is no longer available."
                }
                review =
                    ProviderChange(
                        current.id,
                        current.name,
                        operation,
                        method,
                        UUID.randomUUID().toString(),
                    )
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun confirm() {
        if (busy || blocked || pending != null) return
        val value = review ?: return
        try {
            check(storage.edit().putString(key("pending"), value.json()).commit()) {
                "Could not save this reviewed operation for recovery"
            }
            pending = value
            review = null
            start(value)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun retry() {
        if (!busy && !blocked) pending?.let(::start)
    }

    private fun start(value: ProviderChange) {
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        notice = null
        scope.launch {
            try {
                val result =
                    ProviderSetup.from(client.request("/v1/provider-setups", "POST", value.body()))
                if (generation != epoch) return@launch
                require(
                    result.providerId == value.providerId &&
                        result.operation == value.operation &&
                        result.method == value.method
                ) {
                    "Provider setup scope changed"
                }
                check(
                    storage
                        .edit()
                        .putString(key("attempt"), result.id)
                        .remove(key("pending"))
                        .commit()
                ) {
                    "Setup started, but its local receipt needs recovery. Retry the same reviewed operation."
                }
                pending = null
                setup = result
                attemptId = result.id
                observe()
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.status in listOf(400, 403, 404, 422, 429) &&
                            storage.edit().remove(key("pending")).commit()
                    )
                        pending = null
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun observe() {
        val client = api ?: return
        val id = attemptId ?: return
        val generation = epoch
        poll?.cancel()
        poll = scope.launch {
            try {
                do {
                    val next = ProviderSetup.from(client.request("/v1/provider-setups/$id"))
                    if (generation != epoch || attemptId != id) return@launch
                    require(next.id == id) { "Provider setup target changed" }
                    setup = next
                    if (!next.active) {
                        refresh()
                        return@launch
                    }
                    delay(1200)
                } while (isActive)
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun input(value: String) {
        val client = api ?: return
        val current = setup ?: return
        val prompt = current.prompt ?: return
        if (inputSending || busy || !current.active) return
        val generation = epoch
        inputSending = true
        error = null
        poll?.cancel()
        scope.launch {
            try {
                client.request(
                    "/v1/provider-setups/${current.id}/input",
                    "POST",
                    JSONObject().put("promptId", prompt.id).put("value", value),
                )
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) {
                    inputSending = false
                    notice =
                        "Input was cleared from the form. Check the current step before entering another value."
                    observe()
                }
            }
        }
    }

    fun cancel() {
        val client = api ?: return
        val id = attemptId ?: return
        if (busy) return
        val generation = epoch
        busy = true
        error = null
        poll?.cancel()
        scope.launch {
            try {
                val next =
                    ProviderSetup.from(client.request("/v1/provider-setups/$id/cancel", "POST"))
                if (generation == epoch) setup = next
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) {
                    busy = false
                    observe()
                }
            }
        }
    }

    fun checkConfiguration() {
        val client = api ?: return
        val provider = selected ?: return
        if (busy || inputSending) return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                client.request(
                    "/v1/providers/refresh",
                    "POST",
                    JSONObject().put("providerId", provider.id),
                )
                if (generation == epoch) {
                    notice =
                        "Configuration reloaded. No model request was sent; this does not prove account validity or network access."
                    refresh()
                }
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun dismiss() {
        if (busy || inputSending || setup?.active == true) return
        attemptId = null
        setup = null
        storage.edit().remove(key("attempt")).commit()
        notice = null
    }

    fun chooseTest() {
        if (busy || pending != null || pendingTest != null || setup != null || blocked) return
        val provider = selected ?: return
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val all =
                    client.request("/v1/models").getJSONArray("models").items(ConfiguredModel::from)
                if (generation != epoch) return@launch
                testModels = all.filter { it.provider == provider.id && it.taskCompatible }
                testModel = testModels.firstOrNull()?.id
                testPicking = true
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun chooseTestModel(id: String) {
        if (!busy && !testReview && testModels.any { it.id == id }) testModel = id
    }

    fun reviewTest() {
        if (!busy && testModel != null && testModels.any { it.id == testModel }) testReview = true
    }

    fun confirmTest() {
        if (!testReview || busy || blocked || pendingTest != null) return
        val provider = selected ?: return
        val model = testModel ?: return
        try {
            val body =
                JSONObject()
                    .put("providerId", provider.id)
                    .put("model", model)
                    .put("requestKey", UUID.randomUUID().toString())
            check(storage.edit().putString(key("pendingTest"), body.toString()).commit()) {
                "Could not retain this test for a safe receipt recovery"
            }
            pendingTest = body
            testReview = false
            testPicking = false
            sendTest(body)
        } catch (e: Exception) {
            fail(e)
        }
    }

    fun retryTest() {
        if (!busy && !blocked) pendingTest?.let(::sendTest)
    }

    private fun sendTest(body: JSONObject) {
        val client = api ?: return
        val generation = epoch
        busy = true
        error = null
        scope.launch {
            try {
                val result =
                    ProviderTestResult.from(client.request("/v1/provider-tests", "POST", body))
                if (generation != epoch) return@launch
                require(
                    result.providerId == body.getString("providerId") &&
                        result.model == body.getString("model")
                ) {
                    "Provider test scope changed"
                }
                check(
                    storage
                        .edit()
                        .putString(key("test"), result.id)
                        .remove(key("pendingTest"))
                        .commit()
                ) {
                    "Test admitted, but its local receipt needs recovery. Recover this same request."
                }
                pendingTest = null
                testResult = result
                testId = result.id
                observeTest()
            } catch (e: Exception) {
                if (generation == epoch) {
                    if (
                        e is ApiFailure &&
                            e.status in listOf(400, 403, 404, 422, 429) &&
                            storage.edit().remove(key("pendingTest")).commit()
                    )
                        pendingTest = null
                    fail(e)
                }
            } finally {
                if (generation == epoch) busy = false
            }
        }
    }

    fun observeTest() {
        val client = api ?: return
        val id = testId ?: return
        val generation = epoch
        testPoll?.cancel()
        testPoll = scope.launch {
            try {
                do {
                    val next = ProviderTestResult.from(client.request("/v1/provider-tests/$id"))
                    if (generation != epoch || testId != id) return@launch
                    require(next.id == id) { "Provider test target changed" }
                    testResult = next
                    if (next.status != "running") return@launch
                    delay(1000)
                } while (isActive)
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            }
        }
    }

    fun cancelTest() {
        val client = api ?: return
        val id = testId ?: return
        if (busy) return
        val generation = epoch
        busy = true
        scope.launch {
            try {
                val result =
                    ProviderTestResult.from(client.request("/v1/provider-tests/$id/cancel", "POST"))
                if (generation == epoch) testResult = result
            } catch (e: Exception) {
                if (generation == epoch) fail(e)
            } finally {
                if (generation == epoch) {
                    busy = false
                    observeTest()
                }
            }
        }
    }

    fun dismissTest() {
        if (busy || testResult?.status == "running") return
        testResult = null
        testId = null
        storage.edit().remove(key("test")).commit()
    }

    fun back(): Boolean {
        if (busy || inputSending) return true
        if (review != null) {
            review = null
            return true
        }
        if (testReview) {
            testReview = false
            return true
        }
        if (testPicking) {
            testPicking = false
            return true
        }
        if (
            selectedId != null &&
                setup == null &&
                pending == null &&
                pendingTest == null &&
                testResult == null
        ) {
            selectedId = null
            storage.edit().remove(key("selected")).apply()
            return true
        }
        return false
    }
}
