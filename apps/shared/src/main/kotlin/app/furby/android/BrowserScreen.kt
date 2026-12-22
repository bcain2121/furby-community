package app.furby.android

import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.*
import org.json.JSONObject

class BrowserController(private val scope: CoroutineScope, private val denied: (String) -> Unit) {
    private var api: FurbyApi? = null
    private var epoch = 0
    private var previewEpoch = 0
    private var previewVisible = true
    private var startupProgress = false
    var state by mutableStateOf<JSONObject?>(null)
        private set

    var image by mutableStateOf<ImageBitmap?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var error by mutableStateOf<String?>(null)
        private set

    val running
        get() = state?.optBoolean("running") == true

    val starting
        get() = state?.optBoolean("starting") == true

    val owner
        get() = state?.optString("mode") == "owner"

    private val session
        get() = state?.optionalText("sessionId")

    fun bind(client: FurbyApi?, supportsStartupProgress: Boolean = false) {
        epoch++
        api = client
        startupProgress = supportsStartupProgress
        state = null
        image = null
        busy = false
        error = null
    }

    internal fun showPreview() {
        previewVisible = true
    }

    internal fun hidePreview() {
        previewVisible = false
        previewEpoch++
        state = null
        image = null
        error = null
    }

    private fun fail(e: Exception) {
        state = null
        image = null
        if (e is ApiFailure && e.status == 401) {
            bind(null)
            denied("This phone no longer has access. Pair again to reconnect.")
        } else error = e.message ?: "Could not check the browser."
    }

    suspend fun refresh() {
        if (busy || !previewVisible) return
        val client = api ?: return
        val generation = epoch
        val preview = previewEpoch
        fun current() = generation == epoch && preview == previewEpoch && previewVisible
        try {
            val value = client.request("/v1/browser")
            if (!current()) return
            val id = value.optionalText("sessionId")
            if (id != session || state?.optString("mode") != value.optString("mode")) image = null
            state = value
            error = value.optionalText("error")
            if (value.optBoolean("running") && id != null) {
                val bytes = client.browserFrame(id)
                if (!current()) return
                val bitmap =
                    withContext(Dispatchers.Default) { decodeImage(bytes, 2048).asImageBitmap() }
                if (current()) image = bitmap
            } else image = null
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (current()) fail(e)
        }
    }

    private fun request(route: String, body: JSONObject) {
        if (busy || !previewVisible) return
        val client = api ?: return
        val generation = epoch
        val preview = ++previewEpoch
        busy = true
        error = null
        if (route != "/v1/browser/action") image = null
        fun current() = generation == epoch && preview == previewEpoch && previewVisible
        scope.launch {
            try {
                val value = client.request(route, "POST", body)
                if (current()) state = value
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                if (current() || (generation == epoch && e is ApiFailure && e.status == 401))
                    fail(e)
            } finally {
                if (generation == epoch) {
                    busy = false
                    refresh()
                }
            }
        }
    }

    fun start() =
        request(
            "/v1/browser/start",
            JSONObject().apply { if (startupProgress) put("waitForReady", false) },
        )

    fun control(mode: String) {
        session?.let {
            request("/v1/browser/control", JSONObject().put("sessionId", it).put("mode", mode))
        }
    }

    fun close() {
        session?.let { request("/v1/browser/close", JSONObject().put("sessionId", it)) }
    }

    fun action(value: JSONObject) {
        if (!owner) return
        session?.let {
            request("/v1/browser/action", JSONObject().put("sessionId", it).put("action", value))
        }
    }
}

@Composable
fun BrowserScreen(vm: FurbyViewModel) {
    val c = vm.browser
    val lifecycle = LocalLifecycleOwner.current
    var address by remember { mutableStateOf("") }
    var text by remember { mutableStateOf("") }
    var hideText by remember { mutableStateOf(true) }
    // Browser login/input stays transient and outside ordinary chat/history.
    ProtectPrivateSettings()
    DisposableEffect(c) { onDispose { c.hidePreview() } }
    LaunchedEffect(c, lifecycle) {
        lifecycle.lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            c.showPreview()
            try {
                while (isActive) {
                    c.refresh()
                    delay(1500)
                }
            } finally {
                text = ""
                c.hidePreview()
            }
        }
    }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        BackTitle("Companion browser", vm::back)
        Text("Camoufox", style = MaterialTheme.typography.titleMedium)
        if ("browser-storage-v1" in vm.state.features)
            TextButton(onClick = { vm.openScreen("browser-storage") }) { Text("Browser storage") }
        c.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
        if (c.starting) {
            Text("Opening Camoufox…", color = Apricot)
            TextButton(onClick = { c.close() }, enabled = !c.busy) { Text("Cancel opening") }
        } else if (!c.running) {
            Text(
                "A separate browser on your Furby server. Its sign-ins stay in its private profile.",
                color = Stone,
            )
            Primary("Open browser", !c.busy) { c.start() }
        } else {
            Text(if (c.owner) "You have control" else "Companion has control", color = Apricot)
            Text(
                c.state?.optJSONObject("page")?.optString("url").orEmpty(),
                style = MaterialTheme.typography.bodySmall,
                color = Stone,
                maxLines = 2,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(
                    onClick = { c.control(if (c.owner) "agent" else "owner") },
                    enabled = !c.busy,
                ) {
                    Text(if (c.owner) "Resume Companion" else "Take control")
                }
                TextButton(onClick = { c.close() }, enabled = !c.busy) { Text("Close browser") }
            }
            c.image?.let { frame ->
                Image(
                    frame,
                    "Live Camoufox preview",
                    Modifier.fillMaxWidth().aspectRatio(1.5f).pointerInput(c.owner, c.busy) {
                        detectTapGestures { p ->
                            if (c.owner && !c.busy)
                                c.action(
                                    JSONObject()
                                        .put("operation", "click")
                                        .put("x", p.x / size.width * 1200)
                                        .put("y", p.y / size.height * 800)
                                )
                        }
                    },
                    contentScale = ContentScale.FillBounds,
                )
            }
            if (c.owner) {
                OutlinedTextField(
                    address,
                    { address = it },
                    Modifier.fillMaxWidth(),
                    label = { Text("Website URL") },
                    singleLine = true,
                    enabled = !c.busy,
                )
                Row {
                    TextButton(
                        onClick = {
                            c.action(
                                JSONObject().put("operation", "navigate").put("url", address.trim())
                            )
                        },
                        enabled = !c.busy && address.startsWith("https://"),
                    ) {
                        Text("Go")
                    }
                    TextButton(
                        onClick = { c.action(JSONObject().put("operation", "back")) },
                        enabled = !c.busy,
                    ) {
                        Text("Back")
                    }
                }
                OutlinedTextField(
                    text,
                    { text = it },
                    Modifier.fillMaxWidth(),
                    label = { Text("Type into the selected field") },
                    enabled = !c.busy,
                    visualTransformation =
                        if (hideText) PasswordVisualTransformation() else VisualTransformation.None,
                )
                Row {
                    TextButton(
                        onClick = {
                            val value = text
                            text = ""
                            c.action(JSONObject().put("operation", "type").put("text", value))
                        },
                        enabled = !c.busy && text.isNotEmpty(),
                    ) {
                        Text("Type")
                    }
                    TextButton(onClick = { hideText = !hideText }) {
                        Text(if (hideText) "Show text" else "Hide text")
                    }
                    TextButton(
                        onClick = {
                            c.action(JSONObject().put("operation", "key").put("key", "Enter"))
                        },
                        enabled = !c.busy,
                    ) {
                        Text("Enter")
                    }
                }
                Row {
                    TextButton(
                        onClick = {
                            c.action(JSONObject().put("operation", "scroll").put("delta", -550))
                        },
                        enabled = !c.busy,
                    ) {
                        Text("Scroll up")
                    }
                    TextButton(
                        onClick = {
                            c.action(JSONObject().put("operation", "scroll").put("delta", 550))
                        },
                        enabled = !c.busy,
                    ) {
                        Text("Scroll down")
                    }
                    TextButton(
                        onClick = {
                            c.action(JSONObject().put("operation", "key").put("key", "Tab"))
                        },
                        enabled = !c.busy,
                    ) {
                        Text("Tab")
                    }
                }
            }
        }
        if (c.busy || c.starting) LinearProgressIndicator(Modifier.fillMaxWidth())
    }
}
