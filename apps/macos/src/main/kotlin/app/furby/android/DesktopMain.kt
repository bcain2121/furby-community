package app.furby.android

import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.input.key.*
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.*
import androidx.lifecycle.*
import androidx.lifecycle.compose.LocalLifecycleOwner
import java.awt.Desktop
import java.awt.GraphicsEnvironment
import java.awt.SystemTray
import java.awt.Toolkit
import java.awt.desktop.AboutHandler
import java.awt.desktop.AppReopenedListener
import java.awt.desktop.QuitHandler
import java.awt.event.ComponentAdapter
import java.awt.event.ComponentEvent
import java.awt.event.WindowAdapter
import java.awt.event.WindowEvent
import javax.swing.SwingUtilities
import org.json.JSONObject

private class DesktopLifecycle : LifecycleOwner {
    val registry = LifecycleRegistry(this)
    override val lifecycle
        get() = registry
}

fun main() = desktopApplication { PlatformContext() }

/**
 * Keep the native app shell reusable by isolated acceptance launches without changing owner
 * storage.
 */
internal fun desktopApplication(contextFactory: () -> PlatformContext) {
    System.setProperty("apple.awt.application.name", "Furby")
    System.setProperty("apple.awt.application.appearance", "system")
    application {
        val context = remember { contextFactory() }
        val lifecycle = remember { DesktopLifecycle() }
        val navigation = remember { DesktopBackHandlers() }
        val vm = remember {
            FurbyViewModel(context, PlatformSavedState(context.getSharedPreferences("navigation")))
        }
        // Desktop takeover viewer, offered only while the server advertises it. Same instance.
        LaunchedEffect(vm) { vm.attachDesktopSurface(MacDesktopViewerEntry.surface()) }
        // Android restores the owner's enabled connection from Activity.onStart. The Mac
        // has no service process to survive Quit, so restore it after secure access loads.
        LaunchedEffect(vm.state.loadingAccess, vm.installationId) {
            if (!vm.state.loadingAccess && vm.hasPairedAccess) {
                vm.installationId?.let { installation ->
                    runCatching { BackgroundConnectionService.refresh(context, installation) }
                        .onFailure {
                            BackgroundSettings(context)
                                .status(
                                    installation,
                                    "Connection unavailable · restart it in Notifications",
                                )
                        }
                }
            }
        }
        var visible by remember { mutableStateOf(true) }
        val windowPreferences = remember { context.getSharedPreferences("window") }
        fun displays() =
            GraphicsEnvironment.getLocalGraphicsEnvironment().screenDevices.map { device ->
                val configuration = device.defaultConfiguration
                val bounds = java.awt.Rectangle(configuration.bounds)
                val inset = Toolkit.getDefaultToolkit().getScreenInsets(configuration)
                java.awt.Rectangle(
                    bounds.x + inset.left,
                    bounds.y + inset.top,
                    bounds.width - inset.left - inset.right,
                    bounds.height - inset.top - inset.bottom,
                )
            }
        val restored = remember {
            restoreDesktopWindow(
                windowPreferences.getString("bounds", null)?.let(SavedDesktopWindow::from),
                displays(),
            )
        }
        val state =
            rememberWindowState(
                width = restored.width.dp,
                height = restored.height.dp,
                position = WindowPosition.Absolute(restored.x.dp, restored.y.dp),
                placement =
                    if (restored.maximized) WindowPlacement.Maximized else WindowPlacement.Floating,
            )
        var explainClose by remember { mutableStateOf(false) }
        val trayIcon = remember {
            BitmapPainter(
                decodeImage(renderCharacterIcon(context, Look("apple", "#F4A66A"), 64), 64)
            )
        }
        fun activate() {
            visible = true
            DesktopNative.library.furby_activate()
            ConversationVisibility.resumed(true)
            lifecycle.registry.currentState = Lifecycle.State.RESUMED
        }
        fun quit() {
            ConversationVisibility.resumed(false)
            lifecycle.registry.currentState = Lifecycle.State.DESTROYED
            vm.releaseDesktop()
            BackgroundConnectionService.close()
            exitApplication()
        }
        fun hideWindow() {
            visible = false
            ConversationVisibility.resumed(false)
            lifecycle.registry.currentState = Lifecycle.State.CREATED
        }
        fun closeWindow() {
            if (!SystemTray.isSupported()) quit()
            else if (!windowPreferences.getBoolean("closeExplained", false)) explainClose = true
            else hideWindow()
        }
        DisposableEffect(Unit) {
            DesktopNative.initialize()
            lifecycle.registry.currentState = Lifecycle.State.RESUMED
            DesktopNative.noticeAction = { raw ->
                runCatching {
                    val value = JSONObject(raw)
                    activate()
                    val installation = value.getString("installation")
                    value.optionalText("batch")?.let { vm.openNotificationBatch(installation, it) }
                        ?: vm.openNotification(installation, value.getLong("sequence"))
                }
            }
            val desktop = Desktop.getDesktop()
            val reopened = AppReopenedListener { SwingUtilities.invokeLater { activate() } }
            if (desktop.isSupported(Desktop.Action.APP_EVENT_REOPENED))
                desktop.addAppEventListener(reopened)
            if (desktop.isSupported(Desktop.Action.APP_QUIT_HANDLER))
                desktop.setQuitHandler(
                    QuitHandler { _, response ->
                        response.cancelQuit()
                        SwingUtilities.invokeLater { quit() }
                    }
                )
            onDispose {
                if (desktop.isSupported(Desktop.Action.APP_EVENT_REOPENED))
                    desktop.removeAppEventListener(reopened)
                DesktopNative.noticeAction = {}
            }
        }
        if (SystemTray.isSupported())
            Tray(icon = trayIcon, tooltip = "Furby") {
                Item("Open Furby", onClick = { activate() })
                Separator()
                Item("Quit Furby", onClick = { quit() })
            }
        Window(
            onCloseRequest = { closeWindow() },
            visible = visible,
            state = state,
            title =
                vm.state.companion?.name?.let { if (it == "Furby") it else "$it · Furby" }
                    ?: "Furby",
            icon = trayIcon,
            onPreviewKeyEvent = { event ->
                event.type == KeyEventType.KeyDown && event.key == Key.Escape && navigation.back()
            },
        ) {
            FurbyMenuBar(vm, ::closeWindow, ::quit) { navigation.back() }
            DisposableEffect(window) {
                var normal =
                    java.awt.Rectangle(restored.x, restored.y, restored.width, restored.height)
                fun save() {
                    if (state.placement == WindowPlacement.Floating) normal = window.bounds
                    val safe =
                        restoreDesktopWindow(
                            SavedDesktopWindow(
                                normal.x,
                                normal.y,
                                normal.width,
                                normal.height,
                                state.placement == WindowPlacement.Maximized,
                            ),
                            displays(),
                        )
                    windowPreferences.edit().putString("bounds", safe.json()).commit()
                }
                val timer = javax.swing.Timer(350) { save() }.apply { isRepeats = false }
                val listener =
                    object : ComponentAdapter() {
                        override fun componentMoved(e: ComponentEvent?) {
                            timer.restart()
                        }

                        override fun componentResized(e: ComponentEvent?) {
                            timer.restart()
                        }
                    }
                window.addComponentListener(listener)
                onDispose {
                    timer.stop()
                    save()
                    window.removeComponentListener(listener)
                }
            }
            LaunchedEffect(visible) {
                if (visible) {
                    window.toFront()
                    window.requestFocus()
                    DesktopNative.library.furby_activate()
                }
            }
            DisposableEffect(window) {
                window.minimumSize = java.awt.Dimension(480, 620)
                val listener =
                    object : WindowAdapter() {
                        override fun windowActivated(e: WindowEvent?) {
                            ConversationVisibility.resumed(true)
                            lifecycle.registry.currentState = Lifecycle.State.RESUMED
                        }

                        override fun windowDeactivated(e: WindowEvent?) {
                            ConversationVisibility.resumed(false)
                            if (lifecycle.registry.currentState == Lifecycle.State.RESUMED)
                                lifecycle.registry.currentState = Lifecycle.State.STARTED
                        }
                    }
                window.addWindowListener(listener)
                onDispose { window.removeWindowListener(listener) }
            }
            CompositionLocalProvider(
                LocalPlatformContext provides context,
                LocalDesktopBackHandlers provides navigation,
                LocalLifecycleOwner provides lifecycle,
            ) {
                FurbyClientTheme(context) {
                    FurbyApp(vm)
                    if (explainClose)
                        AlertDialog(
                            onDismissRequest = { explainClose = false },
                            title = { Text("Keep Furby in the menu bar?") },
                            text = {
                                Text(
                                    "Closing the window keeps this Mac app available for alerts. Quit stops the Mac app. Your separate server and phone alerts keep running either way."
                                )
                            },
                            confirmButton = {
                                TextButton(
                                    onClick = {
                                        windowPreferences
                                            .edit()
                                            .putBoolean("closeExplained", true)
                                            .commit()
                                        explainClose = false
                                        hideWindow()
                                    }
                                ) {
                                    Text("Keep in menu bar")
                                }
                            },
                            dismissButton = {
                                TextButton(
                                    onClick = {
                                        windowPreferences
                                            .edit()
                                            .putBoolean("closeExplained", true)
                                            .commit()
                                        explainClose = false
                                        quit()
                                    }
                                ) {
                                    Text("Quit Furby")
                                }
                            },
                        )
                }
            }
        }
    }
}
