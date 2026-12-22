package app.furby.android

import android.Manifest
import android.app.ActivityManager
import android.content.Intent
import android.content.SharedPreferences
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner

@Composable
fun NotificationScreen(vm: FurbyViewModel) {
    val context = LocalContext.current
    val c = vm.notifications
    val settings = remember { BackgroundSettings(context) }
    var status by remember { mutableStateOf(settings.status()) }
    var allowed by remember { mutableStateOf(BackgroundConnectionService.allowed(context)) }
    val power = remember { context.getSystemService(PowerManager::class.java) }
    val activity = remember { context.getSystemService(ActivityManager::class.java) }
    var batteryOptimized by remember {
        mutableStateOf(!power.isIgnoringBatteryOptimizations(context.packageName))
    }
    var backgroundRestricted by remember { mutableStateOf(activity.isBackgroundRestricted) }
    val lifecycle = LocalLifecycleOwner.current
    DisposableEffect(settings, lifecycle) {
        val listener = SharedPreferences.OnSharedPreferenceChangeListener { _, _ ->
            status = settings.status()
        }
        settings.preferences.registerOnSharedPreferenceChangeListener(listener)
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                allowed = BackgroundConnectionService.allowed(context)
                status = settings.status()
                batteryOptimized = !power.isIgnoringBatteryOptimizations(context.packageName)
                backgroundRestricted = activity.isBackgroundRestricted
                c.enter()
                vm.notificationPolicy.enter()
            }
        }
        lifecycle.lifecycle.addObserver(observer)
        onDispose {
            settings.preferences.unregisterOnSharedPreferenceChangeListener(listener)
            lifecycle.lifecycle.removeObserver(observer)
        }
    }
    val permission =
        rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            allowed = granted && BackgroundConnectionService.allowed(context)
            if (allowed) c.enable()
        }
    ScrollPage("Stay connected", vm::back) {
        Text("A little nudge when you’re needed", style = MaterialTheme.typography.headlineMedium)
        Text(
            "Keep a visible connection to your Furby server for saved results and drafts ready for review.",
            color = Stone,
        )
        SoftCard {
            Text(status, style = MaterialTheme.typography.titleMedium)
            Text(
                "The connection notification includes a Stop button. Alerts hide chat and email details.",
                color = Stone,
            )
        }
        SoftCard {
            Text("When your phone sleeps", style = MaterialTheme.typography.titleMedium)
            Text(
                when {
                    backgroundRestricted -> "Android restricts Furby’s background use."
                    batteryOptimized -> "Android battery optimization is on for Furby."
                    else -> "Android battery optimization is off for Furby."
                },
                color = Stone,
            )
            Text(
                "Battery limits can delay alerts while your phone sleeps. Your saved work stays on the server. Samsung’s power settings can also affect delivery.",
                color = Stone,
            )
            TextButton(
                onClick = {
                    context.startActivity(
                        Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                    )
                }
            ) {
                Text("Open Android battery settings")
            }
        }
        c.error?.let { Text(it, color = Apricot) }
        if (c.independentDevices)
            Text(
                "Enable alerts on your phone and Mac together. This controls only this phone; your other devices keep their own connection.",
                color = Stone,
            )
        val another =
            c.route?.let {
                it.optBoolean("enabled") &&
                    it.optionalText("deviceId") != it.optionalText("currentDeviceId")
            } == true
        if (another)
            Text(
                "Another phone is selected. Starting here moves background alerts to this phone.",
                color = Stone,
            )
        val thisDeviceConnected = allowed && status.startsWith("Connected") && !another
        if (!thisDeviceConnected)
            Primary(
                if (another) "Move alerts to this phone" else "Keep Furby connected",
                !c.busy && c.route != null,
            ) {
                if (Build.VERSION.SDK_INT >= 33 && !allowed)
                    permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                else if (allowed) c.enable()
            }
        if (!allowed) {
            Text("Notifications are off. Chat and saved results remain available.", color = Stone)
            TextButton(
                onClick = {
                    context.startActivity(
                        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                    )
                }
            ) {
                Text("Open Android notification settings")
            }
        }
        TextButton(onClick = c::stop, enabled = !c.busy) { Text("Stop background connection") }
        TextButton(onClick = c::enter, enabled = !c.busy) { Text("Refresh connection settings") }
        Text(
            "Your server must be awake and reachable. Stopping the connection does not cancel saved work.",
            color = Stone,
        )
        NotificationPolicyContent(vm.notificationPolicy, vm::openNoticeHistory)
    }
}
