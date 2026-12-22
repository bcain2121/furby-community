package app.furby.android

import kotlinx.coroutines.*
import org.json.JSONObject

/** Identical replay/recovery and quiet-notification policy for Android and Mac transports. */
internal class BackgroundNoticeConnection(
    private val settings: BackgroundSettings,
    private val session: JSONObject,
    private val installation: String,
    private val current: () -> Boolean,
    private val elapsed: () -> Long,
    private val update: (String) -> Unit,
    private val postAttention: suspend (Long) -> Unit,
    private val postBatch: suspend (NoticeBatch) -> Unit,
) {
    @Volatile private var client: FurbyApi? = null

    fun close() {
        client?.closeStream()
    }

    suspend fun run() {
        var backoff = 1000L
        while (currentCoroutineContext().isActive && current()) {
            val api =
                FurbyApi(
                    FurbyApi.normalizeAddress(session.getString("server")),
                    session.getString("token"),
                )
            client = api
            try {
                val caps = api.request("/v1/capabilities")
                require(
                    caps.getInt("protocol") == 1 && caps.getString("installationId") == installation
                ) {
                    "Installation changed"
                }
                val features =
                    caps.getJSONArray("features").let { a ->
                        (0 until a.length()).map { a.getString(it) }
                    }
                require("attention-v1" in features) { "Update the server before enabling alerts" }
                val grouped = "attention-policy-v1" in features
                require(grouped || !settings.needsDeliveryV2(installation)) {
                    "Update the gateway to preserve notification receipts and preferences"
                }
                val pump =
                    if (grouped)
                        NoticeDeliveryPump(
                            api,
                            settings,
                            installation,
                            current,
                            elapsed,
                            "watch-attention-v1" in features,
                            "in-app-notices-v1" in features,
                            ConversationVisibility::snapshot,
                            postBatch,
                        )
                    else null
                suspend fun collect() {
                    if (pump != null) pump.drain() else drain(api)
                }
                var cursor = api.request("/v1/snapshot").getLong("cursor")
                collect()
                api.watchEvents(
                    cursor,
                    { event ->
                        if (!current()) throw CancellationException()
                        val frame = EventFrame.from(event)
                        if (frame.seq > cursor) {
                            if (
                                frame.type in
                                    setOf(
                                        "run.updated",
                                        "task.updated",
                                        "chat.updated",
                                        "agent.updated",
                                        "gmail.draft",
                                        "integration.updated",
                                        "watch.updated",
                                        "directory.requested",
                                        "directory.updated",
                                        "notification-route.updated",
                                        "notification-policy.updated",
                                    )
                            )
                                collect()
                            cursor = frame.seq
                        }
                    },
                    onOpen = {
                        if (current()) {
                            update("Connected")
                            backoff = 1000
                        }
                    },
                    heartbeat = {
                        if (!current()) throw CancellationException()
                        if (pump != null && elapsed() >= pump.nextCheckElapsed) collect()
                    },
                    channel = "background",
                )
            } catch (e: CancellationException) {
                if (!currentCoroutineContext().isActive) throw e
                break
            } catch (e: Exception) {
                if (!current()) break
                val streamLimit =
                    e is ApiFailure &&
                        (e.code == "event_stream_limit" || e.message == "Too many live streams")
                if (
                    e is ApiFailure &&
                        (e.status in listOf(401, 403) || e.status == 429 && !streamLimit) ||
                        e is ApiFailure &&
                            e.code in
                                listOf(
                                    "notification_route_changed",
                                    "notification_client_update",
                                ) ||
                        e is IllegalArgumentException
                ) {
                    settings.stop(
                        when {
                            e is ApiFailure && e.code == "notification_route_changed" ->
                                "Notification settings changed for this device"
                            e is ApiFailure && e.status == 429 ->
                                "Alert history needs maintenance · saved work stays in Activity"
                            else -> "Open Furby to check access or server compatibility"
                        }
                    )
                    break
                }
                update("Reconnecting · saved work stays on the server")
            } finally {
                api.closeStream()
                if (client === api) client = null
            }
            delay(backoff)
            backoff = (backoff * 2).coerceAtMost(30_000)
        }
    }

    private suspend fun drain(api: FurbyApi) {
        do {
            val page = api.request("/v1/attention?after=" + settings.cursor(installation))
            if (!current()) throw CancellationException()
            val route = page.getJSONObject("route")
            require(
                route.getBoolean("enabled") &&
                    route.getString("deviceId") == route.getString("currentDeviceId")
            ) {
                "Notification destination changed"
            }
            val items = page.getJSONArray("items")
            for (i in 0 until items.length()) {
                if (!current()) throw CancellationException()
                val item = items.getJSONObject(i)
                val seq = item.getLong("seq")
                require(seq > 0)
                if (item.getBoolean("available"))
                    settings.deliver(installation, seq) { postAttention(seq) }
                else settings.advance(installation, seq)
            }
            settings.advance(installation, page.getLong("nextAfter"))
        } while (page.getBoolean("more"))
    }
}
