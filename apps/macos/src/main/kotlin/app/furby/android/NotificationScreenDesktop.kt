package app.furby.android

import androidx.compose.material3.*
import androidx.compose.runtime.*
import kotlinx.coroutines.delay

@Composable
fun NotificationScreen(vm: FurbyViewModel) {
    val context = LocalPlatformContext.current
    val c = vm.notifications
    val settings = remember { BackgroundSettings(context) }
    var status by remember { mutableStateOf(settings.status()) }
    var allowed by remember { mutableStateOf(BackgroundConnectionService.allowed(context)) }
    var requested by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        c.enter()
        vm.notificationPolicy.enter()
        while (true) {
            val next = BackgroundConnectionService.allowed(context)
            allowed = next
            status = settings.status()
            if (requested && next && !c.busy) {
                requested = false
                c.enable()
            }
            delay(600)
        }
    }
    ScrollPage("Stay connected", vm::back) {
        Text("A little nudge when you’re needed", style = MaterialTheme.typography.headlineMedium)
        Text(
            "Receive important updates, finished work and approval requests while Furby stays in the menu bar.",
            color = Stone,
        )
        SoftCard {
            Text(status, style = MaterialTheme.typography.titleMedium)
            Text(
                "Alerts hide chat and email details. Closing the window keeps the menu-bar connection available.",
                color = Stone,
            )
        }
        c.error?.let { Text(it, color = Apricot) }
        val another =
            c.route?.let {
                it.optBoolean("enabled") &&
                    it.optionalText("deviceId") != it.optionalText("currentDeviceId")
            } == true
        if (c.independentDevices)
            Text(
                "Enable alerts on your Mac and phone together. This controls only this Mac; your other devices keep their own connection.",
                color = Stone,
            )
        if (another)
            Text(
                "Another device is selected. Starting here moves background alerts to this Mac.",
                color = Stone,
            )
        val thisDeviceConnected = allowed && status.startsWith("Connected") && !another
        if (!thisDeviceConnected)
            Primary(
                if (another) "Move alerts to this Mac" else "Keep Furby connected",
                !c.busy && c.route != null,
            ) {
                if (allowed) c.enable()
                else {
                    requested = true
                    DesktopNative.library.furby_notification_authorize()
                }
            }
        if (!allowed) {
            Text("Notifications are off. Chat and saved results remain available.", color = Stone)
            TextButton(
                onClick = {
                    context.openUrl(
                        "x-apple.systempreferences:com.apple.Notifications-Settings.extension"
                    )
                }
            ) {
                Text("Open Mac notification settings")
            }
        }
        TextButton(onClick = c::stop, enabled = !c.busy) { Text("Stop background connection") }
        TextButton(onClick = c::enter, enabled = !c.busy) { Text("Refresh connection settings") }
        Text(
            "Your server must be awake and reachable. Stopping this connection does not cancel saved work.",
            color = Stone,
        )
        NotificationPolicyContent(vm.notificationPolicy, vm::openNoticeHistory)
    }
}
