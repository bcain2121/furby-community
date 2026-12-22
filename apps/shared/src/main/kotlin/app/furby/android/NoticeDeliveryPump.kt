package app.furby.android

import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import org.json.JSONObject

/**
 * Durable OS posting is distinct from gateway receipt and task execution. Every retry uses the same
 * immutable batch; an interrupted post is uncertain and never posted for a second time.
 */
class NoticeDeliveryPump(
    private val api: FurbyApi,
    private val settings: BackgroundSettings,
    private val installation: String,
    private val current: () -> Boolean,
    private val elapsed: () -> Long,
    private val watchAlerts: Boolean = false,
    private val inAppNotices: Boolean = false,
    private val visible: () -> VisibleConversation? = { null },
    private val post: suspend (NoticeBatch) -> Unit,
) {
    var nextCheckElapsed: Long = 0
        private set

    private fun checkCurrent() {
        if (!current()) throw CancellationException("Notification connection changed")
    }

    private suspend fun acknowledge(value: NoticePosting) {
        val path = "/v1/attention/deliveries/${value.id}"
        val receipt =
            try {
                api.request(
                    "$path/receipt",
                    "POST",
                    JSONObject()
                        .put("routeRevision", value.routeRevision)
                        .put("outcome", value.stage),
                )
            } catch (e: ApiFailure) {
                if (e.status != 409 || !e.fromFurby) throw e
                api.request(path + if (inAppNotices) "?sourceVersion=3" else "")
            }
        checkCurrent()
        val saved = NoticeBatch.from(receipt)
        require(
            saved.id == value.id &&
                saved.routeRevision == value.routeRevision &&
                saved.outcome == value.stage
        ) {
            "The alert receipt did not match its original group"
        }
        settings.clearPosting(installation, value)
    }

    private suspend fun alreadyVisible(batch: NoticeBatch): Boolean {
        if (!inAppNotices) return false
        val view = visible()?.takeIf { it.installation == installation } ?: return false
        var after = 0L
        val available = mutableListOf<NoticeSource>()
        repeat(20) {
            val page =
                api.request(
                    "/v1/attention/deliveries/${batch.id}/items?after=$after&sourceVersion=3"
                )
            checkCurrent()
            require(page.getJSONObject("batch").getString("id") == batch.id) {
                "The alert sources changed"
            }
            for (source in page.getJSONArray("items").items(NoticeSource::from)) if (
                source.available
            ) {
                if (!source.matchesConversation(view.thread)) return false
                available.add(source)
            }
            if (page.isNull("nextAfter")) {
                // The service and chat receive the same completion independently. Give the live
                // conversation one short render window, then require the actual saved rows.
                delay(350)
                checkCurrent()
                val rendered =
                    visible()?.takeIf {
                        it.installation == installation && it.thread == view.thread
                    } ?: return false
                return available.size == batch.availableCount &&
                    available.isNotEmpty() &&
                    available.all(rendered::includes) &&
                    visible() === rendered
            }
            val next = page.getLong("nextAfter")
            require(next > after)
            after = next
        }
        return false
    }

    suspend fun drain() {
        checkCurrent()
        settings.settleLegacy(installation)
        settings.useDeliveryV2(installation)
        val route = api.request("/v1/notification-route")
        checkCurrent()
        val device = route.getString("currentDeviceId")
        gmailUuid(device)
        settings.recoverPosting(installation)?.let { pending ->
            if (pending.deviceId == device) acknowledge(pending)
            else settings.clearPosting(installation, pending)
        }
        if (!route.getBoolean("enabled") || route.optionalText("deviceId") != device)
            throw ApiFailure(
                409,
                "Background notifications are off for this device",
                "notification_route_changed",
                true,
            )
        val revision = route.getLong("revision")
        repeat(20) {
            checkCurrent()
            val input =
                JSONObject()
                    .put("routeRevision", revision)
                    .put("legacyAfter", settings.cursor(installation))
            if (inAppNotices) input.put("sourceVersion", 3)
            else if (watchAlerts) input.put("sourceVersion", 2)
            val response = api.request("/v1/attention/deliveries/next", "POST", input)
            checkCurrent()
            val raw = response.optJSONObject("batch")
            if (raw == null) {
                val next = response.optionalText("nextCheckAt")
                val server = Instant.parse(response.getString("serverTime")).toEpochMilli()
                nextCheckElapsed =
                    if (next == null) Long.MAX_VALUE
                    else
                        elapsed() +
                            (Instant.parse(next).toEpochMilli() - server).coerceAtLeast(1000L)
                return
            }
            val preview =
                if (response.isNull("preview")) null
                else response.optJSONObject("preview")?.let(NoticePreview::from)
            val batch = NoticeBatch.from(raw).copy(preview = preview)
            require(
                batch.routeRevision == revision &&
                    batch.state == "ready" &&
                    batch.outcome == null &&
                    batch.availableCount > 0
            ) {
                "This alert is not ready for posting"
            }
            if (alreadyVisible(batch)) {
                checkCurrent()
                settings.seen(installation, device, batch)
            } else {
                settings.beginPosting(installation, device, batch)
                checkCurrent()
                post(batch)
                checkCurrent()
                settings.posted(installation, batch.id)
            }
            acknowledge(settings.posting(installation)!!)
        }
        nextCheckElapsed = elapsed() + 1000
    }
}
