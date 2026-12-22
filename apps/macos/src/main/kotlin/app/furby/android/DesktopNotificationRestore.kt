package app.furby.android

import kotlinx.coroutines.delay

/** Await one fresh OS observation. Cached permission is insufficient to disable saved alerts. */
internal suspend fun restoreDesktopNotifications(
    settings: BackgroundSettings,
    installation: String,
    refresh: () -> Long,
    authorization: (Long) -> Int,
    current: () -> Boolean,
    start: () -> Unit,
    denied: () -> Unit,
    initialPollMillis: Long = 100,
    maximumPollMillis: Long = 5000,
    waitingAfterMillis: Long = 5000,
) {
    if (!current() || !settings.enabled(installation)) return
    settings.status(installation, "Checking Mac notification permission")
    val token = refresh()
    var pause = initialPollMillis
    var waited = 0L
    var waitingShown = false
    while (current() && settings.enabled(installation)) {
        val status = authorization(token)
        if (!current() || !settings.enabled(installation)) return
        when (status) {
            1 -> {
                start()
                return
            }
            0 -> {
                denied()
                return
            }
            -2 -> {
                settings.status(installation, "Mac notifications are unavailable in this build")
                return
            }
        }
        // Keep the in-flight query alive even if it takes longer than one wait window.
        // Backoff reads never issue another UNUserNotificationCenter request.
        if (waited >= waitingAfterMillis && !waitingShown) {
            settings.status(
                installation,
                "Waiting for Mac notification permission · checking automatically",
            )
            waitingShown = true
        }
        delay(pause)
        waited += pause
        pause = (pause * 2).coerceAtMost(maximumPollMillis)
    }
}


/** Enqueue an OS alert and suspend without blocking AppKit/JVM threads until UNUserNotificationCenter confirms it. */
internal suspend fun awaitDesktopNotificationDelivery(
    enqueue: () -> Long,
    poll: (Long) -> Int,
    timeoutMillis: Long = 5000,
    pollMillis: Long = 15,
) {
    val token = enqueue()
    check(token > 0L) { "The Mac notification could not be delivered" }
    var waited = 0L
    while (true) {
        when (poll(token)) {
            0 -> return
            1 -> {
                check(waited < timeoutMillis) { "The Mac notification timed out before OS confirmation" }
                delay(pollMillis)
                waited += pollMillis
            }
            else -> error("The Mac notification could not be delivered")
        }
    }
}
