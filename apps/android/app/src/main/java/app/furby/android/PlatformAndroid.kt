package app.furby.android

import androidx.compose.runtime.*
import androidx.compose.ui.platform.LocalContext
import kotlinx.coroutines.flow.collect

typealias PlatformContext = android.content.Context

typealias PlatformApplication = android.app.Application

typealias PlatformPreferences = android.content.SharedPreferences

typealias PlatformUri = android.net.Uri

typealias PlatformViewModel = androidx.lifecycle.AndroidViewModel

typealias PlatformSavedState = androidx.lifecycle.SavedStateHandle

typealias PlatformBitmap = android.graphics.Bitmap

object LocalPlatformContext {
    val current: PlatformContext
        @Composable get() = LocalContext.current
}

@Composable
internal fun PlatformBackHandler(enabled: Boolean = true, owner: Any? = null, onBack: () -> Unit) {
    val active by rememberUpdatedState(enabled)
    val currentOwner by rememberUpdatedState(owner)
    val currentBack by rememberUpdatedState(onBack)
    androidx.activity.compose.PredictiveBackHandler(enabled) { progress ->
        val startedOwner = currentOwner
        val callback = currentBack
        progress.collect {}
        if (active && currentOwner == startedOwner) callback()
    }
}

@Composable
internal fun platformBackAction(fallback: () -> Unit): () -> Unit {
    val dispatcher =
        androidx.activity.compose.LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher
    val current by rememberUpdatedState(fallback)
    return remember(dispatcher) {
        { if (dispatcher != null) dispatcher.onBackPressed() else current() }
    }
}

object PlatformInfo {
    const val enterSendsMessage = false
    val defaultDeviceName =
        android.os.Build.MODEL?.trim()?.takeIf { it.isNotBlank() } ?: "Android device"
    val defaultServer
        get() = if (BuildConfig.DEBUG) "http://127.0.0.1:3210" else ""

    val localHttpAllowed
        get() = BuildConfig.DEBUG

    const val buildLabel = "Private Android build"
    const val deviceLabel = "phone"
}

fun PlatformContext.openUrl(value: String) {
    val intent =
        android.content.Intent(android.content.Intent.ACTION_VIEW, PlatformUri.parse(value)).apply {
            if (this@openUrl !is android.app.Activity) {
                addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
    startActivity(intent)
}

fun PlatformContext.openExternalLink(value: String) {
    val trimmed = value.trim()
    val uri = PlatformUri.parse(trimmed)
    val extraFlags =
        if (this !is android.app.Activity) android.content.Intent.FLAG_ACTIVITY_NEW_TASK else 0
    if (isGmailExternalLink(trimmed)) {
        val direct =
            android.content.Intent(android.content.Intent.ACTION_VIEW, uri).apply {
                setPackage("com.google.android.gm")
                if (extraFlags != 0) addFlags(extraFlags)
            }
        if (runCatching { startActivity(direct) }.isSuccess) return
        val launcher = packageManager.getLaunchIntentForPackage("com.google.android.gm")
        if (launcher != null) {
            if (extraFlags != 0) launcher.addFlags(extraFlags)
            if (runCatching { startActivity(launcher) }.isSuccess) return
        }
    }
    openUrl(trimmed)
}

@Composable
internal fun rememberPlatformHaptics(): AppHaptics {
    val view = androidx.compose.ui.platform.LocalView.current
    return remember(view) {
        object : AppHaptics {
            override fun tick() {
                view.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
            }

            override fun confirm() {
                val code =
                    if (android.os.Build.VERSION.SDK_INT >= 30)
                        android.view.HapticFeedbackConstants.CONFIRM
                    else android.view.HapticFeedbackConstants.VIRTUAL_KEY
                view.performHapticFeedback(code)
            }

            override fun reject() {
                val code =
                    if (android.os.Build.VERSION.SDK_INT >= 30)
                        android.view.HapticFeedbackConstants.REJECT
                    else android.view.HapticFeedbackConstants.LONG_PRESS
                view.performHapticFeedback(code)
            }

            override fun heavy() {
                view.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
            }

            override fun gestureStart() {
                val code =
                    if (android.os.Build.VERSION.SDK_INT >= 30)
                        android.view.HapticFeedbackConstants.GESTURE_START
                    else android.view.HapticFeedbackConstants.CLOCK_TICK
                view.performHapticFeedback(code)
            }
        }
    }
}

fun PlatformContext.shareFile(uri: PlatformUri, name: String, mime: String) {
    val intent =
        android.content.Intent(android.content.Intent.ACTION_SEND).apply {
            type = mime
            putExtra(android.content.Intent.EXTRA_STREAM, uri)
            clipData = android.content.ClipData.newRawUri(name, uri)
            addFlags(android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
    startActivity(android.content.Intent.createChooser(intent, "Share " + name))
}

@Composable
internal fun rememberDocumentPicker(result: (PlatformUri?) -> Unit): DocumentPicker {
    val launcher =
        androidx.activity.compose.rememberLauncherForActivityResult(
            androidx.activity.result.contract.ActivityResultContracts.OpenDocument(),
            result,
        )
    return androidx.compose.runtime.remember(launcher) {
        object : DocumentPicker {
            override fun launch(mimeTypes: Array<String>) {
                launcher.launch(mimeTypes)
            }
        }
    }
}

@Composable
internal fun rememberPhotoPicker(result: (PlatformUri?) -> Unit): PhotoPicker {
    val launcher =
        androidx.activity.compose.rememberLauncherForActivityResult(
            androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia(),
            result,
        )
    return androidx.compose.runtime.remember(launcher) {
        object : PhotoPicker {
            override fun launch() {
                launcher.launch(
                    androidx.activity.result.PickVisualMediaRequest(
                        androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
                            .ImageOnly
                    )
                )
            }
        }
    }
}

@Composable
internal fun rememberSavePicker(mime: String, result: (PlatformUri?) -> Unit): SavePicker {
    val launcher =
        androidx.activity.compose.rememberLauncherForActivityResult(
            androidx.activity.result.contract.ActivityResultContracts.CreateDocument(mime),
            result,
        )
    return androidx.compose.runtime.remember(launcher) {
        object : SavePicker {
            override fun launch(name: String) {
                launcher.launch(name)
            }
        }
    }
}

internal fun privateClientFile(file: java.io.File) {
    android.system.Os.chmod(file.absolutePath, 384)
}

internal fun local24Hour(context: PlatformContext) =
    android.text.format.DateFormat.is24HourFormat(context)

internal fun readableHtml(html: String) =
    android.text.Html.fromHtml(html.replace("\n", "<br>"), android.text.Html.FROM_HTML_MODE_LEGACY)
        .toString()

internal fun selectedFile(context: PlatformContext, uri: PlatformUri): SelectedFile {
    require(uri.scheme == "content") { "Choose a file from the Android picker" }
    var name = "upload.bin"
    var byteSize = -1L
    context.contentResolver
        .query(
            uri,
            arrayOf(
                android.provider.OpenableColumns.DISPLAY_NAME,
                android.provider.OpenableColumns.SIZE,
            ),
            null,
            null,
            null,
        )
        ?.use {
            if (it.moveToFirst()) {
                name = it.getString(0) ?: name
                if (!it.isNull(1)) byteSize = it.getLong(1)
            }
        }
    val rawMime = (context.contentResolver.getType(uri) ?: "application/octet-stream").lowercase()
    val ext = name.substringAfterLast('.', "").lowercase()
    val isHeic =
        rawMime in setOf("image/heic", "image/heif", "image/heic-sequence", "image/heif-sequence") ||
            ext in setOf("heic", "heif")
    val isOversizedImage =
        rawMime.startsWith("image/") && rawMime != "image/gif" && byteSize > 15L * 1024 * 1024
    if (isHeic || isOversizedImage) {
        val base =
            if (name.contains('.')) name.substringBeforeLast('.').ifBlank { "photo" } else name
        return SelectedFile(base + ".jpg", "image/jpeg") {
            val rawBytes =
                context.contentResolver.openInputStream(uri)?.use { input ->
                    val out = java.io.ByteArrayOutputStream()
                    val block = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val count = input.read(block)
                        if (count < 0) break
                        total += count
                        require(total <= 48 * 1024 * 1024) {
                            "Choose a photo smaller than 48 MiB"
                        }
                        out.write(block, 0, count)
                    }
                    out.toByteArray()
                } ?: return@SelectedFile null
            val bitmap =
                android.graphics.ImageDecoder.decodeBitmap(
                    android.graphics.ImageDecoder.createSource(java.nio.ByteBuffer.wrap(rawBytes))
                ) { decoder, info, _ ->
                    val maxSide = maxOf(info.size.width, info.size.height)
                    if (maxSide > 3072) {
                        val scale = 3072.0 / maxSide
                        decoder.setTargetSize(
                            (info.size.width * scale).toInt().coerceAtLeast(1),
                            (info.size.height * scale).toInt().coerceAtLeast(1),
                        )
                    }
                    decoder.allocator = android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE
                }
            val out = java.io.ByteArrayOutputStream()
            check(bitmap.compress(android.graphics.Bitmap.CompressFormat.JPEG, 90, out)) {
                "Photo could not be prepared for upload"
            }
            bitmap.recycle()
            java.io.ByteArrayInputStream(out.toByteArray())
        }
    }
    return SelectedFile(name, rawMime) { context.contentResolver.openInputStream(uri) }
}

internal fun artifactShareUri(context: PlatformContext, file: java.io.File, name: String) =
    androidx.core.content.FileProvider.getUriForFile(
        context,
        context.packageName + ".artifacts",
        file,
        name,
    )

@Composable
internal fun rememberMicrophonePermission(onDenied: () -> Unit = {}): MicrophonePermission {
    val context = LocalPlatformContext.current
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current
    var permissionGranted by
        androidx.compose.runtime.remember {
            androidx.compose.runtime.mutableStateOf(
                androidx.core.content.ContextCompat.checkSelfPermission(
                    context,
                    android.Manifest.permission.RECORD_AUDIO,
                ) == android.content.pm.PackageManager.PERMISSION_GRANTED
            )
        }
    var permissionRequested by
        androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf(false) }
    val callback by androidx.compose.runtime.rememberUpdatedState(onDenied)
    val launcher =
        androidx.activity.compose.rememberLauncherForActivityResult(
            androidx.activity.result.contract.ActivityResultContracts.RequestPermission()
        ) { value ->
            permissionGranted = value
            permissionRequested = true
            if (!value) callback()
        }
    androidx.compose.runtime.DisposableEffect(lifecycle) {
        val observer =
            androidx.lifecycle.LifecycleEventObserver { _, event ->
                if (event == androidx.lifecycle.Lifecycle.Event.ON_RESUME)
                    permissionGranted =
                        androidx.core.content.ContextCompat.checkSelfPermission(
                            context,
                            android.Manifest.permission.RECORD_AUDIO,
                        ) == android.content.pm.PackageManager.PERMISSION_GRANTED
            }
        lifecycle.lifecycle.addObserver(observer)
        onDispose { lifecycle.lifecycle.removeObserver(observer) }
    }
    return object : MicrophonePermission {
        override val granted
            get() = permissionGranted

        override val requested
            get() = permissionRequested

        override fun request() {
            launcher.launch(android.Manifest.permission.RECORD_AUDIO)
        }

        override fun openSettings() {
            context.startActivity(
                android.content.Intent(
                    android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    PlatformUri.parse("package:" + context.packageName),
                )
            )
        }
    }
}

@Composable
internal fun platformLocale() = androidx.compose.ui.platform.LocalConfiguration.current.locales[0]
