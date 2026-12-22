package app.furby.android

import kotlinx.coroutines.*
import org.json.JSONObject

/**
 * Window closure leaves this native menu-bar client alive; server execution has its own process.
 */
object BackgroundConnectionService {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var job: Job? = null
    private var connection: BackgroundNoticeConnection? = null
    private var generation = 0
    private var permissionCheck: Job? = null

    fun allowed(context: PlatformContext) = DesktopNative.library.furby_notification_status() == 1

    fun start(context: PlatformContext, installation: String) {
        check(allowed(context)) { "Allow Furby notifications in Mac settings first" }
        val settings = BackgroundSettings(context)
        val session = Credentials(context).load() ?: error("Pair this Mac before enabling alerts")
        check(
            session.optionalText("installationId") == installation &&
                session.optionalText("pairingId") == null
        )
        settings.enable(installation)
        permissionCheck?.cancel()
        generation++
        val epoch = generation
        connection?.close()
        job?.cancel()
        fun current(): Boolean {
            if (epoch != generation || !settings.enabled(installation) || !allowed(context))
                return false
            val fresh = Credentials(context).load() ?: return false
            return fresh.optionalText("installationId") == installation &&
                fresh.optionalText("server") == session.optionalText("server") &&
                fresh.optionalText("token") == session.optionalText("token")
        }
        val runner =
            BackgroundNoticeConnection(
                settings,
                session,
                installation,
                ::current,
                { System.nanoTime() / 1_000_000 },
                { settings.status(installation, it) },
                { seq ->
                    post(
                        installation,
                        "notice:$seq",
                        "Furby needs your attention",
                        "Open Furby to review a saved update.",
                        JSONObject().put("installation", installation).put("sequence", seq),
                    )
                },
                { batch ->
                    val preview = batch.preview
                    val name = if (batch.showNames) batch.displayName else "Furby"
                    val fallbackTitle =
                        if (batch.availableCount == 1) "$name has an update"
                        else "$name has ${batch.availableCount} updates"
                    val fallbackBody =
                        if (batch.mode == "digest") "Your routine updates are ready to review."
                        else "Open Furby to review saved updates."
                    post(
                        installation,
                        "batch:${batch.id}",
                        preview?.headline ?: fallbackTitle,
                        preview?.body ?: fallbackBody,
                        JSONObject().put("installation", installation).put("batch", batch.id),
                    )
                },
            )
        connection = runner
        job = scope.launch {
            try {
                runner.run()
            } finally {
                runner.close()
                if (generation == epoch) {
                    connection = null
                    if (settings.enabled(installation))
                        settings.stop("Connection stopped · open Furby to reconnect")
                }
            }
        }
    }

    private suspend fun post(
        installation: String,
        key: String,
        title: String,
        body: String,
        route: JSONObject,
    ) {
        awaitDesktopNotificationDelivery(
            {
                DesktopNative.library.furby_notification_enqueue(
                    "$installation:$key",
                    title,
                    body,
                    route.toString(),
                )
            },
            { DesktopNative.library.furby_notification_delivery_status(it) },
        )
    }

    fun stop(context: PlatformContext) {
        permissionCheck?.cancel()
        generation++
        connection?.close()
        connection = null
        job?.cancel()
        job = null
        BackgroundSettings(context).stop()
    }

    fun refresh(context: PlatformContext, installation: String) {
        permissionCheck?.cancel()
        val settings = BackgroundSettings(context)
        if (!settings.enabled(installation)) return
        val epoch = generation
        permissionCheck = scope.launch {
            restoreDesktopNotifications(
                settings,
                installation,
                { DesktopNative.library.furby_notification_refresh() },
                { DesktopNative.library.furby_notification_status_for_refresh(it) },
                { epoch == generation },
                { start(context, installation) },
                {
                    stop(context)
                    settings.stop("Notifications are off · open Mac settings to allow alerts")
                },
            )
        }
    }

    fun close() {
        permissionCheck?.cancel()
        generation++
        connection?.close()
        job?.cancel()
    }
}
